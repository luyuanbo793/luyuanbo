// ==UserScript==
// @name         Google 验证码降级助手（二维码 → 短信）
// @name:en      Google QR → SMS Downgrade Helper
// @namespace    https://github.com/havenicec/google-qr-sms-helper
// @version      1.0.0
// @description  在 Google 强制跨设备扫码验证页一键注入 [3,null,4]，把流程降级回 6 位短信验证码。移植自 google-qr-sms-helper（Chrome MV3 扩展）
// @author       port of havenicec/google-qr-sms-helper
// @match        https://accounts.google.com/*
// @match        https://console.cloud.google.com/*
// @run-at       document-start
// @noframes
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @connect      accounts.google.com
// @connect      g.co
// @connect      www.google.com
// @connect      cdn.jsdelivr.net
// @connect      unpkg.com
// @connect      *
// ==/UserScript==

/*
 * 用法（三步）：
 * 1) 打开 console.cloud.google.com，点右上角 Cloud Shell [>_]，再点弹出的 Verify
 * 2) 跳到 /challenge/iap/qrcode 二维码页后，点面板上的「⚡ 一键降级到短信选择框」
 * 3) 到选择页选 Text message（短信）→ 填手机号 → 收 6 位码
 *
 * 与扩展的差异：油猴无法改写主文档 HTTP 请求头（User-Agent / Sec-CH-UA），
* 只能改 navigator 与 GM_xmlhttpRequest 发出的请求头，这是 JS 层面的硬限制。
 * 若被 Google 重新拦回二维码页，见脚本末尾的「兜底方案」注释。
 */

(function () {
  'use strict';

  /* ============================================================
   * 0. 常量 / 全局状态
   * ============================================================ */

  const VERSION = '1.0.0';

  const IPAD_UA =
    'Mozilla/5.0 (iPad; CPU OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1';
  const IPHONE_UA =
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';

  const HAS_GM_XHR = typeof GM_xmlhttpRequest === 'function';
  const PAGE = typeof unsafeWindow !== 'undefined' && unsafeWindow ? unsafeWindow : window;

  const LOG_MAX = 60;
  const logs = [];

  const state = {
    busy: false,
    mode: null,        // console | qr | selection | verify | null
    mounted: false,
    goodUa: IPHONE_UA,
    uaSpoof: true,
  };

  /* ============================================================
* 1. 存储 / 日志 / 小工具
   * ============================================================ */

  function readBool(key, def) {
    try {
      const v = typeof GM_getValue === 'function' ? GM_getValue(key, def) : localStorage.getItem(key);
      if (typeof v === 'string') return v === 'true' || v === '1';
      return v === undefined || v === null ? def : Boolean(v);
    } catch (e) {
      return def;
    }
  }

  function writeBool(key, val) {
    try {
      if (typeof GM_setValue === 'function') GM_setValue(key, Boolean(val));
      else localStorage.setItem(key, String(Boolean(val)));
    } catch (e) { /* ignore */ }
  }

  function clip(str, len) {
    const s = String(str == null ? '' : str);
    return s.length > len ? s.slice(0, len) + '…' : s;
  }

  function writeLog(msg) {
    const t = new Date();
    const hh = String(t.getHours()).padStart(2, '0');
    const mm = String(t.getMinutes()).padStart(2, '0');
    const ss = String(t.getSeconds()).padStart(2, '0');
    logs.push('[' + hh + ':' + mm + ':' + ss + '] ' + msg);
if (logs.length > LOG_MAX) logs.shift();
    const el = document.getElementById('gqsh-log');
    if (el) el.textContent = logs.join('\n');
    // 同时输出到控制台，方便排查
    try { console.log('[GQSH] ' + msg); } catch (e) {}
  }

  function delay(ms) {
    return new Promise(function (r) { setTimeout(r, ms); });
  }

  function waitFor(fn, timeout, interval) {
    timeout = timeout || 15000;
    interval = interval || 500;
    return new Promise(function (resolve) {
      const start = Date.now();
      const tick = function () {
        let ok = false;
        try { ok = fn(); } catch (e) { ok = false; }
        if (ok) return resolve(true);
        if (Date.now() - start >= timeout) return resolve(false);
        setTimeout(tick, interval);
      };
      tick();
    });
  }

  function detectMode() {
    const host = location.hostname;
    const path = location.pathname;

    if (host === 'console.cloud.google.com') return 'console';
    if (path.indexOf('/challenge/iap/qrcode') !== -1) return 'qr';
if (path.indexOf('/uplevelingstep/selection') !== -1) return 'selection';
    if (path.indexOf('/uplevelingstep') !== -1) return 'verify';
    if (path.indexOf('/devicephoneverification') !== -1) return 'verify';
    if (path.indexOf('/challenge/iap') !== -1) return 'verify';
    return null;
  }

  /* ============================================================
   * 2. UA 伪装（替代扩展的 declarativeNetRequest）
   * ============================================================ */

  function defineGetter(obj, prop, value) {
    try {
      Object.defineProperty(obj, prop, {
        get: function () { return value; },
        configurable: true,
        enumerable: true,
      });
      return true;
    } catch (e) {
      return false;
    }
  }

  function applyNavigatorSpoof(targetNav) {
    if (!targetNav) return false;
    defineGetter(targetNav, 'userAgent', IPAD_UA);
    defineGetter(targetNav, 'appVersion', IPAD_UA.replace(/^Mozilla\//, ''));
    defineGetter(targetNav, 'platform', 'iPad');
defineGetter(targetNav, 'vendor', 'Apple Computer, Inc.');
    defineGetter(targetNav, 'maxTouchPoints', 5);
    defineGetter(targetNav, 'userAgentData', undefined);
    try {
      return targetNav.userAgent === IPAD_UA;
    } catch (e) {
      return false;
    }
  }

  // 沙箱里改不到页面 navigator 时，注入 <script> 到页面世界再改一次
  function injectPageSpoof() {
    if (!document.documentElement) return false;
    if (document.getElementById('gqsh-ua-spoof')) return true;
    const s = document.createElement('script');
    s.id = 'gqsh-ua-spoof';
    s.textContent =
      '(' + function () {
        const UA = 'Mozilla/5.0 (iPad; CPU OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1';
        const def = function (o, p, v) {
          try { Object.defineProperty(o, p, { get: function () { return v; }, configurable: true }); } catch (e) {}
        };
        def(navigator, 'userAgent', UA);
        def(navigator, 'appVersion', UA.replace(/^Mozilla\//, ''));
def(navigator, 'platform', 'iPad');
        def(navigator, 'vendor', 'Apple Computer, Inc.');
        def(navigator, 'maxTouchPoints', 5);
        def(navigator, 'userAgentData', undefined);
      }.toString() + ')();';
    try {
      document.documentElement.appendChild(s);
      s.remove();
      return true;
    } catch (e) {
      return false;
    }
  }

  function shouldSpoofOnThisPage() {
    if (location.hostname !== 'accounts.google.com') return false;
    const p = location.pathname;
    return (
      p.indexOf('/signin') !== -1 ||
      p.indexOf('/v3/signin') !== -1 ||
      p.indexOf('/devicephoneverification') !== -1 ||
      p.indexOf('/uplevelingstep') !== -1 ||
      p.indexOf('/challenge') !== -1
    );
  }

  function bootstrapUaSpoof() {
    state.uaSpoof = readBool('gqsh_ua_spoof', true);
    if (!state.uaSpoof) return;
    if (!shouldSpoofOnThisPage()) return;

    const nav = PAGE && PAGE.navigator ? PAGE.navigator : navigator;
    let ok = applyNavigatorSpoof(nav);
if (!ok) {
      // document-start 时页面 DOM 可能还不存在，短轮询几次
      let tries = 0;
      const timer = setInterval(function () {
        tries += 1;
        const ok2 = injectPageSpoof();
        if (ok2 || tries >= 8) clearInterval(timer);
      }, 30);
    }
  }

  /* ============================================================
   * 3. 网络请求层
   * ============================================================ */

  function httpRequest(opts) {
    const url = opts.url;
    const method = opts.method || 'GET';
    const headers = Object.assign(
      { Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' },
      opts.headers || {}
    );
    const ua = opts.ua === undefined ? null : opts.ua; // 传 null 表示不伪装 UA
    if (ua) headers['User-Agent'] = ua;

    if (HAS_GM_XHR) {
      return new Promise(function (resolve, reject) {
        let finished = false;
        try {
          GM_xmlhttpRequest({
            url: url,
            method: method,
            data: opts.body || null,
headers: headers,
            timeout: opts.timeout || 30000,
            anonymous: false, // 带上目标域名的 Cookie
            onload: function (r) {
              finished = true;
              resolve({
                status: r.status,
                text: r.responseText || '',
                url: r.finalUrl || url,
                ok: r.status >= 200 && r.status < 400,
              });
            },
            onerror: function () {
              if (finished) return;
              finished = true;
              reject(new Error('网络请求失败：' + clip(url, 80)));
            },
            ontimeout: function () {
              if (finished) return;
              finished = true;
              reject(new Error('请求超时：' + clip(url, 80)));
            },
          });
        } catch (e) {
          reject(e);
        }
      });
    }

    // 没有 GM_xmlhttpRequest 时的降级：页面 fetch（跨域会被 CORS 拦）
    return fetch(url, {
      method: method,
      headers: headers,
      body: opts.body || null,
credentials: 'include',
    }).then(function (r) {
      return r.text().then(function (t) {
        return { status: r.status, text: t, url: r.url, ok: r.ok };
      });
    });
  }

  function gmFetchBlob(url) {
    if (!HAS_GM_XHR) return Promise.resolve(null);
    return new Promise(function (resolve) {
      try {
        GM_xmlhttpRequest({
          url: url,
          method: 'GET',
          responseType: 'blob',
          timeout: 20000,
          onload: function (r) { resolve(r.response || null); },
          onerror: function () { resolve(null); },
          ontimeout: function () { resolve(null); },
        });
      } catch (e) {
        resolve(null);
      }
    });
  }

  /* ============================================================
   * 4. 二维码内容提取
   * ============================================================ */

  function unescapeGoogleText(s) {
    return String(s)
      .replace(/\\u003d/g, '=')
      .replace(/\\u0026/g, '&')
      .replace(/\\u002F/gi, '/')
.replace(/\\\//g, '/')
      .replace(/&quot;[\s\S]*$/, '');
  }

  function scanTextForPayload(text) {
    if (!text) return '';
    let m = text.match(/https:\/\/g\.co\/verify\/[A-Za-z0-9_\-]+/);
    if (m) return m[0];

    m = text.match(/accounts\.google\.com\/devicephoneverification\/begin\?[^"'\s<>\\]+/);
    if (m) return 'https://' + unescapeGoogleText(m[0]);

    m = text.match(/accounts\.google\.com\/devicephoneverification\/[A-Za-z0-9_\-/?=&%.]+/);
    if (m) return 'https://' + unescapeGoogleText(m[0]);

    return '';
  }

  function looksLikeQrPayload(s) {
    if (!s) return false;
    return /^https?:\/\//i.test(s) &&
      (s.indexOf('g.co/verify') !== -1 ||
        s.indexOf('devicephoneverification') !== -1 ||
        s.indexOf('accounts.google.com') !== -1);
  }

  function collectQrCandidates() {
    const list = [];
    const nodes = document.querySelectorAll('img, canvas');
    for (let i = 0; i < nodes.length; i++) {
      const el = nodes[i];
      const w = el.naturalWidth || el.width || el.clientWidth || 0;
const h = el.naturalHeight || el.height || el.clientHeight || 0;
      if (w >= 80 && h >= 80) list.push(el);
    }
    return list;
  }

  function drawElementToCanvas(el) {
    const w = el.naturalWidth || el.width || el.clientWidth;
    const h = el.naturalHeight || el.height || el.clientHeight;
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(el, 0, 0, w, h);
    return canvas;
  }

  async function decodeByBarcodeDetector(el) {
    const BD = PAGE.BarcodeDetector || window.BarcodeDetector;
    if (!BD) return '';
    const canvas = drawElementToCanvas(el);
    const detector = new BD({ formats: ['qr_code'] });
    const codes = await detector.detect(canvas);
    if (codes && codes.length && codes[0].rawValue) return codes[0].rawValue;
    return '';
  }

  let jsQrLoading = null;
  function loadJsQr() {
if (PAGE.jsQR) return Promise.resolve(PAGE.jsQR);
    if (jsQrLoading) return jsQrLoading;
    const urls = [
      'https://cdn.jsdelivr.net/npm/jsqr@1.4.0/dist/jsQR.js',
      'https://unpkg.com/jsqr@1.4.0/dist/jsQR.js',
    ];
    jsQrLoading = new Promise(function (resolve) {
      let idx = 0;
      const next = function () {
        if (idx >= urls.length) return resolve(null);
        const url = urls[idx++];
        const s = document.createElement('script');
        s.src = url;
        s.onload = function () {
          const lib = PAGE.jsQR || window.jsQR || null;
          if (lib) resolve(lib);
          else { s.remove(); next(); }
        };
        s.onerror = function () { s.remove(); next(); };
        (document.head || document.documentElement).appendChild(s);
      };
      next();
    });
    return jsQrLoading;
  }

  async function getImageData(el) {
    // 先直接画，跨域污染时改用 GM 拉 blob 再画
    let canvas;
    try {
      canvas = drawElementToCanvas(el);
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
return { canvas: canvas, data: ctx.getImageData(0, 0, canvas.width, canvas.height) };
    } catch (e) {
      const src = el.currentSrc || el.src;
      if (!src) return null;
      const blob = await gmFetchBlob(src);
      if (!blob) return null;
      const cib = PAGE.createImageBitmap || createImageBitmap;
      const bmp = await cib(blob);
      canvas = document.createElement('canvas');
      canvas.width = bmp.width;
      canvas.height = bmp.height;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(bmp, 0, 0);
      return { canvas: canvas, data: ctx.getImageData(0, 0, canvas.width, canvas.height) };
    }
  }

  async function decodeByJsQr(el, lib) {
    const got = await getImageData(el);
    if (!got) return '';
    const result = lib(got.data.data, got.data.width, got.data.height, {
      inversionAttempts: 'attemptBoth',
    });
    if (result && result.data) return result.data;
return '';
  }

  async function extractQrPayload() {
    // 1) 页面 HTML / 文本里直接找（最快，多数情况下二维码内容就在 DOM 里）
    const hit = scanTextForPayload(document.documentElement ? document.documentElement.innerHTML : '');
    if (looksLikeQrPayload(hit)) {
      writeLog('二维码来源：页面源码');
      return hit;
    }

    const candidates = collectQrCandidates();
    if (!candidates.length) {
      throw new Error('页面上没找到二维码图片，请等图片加载完再点，或用「手动粘贴」');
    }

    // 2) 浏览器原生 BarcodeDetector（Chrome 桌面部分版本可用）
    for (let i = 0; i < candidates.length; i++) {
      try {
        const v = await decodeByBarcodeDetector(candidates[i]);
        if (looksLikeQrPayload(v)) {
          writeLog('二维码来源：BarcodeDetector');
          return v;
        }
      } catch (e) { /* 继续 */ }
    }

    // 3) jsQR 兜底（首次会从 CDN 拉 ~100KB）
    const lib = await loadJsQr();
    if (lib) {
      for (let i = 0; i < candidates.length; i++) {
        try {
          const v = await decodeByJsQr(candidates[i], lib);
          if (looksLikeQrPayload(v)) {
writeLog('二维码来源：jsQR');
            return v;
          }
        } catch (e) { /* 继续 */ }
      }
    }

    throw new Error('二维码识别失败，请点开「手动粘贴」把二维码里的链接贴进来');
  }

  /* ============================================================
   * 5. 降级流程（对齐 background.js）
   * ============================================================ */

  function extractUuid(text) {
    const m = String(text || '').match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    return m ? m[0] : '';
  }

  function extractFlowParams(html) {
    const out = { at: '', dsh: '', tl: '' };
    const atM = String(html || '').match(/"SNlM0e":"([^"]+)"/);
    if (atM) out.at = atM[1];
    const dshM = String(html || '').match(/"Qzxixc":"([^"]+)"/);
    if (dshM) out.dsh = dshM[1];

    const ds0 = String(html || '').match(/key:\s*['"]ds:0['"][^}]*data:\["([^"]+)"\]/);
    if (ds0) {
      out.tl = ds0[1];
    } else {
      const tlM = String(html || '').match(/ADG-[A-Za-z0-9_\-]+/);
      if (tlM) out.tl = tlM[0];
}
    return out;
  }

  async function resolveBeginUrl(raw) {
    let url = String(raw || '').trim();
    if (!url) throw new Error('二维码内容为空');
    if (url.indexOf('//') === 0) url = 'https:' + url;
    if (!/^https?:\/\//i.test(url)) {
      // 有些人贴的是纯 begin 路径
      if (url.indexOf('devicephoneverification') !== -1) url = 'https://accounts.google.com/' + url.replace(/^\/+/, '');
      else throw new Error('二维码内容不是有效链接：' + clip(url, 60));
    }

    if (/g\.co\/verify\//i.test(url)) {
      writeLog('解析短链：' + clip(url, 80));
      const r = await httpRequest({ url: url, ua: IPHONE_UA });
      const m = (r.text || '').match(/devicephoneverification\/begin\?[^"'\s<>]+/);
      if (m) return 'https://accounts.google.com/' + unescapeGoogleText(m[0]);
      if (r.url && r.url.indexOf('/devicephoneverification/') !== -1) return r.url;
      throw new Error('短链解析失败（可能已过期），请改用「手动粘贴」填完整 begin 链接');
    }

    return url;
  }

  // 依次尝试 iPhone / iPad / 不伪装 UA，直到能拿到 at+dsh+tl
  async function openFlow(beginUrl) {
const attempts = [
      { ua: IPHONE_UA, kind: 'iPhone' },
      { ua: IPAD_UA, kind: 'iPad' },
      { ua: null, kind: '原样' },
    ];

    if (!readBool('gqsh_req_ua', true)) {
      attempts.length = 0;
      attempts.push({ ua: null, kind: '原样' });
    }

    let last = null;
    for (let i = 0; i < attempts.length; i++) {
      try {
        const r = await httpRequest({ url: beginUrl, ua: attempts[i].ua });
        last = r;
        const ctx = extractFlowParams(r.text);
        if (ctx.at && ctx.dsh && ctx.tl) {
          ctx.ua = attempts[i].ua;
          state.goodUa = attempts[i].ua;
          writeLog('会话 UA 模式：' + attempts[i].kind + '（HTTP ' + r.status + '）');
          return { ctx: ctx, ua: attempts[i].ua, html: r.text, status: r.status };
        }
        writeLog('UA 模式 ' + attempts[i].kind + ' 未取到完整参数（HTTP ' + r.status + '）');
      } catch (e) {
        writeLog('UA 模式 ' + attempts[i].kind + ' 请求异常：' + clip(e.message || e, 60));
      }
    }

    const ctx = extractFlowParams(last ? last.text : '');
throw new Error(
      '未能从验证页取到 SNlM0e / Qzxixc / TL 参数' +
        (last ? '（最后 HTTP ' + last.status + '）' : '') +
        '，请在 Cloud Console 里重新点一次 Verify 再试'
    );
  }

  function extractRpcPayload(text) {
    const m = String(text || '').match(/\["wrb\.fr","[^"]+","((?:[^"\\]|\\.)*)"/);
    if (!m) return '';
    try {
      return JSON.parse('"' + m[1] + '"');
    } catch (e) {
      return m[1];
    }
  }

  async function callRpc(ctx, rpcid, payload, sourcePath) {
    const url =
      'https://accounts.google.com/devicephoneverification/_/DevicePhoneVerificationUi/data/batchexecute' +
      '?rpcids=' + encodeURIComponent(rpcid) +
      '&source-path=' + sourcePath +
      '&hl=en&tl=' + encodeURIComponent(ctx.tl) +
      '&rt=c';

    const body = new URLSearchParams();
    body.set('f.req', JSON.stringify([[[rpcid, JSON.stringify(payload), null, 'generic']]]));
    body.set('at', ctx.at);

    const r = await httpRequest({
      url: url,
      method: 'POST',
      body: body.toString(),
headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
      ua: ctx.ua,
    });
    return r.text || '';
  }

  function buildSelectionUrl() {
    const params = new URLSearchParams(location.search);
    let cont = params.get('continue') || '';

    if (cont && cont.indexOf('https://accounts.google.com/uplevelingstep/') === 0) {
      cont = cont.replace(/&idv_xdevice=[^&]*/g, '');
      cont = cont.replace(/([?&])authuser(&|$)/, '$1authuser=0$2');
      return cont + (cont.indexOf('?') !== -1 ? '&' : '?') + 'idv_xdevice=1';
    }

    let url = location.href.replace('/challenge/iap/qrcode', '/challenge/iap');
    url = url.replace(/&idv_xdevice=[^&]*/g, '');
    return url + (url.indexOf('?') !== -1 ? '&' : '?') + 'idv_xdevice=1';
  }

  async function runDowngrade(manualRaw) {
    if (state.busy) return;
    state.busy = true;
    updateButtons();

    try {
      let raw = String(manualRaw || '').trim();
      if (!raw) {
        setStatus('正在识别页面二维码…');
raw = await extractQrPayload();
      }
      writeLog('二维码内容：' + clip(raw, 90));

      setStatus('正在解析验证入口…');
      const beginUrl = await resolveBeginUrl(raw);
      writeLog('begin：' + clip(beginUrl, 120));

      setStatus('正在读取验证会话参数…');
      const flow = await openFlow(beginUrl);
      writeLog(
        '参数 at=' + (flow.ctx.at ? '✓' : '✗') +
        ' dsh=' + (flow.ctx.dsh ? '✓' : '✗') +
        ' tl=' + (flow.ctx.tl ? '✓' : '✗')
      );

      setStatus('正在注入 [3,null,4]（MypxBd）…');
      const r1 = await callRpc(
        flow.ctx,
        'MypxBd',
        [flow.ctx.tl, flow.ctx.dsh, false, null, null, false, null, null, 'browser'],
        '%2Fdevicephoneverification%2Finitiate'
      );
      writeLog('MypxBd ← ' + clip(extractRpcPayload(r1) || r1, 80));

      setStatus('正在申请 consent 会话…');
      const consentUrl =
        'https://accounts.google.com/devicephoneverification/consent?flow=browser&plt&dsh=' +
        encodeURIComponent(flow.ctx.dsh) +
        '&hl=en&tl=' + encodeURIComponent(flow.ctx.tl);
const consent = await httpRequest({ url: consentUrl, ua: flow.ua });
      const rid = extractUuid(consent.text);
      if (!rid) throw new Error('consent 页面未返回 UUID（账号状态或地区限制）');
      writeLog('consent rid：' + rid);

      setStatus('正在写入短信回退状态（YDtwf）…');
      const r2 = await callRpc(
        flow.ctx,
        'YDtwf',
        [null, rid, flow.ctx.dsh, 7, null, flow.ctx.tl, false],
        '%2Fdevicephoneverification%2Fmodacintro'
      );
      const payload = extractRpcPayload(r2) || r2;
      writeLog('YDtwf ← ' + clip(payload, 120));

      if (payload.replace(/\s/g, '').indexOf('[3,null,4]') === -1) {
        throw new Error('服务端未返回 [3,null,4]：' + clip(payload, 60));
      }

      setStatus('✅ [3,null,4] 注入成功，正在跳转短信选择页…');
      const target = buildSelectionUrl();
      writeLog('跳转：' + clip(target, 140));

      setTimeout(function () { location.replace(target); }, 600);
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      setStatus('❌ ' + msg);
writeLog('错误：' + msg);
      state.busy = false;
      updateButtons();
    }
  }

  /* ============================================================
   * 6. 页面内操作（Cloud Shell / Verify / 选择短信）
   * ============================================================ */

  function findCloudShellButton() {
    const selectors = [
      'button[aria-label*="Cloud Shell" i]',
      'button[aria-label*="激活 Cloud Shell"]',
      'button[aria-label*="Activate Cloud Shell"]',
      'button[mattooltip*="Cloud Shell" i]',
      '[mattooltip*="Cloud Shell" i]',
      '[id*="cloudshell" i]',
      '[class*="devshell"]',
      'button[aria-label*="Terminal" i]',
    ];
    for (let i = 0; i < selectors.length; i++) {
      try {
        const el = document.querySelector(selectors[i]);
        if (el) return el;
      } catch (e) { /* 无效选择器，跳过 */ }
    }
    const all = Array.from(document.querySelectorAll('button, [role="button"]'));
    return all.find(function (b) {
      const txt = (b.getAttribute('aria-label') || '') + ' ' + (b.textContent || '');
return /cloud\s*shell|cloudshell/i.test(txt);
    }) || null;
  }

  function clickVerifyInDoc(doc) {
    if (!doc) return false;
    const nodes = doc.querySelectorAll('button, a, [role="button"]');
    for (let i = 0; i < nodes.length; i++) {
      const t = (nodes[i].textContent || '').trim();
      if (/^(verify|验证)$/i.test(t)) {
        nodes[i].click();
        return true;
      }
    }
    return false;
  }

  function clickVerifyButton() {
    if (clickVerifyInDoc(document)) return true;
    const frames = document.querySelectorAll('iframe');
    for (let i = 0; i < frames.length; i++) {
      try {
        const d = frames[i].contentDocument;
        if (d && clickVerifyInDoc(d)) return true;
      } catch (e) { /* 跨域 iframe 拿不到，属正常 */ }
    }
    return false;
  }

  async function openCloudShellVerify() {
    if (state.busy) return;
    state.busy = true;
    updateButtons();

    try {
      setStatus('正在查找 Cloud Shell 入口…');
      const btn = findCloudShellButton();
if (!btn) {
        setStatus('⚠️ 没找到 Cloud Shell 按钮，请手动点右上角 [>_] 图标');
        state.busy = false;
        updateButtons();
        return;
      }
      btn.click();
      writeLog('已点击 Cloud Shell 入口');
      setStatus('已唤起 Cloud Shell，等待 Verify 按钮出现…');

      const ok = await waitFor(clickVerifyButton, 20000, 600);
      if (ok) {
        setStatus('✅ 已点击 Verify，等待页面跳到二维码验证…');
        writeLog('已点击 Verify');
      } else {
        setStatus('⚠️ 20 秒内没点到 Verify，请手动点 Cloud Shell 面板里的蓝色 Verify 按钮');
        writeLog('未找到 Verify 按钮');
      }
    } catch (e) {
      setStatus('❌ ' + (e && e.message ? e.message : String(e)));
    } finally {
      state.busy = false;
      updateButtons();
    }
  }

  function collectItemText(node) {
    const label = node.closest ? node.closest('label') : null;
    if (label && label.textContent) return label.textContent.trim();
    const aria = node.getAttribute ? node.getAttribute('aria-label') : '';
    if (aria) return aria.trim();
    let p = node.parentElement;
for (let i = 0; i < 2 && p; i++) {
      if (p.textContent && p.textContent.trim().length < 60) return p.textContent.trim();
      p = p.parentElement;
    }
    return (node.textContent || '').trim();
  }

  function pickSmsAndNext() {
    const radios = Array.from(document.querySelectorAll('input[type="radio"], [role="radio"]'));
    let picked = null;
    for (let i = 0; i < radios.length; i++) {
      const t = collectItemText(radios[i]);
      if (/text\s*message|短信|sms/i.test(t)) {
        radios[i].click();
        picked = t;
        break;
      }
    }

    if (!picked) {
      const items = Array.from(document.querySelectorAll('label, li, [role="listitem"]'));
      for (let i = 0; i < items.length; i++) {
        const t = (items[i].textContent || '').trim();
        if (/^(text message|短信)$/i.test(t)) {
          items[i].click();
          picked = t;
          break;
        }
      }
    }

    if (!picked) {
      setStatus('⚠️ 没自动找到「短信 / Text message」选项，请手动勾选');
      return false;
}

    writeLog('已选中：' + picked);
    setStatus('已选中「短信」，正在点下一步…');

    setTimeout(function () {
      const btns = Array.from(document.querySelectorAll('button, [role="button"]'));
      const next = btns.find(function (b) {
        return /^(next|下一步|继续|continue)$/i.test((b.textContent || '').trim()) && !b.disabled;
      });
      if (next) {
        next.click();
        setStatus('已点下一步，接下来填手机号收验证码');
      } else {
        setStatus('⚠️ 没找到「下一步」按钮，请手动点');
      }
    }, 400);

    return true;
  }

  /* ============================================================
   * 7. UI 面板
   * ============================================================ */

  function setStatus(text) {
    const el = document.getElementById('gqsh-status');
    if (el) el.textContent = text;
  }

  function updateButtons() {
    const btn = document.getElementById('gqsh-main-btn');
    if (!btn) return;
    if (state.mode === 'qr' || state.mode === 'console') {
      btn.disabled = state.busy;
      if (state.busy) {
btn.textContent = '处理中…';
        btn.style.opacity = '0.7';
      } else {
        btn.style.opacity = '1';
        btn.textContent =
          state.mode === 'qr' ? '⚡ 一键降级到短信选择框' : '① 唤起 Cloud Shell → Verify';
      }
    }
  }

  function makeButton(id, label, handler) {
    const b = document.createElement('button');
    b.id = id;
    b.textContent = label;
    b.style.cssText =
      'background:#fff;color:#1a73e8;border:none;padding:9px 12px;border-radius:8px;' +
      'font-weight:600;cursor:pointer;font-size:13px;width:100%;text-align:center;';
    b.addEventListener('click', handler);
    return b;
  }

  function mountPanel() {
    if (state.mounted || document.getElementById('gqsh-panel')) return;
    const mode = state.mode;
    if (!mode) return;

    const wrap = document.createElement('div');
    wrap.id = 'gqsh-panel';
    wrap.style.cssText =
      'position:fixed;right:16px;bottom:16px;z-index:2147483000;width:300px;' +
      'background:#1a73e8;color:#fff;border-radius:12px;box-shadow:0 8px 28px rgba(0,0,0,.32);' +
'padding:12px 14px;display:flex;flex-direction:column;gap:9px;' +
      'font:13px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif;';

    // 标题栏
    const head = document.createElement('div');
    head.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:8px;';
    const title = document.createElement('div');
    title.style.cssText = 'font-weight:600;font-size:14px;';
    title.textContent = '⚡ Google 验证降级助手';
    const collapse = document.createElement('button');
    collapse.style.cssText =
      'background:transparent;border:none;color:#e8f0fe;cursor:pointer;font-size:15px;line-height:1;padding:0 2px;';
    collapse.textContent = '▾';
    collapse.title = '收起 / 展开';
    head.appendChild(title);
    head.appendChild(collapse);
    wrap.appendChild(head);

    const body = document.createElement('div');
    body.id = 'gqsh-body';
    body.style.cssText = 'display:flex;flex-direction:column;gap:9px;';
wrap.appendChild(body);

    // 状态
    const status = document.createElement('div');
    status.id = 'gqsh-status';
    status.style.cssText = 'font-size:12px;color:#e8f0fe;line-height:1.5;word-break:break-word;';
    body.appendChild(status);

    // 操作区
    const actions = document.createElement('div');
    actions.style.cssText = 'display:flex;flex-direction:column;gap:7px;';
    body.appendChild(actions);

    if (mode === 'console') {
      status.textContent = '第一步：点右上角 [>_] 唤起 Cloud Shell，再点 Verify';
      actions.appendChild(makeButton('gqsh-main-btn', '① 唤起 Cloud Shell → Verify', openCloudShellVerify));
    } else if (mode === 'qr') {
      status.textContent = '已检测到二维码验证页，点下面按钮注入 [3,null,4] 并跳到选择页';
      actions.appendChild(makeButton('gqsh-main-btn', '⚡ 一键降级到短信选择框', function () { runDowngrade(''); }));

      // 手动粘贴兜底
      const details = document.createElement('details');
      details.style.cssText = 'font-size:12px;color:#e8f0fe;';
      const summary = document.createElement('summary');
summary.style.cssText = 'cursor:pointer;outline:none;';
      summary.textContent = '手动粘贴二维码链接（识别失败时用）';
      details.appendChild(summary);

      const row = document.createElement('div');
      row.style.cssText = 'display:flex;gap:6px;margin-top:6px;';
      const input = document.createElement('input');
      input.id = 'gqsh-manual-input';
      input.type = 'text';
      input.placeholder = 'https://g.co/verify/… 或 devicephoneverification/begin?…';
      input.style.cssText =
        'flex:1;min-width:0;padding:6px 8px;border:none;border-radius:6px;font-size:12px;color:#202124;outline:none;';
      const go = document.createElement('button');
      go.textContent = '执行';
      go.style.cssText =
        'background:#fbbc04;color:#202124;border:none;border-radius:6px;padding:6px 10px;font-size:12px;' +
        'font-weight:600;cursor:pointer;flex:0 0 auto;';
      go.addEventListener('click', function () {
        const v = input.value.trim();
        if (!v) { setStatus('⚠️ 先粘贴二维码里的链接'); return; }
runDowngrade(v);
      });
      input.addEventListener('keydown', function (ev) {
        if (ev.key === 'Enter') go.click();
      });
      row.appendChild(input);
      row.appendChild(go);
      details.appendChild(row);
      actions.appendChild(details);
    } else if (mode === 'selection') {
      status.textContent = '第二步：选择「Text message（短信）」→ 填手机号 → 收 6 位码';
      actions.appendChild(makeButton('gqsh-sms-btn', '帮我选中「短信」并点下一步', function () {
        pickSmsAndNext();
      }));
    } else if (mode === 'verify') {
      status.textContent = '已进入验证页，直接输入手机收到的 6 位短信验证码即可';
    }

    // 设置
    const setting = document.createElement('label');
    setting.style.cssText = 'display:flex;align-items:center;gap:6px;font-size:11px;color:#d2e3fc;cursor:pointer;';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.id = 'gqsh-ua-toggle';
    cb.checked = readBool('gqsh_ua_spoof', true);
    cb.style.cssText = 'margin:0;cursor:pointer;';
    cb.addEventListener('change', function () {
writeBool('gqsh_ua_spoof', cb.checked);
      writeLog('UA 伪装已' + (cb.checked ? '开启' : '关闭') + '（刷新页面后生效）');
    });
    const settingText = document.createElement('span');
    settingText.textContent = '导航器伪装 iPad Mini（刷新后生效）';
    setting.appendChild(cb);
    setting.appendChild(settingText);
    body.appendChild(setting);

    // 日志
    const logHead = document.createElement('div');
    logHead.style.cssText = 'display:flex;justify-content:space-between;align-items:center;font-size:11px;color:#d2e3fc;';
    const logTitle = document.createElement('span');
    logTitle.textContent = '最近日志';
    const copyBtn = document.createElement('a');
    copyBtn.href = 'javascript:void(0)';
    copyBtn.textContent = '复制';
    copyBtn.style.cssText = 'color:#d2e3fc;text-decoration:underline;cursor:pointer;';
    copyBtn.addEventListener('click', function () {
      const txt = logs.join('\n');
      if (!txt) return;
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
navigator.clipboard.writeText(txt);
        } else {
          const ta = document.createElement('textarea');
          ta.value = txt;
          document.body.appendChild(ta);
          ta.select();
          document.execCommand('copy');
          ta.remove();
        }
        copyBtn.textContent = '已复制';
        setTimeout(function () { copyBtn.textContent = '复制'; }, 1500);
      } catch (e) { /* ignore */ }
    });
    logHead.appendChild(logTitle);
    logHead.appendChild(copyBtn);
    body.appendChild(logHead);

    const logBox = document.createElement('pre');
    logBox.id = 'gqsh-log';
    logBox.style.cssText =
      'margin:0;max-height:120px;overflow:auto;background:rgba(0,0,0,.18);color:#fff;' +
      'padding:7px;border-radius:6px;font:11px/1.5 ui-monospace,Menlo,Consolas,monospace;' +
      'white-space:pre-wrap;word-break:break-all;';
    logBox.textContent = logs.join('\n') || '等待操作…';
    body.appendChild(logBox);

    // 底部
    const foot = document.createElement('div');
foot.style.cssText = 'font-size:10px;color:#c6dafc;text-align:right;';
    foot.textContent = 'v' + VERSION + ' · 仅作用于 accounts.google.com';
    body.appendChild(foot);

    collapse.addEventListener('click', function () {
      const hidden = body.style.display === 'none';
      body.style.display = hidden ? 'flex' : 'none';
      collapse.textContent = hidden ? '▾' : '▸';
      writeBool('gqsh_collapsed', !hidden);
    });

    if (readBool('gqsh_collapsed', false)) {
      body.style.display = 'none';
      collapse.textContent = '▸';
    }

    (document.body || document.documentElement).appendChild(wrap);
    state.mounted = true;
    writeLog('面板已挂载（模式：' + mode + '）');
  }

  function whenBody(fn) {
    if (document.body) {
      fn();
      return;
    }
    document.addEventListener('DOMContentLoaded', fn, { once: true });
  }

  /* ============================================================
   * 8. 启动
   * ============================================================ */

  function init() {
    bootstrapUaSpoof();

    state.mode = detectMode();
    if (state.mode) {
      whenBody(function () {
        try {
          mountPanel();
        } catch (e) {
          console.error('[GQSH] panel error', e);
        }
      });
    }

    // 调试入口：控制台可执行 __GQSH.run('https://g.co/verify/xxx')
    try {
      PAGE.__GQSH = {
        version: VERSION,
        mode: state.mode,
        run: runDowngrade,
        extract: extractQrPayload,
      };
    } catch (e) { /* ignore */ }
  }

  init();
})();