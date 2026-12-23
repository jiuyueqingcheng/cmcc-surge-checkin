# 中国移动 App「签到有礼」Surge 自动签到模块

每天自动完成中国移动 App「签到有礼」签到，并自动领取累计 / 连签奖励（如 14 签 1GB 日包）。

> **注意**：签到用的 App 票据 `app_token` 约 **2 小时固定过期**，服务端不下发续期票据，保活也续不了。所以每天打开一次中国移动 App 的「签到有礼」页即可：打开那一刻模块自动抓取新凭证并立即完成签到 + 领奖；09:00 的定时签到只作兜底，票据过期会发失败通知提醒你。

> 2026-12-23 重写版：在 Surge iOS 6.100.0（build 4063 / 6.1.0）上实测通过。旧版在 Surge 上会卡死到脚本超时，详见下方「本版修复点」。

## 安装

Surge（iOS / Mac）→ 模块 → 安装新模块，粘贴：

```
https://cdn.jsdelivr.net/gh/jiuyueqingcheng/cmcc-surge-checkin@main/cmcc.sgmodule
```

备用地址（jsDelivr 不稳时用）：

```
https://raw.githubusercontent.com/jiuyueqingcheng/cmcc-surge-checkin/main/cmcc.sgmodule
```

安装后保持模块启用，并确认 Surge 已开启 MITM、已安装并信任证书（模块 `[MITM]` 会自动追加 `wx.10086.cn`）。

## 模块内容

| 脚本 | 类型 | 说明 |
|---|---|---|
| 中国移动签到 | cron，每日 `checkin_hour:checkin_minute`（默认 09:00） | 签到 + 自动领取累计 / 连签奖励；无论结果都发通知 |
| 中国移动保活 | cron，每小时整点 | 调一次 `appTokenLogin` 检查凭证是否仍有效（能换到 H5 会话才算成功）；成功不打扰，失败 6 小时内只通知一次 |
| 中国移动凭证抓取 | http-request，`wx.10086.cn/qwhdsso/appTokenLogin` | 打开 App 签到页时自动抓取凭证；凭证有变化就立刻用新票据签到 + 领奖并通知结果（最多等 6 秒，超时先放行 App 请求） |

## 凭证怎么来

模块不需要也不要求填写账号密码：中国移动 App 的短信验证码登录走网关加密（`x-sign` / `xs` + 密文体），脚本无法复现；「签到有礼」H5 实际使用的是 App 票据 `app_token`。

**自动抓取（推荐）**

1. 装好模块并启用；
2. 打开中国移动 App → 我的 → 签到有礼，等页面加载完成；
3. H5 会请求 `POST https://wx.10086.cn/qwhdsso/appTokenLogin`，模块把请求体写进 `$persistentStore["cmcc_account"]`；凭证有变化时顺手用新票据签到一次，通知「中国移动 ✅ 已自动签到 · 手机尾号 8006」并列出累计天数和领到的奖励。

**手动兜底**

如果 App 开启了证书固定导致抓不到，可用任意抓包工具拿到该请求的 JSON 请求体（字段 `token`、`userCheckId`、`provinceCode`、`cityCode`、`carrierOperator`、`appVersionCode`、`activityId`、`channelId`），以同样的 JSON 写入持久化存储键 `cmcc_account` 即可。`token` 就是请求体里的 `JSESSIONID=...` 整串。

## 凭证有效期（重要）

- `token`（App 生成的 `JSESSIONID` 票据）**约 2 小时固定过期**，从 App 登录那一刻算起，跟调用次数无关。实测：23 点多抓到的票据 00:21 还能换会话，01:00 已返回「APP登录状态已过期」，期间每小时都跑了保活。
- **保活不能续期**：`appTokenLogin` 的响应不带 `Set-Cookie`（服务端不下发新的 App 票据），凭证过期后 `jwt+app_token`、`jwt-only`、仅 `app_token` 三种尝试全部失败。`jwt` 缓存（键 `cmcc_jwt_<手机尾号>`）只是续期路径里优先尝试的票据；`app_token` 一旦过期，单独的 `jwt` 也换不到会话。
- 结论：**每天打开一次中国移动 App → 我的 → 签到有礼就够了**：打开页面那一刻模块抓到新票据就立即签到 + 领奖（不用等 09:00）。09:00 的定时签到只作兜底，只有票据仍在有效期内（当天 07:00 后打开过 App）才会成功；过期会发一条失败通知提醒你打开 App。
- 凭证失效后每小时保活也会失败，但同一轮失效只发一次失败通知（6 小时内静默），抓到新票据并保活成功后重新计数。

## 模块参数

| 参数 | 默认 | 说明 |
|---|---|---|
| `checkin_hour` | 9 | 每天签到小时（0-23） |
| `checkin_minute` | 0 | 每天签到分钟（0-59） |
| `keepalive` | true | 每小时保活开关 |
| `capture` | true | 打开 App 签到页时自动抓取凭证并立即签到开关 |
| `policy` | DIRECT | 脚本 `$httpClient` 请求的出站策略。默认 `DIRECT` 直连；直连 `wx.10086.cn` 超时或失败时改成你的代理策略组名（如 `Proxy`） |

> `#!arguments` 参数表语法需要较新的 Surge 版本。

## 多账号

在 `$persistentStore["cmcc_accounts"]` 写入 JSON 数组（每个元素是一份 `appTokenLogin` 请求体 JSON），脚本会按手机尾号分别签到并逐个通知。单账号只用 `cmcc_account` 即可。

## 状态与存储键

| 键 | 说明 |
|---|---|
| `cmcc_account` | 抓取的凭证（`token` / `userCheckId` / `provinceCode` / `cityCode` / `carrierOperator` / `appVersionCode` / `activityId` / `channelId` / `yx` / `redCode`） |
| `cmcc_jwt_<尾号>` | jwt 缓存 `{jwt, phone, first_seen, saved_at}` |
| `cmcc_checkin_status` | 最近一次执行结果 `{last_run, last_ok, mode, detail}` |

> 状态写入独立键 `cmcc_checkin_status`，不碰 Paperclip「签到合集」的 `cmcc_status` / `checkin_registry`，两个模块可共存。

## 接口链路（签到有礼）

1. `GET  /qwhdsso/login?dlwmh=true&actUrl=<活动页>` — 从页面里取 `loginPath`，得到一次性 `sid`
2. `POST /qwhdsso/appTokenLogin?sid=...` — `{jwtToken, token, provinceCode, cityCode, userCheckId, carrierOperator, appVersionCode, took}` → `{jwt, url}`
3. `GET  <url>` — 服务端下发 `Set-Cookie: QWHD_SESSION_TOKEN=...`
4. `POST /qwhdhub/api/mark/mark31/markstatus` — `{}` 查今日状态 / 累计天数 / 可领奖励（也作为是否已签的幂等判断）
5. `POST /qwhdhub/api/mark/mark31/domark` — `{"date":"YYYYMMDD"}` 签到
6. `POST /qwhdhub/api/mark/mark31/taskAward/<id>` — `{}` 领取累计 / 连签奖励

`userCheckId` = 手机号十进制转十六进制小写（如 `18067598006` → `434e9aab6`）。`markstatus` 中当日条目 `status === "1"` 视为已签。

## 本版修复点（相对旧版）

- **`$httpClient` 对象式调用**：Surge 上三参数 `$httpClient.get(url, opts, cb)` 的回调不会触发，脚本会一直挂到 60 秒超时。本版全部改为 `$httpClient.get({url, headers, timeout, policy}, cb)` / `post({...}, cb)`。
- **Set-Cookie 解析**：Surge 把多条 `Set-Cookie` 用逗号拼成一个字符串，旧版按分号切分会切出名为 `HttpOnly, QWHD_SESSION_TOKEN` 的错误 cookie。本版用正则 `/([A-Za-z0-9_]+SESSION_TOKEN)=([^;,\s]+)/i` 在整个字符串里提取。
- **jwt 续期多一条 `jwt-only`**（`jwtToken` 有值、`token` 留空）尝试，旧票据过期但 jwt 仍有效时也能续。
- **独立状态键** `cmcc_checkin_status`，不再写 Paperclip 的 `cmcc_status` / `checkin_registry`。
- 奖励名只在类别为流量（`FLOW` → MB）/ 话费（`FEE` → 元）时拼上数值，避免「14签1GB日包(需激活) 1」这种尾巴。
- **保活失败通知去重**：凭证过期后每小时保活都会失败，现在同一轮失效只通知一次（状态键 `cmcc_keepalive_alert`，6 小时内静默；保活成功后清空）。文档里「保活重置 2 小时过期计时」的说法已按实测更正。
- **打开签到页即自动签到**：抓取脚本（http-request 上下文里的 `cmcc.js`）保存新凭证后，直接调 `runCheckin` 完成签到 + 领奖，再放行 App 自己的 `appTokenLogin` 请求；总等待上限 6 秒（`AUTO_CHECKIN_WAIT_MS`，模块脚本 timeout 20 秒），到点没签完会先放行请求、把剩下的留给定时任务，不会拖死 App 页面。

## 已验证

在 Surge iOS 6.100.0（build 4065）引擎内实跑：

- `mode=checkin`：`appTokenLogin 成功（app_token）` → 会话建立 → 「累计 13 天，今日未签」→ `domark` SUCCESS → 累计 14 天 → `taskAward 312783` 领到「14签1GB日包(需激活)」→ 通知「中国移动 ✅ 签到完成」。同日再跑：`appTokenLogin 成功（jwt+app_token）` → 「今日已签到（累计 14 天），无需操作」。
- `mode=keepalive`：`appTokenLogin 成功（jwt+app_token）` → 保活成功，无通知。
- `cmcc-capture.js`（真机）：打开 App 签到页 → 抓到新的 `JSESSIONID=19d833d1-…` 写入 `cmcc_account` → 紧接着跑「中国移动签到」：`appTokenLogin 成功（jwt+app_token）` → 「今日已签到（累计 14 天），无需操作」；随后跑「中国移动保活」也成功。
- 旧票据（`JSESSIONID=3d1b9a3d-…`）在 01:00 的定时保活里返回「APP登录状态已过期」，`appTokenLogin` 响应头无 `Set-Cookie`。

## 文件

| 文件 | 说明 |
|---|---|
| `cmcc.sgmodule` | 模块定义（3 个脚本 + MITM hostname） |
| `cmcc.js` | 签到 / 保活脚本（由 `argument` 的 `mode=checkin` / `mode=keepalive` 区分） |
| `cmcc-capture.js` | 与 `cmcc.js` 内容一致的别名：旧版模块的抓取行指向它，为兼容保留；新版模块的抓取脚本直接指向 `cmcc.js`（在 http-request 上下文中自动进入抓取模式） |

## 免责声明

仅供个人学习与自用自动化，请勿用于商业用途或违反平台服务条款的行为。脚本只与 `wx.10086.cn` 通信，凭证仅保存在你自己的设备上。
