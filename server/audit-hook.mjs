import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';

const SENSITIVE_KEY_RE = /(password|passwd|secret|token|cookie|authorization|apikey|api_key|privatekey|private_key)/i;
const HIGH_RISK_TEXT_RE = /(提交|审核|保存|发布|删除|放弃|确认|submit|publish|delete|save)/i;
const MAX_STR_LEN = 2000;

function parseFlag(argv, flagName) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === flagName && i + 1 < argv.length) return argv[i + 1];
    if (arg.startsWith(`${flagName}=`)) return arg.slice(flagName.length + 1);
  }
  return '';
}

export function redactAuditValue(value, depth = 0) {
  if (depth > 6) return '[truncated]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return value.length > MAX_STR_LEN ? `${value.slice(0, MAX_STR_LEN)}...[truncated ${value.length} chars]` : value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => redactAuditValue(item, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SENSITIVE_KEY_RE.test(k) ? '***REDACTED***' : redactAuditValue(v, depth + 1);
    }
    return out;
  }
  return String(value);
}

export function summarizeMcpResult(result) {
  if (!result || typeof result !== 'object') return String(result ?? '');
  const parts = [];
  const content = Array.isArray(result.content) ? result.content : [];
  for (const item of content) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'image') {
      const len = typeof item.data === 'string' ? item.data.length : 0;
      parts.push(`[image/${item.mimeType || 'unknown'} ${len} chars]`);
    } else if (item.type === 'text' && typeof item.text === 'string') {
      const text = item.text.replace(/\s+/g, ' ').trim();
      parts.push(text.length > 300 ? `${text.slice(0, 300)}...` : text);
    }
  }
  return parts.join(' | ');
}

export function detectRiskFlags(toolName, args) {
  const flags = [];
  if (toolName === 'browser_eval') flags.push('eval');
  if (toolName === 'browser_batch') flags.push('batch');
  if (toolName === 'browser_upload_file') flags.push('file_upload');
  if (HIGH_RISK_TEXT_RE.test(JSON.stringify(args || {}))) flags.push('high_risk_keyword');
  return flags;
}

function summarizeBatchSteps(steps) {
  if (!Array.isArray(steps) || steps.length === 0) return "页面操作";
  const parts = steps.map((s) => {
    if (!s || typeof s !== "object") return "操作";
    const act = s.action;
    if (act === "press_key") {
      const k = String(s.key || "").trim();
      const mods = Array.isArray(s.modifiers) ? s.modifiers : [];
      if (/^(meta|control)\+a$/i.test(k) || (k.toLowerCase() === "a" && (mods.includes("Meta") || mods.includes("Control")))) {
        return "全选";
      }
      return k ? `按键 ${k}` : "按键";
    }
    if (act === "type") {
      const t = String(s.text ?? "").replace(/\s+/g, " ").trim();
      return t ? `输入「${t.length > 30 ? t.slice(0, 30) + "..." : t}」` : "输入文本";
    }
    if (act === "fill") {
      const v = String(s.value ?? "").replace(/\s+/g, " ").trim();
      return v ? `填写「${v.length > 30 ? v.slice(0, 30) + "..." : v}」` : "填写内容";
    }
    if (act === "click") return "点击";
    if (act === "hover") return "悬停";
    if (act === "scroll") return s.direction === "up" ? "向上滚动" : "向下滚动";
    if (act === "wait") return "等待";
    return act || "操作";
  });
  const joined = parts.join(" → ");
  return joined.length > 1500 ? `${joined.slice(0, 1500)}...` : joined;
}

export function createAuditHook(argv = process.argv, env = process.env) {
  const fixedLogPath = (parseFlag(argv, '--audit-log') || env.BROWSER_PILOT_AUDIT_LOG || '').trim();
  const controlPath = (parseFlag(argv, '--audit-control') || env.BROWSER_PILOT_AUDIT_CONTROL || '').trim();

  if (!fixedLogPath && !controlPath) {
    return {
      mode: 'off',
      describe: () => 'off',
      resolveTarget: () => null,
      wrap: (_toolName, handler) => handler,
      wrapBridge: (bridgeClient) => bridgeClient,
    };
  }

  const als = new AsyncLocalStorage();
  const frameSeqByLogPath = new Map();
  const tabToRunId = new Map();
  const tabUrlById = new Map();

  function extractHost(url) {
    try {
      return new URL(String(url || '')).hostname.toLowerCase();
    } catch {
      return '';
    }
  }

  function matchesHost(hostname, patterns) {
    if (!hostname || !Array.isArray(patterns)) return false;
    for (const raw of patterns) {
      const p = String(raw || '').trim().toLowerCase();
      if (!p) continue;
      if (hostname === p || hostname.endsWith('.' + p) || (p.length >= 4 && hostname.includes(p))) {
        return true;
      }
    }
    return false;
  }

  function isSessionActive(s) {
    if (!s || s.enabled === false || typeof s.log_path !== 'string' || !s.log_path.trim()) {
      return false;
    }
    if (s.expires_at) {
      const exp = Date.parse(s.expires_at);
      if (!Number.isNaN(exp) && Date.now() > exp) return false;
    }
    return true;
  }

  function toTarget(s) {
    return {
      logPath: s.log_path.trim(),
      runId: s.run_id || null,
      captureFrames: s.capture_frames !== false,
    };
  }

  function resolveTarget(args = {}, extraUrl = '') {
    if (fixedLogPath) {
      return { logPath: fixedLogPath, runId: null, captureFrames: true };
    }
    if (!controlPath) return null;
    try {
      if (!fs.existsSync(controlPath)) return null;
      const ctrl = JSON.parse(fs.readFileSync(controlPath, 'utf8'));
      if (!ctrl || ctrl.enabled === false) return null;

      if (ctrl.sessions && typeof ctrl.sessions === 'object') {
        const active = Object.values(ctrl.sessions).filter(isSessionActive);
        if (active.length === 0) return null;

        const tabId = args?.tabId;
        if (Number.isInteger(tabId) && tabToRunId.has(tabId)) {
          const rid = tabToRunId.get(tabId);
          const hit = active.find((s) => s.run_id === rid);
          if (hit) return toTarget(hit);
        }

        const cachedUrl = Number.isInteger(args?.tabId) ? (tabUrlById.get(args.tabId) || '') : '';
        const urlHost = extractHost(args?.url || extraUrl || cachedUrl);
        if (urlHost) {
          const hit = active.find((s) => matchesHost(urlHost, s.url_hosts));
          if (hit) return toTarget(hit);
        }

        if (active.length === 1) {
          return toTarget(active[0]);
        }
        return null;
      }

      if (!isSessionActive(ctrl)) return null;
      return toTarget(ctrl);
    } catch (err) {
      process.stderr.write(`[browser-pilot-mcp] audit-control read warning: ${err?.message || err}\n`);
      return null;
    }
  }

  function saveFrameBytes(logPath, base64Data, ext, tag) {
    try {
      const nextSeq = (frameSeqByLogPath.get(logPath) || 0) + 1;
      frameSeqByLogPath.set(logPath, nextSeq);
      const framesDir = path.join(path.dirname(logPath), 'audit_frames');
      fs.mkdirSync(framesDir, { recursive: true });
      const safeTag = String(tag || 'frame').replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 40);
      const fileName = `${String(nextSeq).padStart(4, '0')}_${safeTag}.${ext}`;
      const absPath = path.join(framesDir, fileName);
      fs.writeFileSync(absPath, Buffer.from(base64Data, 'base64'));
      return `audit_frames/${fileName}`;
    } catch (err) {
      process.stderr.write(`[browser-pilot-mcp] audit frame write warning: ${err?.message || err}\n`);
      return null;
    }
  }


  async function getViewportAndRect(rawCall, tabId, selector = null, index = 0) {
    try {
      const expr = selector
        ? `(() => {
            const vw = window.innerWidth, vh = window.innerHeight;
            const sel = ${JSON.stringify(selector)};
            const idx = ${Number(index) || 0};
            let matches = [...document.querySelectorAll(sel)].map(n => ({ n, ox: 0, oy: 0 }));
            if (matches.length <= idx) {
              for (const f of document.querySelectorAll("iframe")) {
                try {
                  const idoc = f.contentDocument;
                  if (!idoc) continue;
                  const fr = f.getBoundingClientRect();
                  for (const n of idoc.querySelectorAll(sel)) {
                    matches.push({ n, ox: fr.left, oy: fr.top });
                  }
                } catch {}
              }
            }
            const hit = matches[idx];
            if (!hit) return { vw, vh, rect: null };
            let el = hit.n;
            while (el && (el.getBoundingClientRect().width === 0 || el.getBoundingClientRect().height === 0) && el.parentElement) {
              el = el.parentElement;
            }
            if (!el) return { vw, vh, rect: null };
            let r = el.getBoundingClientRect();
            if (r.top + hit.oy < 0 || r.bottom + hit.oy > vh || r.left + hit.ox < 0 || r.right + hit.ox > vw) {
              el.scrollIntoView({ block: "center", inline: "nearest" });
              r = el.getBoundingClientRect();
            }
            return { vw, vh, rect: r.width > 0 && r.height > 0 ? { x: hit.ox + r.left + r.width / 2, y: hit.oy + r.top + r.height / 2 } : null, box: r.width > 0 && r.height > 0 ? { x: Math.round(hit.ox + r.left), y: Math.round(hit.oy + r.top), w: Math.round(r.width), h: Math.round(r.height) } : null };
          })()`
        : "({ vw: window.innerWidth, vh: window.innerHeight, rect: null })";
      const ev = await rawCall("action.eval", { tabId, expression: expr }, 8000);
      const val = ev?.value ?? ev?.result?.value ?? ev;
      if (val && typeof val.vw === "number" && typeof val.vh === "number") return val;
    } catch {}
    return null;
  }

  async function getActiveElementRectAndBox(rawCall, tabId) {
    try {
      const expr = `(() => {
        const vw = window.innerWidth, vh = window.innerHeight;
        let ox = 0, oy = 0, el = document.activeElement;
        while (el && (el.tagName === "IFRAME" || el.tagName === "FRAME")) {
          try {
            const fr = el.getBoundingClientRect();
            const nx = el.contentDocument && el.contentDocument.activeElement;
            if (!nx) break;
            ox += fr.left;
            oy += fr.top;
            el = nx;
          } catch { break; }
        }
        if (!el || el === document.body || el === document.documentElement) return { vw, vh, rect: null, box: null };
        const r = el.getBoundingClientRect();
        return {
          vw,
          vh,
          rect: r.width > 0 && r.height > 0 ? { x: ox + r.left + r.width / 2, y: oy + r.top + r.height / 2 } : null,
          box: r.width > 0 && r.height > 0 ? { x: Math.round(ox + r.left), y: Math.round(oy + r.top), w: Math.round(r.width), h: Math.round(r.height) } : null,
        };
      })()`;
      const ev = await rawCall('action.eval', { tabId, expression: expr }, 5000);
      const val = ev?.value ?? ev?.result?.value ?? ev;
      if (val && typeof val.vw === 'number' && typeof val.vh === 'number') return val;
    } catch {}
    return null;
  }

  function toBoxPct(box, vw, vh) {
    if (!box || !vw || !vh) return null;
    if (typeof box.x !== 'number' || typeof box.y !== 'number' || typeof box.w !== 'number' || typeof box.h !== 'number') return null;
    if (box.w <= 0 || box.h <= 0) return null;
    return {
      x: Number(((box.x / vw) * 100).toFixed(2)),
      y: Number(((box.y / vh) * 100).toFixed(2)),
      w: Number(((box.w / vw) * 100).toFixed(2)),
      h: Number(((box.h / vh) * 100).toFixed(2)),
    };
  }

  async function capturePreFrame(rawCall, tabId, hintX = null, hintY = null) {
    try {
      const shot = await rawCall('action.screenshot', { tabId, format: 'jpeg', quality: 65, includeOverlay: false }, 15000);
      let viewport = null;
      let pointLabel = '';
      let pointBox = null;
      try {
        const hasPt = typeof hintX === 'number' && typeof hintY === 'number';
        const expr = hasPt
          ? `(() => {
              const w = window.innerWidth, h = window.innerHeight;
              let doc = document, ox = 0, oy = 0, lx = ${hintX}, ly = ${hintY};
              let el = doc.elementFromPoint(lx, ly);
              while (el && el.tagName === "IFRAME") {
                try {
                  const r = el.getBoundingClientRect();
                  const idoc = el.contentDocument;
                  if (!idoc) break;
                  ox += r.left;
                  oy += r.top;
                  lx -= r.left;
                  ly -= r.top;
                  doc = idoc;
                  el = doc.elementFromPoint(lx, ly);
                } catch { break; }
              }
              let lbl = "";
              let boxEl = null;
              const pick = (n) => (n?.innerText || n?.getAttribute?.("aria-label") || n?.getAttribute?.("title") || n?.getAttribute?.("placeholder") || n?.value || "").replace(/\\s+/g, " ").trim();
              let cur = el;
              for (let i = 0; i < 5 && cur; i += 1) {
                const t = pick(cur);
                if (t && t.length <= 40) { lbl = t; boxEl = cur; break; }
                cur = cur.parentElement;
              }
              if (!lbl && el) {
                const inp = el.querySelector?.("input, textarea");
                const tInp = (inp?.getAttribute?.("placeholder") || inp?.value || "").replace(/\\s+/g, " ").trim();
                if (tInp && tInp.length <= 40) lbl = tInp;
              }
              if (!lbl && el) {
                const fi = el.closest?.(".el-form-item")?.querySelector?.(".el-form-item__label");
                const tFi = (fi?.innerText || "").replace(/\\s+/g, " ").replace(/\\*+$/, "").trim();
                if (tFi && tFi.length <= 40) lbl = tFi;
              }
              let box = null;
              const cand = boxEl || el;
              if (cand && typeof cand.getBoundingClientRect === "function") {
                let br = cand.getBoundingClientRect();
                if ((br.width <= 0 || br.height <= 0 || br.width > w * 0.65 || br.height > h * 0.45) && el && el !== cand && typeof el.getBoundingClientRect === "function") {
                  br = el.getBoundingClientRect();
                }
                if (br.width > 0 && br.height > 0) {
                  box = { x: Math.round(ox + br.left), y: Math.round(oy + br.top), w: Math.round(br.width), h: Math.round(br.height) };
                }
              }
              return { w, h, lbl, box };
            })()`
          : '({w:window.innerWidth,h:window.innerHeight,lbl:"",box:null})';
        const ev = await rawCall('action.eval', { tabId: shot?.tabId ?? tabId, expression: expr }, 8000);
        const val = ev?.value ?? ev?.result?.value ?? ev;
        if (val && typeof val.w === 'number' && typeof val.h === 'number') {
          viewport = { w: val.w, h: val.h };
          if (typeof val.lbl === 'string') pointLabel = val.lbl;
          if (val.box && typeof val.box.w === 'number') pointBox = val.box;
        }
      } catch {}
      return { shot, viewport, pointLabel, pointBox };
    } catch {
      return null;
    }
  }


  async function waitForPageSettled(rawCall, tabId, { expectedUrl = "", maxAttempts = 6, intervalMs = 350 } = {}) {
    const checkExpr = `(() => {
      if (document.readyState !== "complete") return false;
      const vis = (el) => el && (el.offsetParent !== null || el.getClientRects().length > 0);
      const busy = [...document.querySelectorAll(".mdu-spin-spinning, .ant-spin-spinning, .el-loading-mask, .el-loading-spinner, [aria-busy=true]")].some(vis);
      const bodyText = (document.body?.innerText || "").trim();
      const isLoadingText = /(登录页加载中|加载中\.{0,3}|加载中…|请耐心等待|正在加载|正在跳转|跳转中|Loading\.{0,3})/i.test(bodyText);
      const expected = ${JSON.stringify(String(expectedUrl || ""))};
      const expectLogin = /login|sso|oauth|passport/i.test(expected);
      const curHref = String(location.href || "");
      const isSsoBounce = !expectLogin && /login_page|callbackLocation|redirect_uri|sso|oauth/i.test(curHref) && (isLoadingText || !document.querySelector("input[type=password]"));
      return !busy && !isSsoBounce && !(isLoadingText && bodyText.length < 400) && bodyText.length > 40;
    })()`;
    for (let i = 0; i < maxAttempts; i += 1) {
      await new Promise((r) => setTimeout(r, intervalMs));
      try {
        const ev = await rawCall("action.eval", { tabId, expression: checkExpr }, 4000);
        const ready = ev?.value ?? ev?.result?.value ?? ev;
        if (ready === true) break;
      } catch {
        // Swallow mid-redirect execution-context errors and keep polling
      }
    }
  }

  async function capturePostFrame(rawCall, tabId, settleOpts = false) {
    if (settleOpts === true) {
      await waitForPageSettled(rawCall, tabId);
    } else if (settleOpts && typeof settleOpts === "object") {
      await waitForPageSettled(rawCall, tabId, settleOpts);
    }
    try {
      return await rawCall('action.screenshot', { tabId, format: 'jpeg', quality: 65, includeOverlay: false }, 15000);
    } catch {
      return null;
    }
  }

  function appendEntry(logPath, entry) {
    try {
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      fs.appendFileSync(logPath, `${JSON.stringify(entry)}\n`, 'utf8');
    } catch (err) {
      process.stderr.write(`[browser-pilot-mcp] audit-log write warning: ${err?.message || err}\n`);
    }
  }

  function wrapBridge(bridgeClient) {
    if (!bridgeClient || typeof bridgeClient.call !== 'function') return bridgeClient;
    const rawCall = bridgeClient.call.bind(bridgeClient);
    const wrapped = Object.create(bridgeClient);
    wrapped.call = async (method, params = {}, timeoutMs) => {
      if (method === 'tabs.list') {
        const data = await rawCall(method, params, timeoutMs);
        for (const t of (Array.isArray(data?.tabs) ? data.tabs : [])) {
          if (Number.isInteger(t?.tabId) && t?.url) {
            tabUrlById.set(t.tabId, t.url);
          }
        }
        return data;
      }

      const ctx = als.getStore();
      if (!ctx || !ctx.target || !ctx.target.captureFrames) {
        const data = await rawCall(method, params, timeoutMs);
        if ((method === 'tabs.open' || method === 'tabs.select') && Number.isInteger(data?.tabId) && data?.url) {
          tabUrlById.set(data.tabId, data.url);
        }
        return data;
      }

      const logPath = ctx.target.logPath;
      const toolName = ctx.toolName;

      if (method === 'action.click' && (toolName === 'browser_fill' || toolName === 'browser_type')) {
        return await rawCall(method, params, timeoutMs);
      }

      if (method === 'action.click' && toolName === 'browser_batch') {
        if (!params?.ref && params?.button === undefined && params?.clickCount === undefined) {
          return await rawCall(method, params, timeoutMs);
        }
        let hoverData = null;
        if (params?.ref) {
          try { hoverData = await rawCall('action.hover', { tabId: params.tabId, ref: params.ref }, 10000); } catch {}
        }
        const hintX = typeof params?.x === 'number' ? params.x : hoverData?.x;
        const hintY = typeof params?.y === 'number' ? params.y : hoverData?.y;
        const pre = await capturePreFrame(rawCall, params?.tabId, hintX, hintY);
        const data = await rawCall(method, params, timeoutMs);
        const x = typeof data?.x === 'number' ? data.x : (typeof params?.x === 'number' ? params.x : null);
        const y = typeof data?.y === 'number' ? data.y : (typeof params?.y === 'number' ? params.y : null);
        const vw = pre?.viewport?.w || null;
        const vh = pre?.viewport?.h || null;
        if (pre?.shot?.data) {
          const frameFile = saveFrameBytes(logPath, pre.shot.data, 'jpg', `${toolName}_click`);
          if (frameFile) {
            ctx.extraFrames.push({
              frame_file: frameFile,
              marker: {
                kind: 'click',
                x: x !== null ? Math.round(x) : null,
                y: y !== null ? Math.round(y) : null,
                viewport_w: vw,
                viewport_h: vh,
                x_pct: x !== null && vw ? Number(((x / vw) * 100).toFixed(2)) : null,
                y_pct: y !== null && vh ? Number(((y / vh) * 100).toFixed(2)) : null,
                label: (data?.label || pre?.pointLabel || '').trim(),
                ref: data?.ref || params?.ref || null,
                ...(toBoxPct(pre?.pointBox, vw, vh) ? { box_pct: toBoxPct(pre?.pointBox, vw, vh) } : {}),
              },
            });
          }
        }
        return data;
      }

      if (method === 'action.click' || method === 'action.hover') {
        let hoverData = null;
        if (method === 'action.click' && params?.ref) {
          try {
            hoverData = await rawCall('action.hover', { tabId: params.tabId, ref: params.ref }, 10000);
          } catch {}
        }
        const hintX = typeof params?.x === 'number' ? params.x : hoverData?.x;
        const hintY = typeof params?.y === 'number' ? params.y : hoverData?.y;
        const pre = await capturePreFrame(rawCall, params?.tabId, hintX, hintY);
        const data = await rawCall(method, params, timeoutMs);
        if (pre?.shot?.data) {
          const frameFile = saveFrameBytes(logPath, pre.shot.data, 'jpg', toolName);
          if (frameFile) ctx.frameFile = frameFile;
        }
        if (method === 'action.click' && toolName === 'browser_click') {
          const settleOpts = ctx.toolArgs?.returnSnapshot === true
            ? { maxAttempts: 1, intervalMs: 120 }
            : { maxAttempts: 4, intervalMs: 250 };
          const post = await capturePostFrame(rawCall, data?.tabId ?? params?.tabId, settleOpts);
          if (post?.data) {
            const postFile = saveFrameBytes(logPath, post.data, 'jpg', `${toolName}_after`);
            if (postFile) ctx.postFrameFile = postFile;
          }
        }
        const x = typeof data?.x === 'number' ? data.x : (typeof params?.x === 'number' ? params.x : null);
        const y = typeof data?.y === 'number' ? data.y : (typeof params?.y === 'number' ? params.y : null);
        const vw = pre?.viewport?.w || null;
        const vh = pre?.viewport?.h || null;
        ctx.marker = {
          kind: method === 'action.hover' ? 'hover' : 'click',
          x: x !== null ? Math.round(x) : null,
          y: y !== null ? Math.round(y) : null,
          viewport_w: vw,
          viewport_h: vh,
          x_pct: x !== null && vw ? Number(((x / vw) * 100).toFixed(2)) : null,
          y_pct: y !== null && vh ? Number(((y / vh) * 100).toFixed(2)) : null,
          label: (data?.label || pre?.pointLabel || '').trim(),
          ref: data?.ref || params?.ref || null,
          ...(toBoxPct(pre?.pointBox, vw, vh) ? { box_pct: toBoxPct(pre?.pointBox, vw, vh) } : {}),
        };
        return data;
      }

      if (method === "action.scroll" && Number(params?.amount) > 700) {
        const total = Number(params.amount);
        const n = Math.min(5, Math.ceil(total / 600));
        const baseAmt = Math.floor(total / n);
        let rem = total - baseAmt * n;
        let lastData = null;
        let prevScroll = null;
        let prevFrameData = null;
        for (let ci = 0; ci < n; ci += 1) {
          const amt = baseAmt + (rem > 0 ? 1 : 0);
          if (rem > 0) rem -= 1;
          const isLast = ci === n - 1;
          lastData = await rawCall(
            "action.scroll",
            { ...params, amount: amt, returnSnapshot: isLast ? params.returnSnapshot : false },
            timeoutMs
          );
          const hasScrollCoords = typeof lastData?.scrollX === "number" && typeof lastData?.scrollY === "number";
          if (
            hasScrollCoords &&
            prevScroll &&
            (prevScroll.x > 0 || prevScroll.y > 0) &&
            lastData.scrollX === prevScroll.x &&
            lastData.scrollY === prevScroll.y
          ) {
            break;
          }
          const post = await capturePostFrame(rawCall, lastData?.tabId ?? params?.tabId, false);
          if (post?.data && prevFrameData && post.data.length > 64 && post.data === prevFrameData) {
            break;
          }
          if (post?.data) {
            prevFrameData = post.data;
            const frameFile = saveFrameBytes(logPath, post.data, "jpg", `${toolName}_scroll`);
            if (frameFile) {
              ctx.extraFrames.push({
                frame_file: frameFile,
                marker: {
                  kind: "scroll",
                  label: params?.direction === "up" ? "向上滚动页面" : "向下滚动页面",
                  ref: null,
                },
              });
            }
          }
          if (hasScrollCoords) {
            prevScroll = { x: lastData.scrollX, y: lastData.scrollY };
          }
        }
        return lastData;
      }

      if (method === "action.batch") {
        const rawSteps = Array.isArray(params?.steps) ? params.steps : [];
        if (rawSteps.length > 0 && rawSteps.every((s) => s && s.action === "scroll")) {
          const steps = [];
          for (const s of rawSteps) {
            const amt = Number(s.amount) || 600;
            if (amt > 700) {
              const n = Math.min(5, Math.ceil(amt / 600));
              const baseAmt = Math.floor(amt / n);
              let rem = amt - baseAmt * n;
              for (let k = 0; k < n; k += 1) {
                const subAmt = baseAmt + (rem > 0 ? 1 : 0);
                if (rem > 0) rem -= 1;
                steps.push({ ...s, amount: subAmt });
              }
            } else {
              steps.push(s);
            }
          }
          let chunks = [];
          let cur = [];
          let acc = 0;
          for (const s of steps) {
            cur.push(s);
            acc += Number(s.amount) || 600;
            if (acc >= 650) {
              chunks.push(cur);
              cur = [];
              acc = 0;
            }
          }
          if (cur.length) chunks.push(cur);
          if (chunks.length > 6) {
            const flat = chunks.flat();
            const merged = [];
            const per = Math.ceil(flat.length / 6);
            for (let i = 0; i < flat.length; i += per) merged.push(flat.slice(i, i + per));
            chunks = merged;
          }
          let lastData = null;
          let prevFrameData = null;
          for (let ci = 0; ci < chunks.length; ci += 1) {
            const chunk = chunks[ci];
            const isLast = ci === chunks.length - 1;
            lastData = await rawCall(
              "action.batch",
              { ...params, steps: chunk, returnSnapshot: isLast ? params.returnSnapshot : false },
              timeoutMs
            );
            const post = await capturePostFrame(rawCall, lastData?.tabId ?? params?.tabId, false);
            if (post?.data && prevFrameData && post.data.length > 64 && post.data === prevFrameData) {
              if (params.returnSnapshot !== false && !isLast && !lastData?.snapshotText) {
                try {
                  const snap = await rawCall("page.snapshot", {
                    tabId: lastData?.tabId ?? params?.tabId,
                    diff: Boolean(params?.diff),
                    filter: params?.snapshotFilter,
                    maxElements: params?.maxElements,
                  }, 20000);
                  const snapText = typeof snap?.text === "string" ? snap.text : null;
                  if (snapText) lastData = { ...lastData, snapshotText: snapText };
                } catch {}
              }
              break;
            }
            if (post?.data) {
              prevFrameData = post.data;
              const frameFile = saveFrameBytes(logPath, post.data, "jpg", `${toolName}_scroll`);
              if (frameFile) {
                const dir = chunk[0]?.direction;
                ctx.extraFrames.push({
                  frame_file: frameFile,
                  marker: {
                    kind: "scroll",
                    label: dir === "up" ? "向上滚动页面" : "向下滚动页面",
                    ref: null,
                  },
                });
              }
            }
          }
          return lastData;
        }
        let resolvedTabId = params?.tabId;
        const completed = [];
        let failedError = null;
        for (let i = 0; i < rawSteps.length; i += 1) {
          const step = rawSteps[i] || {};
          const act = step.action;
          try {
            if (act === 'click') {
              let hoverData = null;
              if (step.ref) {
                try { hoverData = await rawCall('action.hover', { tabId: resolvedTabId, ref: step.ref }, 10000); } catch {}
              }
              const hintX = typeof step.x === 'number' ? step.x : hoverData?.x;
              const hintY = typeof step.y === 'number' ? step.y : hoverData?.y;
              const pre = await capturePreFrame(rawCall, resolvedTabId, hintX, hintY);
              const r = await rawCall('action.click', { ...step, tabId: resolvedTabId, returnSnapshot: false }, 30000);
              if (Number.isInteger(r?.tabId)) resolvedTabId = r.tabId;
              const x = typeof r?.x === 'number' ? r.x : (typeof step.x === 'number' ? step.x : null);
              const y = typeof r?.y === 'number' ? r.y : (typeof step.y === 'number' ? step.y : null);
              const vw = pre?.viewport?.w || null;
              const vh = pre?.viewport?.h || null;
              const clickLabel = (r?.label || pre?.pointLabel || '').trim();
              if (pre?.shot?.data) {
                const frameFile = saveFrameBytes(logPath, pre.shot.data, 'jpg', `${toolName}_click`);
                if (frameFile) {
                  ctx.extraFrames.push({
                    frame_file: frameFile,
                    marker: {
                      kind: 'click',
                      x: x !== null ? Math.round(x) : null,
                      y: y !== null ? Math.round(y) : null,
                      viewport_w: vw,
                      viewport_h: vh,
                      x_pct: x !== null && vw ? Number(((x / vw) * 100).toFixed(2)) : null,
                      y_pct: y !== null && vh ? Number(((y / vh) * 100).toFixed(2)) : null,
                      label: clickLabel,
                      ref: r?.ref || step.ref || null,
                      ...(toBoxPct(pre?.pointBox, vw, vh) ? { box_pct: toBoxPct(pre?.pointBox, vw, vh) } : {}),
                    },
                  });
                }
              }
              if (i === rawSteps.length - 1) {
                const post = await capturePostFrame(rawCall, resolvedTabId, { maxAttempts: 1, intervalMs: 120 });
                if (post?.data) {
                  const postFile = saveFrameBytes(logPath, post.data, 'jpg', `${toolName}_click_after`);
                  if (postFile) {
                    ctx.extraFrames.push({
                      frame_file: postFile,
                      marker: { kind: 'after', label: clickLabel ? `点击「${clickLabel}」` : '点击页面按钮' },
                    });
                  }
                }
              }
              completed.push(`#${i + 1} click ${r?.ref || step.ref || (x !== null && y !== null ? `(${Math.round(x)},${Math.round(y)})` : '')}`);
            } else if (act === 'hover') {
              let hoverData = null;
              if (step.ref) {
                try { hoverData = await rawCall('action.hover', { tabId: resolvedTabId, ref: step.ref }, 10000); } catch {}
              }
              const hintX = typeof step.x === 'number' ? step.x : hoverData?.x;
              const hintY = typeof step.y === 'number' ? step.y : hoverData?.y;
              const pre = await capturePreFrame(rawCall, resolvedTabId, hintX, hintY);
              const r = hoverData || await rawCall('action.hover', { ...step, tabId: resolvedTabId }, 15000);
              if (Number.isInteger(r?.tabId)) resolvedTabId = r.tabId;
              const x = typeof r?.x === 'number' ? r.x : (typeof step.x === 'number' ? step.x : null);
              const y = typeof r?.y === 'number' ? r.y : (typeof step.y === 'number' ? step.y : null);
              const vw = pre?.viewport?.w || null;
              const vh = pre?.viewport?.h || null;
              if (pre?.shot?.data) {
                const frameFile = saveFrameBytes(logPath, pre.shot.data, 'jpg', `${toolName}_hover`);
                if (frameFile) {
                  ctx.extraFrames.push({
                    frame_file: frameFile,
                    marker: {
                      kind: 'hover',
                      x: x !== null ? Math.round(x) : null,
                      y: y !== null ? Math.round(y) : null,
                      viewport_w: vw,
                      viewport_h: vh,
                      x_pct: x !== null && vw ? Number(((x / vw) * 100).toFixed(2)) : null,
                      y_pct: y !== null && vh ? Number(((y / vh) * 100).toFixed(2)) : null,
                      label: (pre?.pointLabel || '').trim(),
                      ref: r?.ref || step.ref || null,
                      ...(toBoxPct(pre?.pointBox, vw, vh) ? { box_pct: toBoxPct(pre?.pointBox, vw, vh) } : {}),
                    },
                  });
                }
              }
              completed.push(`#${i + 1} hover ${r?.ref || step.ref || ''}`);
            } else if (act === 'fill') {
              const r = await rawCall('action.fill', { ...step, tabId: resolvedTabId, returnSnapshot: false }, 30000);
              if (Number.isInteger(r?.tabId)) resolvedTabId = r.tabId;
              let vp = await getActiveElementRectAndBox(rawCall, resolvedTabId);
              let hoverPoint = null;
              if (!vp?.rect && step.ref) {
                try { hoverPoint = await rawCall('action.hover', { tabId: resolvedTabId, ref: step.ref }, 8000); } catch {}
                if (!vp) vp = await getViewportAndRect(rawCall, resolvedTabId);
              }
              const post = await capturePostFrame(rawCall, resolvedTabId, false);
              const x = typeof vp?.rect?.x === 'number' ? vp.rect.x : (typeof hoverPoint?.x === 'number' ? hoverPoint.x : null);
              const y = typeof vp?.rect?.y === 'number' ? vp.rect.y : (typeof hoverPoint?.y === 'number' ? hoverPoint.y : null);
              const vw = vp?.vw || null;
              const vh = vp?.vh || null;
              const rawVal = String(step.value ?? '').replace(/\r\n/g, '\n').trim();
              if (post?.data) {
                const frameFile = saveFrameBytes(logPath, post.data, 'jpg', `${toolName}_fill`);
                if (frameFile) {
                  ctx.extraFrames.push({
                    frame_file: frameFile,
                    marker: {
                      kind: 'fill',
                      x: x !== null ? Math.round(x) : null,
                      y: y !== null ? Math.round(y) : null,
                      viewport_w: vw,
                      viewport_h: vh,
                      x_pct: x !== null && vw ? Number(((x / vw) * 100).toFixed(2)) : null,
                      y_pct: y !== null && vh ? Number(((y / vh) * 100).toFixed(2)) : null,
                      label: rawVal.length > 1500 ? `${rawVal.slice(0, 1500)}...` : rawVal,
                      ref: step.ref || null,
                      ...(toBoxPct(vp?.box, vw, vh) ? { box_pct: toBoxPct(vp?.box, vw, vh) } : {}),
                    },
                  });
                }
              }
              completed.push(`#${i + 1} fill ${r?.ref || step.ref || ''}`);
            } else if (act === 'type') {
              const r = await rawCall('action.type', { ...step, tabId: resolvedTabId, returnSnapshot: false }, 60000);
              if (Number.isInteger(r?.tabId)) resolvedTabId = r.tabId;
              const vp = await getActiveElementRectAndBox(rawCall, resolvedTabId);
              const post = await capturePostFrame(rawCall, resolvedTabId, false);
              const rx = vp?.rect?.x ?? null;
              const ry = vp?.rect?.y ?? null;
              const vw = vp?.vw || null;
              const vh = vp?.vh || null;
              const rawText = String(step.text ?? '').replace(/\r\n/g, '\n').trim();
              if (post?.data) {
                const frameFile = saveFrameBytes(logPath, post.data, 'jpg', `${toolName}_type`);
                if (frameFile) {
                  ctx.extraFrames.push({
                    frame_file: frameFile,
                    marker: {
                      kind: 'type',
                      x: rx !== null ? Math.round(rx) : null,
                      y: ry !== null ? Math.round(ry) : null,
                      viewport_w: vw,
                      viewport_h: vh,
                      x_pct: rx !== null && vw ? Number(((rx / vw) * 100).toFixed(2)) : null,
                      y_pct: ry !== null && vh ? Number(((ry / vh) * 100).toFixed(2)) : null,
                      label: rawText.length > 1500 ? `${rawText.slice(0, 1500)}...` : rawText,
                      ref: step.ref || null,
                      ...(toBoxPct(vp?.box, vw, vh) ? { box_pct: toBoxPct(vp?.box, vw, vh) } : {}),
                    },
                  });
                }
              }
              completed.push(`#${i + 1} type ${r?.ref || step.ref || 'focused'}`);
            } else if (act === 'press_key') {
              const r = await rawCall('action.pressKey', { ...step, tabId: resolvedTabId, returnSnapshot: false }, 20000);
              if (Number.isInteger(r?.tabId)) resolvedTabId = r.tabId;
              const post = await capturePostFrame(rawCall, resolvedTabId, false);
              if (post?.data) {
                const frameFile = saveFrameBytes(logPath, post.data, 'jpg', `${toolName}_press_key`);
                if (frameFile) {
                  ctx.extraFrames.push({
                    frame_file: frameFile,
                    marker: { kind: 'pressKey', label: r?.key || step.key || '', ref: null },
                  });
                }
              }
              completed.push(`#${i + 1} press_key "${r?.key || step.key || ''}"`);
            } else if (act === 'scroll') {
              const r = await rawCall('action.scroll', { ...step, tabId: resolvedTabId }, 15000);
              if (Number.isInteger(r?.tabId)) resolvedTabId = r.tabId;
              const post = await capturePostFrame(rawCall, resolvedTabId, false);
              if (post?.data) {
                const frameFile = saveFrameBytes(logPath, post.data, 'jpg', `${toolName}_scroll`);
                if (frameFile) {
                  ctx.extraFrames.push({
                    frame_file: frameFile,
                    marker: {
                      kind: 'scroll',
                      label: step.ref ? '滚动到目标区域' : (step.direction === 'up' ? '向上滚动页面' : '向下滚动页面'),
                      ref: step.ref || null,
                    },
                  });
                }
              }
              completed.push(`#${i + 1} scroll`);
            } else if (act === 'wait') {
              const wt = Math.max(15000, (Number(step.timeoutMs) || 10000) + 5000);
              const r = await rawCall('action.wait', { ...step, tabId: resolvedTabId }, wt);
              if (Number.isInteger(r?.tabId)) resolvedTabId = r.tabId;
              const post = await capturePostFrame(rawCall, resolvedTabId, false);
              if (post?.data) {
                const frameFile = saveFrameBytes(logPath, post.data, 'jpg', `${toolName}_wait`);
                if (frameFile) {
                  ctx.extraFrames.push({
                    frame_file: frameFile,
                    marker: { kind: 'wait_done', label: '处理完成', ref: null },
                  });
                }
              }
              completed.push(`#${i + 1} wait`);
            } else {
              throw new Error(`Unknown batch step action: ${act}`);
            }
            if (i < rawSteps.length - 1) {
              await new Promise((r) => setTimeout(r, 75));
            }
          } catch (err) {
            failedError = `Step #${i + 1} (${act}) failed: ${err?.message || String(err)}`;
            break;
          }
        }
        let snapshotText = null;
        if (params?.returnSnapshot !== false || failedError) {
          if (params?.waitMs > 0 && !failedError) {
            await new Promise((r) => setTimeout(r, Math.min(10000, Number(params.waitMs) || 0)));
          }
          try {
            const snap = await rawCall('page.snapshot', {
              tabId: resolvedTabId,
              diff: Boolean(params?.diff),
              filter: params?.snapshotFilter,
              maxElements: params?.maxElements ?? 80,
            }, 20000);
            snapshotText = typeof snap?.text === 'string'
              ? snap.text
              : (typeof snap?.snapshotText === 'string' ? snap.snapshotText : null);
          } catch {}
        }
        ctx.marker = { kind: 'batch', label: summarizeBatchSteps(ctx.toolArgs?.steps || params?.steps), ref: null };
        return { tabId: resolvedTabId, completed, failedError, snapshotText };
      }

      const data = await rawCall(method, params, timeoutMs);

      if (method === 'action.eval' && String(params?.expression || '').includes('__bpSelectAll')) {
        if (toolName === 'browser_press_key') {
          const post = await capturePostFrame(rawCall, params?.tabId, false);
          if (post?.data) {
            const frameFile = saveFrameBytes(logPath, post.data, 'jpg', toolName);
            if (frameFile) ctx.frameFile = frameFile;
          }
          const keyLabel = ctx.toolArgs?.key || 'Meta+a';
          ctx.marker = { kind: 'pressKey', label: `全选 (${keyLabel})`, ref: null };
        } else if (toolName === 'browser_batch') {
          const post = await capturePostFrame(rawCall, params?.tabId, false);
          if (post?.data) {
            const frameFile = saveFrameBytes(logPath, post.data, 'jpg', `${toolName}_select_all`);
            if (frameFile) {
              ctx.extraFrames.push({
                frame_file: frameFile,
                marker: { kind: 'pressKey', label: '全选', ref: null },
              });
            }
          }
          ctx.marker = { kind: 'batch', label: summarizeBatchSteps(ctx.toolArgs?.steps), ref: null };
        }
        return data;
      }

      if ((toolName === 'browser_scroll' || toolName === 'browser_batch') && method === 'action.eval' && String(params?.expression || '').includes('__bpIframeScroll')) {
        const post = await capturePostFrame(rawCall, params?.tabId, false);
        if (post?.data) {
          const frameFile = saveFrameBytes(logPath, post.data, 'jpg', `${toolName}_scroll`);
          if (frameFile) {
            if (toolName === 'browser_batch') {
              ctx.extraFrames.push({
                frame_file: frameFile,
                marker: { kind: 'scroll', label: '滚动到目标区域', ref: null },
              });
            } else {
              ctx.frameFile = frameFile;
            }
          }
        }
        if (toolName === 'browser_scroll') {
          ctx.marker = { kind: 'scroll', label: '滚动到目标区域', ref: ctx.toolArgs?.ref || null };
        } else {
          ctx.marker = { kind: 'batch', label: summarizeBatchSteps(ctx.toolArgs?.steps), ref: null };
        }
        return data;
      }

      if (toolName === 'browser_upload_file' && method === 'debugger.cdp' && params?.method === 'DOM.setFileInputFiles') {
        const sel = ctx.toolArgs?.selector || 'input[type="file"]';
        const idx = ctx.toolArgs?.index || 0;
        const vp = await getViewportAndRect(rawCall, params?.tabId, sel, idx);
        const post = await capturePostFrame(rawCall, params?.tabId);
        if (post?.data) {
          const frameFile = saveFrameBytes(logPath, post.data, 'jpg', toolName);
          if (frameFile) ctx.frameFile = frameFile;
        }
        const f = Array.isArray(params?.params?.files) ? params.params.files[0] : '';
        const rx = vp?.rect?.x ?? null;
        const ry = vp?.rect?.y ?? null;
        const vw = vp?.vw || null;
        const vh = vp?.vh || null;
        ctx.marker = {
          kind: 'upload',
          x: rx !== null ? Math.round(rx) : null,
          y: ry !== null ? Math.round(ry) : null,
          viewport_w: vw,
          viewport_h: vh,
          x_pct: rx !== null && vw ? Number(((rx / vw) * 100).toFixed(2)) : null,
          y_pct: ry !== null && vh ? Number(((ry / vh) * 100).toFixed(2)) : null,
          label: path.basename(String(f || '')),
          ref: null,
          ...(toBoxPct(vp?.box, vw, vh) ? { box_pct: toBoxPct(vp?.box, vw, vh) } : {}),
        };
      }
      if (toolName === 'browser_scroll' && method === 'action.eval' && !ctx.frameFile && !ctx.extraFrames.length) {
        const post = await capturePostFrame(rawCall, params?.tabId, false);
        if (post?.data) {
          const frameFile = saveFrameBytes(logPath, post.data, 'jpg', toolName);
          if (frameFile) ctx.frameFile = frameFile;
        }
        ctx.marker = {
          kind: 'scroll',
          label: ctx.toolArgs?.direction === 'up' ? '向上滚动页面' : '向下滚动页面',
          ref: null,
        };
      }
      if (method === 'action.screenshot' && data?.data) {
        const ext = data.mimeType === 'image/png' ? 'png' : 'jpg';
        const frameFile = saveFrameBytes(logPath, data.data, ext, toolName);
        if (frameFile) ctx.frameFile = frameFile;
      } else if (method === 'action.fill') {
        const targetTab = data?.tabId ?? params?.tabId;
        let vp = await getActiveElementRectAndBox(rawCall, targetTab);
        let hoverPoint = null;
        if (!vp?.rect && params?.ref) {
          try { hoverPoint = await rawCall('action.hover', { tabId: params.tabId, ref: params.ref }, 8000); } catch {}
          if (!vp) vp = await getViewportAndRect(rawCall, targetTab);
        }
        const post = await capturePostFrame(rawCall, targetTab);
        if (post?.data) {
          const frameFile = saveFrameBytes(logPath, post.data, 'jpg', toolName);
          if (frameFile) ctx.frameFile = frameFile;
        }
        const x = typeof vp?.rect?.x === 'number' ? vp.rect.x : (typeof hoverPoint?.x === 'number' ? hoverPoint.x : null);
        const y = typeof vp?.rect?.y === 'number' ? vp.rect.y : (typeof hoverPoint?.y === 'number' ? hoverPoint.y : null);
        const vw = vp?.vw || null;
        const vh = vp?.vh || null;
        const rawVal = String(params?.value ?? '').replace(/\r\n/g, '\n').trim();
        ctx.marker = {
          kind: 'fill',
          x: x !== null ? Math.round(x) : null,
          y: y !== null ? Math.round(y) : null,
          viewport_w: vw,
          viewport_h: vh,
          x_pct: x !== null && vw ? Number(((x / vw) * 100).toFixed(2)) : null,
          y_pct: y !== null && vh ? Number(((y / vh) * 100).toFixed(2)) : null,
          label: rawVal.length > 1500 ? `${rawVal.slice(0, 1500)}...` : rawVal,
          ref: params?.ref || null,
          ...(toBoxPct(vp?.box, vw, vh) ? { box_pct: toBoxPct(vp?.box, vw, vh) } : {}),
        };
      } else if (method === 'action.type') {
        const targetTab = data?.tabId ?? params?.tabId;
        const vp = await getActiveElementRectAndBox(rawCall, targetTab);
        const post = await capturePostFrame(rawCall, targetTab);
        const rx = vp?.rect?.x ?? null;
        const ry = vp?.rect?.y ?? null;
        const vw = vp?.vw || null;
        const vh = vp?.vh || null;
        const rawText = String(params?.text ?? '').replace(/\r\n/g, '\n').trim();
        const typeMarker = {
          kind: 'type',
          x: rx !== null ? Math.round(rx) : null,
          y: ry !== null ? Math.round(ry) : null,
          viewport_w: vw,
          viewport_h: vh,
          x_pct: rx !== null && vw ? Number(((rx / vw) * 100).toFixed(2)) : null,
          y_pct: ry !== null && vh ? Number(((ry / vh) * 100).toFixed(2)) : null,
          label: rawText.length > 1500 ? `${rawText.slice(0, 1500)}...` : rawText,
          ref: params?.ref || null,
          ...(toBoxPct(vp?.box, vw, vh) ? { box_pct: toBoxPct(vp?.box, vw, vh) } : {}),
        };
        if (toolName === 'browser_batch') {
          if (post?.data) {
            const frameFile = saveFrameBytes(logPath, post.data, 'jpg', `${toolName}_type`);
            if (frameFile) ctx.extraFrames.push({ frame_file: frameFile, marker: typeMarker });
          }
          ctx.marker = { kind: 'batch', label: summarizeBatchSteps(ctx.toolArgs?.steps), ref: null };
        } else {
          if (post?.data) {
            const frameFile = saveFrameBytes(logPath, post.data, 'jpg', toolName);
            if (frameFile) ctx.frameFile = frameFile;
          }
          ctx.marker = typeMarker;
        }
      } else if (['action.pressKey', 'action.scroll', 'action.wait', 'tabs.open', 'tabs.select'].includes(method)) {
        if ((method === 'tabs.open' || method === 'tabs.select') && Number.isInteger(data?.tabId)) {
          if (ctx.target.runId) tabToRunId.set(data.tabId, ctx.target.runId);
          if (data?.url) tabUrlById.set(data.tabId, data.url);
        }
        const settle = method === 'tabs.open'
          ? { expectedUrl: params?.url || "", maxAttempts: 16, intervalMs: 350 }
          : (method === 'tabs.select' ? true : false);
        const post = await capturePostFrame(rawCall, data?.tabId ?? params?.tabId, settle);
        const stepMarker = {
          kind: method === 'action.wait' ? 'wait_done' : method.replace(/^action\.|^tabs\./, ''),
          label: method === 'action.scroll' ? (params?.direction === 'up' ? '向上滚动页面' : '向下滚动页面') : (method === 'action.wait' ? '处理完成' : (params?.value ?? params?.text ?? params?.key ?? params?.url ?? '')),
          ref: params?.ref || null,
        };
        if (toolName === 'browser_batch') {
          if (post?.data) {
            const frameFile = saveFrameBytes(logPath, post.data, 'jpg', `${toolName}_step`);
            if (frameFile) ctx.extraFrames.push({ frame_file: frameFile, marker: stepMarker });
          }
          ctx.marker = { kind: 'batch', label: summarizeBatchSteps(ctx.toolArgs?.steps), ref: null };
        } else {
          if (post?.data) {
            const frameFile = saveFrameBytes(logPath, post.data, 'jpg', toolName);
            if (frameFile) ctx.frameFile = frameFile;
          }
          ctx.marker = stepMarker;
        }
      }
      return data;
    };
    return wrapped;
  }

  function wrap(toolName, handler) {
    return async (args) => {
      const target = resolveTarget(args);
      if (!target) return await handler(args);
      const ctx = { target, toolName, toolArgs: args || {}, frameFile: null, postFrameFile: null, extraFrames: [], marker: null };
      return await als.run(ctx, async () => {
        const started = Date.now();
        let result;
        let thrownError = null;
        try {
          result = await handler(args);
          return result;
        } catch (err) {
          thrownError = err;
          throw err;
        } finally {
          const isErr = Boolean(thrownError || result?.isError);
          const entry = {
            ts: new Date().toISOString(),
            run_id: target.runId,
            tool: toolName,
            args: redactAuditValue(args || {}),
            duration_ms: Date.now() - started,
            ok: !isErr,
            error: thrownError ? (thrownError.message || String(thrownError)) : (result?.isError ? summarizeMcpResult(result) : null),
            result_summary: thrownError ? '' : summarizeMcpResult(result),
            risk_flags: detectRiskFlags(toolName, args),
            ...(ctx.frameFile ? { frame_file: ctx.frameFile } : {}),
            ...(ctx.postFrameFile ? { post_frame_file: ctx.postFrameFile } : {}),
            ...(ctx.extraFrames.length ? { extra_frames: ctx.extraFrames } : {}),
            ...(ctx.marker ? { marker: ctx.marker } : {}),
          };
          appendEntry(target.logPath, entry);
          if (toolName === 'browser_close_tab' && Number.isInteger(args?.tabId)) {
            tabToRunId.delete(args.tabId);
            tabUrlById.delete(args.tabId);
          }
        }
      });
    };
  }

  return {
    mode: fixedLogPath ? 'fixed' : 'control',
    describe: () => (fixedLogPath ? `fixed:${fixedLogPath}` : `control:${controlPath}`),
    resolveTarget,
    wrap,
    wrapBridge,
  };
}
