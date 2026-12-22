// 中国移动 App 凭证抓取（Surge http-request 脚本）
// 触发：打开中国移动 App → 我的 → 签到有礼（或任何进权益汇 H5 的入口）时，H5 会用 App 票据请求
//   POST https://wx.10086.cn/qwhdsso/appTokenLogin?sid=...
// 本脚本把该请求体 JSON 精简后存入 $persistentStore["cmcc_account"]，供 cmcc.js 换取会话。
// 模块参数 capture 设为 false 可关闭；只在凭证变化时通知一次。

var ENV_NAME = "中国移动";
var STORE_KEY = "cmcc_account";

function log(msg) { try { console.log("[" + ENV_NAME + "抓取] " + msg); } catch (e) {} }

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

function main() {
  var arg = parseArgument();
  var cap = String(arg.capture == null ? "true" : arg.capture).toLowerCase();
  if (cap === "false" || cap === "0" || cap === "off" || cap === "no") { log("capture 已关闭，跳过"); $done({}); return; }

  var obj = null;
  try {
    var body = (typeof $request !== "undefined" && $request) ? $request.body : null;
    if (body && typeof body === "object") obj = body;
    else if (body) obj = JSON.parse(String(body));
  } catch (e) { obj = null; }
  if (!obj || typeof obj !== "object" || !obj.token) {
    log("appTokenLogin 请求体为空或不是预期 JSON（无 token 字段），跳过");
    $done({});
    return;
  }

  var keep = {};
  ["token", "userCheckId", "provinceCode", "cityCode", "carrierOperator", "appVersionCode", "activityId", "channelId", "yx", "redCode"].forEach(function (k) {
    if (obj[k] != null) keep[k] = obj[k];
  });

  var prevRaw = "";
  try { prevRaw = $persistentStore.read(STORE_KEY) || ""; } catch (e) {}
  // 保留旧值里的活动参数（抓包请求体里通常没有 activityId/channelId）
  if (prevRaw) {
    try {
      var prevObj = JSON.parse(prevRaw);
      if (prevObj && typeof prevObj === "object") {
        if (!keep.activityId && prevObj.activityId) keep.activityId = prevObj.activityId;
        if (!keep.channelId && prevObj.channelId) keep.channelId = prevObj.channelId;
        if (!keep.yx && prevObj.yx) keep.yx = prevObj.yx;
        if (!keep.redCode && prevObj.redCode) keep.redCode = prevObj.redCode;
      }
    } catch (e) {}
  }

  var text = JSON.stringify(keep);
  if (text === prevRaw) { log("凭证未变化，跳过"); $done({}); return; }

  $persistentStore.write(text, STORE_KEY);
  var phone = "";
  try { if (keep.userCheckId) phone = String(parseInt(String(keep.userCheckId), 16)); } catch (e) {}
  var tg = phone ? ("手机尾号 " + phone.slice(-4)) : "";
  log("凭证已更新 " + text);
  try { $notification.post("✅ 中国移动凭证已更新", tg, "签到脚本将使用新凭证，无需其他操作。"); } catch (e) {}
  $done({});
}

main();
