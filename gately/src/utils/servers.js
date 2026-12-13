/**
 * 服务器清单
 *
 * 一个导航页可以同时监控好几台 Gately。清单存在数据节点的 servers 键里，
 * 每张卡片用 widget:<id> 记住自己看哪一台，主窗口顶部也能切换。
 *
 * 旧版只存了一台（conn 键），读取时自动迁移成清单里的第一台，不用重填。
 */

import { normalizeHost, hostOf } from './api.js';
import { applySecretPolicy } from './store.js';

export const NODE = 'gately';
export const KEY_SERVERS = 'servers';
export const KEY_SETTINGS = 'settings';
export const KEY_CONN = 'conn'; // 旧版单实例配置，仅用于迁移

/** 卡片级覆盖存在 widget:<widgetId> */
export function widgetKey(widgetId) {
  return `widget:${widgetId}`;
}

export function newId() {
  return `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/** 卡片和切换条上显示的名字：用户起的名字优先，其次退回主机名 */
export function serverLabel(s) {
  const name = String(s?.name || '').trim();
  if (name) return name;
  return hostOf(s?.host) || '未命名';
}

/** 地址去掉协议，用于副标题 */
export function serverHost(s) {
  return normalizeHost(s?.host).replace(/^https?:\/\//, '');
}

/**
 * 清洗服务器清单：
 *   - 丢掉没有地址的条目；
 *   - 同一 host + token 只留第一条（重复添加不算两台机器）；
 *   - 补齐 id / name。
 */
export function normalizeServers(list) {
  const out = [];
  const seen = new Set();
  const usedIds = new Set();
  (Array.isArray(list) ? list : []).forEach((raw) => {
    if (!raw || typeof raw !== 'object') return;
    const host = normalizeHost(raw.host);
    if (!host) return;
    const token = String(raw.token || '').trim();
    const key = `${host}::${token}`;
    if (seen.has(key)) return;
    seen.add(key);
    // id 撞车会让两台机器在状态表里互相顶掉，撞了就重新生成
    let id = String(raw.id || '') || newId();
    if (usedIds.has(id)) id = newId();
    usedIds.add(id);
    out.push({
      id,
      name: String(raw.name || '').trim(),
      host,
      token,
    });
  });
  return out;
}

/** 旧版 conn → 清单 */
export function migrateConn(conn) {
  const host = normalizeHost(conn?.host);
  if (!host) return [];
  return [
    {
      id: newId(),
      name: hostOf(host),
      host,
      token: String(conn?.token || '').trim(),
    },
  ];
}

/**
 * 从存储层读出完整配置（登录态读云端，公开模式读本机缓存）。
 * 返回 { servers, settings, defaultId, migrated }，migrated 为真说明是旧版迁移来的。
 */
export async function readConfig(db) {
  if (!db?.readMany) return { servers: [], settings: null, defaultId: '', migrated: false };
  let raw = {};
  try {
    // 先只读设置：「本机保存令牌」的开关决定下面读清单时写的快照带不带令牌。
    // 挤在一批里读的话，第一次快照会先把令牌写进本机，开关等于没关。
    const first = await db.readMany([KEY_SETTINGS]);
    applySecretPolicy(db, first.values?.[KEY_SETTINGS] || null, {
      flag: 'saveToken',
      fields: ['token'],
    });
    const { values } = await db.readMany([KEY_SERVERS, KEY_SETTINGS, KEY_CONN]);
    raw = values || {};
  } catch {
    return { servers: [], settings: null, defaultId: '', migrated: false };
  }
  const settings = raw[KEY_SETTINGS] || null;
  let servers = normalizeServers(raw[KEY_SERVERS]);
  let migrated = false;
  if (!servers.length && raw[KEY_CONN]) {
    servers = migrateConn(raw[KEY_CONN]);
    migrated = servers.length > 0;
  }
  const defaultId = servers.some((s) => s.id === settings?.defaultServerId)
    ? settings.defaultServerId
    : servers[0]?.id || '';
  return { servers, settings, defaultId, migrated };
}

/**
 * 一次写全：服务器清单 + 外观设置 + 这张卡片的绑定。
 * 返回 writeMany 的结果，synced=false 表示当前是公开模式（只写进了本机）。
 */
export async function writeConfig(db, { servers, settings, widgetId, cardServerId } = {}) {
  if (!db?.writeMany) return { synced: false, local: false, reason: 'unavailable' };
  // 这次保存本身也要遵守开关，否则本机会留一份带令牌的
  if (settings) applySecretPolicy(db, settings, { flag: 'saveToken', fields: ['token'] });
  const payload = { [KEY_SERVERS]: servers };
  if (settings) payload[KEY_SETTINGS] = settings;
  if (widgetId) payload[widgetKey(widgetId)] = { serverId: cardServerId || '' };
  const res = await db.writeMany(payload);
  // 迁移完成后清掉旧版 conn 键，免得下次又从旧数据里回填
  if (res?.synced) await db.remove?.(KEY_CONN);
  return res;
}

/** 读某张卡片的覆盖项 */
export async function readWidgetConfig(db, widgetId) {
  if (!db?.readMany || !widgetId) return null;
  const key = widgetKey(widgetId);
  const { values } = await db.readMany([key]);
  return values?.[key] || null;
}

/** 配置保存后广播一次：同文档里的卡片收到就重读，不用重开窗口 */
export const CONFIG_EVENT = 'gately:config-saved';

export function emitConfigSaved(detail = {}) {
  try {
    window.dispatchEvent(new CustomEvent(CONFIG_EVENT, { detail }));
  } catch {
    /* 非浏览器环境忽略 */
  }
}
