/**
 * 配置存储层：登录态走数据节点，公开模式走浏览器本机
 *
 * 为什么需要它
 * ------------
 * 面板的 USER 级数据节点只有登录后能读写。用户退出登录、以「公开模式」访问时，
 * 读写都会失败（面板返回 `[MicroAppApi] not logged in yet`），于是出现
 * 「退出登录后配置全没了」「保存报错」两个现象。
 *
 * 规则（按宿主给的 spCtx.role 判断）
 * ---------------------------------
 *   role === 0  公开模式：只读本机，只写本机。不碰数据节点，也就不会报错。
 *   role >= 1   登录态：读写数据节点，同时往本机存一份快照。
 *   role 未知   老面板：先按登录态试云端，遇到未登录类错误就转本机。
 *
 * 登录态读云端时**不回落本机**：同一台浏览器可能登录过别的账号，
 * 回落会把上一个账号的服务器地址与密码显示给新账号。
 *
 * 边界
 * ----
 * 公开模式属于访客身份，为了不把服务器账号密码暴露给所有访客，
 * 配置只落在当前这台浏览器的 localStorage，不写进面板数据库，也不跨设备同步。
 *
 * 稳定性
 * ------
 * 数据节点批量读取可能因为「某个键不存在」而整体抛错，所以批量失败会退回逐键读，
 * 单个键读不到不影响其它键。
 */

/** 未登录类错误：识别到之后本页面不再请求云端 */
function isAuthError(e) {
  const msg = String((e && (e.message || e.msg || e.error)) || e || '');
  return /not\s*logged\s*in|未登录|unauthorized|401/i.test(msg);
}

function ls() {
  try {
    return globalThis.localStorage || null;
  } catch {
    return null;
  }
}

/**
 * @param {object} spCtx 组件拿到的宿主上下文（含 role）
 * @param {{ node: string, prefix: string }} opts 数据节点名与本地键前缀
 */
export function createStore(spCtx, { node, prefix }) {
  const dn = spCtx?.api?.dataNode?.user;
  const role = typeof spCtx?.role === 'number' ? spCtx.role : null;
  // true：公开模式；false：登录态；null：老面板没给 role，还不知道
  let guest = role === null ? null : role === 0;

  const lsKey = (k) => `${prefix}${k}`;

  function localGet(k) {
    const s = ls();
    if (!s) return null;
    try {
      const raw = s.getItem(lsKey(k));
      if (raw === null) return null;
      return { value: JSON.parse(raw) };
    } catch {
      return null;
    }
  }

  function localSet(k, value) {
    const s = ls();
    if (!s) return false;
    try {
      s.setItem(lsKey(k), JSON.stringify(value));
      return true;
    } catch {
      /* 隐私模式 / 配额满：当作没有本机存储 */
      return false;
    }
  }

  function readLocalOnly(list) {
    const values = {};
    const sources = {};
    for (const k of list) {
      const l = localGet(k);
      if (l) {
        values[k] = l.value;
        sources[k] = 'local';
      } else {
        values[k] = undefined;
        sources[k] = 'none';
      }
    }
    return { values, sources };
  }

  /** 读主键：批量优先，整批失败再逐键兜一次 */
  async function cloudReadValues(keys) {
    if (!dn || guest === true || !keys.length) return {};
    const raw = {};

    if (typeof dn.getByKeys === 'function') {
      try {
        Object.assign(raw, (await dn.getByKeys(node, keys)) || {});
        guest = false;
        return raw;
      } catch (e) {
        if (isAuthError(e)) {
          guest = true;
          return {};
        }
        // 某个键不存在也可能让整批失败：退回逐键读
        for (const k of keys) {
          try {
            const v = await dn.getByKey?.(node, k);
            if (v !== undefined) raw[k] = v;
          } catch (err) {
            if (isAuthError(err)) {
              guest = true;
              return {};
            }
          }
        }
        guest = false;
        return raw;
      }
    }

    if (typeof dn.getByKey === 'function') {
      for (const k of keys) {
        try {
          const v = await dn.getByKey(node, k);
          if (v !== undefined) raw[k] = v;
        } catch (e) {
          if (isAuthError(e)) {
            guest = true;
            return {};
          }
        }
      }
      guest = false;
      return raw;
    }

    if (typeof dn.get === 'function') {
      // 更早的 SDK：整节点读取
      try {
        const all = (await dn.get(node)) || {};
        for (const k of keys) if (all[k] !== undefined) raw[k] = all[k];
        guest = false;
      } catch (e) {
        if (isAuthError(e)) guest = true;
      }
      return raw;
    }

    return {};
  }

  /**
   * 读一个或多个键。
   * @returns {Promise<{ values: Record<string, any>, sources: Record<string, 'cloud'|'local'|'none'> }>}
   */
  async function readMany(keys) {
    const list = Array.isArray(keys) ? keys : [keys];
    if (guest === true) return readLocalOnly(list);

    const raw = await cloudReadValues(list);
    if (guest === true) return readLocalOnly(list);

    const values = {};
    const sources = {};
    for (const k of list) {
      const c = raw[k];
      if (c !== undefined && c !== null) {
        values[k] = c;
        sources[k] = 'cloud';
        // 顺手留一份本机快照：退出登录后不必先手动保存一次，公开模式就能读到
        localSet(k, c);
      } else {
        // 登录态不回落本机：本机可能有别的账号留下的配置
        values[k] = undefined;
        sources[k] = 'none';
      }
    }
    return { values, sources };
  }

  async function read(key) {
    const { values, sources } = await readMany([key]);
    return { value: values[key], source: sources[key] };
  }

  /**
   * 批量写：先本机（快照），再按身份决定是否写云端。
   * 不抛错——公开模式写不进云端是正常结果，交给调用方决定文案。
   * @returns {Promise<{ synced: boolean, local: boolean }>}
   */
  async function writeMany(items) {
    const entries = Object.entries(items || {});
    let local = true;
    for (const [k, v] of entries) {
      if (!localSet(k, v)) local = false;
    }

    if (guest === true || !dn || !entries.length) {
      // 公开模式：本机写完就算成功，界面提示「已保存到本机」
      return { synced: false, local };
    }

    const payload = Object.fromEntries(entries);
    try {
      if (typeof dn.setByKeys === 'function') {
        await dn.setByKeys(node, payload);
      } else if (typeof dn.setByKey === 'function') {
        for (const [k, v] of Object.entries(payload)) await dn.setByKey(node, k, v);
      } else {
        throw new Error('dataNode unavailable');
      }
      guest = false;
      return { synced: true, local };
    } catch (e) {
      if (isAuthError(e)) guest = true;
      return { synced: false, local };
    }
  }

  async function write(key, value) {
    return writeMany({ [key]: value });
  }

  /** 删某个键（老版本遗留键清理用），失败忽略 */
  async function remove(key) {
    try {
      await dn?.delByKey?.(node, key);
    } catch {
      /* 没有就算了 */
    }
    try {
      ls()?.removeItem(lsKey(key));
    } catch {
      /* ignore */
    }
  }

  return {
    read,
    readMany,
    write,
    writeMany,
    remove,
    /** 当前是否访客模式（公开访问） */
    get guest() {
      return guest === true;
    },
    get node() {
      return node;
    },
  };
}
