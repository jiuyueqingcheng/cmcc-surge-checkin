// 中国移动 App「签到有礼」Surge 自动签到 / 保活脚本
// 由 cmcc.sgmodule 调用：
//   mode=checkin   每天定时签到 + 领取累计/连签奖励（幂等：今日已签则跳过 domark）
//   mode=keepalive 每小时调用一次 appTokenLogin 检查凭证是否仍有效（能换到会话才算成功）
//                  实测 appTokenLogin 响应不下发新 Set-Cookie，app_token 约 2 小时固定过期，保活无法续期
//   http-request   拦截 POST /qwhdsso/appTokenLogin：保存 App 票据后立即签到一次（打开签到页即自动签到）
// 凭证：$persistentStore["cmcc_account"]，在 App 打开签到 H5 时自动抓取写入。
// 流程（2026-12-22 实测）：
//   1. GET  /qwhdsso/login?dlwmh=true&actUrl=<活动页>  → 解析 loginPath 中的 sid
//   2. POST /qwhdsso/appTokenLogin?sid=...            → {jwt, url}（优先缓存 jwt 续期，回落 app_token）
//   3. GET  <url>                                     → Set-Cookie: QWHD_SESSION_TOKEN
//   4. POST /qwhdhub/api/mark/mark31/markstatus       → 今日状态 / 累计天数 / 可领奖励
//   5. POST /qwhdhub/api/mark/mark31/domark           {"date":"YYYYMMDD"}
//   6. POST /qwhdhub/api/mark/mark31/taskAward/<id>   {}

var VERSION = "2026-12-23c";
var ENV_NAME = "中国移动";
// 独立命名空间：避免与 Paperclip 签到合集的 cmcc_status / checkin_registry 冲突
var STATUS_KEY = "cmcc_checkin_status";
var ACCOUNT_KEY = "cmcc_account";
var AUTO_CHECKIN_WAIT_MS = 6000;   // 抓取后等待自动签到的上限；超过就先放行 App 请求
var BASE = "https://wx.10086.cn";
var DEFAULT_ACTIVITY_ID = "1021122301";
var DEFAULT_CHANNEL_ID = "P00000057578";
var DEFAULT_APP_VERSION = "12.5.9";
var HTTP_TIMEOUT = 15;
var HTTP_POLICY = "";

// ------------------------------------------------------------ 基础工具
function log() {
  var msg = Array.prototype.map.call(arguments, function (v) {
    if (v !== null && typeof v === "object") { try { return JSON.stringify(v); } catch (e) { return String(v); } }
    return String(v);
  }).join(" ");
  try { console.log("[" + ENV_NAME + "] " + msg); } catch (e) {}
}
function notify(title, subtitle, body) {
  try { $notification.post(title || "", subtitle || "", body || ""); } catch (e) { log("notify error: " + e); }
}
function storeGet(key) { try { return $persistentStore.read(key); } catch (e) { return null; } }
function storeSet(value, key) { try { return $persistentStore.write(value, key); } catch (e) { return false; } }
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
function tag(phone) { return phone ? ("尾号 " + String(phone).slice(-4)) : "未知账号"; }
function phoneTag(phone) { return phone ? ("手机尾号 " + String(phone).slice(-4)) : "未知账号"; }
function todayStr() {
  var d = new Date();
  return "" + d.getFullYear() + String(d.getMonth() + 1).padStart(2, "0") + String(d.getDate()).padStart(2, "0");
}
function userAgent(acc) {
  return "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) " +
    "Mobile/15E148/wkwebview leadeon/" + (acc.app_version_code || DEFAULT_APP_VERSION) + "/CMCCIT";
}

// Surge $httpClient 只支持对象形式：$httpClient.get({url, headers, timeout}, cb)
function httpGet(url, headers) {
  return new Promise(function (resolve, reject) {
    var o = { url: url, headers: headers || {}, timeout: HTTP_TIMEOUT };
    if (HTTP_POLICY) o.policy = HTTP_POLICY;
    try {
      $httpClient.get(o, function (error, response, data) {
        if (error) { reject(new Error(String(error))); return; }
        resolve({ status: response ? response.status : 0, headers: (response && response.headers) || {}, body: data == null ? "" : String(data) });
      });
    } catch (e) { reject(e); }
  });
}
function httpPost(url, headers, body) {
  return new Promise(function (resolve, reject) {
    var o = { url: url, headers: headers || {}, body: body == null ? "" : String(body), timeout: HTTP_TIMEOUT };
    if (HTTP_POLICY) o.policy = HTTP_POLICY;
    try {
      $httpClient.post(o, function (error, response, data) {
        if (error) { reject(new Error(String(error))); return; }
        resolve({ status: response ? response.status : 0, headers: (response && response.headers) || {}, body: data == null ? "" : String(data) });
      });
    } catch (e) { reject(e); }
  });
}
function parseJson(text) { try { return JSON.parse(text || ""); } catch (e) { return null; } }

// ------------------------------------------------------------ 参数 / 账号
function parseArgument() {
  var raw = "";
  try {
    if (typeof $argument !== "undefined") {
      if (typeof $argument === "string") raw = $argument;
      else if ($argument && typeof $argument === "object") return $argument;
    }
  } catch (e) {}
  var obj = {};
  if (!raw) return obj;
  raw = String(raw).trim();
  if (raw.charAt(0) === "{") { try { obj = JSON.parse(raw); } catch (e) {} return obj; }
  raw.split("&").forEach(function (pair) {
    var i = pair.indexOf("=");
    if (i > 0) { try { obj[decodeURIComponent(pair.slice(0, i))] = decodeURIComponent(pair.slice(i + 1)); } catch (e) {} }
  });
  return obj;
}

function normalizeAccount(raw) {
  var n = {};
  if (!raw || typeof raw !== "object") return n;
  n.app_token = raw.app_token || raw.token || "";
  n.phone = raw.phone ? String(raw.phone) : "";
  if (!n.phone && raw.userCheckId) { try { n.phone = String(parseInt(String(raw.userCheckId), 16)); } catch (e) {} }
  n.province_code = String(raw.province_code || raw.provinceCode || "571");
  n.city_code = String(raw.city_code || raw.cityCode || "0574");
  n.carrier_operator = String(raw.carrier_operator || raw.carrierOperator || "002");
  n.app_version_code = String(raw.app_version_code || raw.appVersionCode || DEFAULT_APP_VERSION);
  n.activity_id = String(raw.activity_id || raw.activityId || DEFAULT_ACTIVITY_ID);
  n.channel_id = String(raw.channel_id || raw.channelId || DEFAULT_CHANNEL_ID);
  n.yx = raw.yx ? String(raw.yx) : "";
  n.red_code = raw.red_code || raw.redCode || "";
  return n;
}

function readAccounts(arg) {
  var list = [];
  function pushRaw(raw) {
    if (!raw) return;
    if (Array.isArray(raw)) { raw.forEach(pushRaw); return; }
    if (typeof raw === "object" && Array.isArray(raw.accounts)) { raw.accounts.forEach(pushRaw); return; }
    if (typeof raw === "object") { var n = normalizeAccount(raw); if (n.app_token || n.phone) list.push(n); }
  }
  var argAccount = arg.account || arg.cmcc_account || arg.cmcc || "";
  if (argAccount) {
    if (typeof argAccount === "string") pushRaw(parseJson(argAccount));
    else pushRaw(argAccount);
  }
  ["cmcc_account", "cmcc_accounts"].forEach(function (k) {
    var v = storeGet(k);
    if (v) pushRaw(parseJson(v));
  });
  // 去重（同手机号只保留第一份）
  var seen = {};
  return list.filter(function (a) { if (!a.phone || seen[a.phone]) return !a.phone; seen[a.phone] = true; return true; });
}

// ------------------------------------------------------------ jwt 缓存
function jwtCacheKey(phone) { return "cmcc_jwt_" + String(phone).slice(-4); }
function loadJwtCache(phone) {
  try {
    var d = JSON.parse(storeGet(jwtCacheKey(phone)) || "null");
    if (!d || d.phone !== phone || !d.jwt) return null;
    if (Date.now() - (d.saved_at || 0) < 30 * 86400 * 1000) {
      return { jwt: d.jwt, first_seen: d.first_seen || d.saved_at || Date.now() };
    }
  } catch (e) {}
  return null;
}
function saveJwtCache(phone, jwt) {
  if (!jwt) return;
  var first_seen = Date.now();
  try {
    var old = JSON.parse(storeGet(jwtCacheKey(phone)) || "{}");
    if (old && old.phone === phone && old.first_seen) first_seen = old.first_seen;
  } catch (e) {}
  storeSet(JSON.stringify({ jwt: jwt, phone: phone, first_seen: first_seen, saved_at: Date.now() }), jwtCacheKey(phone));
}

// ------------------------------------------------------------ 会话
function extractSessionToken(headers) {
  if (!headers) return null;
  var v = headers["set-cookie"] || headers["Set-Cookie"] || headers["SET-COOKIE"] || "";
  var joined = Array.isArray(v) ? v.join(", ") : String(v);
  // Surge 把多条 Set-Cookie 用逗号拼成一个字符串，直接用正则取 名称=值
  var m = joined.match(/([A-Za-z0-9_]+SESSION_TOKEN)=([^;,\s]+)/i);
  if (m) return { name: m[1], value: m[2] };
  return null;
}

function apiHeaders(session, ua) {
  return {
    "accept": "*/*",
    "content-type": "application/json;charset=UTF-8",
    "origin": BASE,
    "referer": session.referer,
    "login-check": "1",
    "x-requested-with": "XMLHttpRequest",
    "user-agent": ua,
    "accept-language": "zh-CN,zh-Hans;q=0.9",
    "cookie": session.cookie.name + "=" + session.cookie.value
  };
}

async function obtainLoginUrl(ua, actUrl) {
  var r = await httpGet(BASE + "/qwhdsso/login?dlwmh=true&actUrl=" + encodeURIComponent(actUrl), {
    "user-agent": ua, "accept-language": "zh-CN,zh-Hans;q=0.9"
  });
  if (r.status < 200 || r.status >= 400) throw new Error("登录页请求失败 HTTP " + r.status);
  var m = r.body.match(/loginPath\s*=\s*'([^']+)'/);
  if (!m) throw new Error("登录页未返回 sid（SSO 入口可能已变更）");
  var lp = m[1];
  return lp.indexOf("/qwhdsso") === 0 ? BASE + lp : BASE + "/qwhdsso" + lp;
}

async function exchangeSession(acc) {
  var ua = userAgent(acc);
  var actUrl = BASE + "/qwhdhub/qwhdmark/" + acc.activity_id + "?channelId=" + encodeURIComponent(acc.channel_id);
  if (acc.yx) actUrl += "&yx=" + encodeURIComponent(acc.yx);
  if (acc.red_code) actUrl += "&redCode=" + encodeURIComponent(acc.red_code);

  var baseBody = {
    provinceCode: acc.province_code,
    cityCode: acc.city_code,
    userCheckId: parseInt(acc.phone, 10).toString(16),
    carrierOperator: acc.carrier_operator,
    appVersionCode: acc.app_version_code,
    took: 120 + Math.floor(Math.random() * 700)
  };
  var postHeaders = { "user-agent": ua, "content-type": "application/json;charset=UTF-8" };

  var attempts = [];
  var cached = loadJwtCache(acc.phone);
  if (cached) {
    attempts.push({ label: "jwt+app_token", body: Object.assign({}, baseBody, { jwtToken: cached.jwt, token: acc.app_token }) });
    attempts.push({ label: "jwt-only", body: Object.assign({}, baseBody, { jwtToken: cached.jwt, token: "" }) });
  }
  if (acc.app_token) attempts.push({ label: "app_token", body: Object.assign({}, baseBody, { jwtToken: null, token: acc.app_token }) });
  if (!attempts.length) throw new Error("缺少 app_token，且无 jwt 缓存");

  var resp = null;
  for (var i = 0; i < attempts.length; i++) {
    var at = attempts[i];
    try {
      var loginUrl = await obtainLoginUrl(ua, actUrl);
      var rr = await httpPost(loginUrl, postHeaders, JSON.stringify(at.body));
      var j = parseJson(rr.body) || {};
      if (j.code === "SUCCESS" && j.data && j.data.url) {
        resp = j;
        log("[" + tag(acc.phone) + "] appTokenLogin 成功（" + at.label + "）");
        break;
      }
      log("[" + tag(acc.phone) + "] appTokenLogin 尝试 " + at.label + " 失败: " + (j.code || ("HTTP " + rr.status)) + " " + (j.msg || ""));
    } catch (e) {
      log("[" + tag(acc.phone) + "] appTokenLogin 尝试 " + at.label + " 异常: " + ((e && e.message) || e));
    }
  }
  if (!resp) throw new Error("appTokenLogin 失败：app_token 可能已过期，请在 App 签到页重新进入以抓取新凭证");

  var data = resp.data || {};
  if (data.jwt) saveJwtCache(acc.phone, data.jwt);
  var pageUrl = String(data.url || "");
  if (pageUrl.indexOf("https://wx.10086.cn") !== 0) throw new Error("活动页 URL 不在 wx.10086.cn 域内，已拒绝");

  var r3 = await httpGet(pageUrl, { "user-agent": ua, "accept-language": "zh-CN,zh-Hans;q=0.9" });
  if (r3.status < 200 || r3.status >= 400) throw new Error("活动页请求失败 HTTP " + r3.status);
  var sc = extractSessionToken(r3.headers);
  if (!sc) throw new Error("未取得活动会话令牌 QWHD_SESSION_TOKEN");
  log("[" + tag(acc.phone) + "] 活动会话建立成功（" + sc.name + "=" + sc.value.slice(0, 12) + "…）");
  return { cookie: sc, referer: pageUrl };
}

// ------------------------------------------------------------ 业务接口
async function queryMarkstatus(session, ua) {
  var r = await httpPost(BASE + "/qwhdhub/api/mark/mark31/markstatus", apiHeaders(session, ua), "{}");
  var j = parseJson(r.body) || {};
  if (j.code !== "SUCCESS") throw new Error("markstatus 失败: " + (j.code || ("HTTP " + r.status)) + " " + (j.msg || ""));
  return j.data || {};
}
async function doMark(session, ua, date) {
  var r = await httpPost(BASE + "/qwhdhub/api/mark/mark31/domark", apiHeaders(session, ua), JSON.stringify({ date: date }));
  return parseJson(r.body) || { code: "HTTP_" + r.status };
}

function parsePrize(markResult) {
  var prize = ((markResult && markResult.data) || {}).markPrize || null;
  if (!prize) return "";
  var name = prize.name || prize.prizeName || "";
  var parts = [name];
  if (prize.prizeValue != null && prize.prizeValue !== "") {
    var unit = prize.prizeCategory === "FLOW" ? "MB" : (prize.prizeCategory === "FEE" ? "元" : "");
    parts.push(prize.prizeValue + unit);
  }
  return parts.filter(Boolean).join(" ");
}

async function claimTaskAwards(session, ua, statusData, deadline) {
  var results = [];
  var names = {};
  [statusData.taskAwardChance, statusData.accumulateTaskInfo, statusData.myTaskInfo].forEach(function (pool) {
    (pool || []).forEach(function (t) {
      if (!t || !t.id) return;
      var nm = (t.prize && (t.prize.name || t.prize.prizeName)) || t.lotteryText || t.prizeAlertText || "";
      if (nm && !names[t.id]) names[t.id] = nm;
    });
  });
  var chances = statusData.taskAwardChance || [];
  var seen = {};
  for (var i = 0; i < chances.length; i++) {
    var task = chances[i];
    var tid = task && task.id;
    if (!tid || seen[tid]) continue;
    seen[tid] = true;
    var label = "任务" + tid;
    var bits = [];
    if (task.taskType === "accumulate" && task.num) bits.push("累计" + task.num + "签");
    if (names[tid]) bits.push(names[tid]);
    if (bits.length) label += "（" + bits.join("·") + "）";
    if (deadline && Date.now() > deadline - 1500) {
      results.push(label + " 留给后续定时任务领取（等待已到上限）");
      continue;
    }
    try {
      var r = await httpPost(BASE + "/qwhdhub/api/mark/mark31/taskAward/" + encodeURIComponent(tid), apiHeaders(session, ua), "{}");
      var resp = parseJson(r.body) || {};
      var d = resp.data || {};
      if (d && typeof d === "object" && d.prizeName) {
        var unit = { FLOW: "MB", FEE: "元" }[d.prizeCategory] || "";
        var amount = (unit && d.prizeValue != null && d.prizeValue !== "") ? (" " + d.prizeValue + unit) : "";
        results.push(label + " 领到: " + d.prizeName + amount);
      } else {
        results.push(label + ": " + (resp.msg || resp.status || resp.code || ("HTTP " + r.status)));
      }
      log("[" + tag(session.phone) + "] taskAward " + tid + " → " + String(r.body || "").slice(0, 200));
    } catch (e) {
      results.push(label + " 领取失败: " + ((e && e.message) || e));
    }
    if (deadline && Date.now() > deadline - 1500) continue;   // 时间不够就不再停顿，下一轮直接标记留给定时任务
    await sleep(1000 + Math.floor(Math.random() * 1000));
  }
  return results;
}

// ------------------------------------------------------------ 单账号执行
async function runCheckin(acc, deadline) {
  var ua = userAgent(acc);
  var lines = [];
  var today = todayStr();
  var session = null, statusData = null;
  for (var attempt = 1; attempt <= 2; attempt++) {
    try {
      session = await exchangeSession(acc);
      session.phone = acc.phone;
      statusData = await queryMarkstatus(session, ua);
      break;
    } catch (e) {
      if (attempt === 2) throw e;
      log("[" + tag(acc.phone) + "] 会话异常(" + ((e && e.message) || e) + ")，重建后重试");
    }
  }
  var userinfo = statusData.userinfo || {};
  var accDays = userinfo.accumulateTimes != null ? userinfo.accumulateTimes : "?";
  var signedToday = (statusData.markstatus || []).some(function (d) { return d && d.date === today && d.status === "1"; });
  log("[" + tag(acc.phone) + "] 累计 " + accDays + " 天，今日" + (signedToday ? "已签" : "未签"));
  var ok = true;
  var domarkChances = [];
  if (signedToday) {
    lines.push("今日已签到（累计 " + accDays + " 天），无需操作");
  } else {
    var result = await doMark(session, ua, today);
    var code = result.code, msg = result.msg || "", status = result.status || "";
    var dd = result.data || {};
    if (Array.isArray(dd.taskAwardChance)) domarkChances = dd.taskAwardChance;
    log("[" + tag(acc.phone) + "] domark → code=" + code + " status=" + status + " msg=" + msg);
    if (code === "SUCCESS" || msg.indexOf("已签") >= 0 || status === "HAVE_MARKED") {
      var prize = parsePrize(result);
      try {
        var nd = await queryMarkstatus(session, ua);
        statusData = nd;
        if (nd.userinfo && nd.userinfo.accumulateTimes != null) accDays = nd.userinfo.accumulateTimes;
      } catch (e) { log("[" + tag(acc.phone) + "] domark 后刷新状态失败: " + ((e && e.message) || e)); }
      if (status === "HAVE_MARKED") {
        lines.push("今日已签到过（服务端幂等），累计 " + accDays + " 天");
      } else {
        lines.push("签到成功！累计 " + accDays + " 天");
        if (prize) lines.push("获得奖品: " + prize);
        else if (status === "PRIZE_NO_CONFIG") lines.push("今日无单日奖品");
      }
    } else {
      lines.push("签到失败: " + (code || "?") + " / " + (status || "?") + " / " + msg);
      ok = false;
    }
  }
  // 领奖：以刷新后的 markstatus 为准，补上 domark 返回的 taskAwardChance
  try {
    if (statusData) {
      if (domarkChances.length) {
        statusData.taskAwardChance = statusData.taskAwardChance || [];
        var have = {};
        statusData.taskAwardChance.forEach(function (t) { if (t && t.id) have[t.id] = true; });
        domarkChances.forEach(function (t) { if (t && t.id && !have[t.id]) statusData.taskAwardChance.push(t); });
      }
      var chances = statusData.taskAwardChance || [];
      if (!chances.length) {
        log("[" + tag(acc.phone) + "] 当前无可领取的累计/连签奖励");
      } else {
        var claims = await claimTaskAwards(session, ua, statusData, deadline);
        claims.forEach(function (c) { lines.push("[领奖] " + c); });
      }
    }
  } catch (e) { lines.push("[领奖] 尝试失败: " + ((e && e.message) || e)); }
  return { ok: ok, lines: lines, accDays: accDays };
}

async function runKeepalive(acc) {
  var session = await exchangeSession(acc);
  var tok = session.cookie.value || "";
  return { ok: true, lines: ["会话保活成功（" + session.cookie.name + "=" + tok.slice(0, 12) + "…）"] };
}

// ------------------------------------------------------------ 凭证抓取 + 立即签到（http-request 上下文）
function withTimeout(promise, ms) {
  return new Promise(function (resolve) {
    var done = false;
    var timer = setTimeout(function () { if (!done) { done = true; resolve({ timeout: true }); } }, ms);
    promise.then(
      function (v) { if (!done) { done = true; clearTimeout(timer); resolve(v); } },
      function (e) { if (!done) { done = true; clearTimeout(timer); resolve({ error: e }); } }
    );
  });
}

async function runCapture(arg) {
  var released = false;
  function release() { if (!released) { released = true; try { $done({}); } catch (e) {} } }
  var tg = "";
  try {
    var cap = String(arg.capture == null ? "true" : arg.capture).toLowerCase();
    if (cap === "false" || cap === "0" || cap === "off" || cap === "no") { log("capture 已关闭，跳过"); return; }

    var obj = null;
    try {
      var body = (typeof $request !== "undefined" && $request) ? $request.body : null;
      if (body && typeof body === "object") obj = body;
      else if (body) obj = JSON.parse(String(body));
    } catch (e) { obj = null; }
    if (!obj || typeof obj !== "object" || !obj.token) {
      log("appTokenLogin 请求体为空或不是预期 JSON（无 token 字段），跳过");
      return;
    }

    var keep = {};
    ["token", "userCheckId", "provinceCode", "cityCode", "carrierOperator", "appVersionCode", "activityId", "channelId", "yx", "redCode"].forEach(function (k) {
      if (obj[k] != null) keep[k] = obj[k];
    });

    var prevRaw = storeGet(ACCOUNT_KEY) || "";
    if (prevRaw) {
      try {
        var prevObj = JSON.parse(prevRaw);
        if (prevObj && typeof prevObj === "object") {
          // 抓包的请求体里通常没有活动参数，沿用旧值
          if (!keep.activityId && prevObj.activityId) keep.activityId = prevObj.activityId;
          if (!keep.channelId && prevObj.channelId) keep.channelId = prevObj.channelId;
          if (!keep.yx && prevObj.yx) keep.yx = prevObj.yx;
          if (!keep.redCode && prevObj.redCode) keep.redCode = prevObj.redCode;
        }
      } catch (e) {}
    }

    var text = JSON.stringify(keep);
    if (text === prevRaw) { log("凭证未变化，跳过"); return; }

    storeSet(text, ACCOUNT_KEY);
    var acc = normalizeAccount(keep);
    tg = phoneTag(acc.phone);
    log("凭证已更新: " + tg + " token=" + String(acc.app_token).slice(0, 28) + "…");

    // App 票据约 2 小时固定过期，抓到新票据的这一刻是最可靠的签到时机：立刻签到一次（最多等 AUTO_CHECKIN_WAIT_MS）
    if (!acc.app_token) throw new Error("缺少 token");
    if (!/^1\d{10}$/.test(acc.phone)) throw new Error("缺少合法手机号（userCheckId 无法解析）");
    var res = await withTimeout(runCheckin(acc, Date.now() + AUTO_CHECKIN_WAIT_MS), AUTO_CHECKIN_WAIT_MS + 500);
    if (res && res.timeout) {
      log("自动签到未在 " + Math.round(AUTO_CHECKIN_WAIT_MS / 1000) + " 秒内完成，先放行 App 请求，交给后续定时任务");
      notify("中国移动 ⏳ 凭证已更新，自动签到超时", tg, "未在等待上限内签完，已放行 App 请求；稍后定时任务或下次打开签到页补签。");
      saveStatus("capture", false, "👤 " + tg + "\n自动签到超时，已放行 App 请求");
      return;
    }
    if (res && res.error) throw res.error;
    var lines = (res && res.lines) || [];
    log("自动签到" + (res && res.ok ? "完成: " : "失败: ") + tg + " " + lines.join(" | "));
    if (res && res.ok) {
      notify("中国移动 ✅ 已自动签到", tg, lines.join("\n"));
    } else {
      notify("中国移动 ⚠️ 自动签到失败", tg, lines.join("\n"));
    }
    saveStatus("capture", !!(res && res.ok), "👤 " + tg + "\n" + lines.join("\n"));
  } catch (e) {
    var em = String((e && e.message) || e);
    log("抓取后自动签到失败: " + em);
    var hint = /appTokenLogin|过期|expired/i.test(em) ? "\n稍后定时任务会再试；若持续失败请重新打开 App 签到页。" : "";
    notify("中国移动 ⚠️ 凭证已更新，自动签到失败", tg, "❌ " + em + hint);
    saveStatus("capture", false, "👤 " + tg + "\n❌ 自动签到失败: " + em + hint);
  } finally {
    release();
  }
}

// ------------------------------------------------------------ 状态与主流程
function saveStatus(mode, ok, detail) {
  try {
    var prev = {};
    try { prev = JSON.parse(storeGet(STATUS_KEY) || "{}") || {}; } catch (e) {}
    prev.last_run = new Date().toISOString();
    prev.last_ok = !!ok;
    prev.mode = mode;
    prev.detail = detail;
    storeSet(JSON.stringify(prev), STATUS_KEY);
  } catch (e) {}
}

async function main() {
  var arg = parseArgument();
  if (arg.policy && String(arg.policy).trim()) HTTP_POLICY = String(arg.policy).trim();
  if (arg.timeout && Number(arg.timeout) > 0) HTTP_TIMEOUT = Number(arg.timeout);
  // http-request 上下文（被 appTokenLogin 请求触发）：抓凭证并立即签到，$done({}) 放行请求在 runCapture 的 finally 里
  if (typeof $request !== "undefined" && $request && $request.url) { await runCapture(arg); return; }
  var mode = String(arg.mode || "checkin").toLowerCase();
  if (mode !== "keepalive") mode = "checkin";
  if (mode === "keepalive") {
    var ka = String(arg.keepalive == null ? "true" : arg.keepalive).toLowerCase();
    if (ka === "false" || ka === "0" || ka === "off" || ka === "no") { log("保活开关已关闭，跳过"); $done(); return; }
  }
  var accounts = readAccounts(arg);
  if (!accounts.length) {
    var tip = "未配置凭证：开启 MITM 后打开中国移动 App → 我的 → 签到有礼，等抓取脚本保存凭证（通知「✅ 中国移动凭证已更新」）。";
    log(tip);
    if (mode !== "keepalive") notify("中国移动 ❌ 未配置凭证", "", tip);
    saveStatus(mode, false, "未配置凭证");
    $done();
    return;
  }
  var allOk = true;
  var sections = [];
  for (var i = 0; i < accounts.length; i++) {
    var acc = accounts[i];
    var tg = phoneTag(acc.phone);
    if (!acc.app_token) { sections.push("👤 " + tg + "\n缺少 token/app_token"); allOk = false; continue; }
    if (!/^1\d{10}$/.test(acc.phone)) { sections.push("👤 " + tg + "\n缺少合法手机号（抓包 JSON 需含 userCheckId 或 phone）"); allOk = false; continue; }
    try {
      var res = mode === "keepalive" ? await runKeepalive(acc) : await runCheckin(acc);
      if (!res.ok) allOk = false;
      sections.push("👤 " + tg + "\n" + res.lines.join("\n"));
    } catch (e) {
      allOk = false;
      var em = String((e && e.message) || e);
      var hint = /appTokenLogin|过期|expired/i.test(em) ? "\n凭证可能已失效：请在 App 签到页重新进入以抓取新凭证" : "";
      sections.push("👤 " + tg + "\n❌ " + (mode === "keepalive" ? "保活失败" : "签到失败") + ": " + em + hint);
      log("[" + tg + "] 失败: " + em);
    }
  }
  var detail = sections.join(" | ");
  if (mode === "keepalive") {
    log((allOk ? "保活成功: " : "保活失败: ") + detail);
    // 凭证过期后每小时都会失败：同一轮过期只通知一次，成功一次后重新武装
    var alertKey = "cmcc_keepalive_alert";
    if (!allOk) {
      var lastAlert = Number(storeGet(alertKey) || 0) || 0;
      var nowMs = Date.now();
      if (!lastAlert || nowMs - lastAlert > 6 * 3600 * 1000) {
        notify("中国移动 ❌ 保活失败", "", sections.join("\n\n"));
        storeSet(String(nowMs), alertKey);
      } else {
        log("保活失败通知 6 小时内已发过，本次静默");
      }
    } else {
      storeSet("", alertKey);
    }
  } else {
    notify("中国移动 " + (allOk ? "✅ 签到完成" : "❌ 签到失败"), "", sections.join("\n\n"));
    log((allOk ? "签到完成: " : "签到失败: ") + detail);
  }
  saveStatus(mode, allOk, detail);
  $done();
}

main();
