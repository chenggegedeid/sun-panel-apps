# 安全说明

> **适用范围**：本仓库全部微应用（日历倒计时 / 音乐 / Gately 网关）。三个应用遵循同一套平台规范——不直接持有用户的网络凭据，所有接口请求统一走宿主网络透传。下文以**音乐**为例逐条说明，其余应用结论一致。

应用商店的静态扫描会对打包后的 `main.js` 报警。本文记录每一类提示的来源、必要性与风险判断，供审核人员与用户核对。

---

## 1. 网络请求：已改用宿主 network.request

> **2.0.0 起已按平台规范改造**：应用内不再使用原生 `fetch`，所有接口请求都通过宿主提供的 `this.spCtx.api.network.request()`（网络透传）发出。

改造前静态扫描会报 `NATIVE_API: fetch`（2 处）：

| 序号 | 来源 | 说明 |
|---|---|---|
| 1 | `@sun-panel/micro-app` SDK | 加载语言包 `{staticPath}/locales/zh-CN.json`，属 SDK 自身行为 |
| 2 | 应用自身 | 调用 Subsonic 接口，**2.0.0 已改为 network.request** |

现有实现（`src/utils/subsonic.js`）：

```js
// 组件初始化时注入宿主 API
setRequestAdapter((opts) => this.spCtx.api.network.request(opts));

// 请求时只传 URL，由宿主代为发出
response = await requestAdapter({ request: { targetUrl: url, method: 'GET' } });
```

配套改动：

- `app.config.js` 声明 `permissions: ['dataNode', 'network']`
- `networkDomains: ['*']` —— 目标服务器由用户自行填写，域名不可预知，因此放开全部域名
- 不再需要 `credentials: 'omit'`：请求由宿主持有，浏览器侧不携带任何 Cookie
- 跨域不再由浏览器限制，改由宿主转发，`CORS` 相关问题自然消失

因此现在产物中只剩 SDK 自身那 1 处 `fetch`（语言包加载），应用代码 0 处。

## 2. DOM_SECURITY: innerHTML × 2

两处均来自 lit-html 框架内部的模板解析，不在应用代码里：

```js
static createElement(t, e) {
  const i = document.createElement('template');
  i.innerHTML = t;   // t 为编译期固定的模板字符串
  return i;
}
```

- `t` 由构建时的 `` html`...` `` 标签生成，是**静态模板字符串**，不含运行时数据拼接
- `src/` 目录下没有一处直接使用 `innerHTML`（可用 `grep -rn innerHTML src/` 验证，结果为空）
- 出现 2 次是因为 lit-html 被打进两份：应用自身的 lit，以及 SDK 预构建产物内自带的 lit（同一份框架代码，两处实现完全相同）

## 3. 其他高危 API 自查

| API | 出现次数 |
|---|---|
| `eval` / `new Function` | 0 |
| `document.write` | 0 |
| `insertAdjacentHTML` | 0 |
| `iframe` / `srcdoc` | 0 |
| `sessionStorage` | 0 |
| `postMessage` | 0 |
| `localStorage` | 1（应用自身的配置快照，见第 4 节） |

## 4. 数据流向

- **服务器地址 / 用户名 / 密码**：登录态写入 Sun-Panel 的**用户级数据节点**（`scope: 'user'`，服务端存储，多账号互相隔离），不经过任何第三方
- **本机快照**：同时往当前浏览器写一份配置快照，键名统一带 `sp:<应用>:` 前缀（音乐 `sp:music:`、日历 `sp:calendar:`、Gately `sp:gately:`）。用途只有一个——面板不允许未登录的公开模式读写数据节点，没有这份快照，退出登录后配置就整片消失
- **只碰自己的命名空间**：读写都用固定前缀的完整键名，不调用 `localStorage.key()`、不遍历 `length`，既不读面板自身的数据，也不读其他微应用的数据
- **密码**：只用于本地计算 Subsonic token `md5(密码 + 随机 salt)`，明文不出浏览器；请求只带 token，不带密码
- **音频流**：`<audio>` 直接从用户自己的服务器加载，本应用不做任何中转、不落盘

## 5. 本机快照与平台规范的对应关系

平台规范原文是「**禁止访问其他微应用的数据（localStorage、IndexedDB 等）**」，约束的是**跨应用读取**，
不是禁止微应用使用浏览器存储。本项目的用法与该条一一对应：

| 规范要求 | 本项目做法 |
|---|---|
| 不访问其他微应用的数据 | 只使用 `sp:<应用>:` 前缀下的自建键，不遍历、不枚举、不猜测他人键名 |
| 不以任何形式收集用户数据 | 不做任何埋点、统计、上报；快照只是用户自己填的配置，不上传 |
| 敏感数据不写进 `widgetInfo.config` | 卡片外观存 `widget.save`；地址、账号、令牌只走数据节点 / 本机快照 |
| 尽量使用官方 API | 网络请求全部走 `api.network.request`；定时器走 `api.timer`；数据节点走 `api.dataNode.user` |

需要说明的取舍：公开模式（未登录）下数据节点不可用，若不留本机快照，用户每次刷新都要重填服务器地址与密码。
因此本机快照是**功能必要**，不是"顺手多存一份"。

本机快照里含密码（音乐）与 API 令牌（Gately），明文存放。这是知情取舍，处理方式有三层：

1. **开关**（3.0.5 / 1.3.2 起）：设置里可关掉「把服务器密码 / API 令牌存进这台浏览器」。
   关掉后写本机前用 `stripKeys` 清空敏感字段，云端那份仍然完整，公开模式提示补填一次。
2. **共用设备**：网吧、展厅、公共终端不要在公开模式下保存配置。README 各应用章节已注明。
3. **权限最小化**：音乐服务器给面板单独建只读账号；Gately 用只有 `read` 作用域的令牌。
   面板本身必须是 HTTPS——Gately 令牌走 `Authorization` 头，HTTP 下同网段抓包可直接拿到长期令牌。

风险边界：本机快照不会随页面下发、不经过服务端、不上报，远程访客读不到；
能读到它的是**同一浏览器**的使用者与**同 origin 的脚本**（含 XSS）。

## 6. 结论

上述 4 条提示属于「使用了某个 API」的事实陈述，不是可利用的漏洞：

- 网络请求已按平台规范改用 `api.network.request`，应用代码中不再有原生 `fetch`
- `innerHTML` 属于 lit-html 的模板编译过程，输入为静态字符串
- `localStorage` 只有 1 处，读写自身 `sp:<应用>:` 前缀下的配置快照，不触及任何其他应用的数据

`innerHTML` 若要彻底消除，只能更换模板引擎，代价过大且无安全收益，故保持现状。

如有疑问，欢迎通过 [GitHub @chenggegedeid](https://github.com/chenggegedeid) 联系。
