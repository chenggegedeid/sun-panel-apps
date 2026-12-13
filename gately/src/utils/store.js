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
 * 用户可以在设置里关掉「本机保存密码 / 令牌」：写本机前用 stripKeys 清空敏感字段，
 * 云端照旧存完整的，公开模式则提示重新填一次。
 *
 * 稳定性
 * ------
 * 数据节点批量读取可能因为「某个键不存在」而整体抛错，所以批量失败会退回逐键读，
 * 单个键读不到不影响其它键。
 */

/**
 * 未登录类错误：识别到之后本页面不再请求云端
 *
 * 面板公开模式下数据节点可能报两种错误：
 *   1. 前端拦截：`[MicroAppApi] not logged in yet`（见反馈截图）
 *   2. 服务端拒绝：`SpDataNodeError`，`code` 为 `NO_PERMISSION`，文案只有
 *      message 里带 permission 字样，或压根没有文案只有 code
 * 只认第一种的话，遇到第二种会退不回本机 —— 又是「配置空空 + 保存报错」。
 * 所以文案和 `code` / `name` 一起看。
 */
function isAuthError(e) {
  const msg = String(
    (e && (e.message || e.msg || e.error || e.code || e.name)) || e || '',
  );
  return /not\s*logged\s*in|未登录|unauthorized|forbidden|401|403|no_?permission|permission|denied|无权限|权限不足/i.test(
    msg,
  );
}

/**
 * 生成一个「写本机时抹掉某些字段」的过滤器
 *
 * 公开模式要能直接用，就必然要把密码 / 令牌留在本机；用户如果觉得不合适，
 * 可以关掉「在本机保存」，这时写本机前把敏感字段清空，云端照旧存全的。
 * @param {string[]} keys 需要清空的字段名
 */
export function stripKeys(keys) {
  const drop = new Set(keys);
  const clean = (v) => {
    if (!v || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map(clean);
    const out = {};
    for (const k of Object.keys(v)) out[k] = drop.has(k) ? '' : v[k];
    return out;
  };
  return (key, value) => clean(value);
}

/**
 * 按配置里的开关决定要不要在本机保存敏感字段
 * @param {object} db createStore 的返回值
 * @param {object|null} settings 配置（含开关）
 * @param {{ flag?: string, fields?: string[] }} opts flag 开关字段名，fields 敏感字段名
 * @returns {boolean} 是否在本机保存
 */
export function applySecretPolicy(db, settings, { flag = 'saveSecret', fields = [] } = {}) {
  // 没设置过就按「保存」处理：不写这一条会让公开模式直接不可用
  const keep = settings == null ? true : settings[flag] !== false;
  db?.setLocalFilter?.(keep ? null : stripKeys(fields));
  return keep;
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
  // 写本机前的过滤器：null 表示原样写（默认）
  let localFilter = null;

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
    let v = value;
    if (typeof localFilter === 'function') {
      try {
        v = localFilter(k, value);
      } catch {
        v = value;
      }
    }
    try {
      s.setItem(lsKey(k), JSON.stringify(v));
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
   *
   * reason 说明：
   *   'ok'          云端也写进去了
   *   'guest'       当前是公开模式（或已被判定为未登录），只写了本机
   *   'unavailable' 面板没有提供数据节点 API，只写了本机
   *   'error'       云端写入出错（网络 / 服务端），只写了本机，可以重试
   *   'empty'       没有要写的内容
   * @returns {Promise<{ synced: boolean, local: boolean, reason: string }>}
   */
  async function writeMany(items) {
    const entries = Object.entries(items || {});
    let local = true;
    for (const [k, v] of entries) {
      if (!localSet(k, v)) local = false;
    }

    if (!entries.length) return { synced: false, local, reason: 'empty' };
    if (guest === true) {
      // 公开模式：本机写完就算成功，界面提示「已保存到本机」
      return { synced: false, local, reason: 'guest' };
    }
    if (!dn) return { synced: false, local, reason: 'unavailable' };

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
      return { synced: true, local, reason: 'ok' };
    } catch (e) {
      if (isAuthError(e)) {
        guest = true;
        return { synced: false, local, reason: 'guest' };
      }
      // 不是未登录：云端真的错了，提示用户稍后重试，别说成「公开模式」
      return { synced: false, local, reason: 'error' };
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
    /** 设置「写本机前」的过滤器（传 null 取消），用于实现「本机不保存密码」 */
    setLocalFilter(fn) {
      localFilter = typeof fn === 'function' ? fn : null;
    },
    /** 当前是否访客模式（公开访问） */
    get guest() {
      return guest === true;
    },
    get node() {
      return node;
    },
  };
}
