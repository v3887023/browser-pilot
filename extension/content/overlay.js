(() => {
  if (window.__BROWSER_PILOT_OVERLAY_INSTALLED__) {
    return;
  }
  window.__BROWSER_PILOT_OVERLAY_INSTALLED__ = true;

  const ROOT_ID = '__browser-pilot-root__';
  const FAVICON_MARKER = 'browser-pilot-favicon';
  const LEGACY_FAVICON_MARKER = 'browser-copilot-favicon';
  const CURSOR_SIZE = 26;
  // Pointer tip inside the 26x26 SVG (path tip ~3.2/18 * 26 = 4.6px)
  const CURSOR_HOTSPOT = 4.6;
  const BASE_ROTATION = -44;
  const LONG_MOVE_THRESHOLD = 196;
  const IS_TOP_FRAME = window.top === window.self;

  const state = {
    host: null,
    shadow: null,
    frameEl: null,
    frameAnim: null,
    cursorEl: null,
    highlightEl: null,
    statusBarEl: null,
    statusTextEl: null,
    lastX: Math.round(window.innerWidth * 0.58),
    lastY: Math.round(window.innerHeight * 0.55),
    highlightTimer: null,
    statusTimer: null,
    rootObserver: null,
    rafId: null,
    sim: null,
    arriveResolver: null,
    cleanedUp: false,
    epoch: 0,
    port: null,
  };

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function clamp(val, min, max) {
    return Math.min(max, Math.max(min, val));
  }

  function lerp(a, b, t) {
    return a + (b - a) * t;
  }

  function wrapAngle(deg) {
    let a = deg % 360;
    if (a > 180) a -= 360;
    if (a < -180) a += 360;
    return a;
  }

  function angleDiff(fromDeg, toDeg) {
    let d = toDeg - fromDeg;
    while (d > 180) d -= 360;
    while (d < -180) d += 360;
    return d;
  }

  function makeSpring(value, target, { response = 0.2, dampingFraction = 0.85 } = {}) {
    return {
      value,
      target,
      velocity: 0,
      response,
      dampingFraction,
    };
  }

  function stepSpring(s, dt) {
    if (dt <= 0) return;
    const omega = (2 * Math.PI) / Math.max(0.01, s.response);
    const zeta = clamp(s.dampingFraction, 0.05, 1.5);
    const x = s.value - s.target;
    const v = s.velocity;

    if (Math.abs(x) < 0.001 && Math.abs(v) < 0.005) {
      s.value = s.target;
      s.velocity = 0;
      return;
    }

    const subSteps = Math.max(1, Math.ceil(dt / (1 / 240)));
    const h = dt / subSteps;
    for (let i = 0; i < subSteps; i++) {
      const accel = -2 * zeta * omega * s.velocity - omega * omega * (s.value - s.target);
      s.velocity += accel * h;
      s.value += s.velocity * h;
    }
  }

  function snapSpring(s, val) {
    s.value = val;
    s.target = val;
    s.velocity = 0;
  }

  function isSpringSettled(s, eps = 0.01) {
    return Math.abs(s.value - s.target) <= eps && Math.abs(s.velocity) <= eps * 5;
  }

  function evalBezier(path, t) {
    const u = 1 - t;
    const p0 = path.p0;
    const p1 = path.p1;
    const p2 = path.p2;
    const p3 = path.p3;
    const point = {
      x: u * u * u * p0.x + 3 * u * u * t * p1.x + 3 * u * t * t * p2.x + t * t * t * p3.x,
      y: u * u * u * p0.y + 3 * u * u * t * p1.y + 3 * u * t * t * p2.y + t * t * t * p3.y,
    };
    const dx = 3 * u * u * (p1.x - p0.x) + 6 * u * t * (p2.x - p1.x) + 3 * t * t * (p3.x - p2.x);
    const dy = 3 * u * u * (p1.y - p0.y) + 6 * u * t * (p2.y - p1.y) + 3 * t * t * (p3.y - p2.y);
    return { point, tangent: { x: dx, y: dy } };
  }

  function ensureSim(pt) {
    if (!state.sim) {
      state.sim = {
        point: { ...pt },
        posX: makeSpring(pt.x, pt.x, { response: 0.19, dampingFraction: 0.9 }),
        posY: makeSpring(pt.y, pt.y, { response: 0.19, dampingFraction: 0.9 }),
        rotation: makeSpring(0, 0, { response: 0.12, dampingFraction: 0.9 }),
        scootAxis: makeSpring(0, 0, { response: 0.12, dampingFraction: 0.9 }),
        scootRot: makeSpring(0, 0, { response: 0.12, dampingFraction: 0.86 }),
        scootStretch: makeSpring(1, 1, { response: 0.12, dampingFraction: 0.86 }),
        stretch: makeSpring(1, 1, { response: 0.12, dampingFraction: 0.86 }),
        visibility: makeSpring(0, 0, { response: 0.2, dampingFraction: 0.85 }),
        clickScale: makeSpring(1, 1, { response: 0.12, dampingFraction: 0.58 }),
        clickTilt: makeSpring(0, 0, { response: 0.12, dampingFraction: 0.58 }),
        motion: null,
        thinkStartedAt: null,
        idleStartedAt: null,
        lastFrameAt: performance.now(),
      };
    }
    return state.sim;
  }

  function renderSim(now) {
    const sim = state.sim;
    if (!sim || !state.cursorEl) return;

    const vis = clamp(sim.visibility.value, 0, 1);
    const scale = lerp(0.4, 1, vis) * sim.clickScale.value;
    const blur = lerp(5, 0, vis);
    const scootStretch = clamp(sim.scootStretch.value, 0.72, 1);

    // Arrival "think wobble" (1.41s, ±12.5°) followed by gentle continuous idle breathing (±3.5° + ±1.2px float)
    let wobble = 0;
    let idleFloatY = 0;
    if (sim.thinkStartedAt != null) {
      const elapsed = (now - sim.thinkStartedAt) / 1000;
      const totalDur = 1.41;
      if (elapsed >= totalDur) {
        sim.thinkStartedAt = null;
        sim.idleStartedAt = now;
      } else {
        const env = Math.sin((elapsed / totalDur) * Math.PI);
        wobble = Math.sin((elapsed / 0.66) * Math.PI * 2) * env * 12.5;
      }
    } else if (!sim.motion && sim.idleStartedAt != null && vis > 0.85 && document.visibilityState !== 'hidden') {
      const idleSec = (now - sim.idleStartedAt) / 1000;
      wobble = Math.sin((idleSec / 2.8) * Math.PI * 2) * 3.5;
      idleFloatY = Math.sin((idleSec / 2.4) * Math.PI * 2) * 1.2;
    }

    const x = sim.point.x - CURSOR_HOTSPOT;
    const y = sim.point.y - CURSOR_HOTSPOT + idleFloatY;
    const transforms = [`translate3d(${x.toFixed(2)}px, ${y.toFixed(2)}px, 0)`];

    if (Math.abs(sim.scootAxis.value) > 0.01 || Math.abs(scootStretch - 1) > 0.002) {
      transforms.push(
        `rotate(${sim.scootAxis.value.toFixed(2)}deg)`,
        `scale(1, ${scootStretch.toFixed(3)})`,
        `rotate(${(-sim.scootAxis.value).toFixed(2)}deg)`
      );
    }

    const totalRot = wrapAngle(sim.rotation.value + sim.scootRot.value + wobble + sim.clickTilt.value);
    transforms.push(
      `rotate(${totalRot.toFixed(2)}deg)`,
      `scale(${(sim.stretch.value * scale).toFixed(3)}, ${scale.toFixed(3)})`
    );

    state.cursorEl.style.transform = transforms.join(' ');
    state.cursorEl.style.opacity = vis.toFixed(3);
    state.cursorEl.style.filter = blur > 0.05
      ? `blur(${blur.toFixed(2)}px) drop-shadow(0 0 6px rgba(56, 189, 248, 0.88)) drop-shadow(0 0 15px rgba(14, 165, 233, 0.46))`
      : 'drop-shadow(0 0 6px rgba(56, 189, 248, 0.88)) drop-shadow(0 0 15px rgba(14, 165, 233, 0.46))';
  }

  function simHasWork(sim) {
    if (!sim) return false;
    if (state.cleanedUp) {
      return !isSpringSettled(sim.visibility, 0.01);
    }
    const keepBreathing = sim.visibility.target > 0 && document.visibilityState !== 'hidden';
    return Boolean(
      keepBreathing ||
      sim.motion ||
      sim.thinkStartedAt != null ||
      !isSpringSettled(sim.posX, 0.3) ||
      !isSpringSettled(sim.posY, 0.3) ||
      !isSpringSettled(sim.rotation, 0.3) ||
      !isSpringSettled(sim.scootAxis, 0.3) ||
      !isSpringSettled(sim.scootRot, 0.3) ||
      !isSpringSettled(sim.scootStretch, 0.005) ||
      !isSpringSettled(sim.stretch, 0.005) ||
      !isSpringSettled(sim.visibility, 0.01) ||
      !isSpringSettled(sim.clickScale, 0.005) ||
      !isSpringSettled(sim.clickTilt, 0.2)
    );
  }

  function tickSim(now) {
    state.rafId = null;
    const sim = state.sim;
    if (!sim || !state.host?.isConnected) return;

    const dt = clamp((now - sim.lastFrameAt) / 1000, 1 / 240, 0.05);
    sim.lastFrameAt = now;

    if (sim.motion) {
      sim.thinkStartedAt = null;
      sim.idleStartedAt = null;
      const m = sim.motion;
      stepSpring(m.progress, dt);
      const t = clamp(m.progress.value, 0, 1);

      if (m.mode === 'bezier') {
        const { point, tangent } = evalBezier(m.path, t);
        sim.posX.target = point.x;
        sim.posY.target = point.y;
        const speed = Math.hypot(tangent.x, tangent.y);
        const tangentRot = speed > 0.5 ? wrapAngle((Math.atan2(tangent.y, tangent.x) * 180) / Math.PI - BASE_ROTATION) : 0;
        sim.rotation.target = sim.rotation.value + angleDiff(sim.rotation.value, tangentRot * 0.45);
        sim.scootAxis.target = sim.scootAxis.value + angleDiff(sim.scootAxis.value, 0);
        sim.scootStretch.target = 1;
        sim.scootRot.target = 0;

        const prevPt = { ...sim.point };
        stepSpring(sim.posX, dt);
        stepSpring(sim.posY, dt);
        sim.point = { x: sim.posX.value, y: sim.posY.value };
        const realSpeed = Math.hypot(sim.point.x - prevPt.x, sim.point.y - prevPt.y) / Math.max(dt, 1 / 240);
        sim.stretch.target = clamp(1 - realSpeed / 5500, 0.72, 1);

        if (t >= 0.995 && Math.hypot(sim.point.x - m.end.x, sim.point.y - m.end.y) <= 1.2) {
          sim.motion = null;
          sim.posX.target = m.end.x;
          sim.posY.target = m.end.y;
          sim.rotation.target = sim.rotation.value + angleDiff(sim.rotation.value, 0);
          sim.stretch.target = 1;
          sim.thinkStartedAt = now;
          if (state.arriveResolver) {
            const r = state.arriveResolver;
            state.arriveResolver = null;
            r();
          }
        }
      } else {
        sim.posX.target = m.end.x;
        sim.posY.target = m.end.y;
        sim.scootAxis.target = sim.scootAxis.value + angleDiff(sim.scootAxis.value, m.axisDeg);
        sim.rotation.target = sim.rotation.value + angleDiff(sim.rotation.value, 0);

        stepSpring(sim.posX, dt);
        stepSpring(sim.posY, dt);
        sim.point = { x: sim.posX.value, y: sim.posY.value };

        const dx = m.end.x - m.start.x;
        const dy = m.end.y - m.start.y;
        const lenSq = dx * dx + dy * dy;
        const frac = lenSq < 1 ? 1 : clamp(((sim.point.x - m.start.x) * dx + (sim.point.y - m.start.y) * dy) / lenSq, 0, 1);
        const arc = Math.sin(frac * Math.PI);
        sim.stretch.target = 1;
        sim.scootStretch.target = 1 - 0.16 * arc;
        sim.scootRot.target = m.wagDeg * arc;

        if (t >= 0.995 && Math.hypot(sim.point.x - m.end.x, sim.point.y - m.end.y) <= 1.2) {
          sim.motion = null;
          sim.scootStretch.target = 1;
          sim.scootRot.target = 0;
          sim.scootAxis.target = sim.scootAxis.value + angleDiff(sim.scootAxis.value, 0);
          sim.thinkStartedAt = now;
          if (state.arriveResolver) {
            const r = state.arriveResolver;
            state.arriveResolver = null;
            r();
          }
        }
      }
    } else {
      sim.stretch.target = 1;
      sim.scootStretch.target = 1;
      sim.scootRot.target = 0;
      stepSpring(sim.posX, dt);
      stepSpring(sim.posY, dt);
      sim.point = { x: sim.posX.value, y: sim.posY.value };
    }

    stepSpring(sim.rotation, dt);
    stepSpring(sim.scootAxis, dt);
    stepSpring(sim.scootRot, dt);
    stepSpring(sim.scootStretch, dt);
    stepSpring(sim.stretch, dt);
    stepSpring(sim.visibility, dt);
    stepSpring(sim.clickScale, dt);
    stepSpring(sim.clickTilt, dt);

    renderSim(now);

    if (simHasWork(sim)) {
      state.rafId = requestAnimationFrame(tickSim);
    }
  }

  function kickSim() {
    if (!state.sim) return;
    state.sim.lastFrameAt = performance.now();
    if (state.rafId == null) {
      state.rafId = requestAnimationFrame(tickSim);
    }
  }

  function installRootObserver() {
    if (state.rootObserver || !document.documentElement) return;
    state.rootObserver = new MutationObserver(() => {
      if (state.cleanedUp) return;
      if (state.host && !state.host.isConnected && document.documentElement) {
        document.documentElement.appendChild(state.host);
        kickSim();
      }
    });
    state.rootObserver.observe(document.documentElement, { childList: true });
  }

  function ensureOverlayPort() {
    if (state.port || !chrome.runtime?.id) return;
    try {
      const port = chrome.runtime.connect({ name: 'browser-pilot-overlay' });
      state.port = port;
      port.onDisconnect.addListener(async () => {
        if (state.port === port) {
          state.port = null;
        }
        if (state.cleanedUp) return;
        if (!chrome.runtime?.id) {
          performCleanup({ immediate: true });
          return;
        }
        try {
          const res = await chrome.runtime.sendMessage({ type: 'IS_TAB_ATTACHED' });
          if (state.cleanedUp) return;
          if (!res?.attached) {
            performCleanup();
          } else {
            ensureOverlayPort();
          }
        } catch {
          performCleanup({ immediate: true });
        }
      });
    } catch {
      // Ignore if extension context is invalidated
    }
  }

  function ensureRoot() {
    if (state.host && document.documentElement.contains(state.host)) {
      ensureOverlayPort();
      return;
    }

    for (const stale of document.querySelectorAll(`#${ROOT_ID}`)) {
      stale.remove();
    }

    state.cleanedUp = false;
    ensureOverlayPort();
    const host = document.createElement('div');
    host.id = ROOT_ID;
    host.setAttribute('aria-hidden', 'true');
    host.style.cssText = [
      'all: initial',
      'position: fixed',
      'inset: 0',
      'width: 100vw',
      'height: 100vh',
      'pointer-events: none',
      'z-index: 2147483647',
      'overflow: hidden',
      'margin: 0',
      'padding: 0',
      'border: 0',
      'background: transparent',
      'transition: opacity 180ms ease',
    ].join(' !important; ') + ' !important;';

    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `
      <style>
        :host {
          all: initial;
          pointer-events: none !important;
        }
        * {
          box-sizing: border-box;
          pointer-events: none !important;
          user-select: none !important;
        }
        .bc-layer {
          position: fixed;
          inset: 0;
          width: 100vw;
          height: 100vh;
          overflow: hidden;
          font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        }
        @media print {
          .bc-layer {
            display: none !important;
          }
        }
        .bc-frame {
          position: fixed;
          inset: 0;
          background:
            radial-gradient(ellipse 76% 14px at 50% 0%, rgba(2, 132, 199, 0.80), rgba(14, 165, 233, 0.30) 52%, transparent 100%),
            radial-gradient(ellipse 76% 14px at 50% 100%, rgba(2, 132, 199, 0.72), rgba(14, 165, 233, 0.26) 52%, transparent 100%),
            radial-gradient(ellipse 14px 76% at 0% 50%, rgba(2, 132, 199, 0.72), rgba(14, 165, 233, 0.26) 52%, transparent 100%),
            radial-gradient(ellipse 14px 76% at 100% 50%, rgba(2, 132, 199, 0.72), rgba(14, 165, 233, 0.26) 52%, transparent 100%);
          box-shadow:
            inset 0 0 0 2px rgba(2, 132, 199, 0.45),
            inset 0 0 18px rgba(14, 165, 233, 0.30),
            inset 0 0 42px rgba(37, 99, 235, 0.14);
          opacity: 0.6;
          will-change: opacity, box-shadow;
        }
        .bc-highlight {
          position: fixed;
          left: 0;
          top: 0;
          border-radius: 7px;
          border: 2px solid rgba(56, 189, 248, 0.85);
          background: rgba(56, 189, 248, 0.10);
          box-shadow: 0 0 0 1px rgba(14, 165, 233, 0.3), 0 0 14px rgba(56, 189, 248, 0.28);
          opacity: 0;
          transition: opacity 150ms ease, transform 150ms ease, width 150ms ease, height 150ms ease;
        }
        .bc-highlight.visible {
          opacity: 1;
        }
        .bc-highlight.input-mode {
          border-color: rgba(168, 85, 247, 0.88);
          background: rgba(168, 85, 247, 0.10);
          box-shadow: 0 0 0 2px rgba(168, 85, 247, 0.24), 0 0 16px rgba(168, 85, 247, 0.3);
        }
        .bc-cursor {
          position: fixed;
          left: 0;
          top: 0;
          width: ${CURSOR_SIZE}px;
          height: ${CURSOR_SIZE}px;
          transform-origin: ${CURSOR_HOTSPOT}px ${CURSOR_HOTSPOT}px;
          opacity: 0;
          will-change: transform, opacity, filter;
        }
        .bc-cursor svg {
          width: ${CURSOR_SIZE}px;
          height: ${CURSOR_SIZE}px;
          display: block;
        }
        .bc-ripple {
          position: fixed;
          width: 14px;
          height: 14px;
          margin-left: -7px;
          margin-top: -7px;
          border-radius: 50%;
          border: 2px solid #38bdf8;
          background: rgba(56, 189, 248, 0.25);
          animation: bc-ripple-anim 420ms cubic-bezier(0.16, 1, 0.3, 1) forwards;
        }
        @keyframes bc-ripple-anim {
          0% { transform: scale(0.6); opacity: 0.95; }
          100% { transform: scale(3.1); opacity: 0; }
        }
        .bc-status {
          position: fixed;
          right: 16px;
          bottom: 16px;
          display: inline-flex;
          align-items: center;
          gap: 8px;
          padding: 7px 12px;
          border-radius: 999px;
          background: rgba(15, 23, 42, 0.88);
          backdrop-filter: blur(8px);
          color: #f1f5f9;
          border: 1px solid rgba(56, 189, 248, 0.42);
          box-shadow: 0 8px 24px rgba(2, 6, 23, 0.32);
          font-size: 12px;
          font-weight: 500;
          opacity: 0;
          transform: translateY(6px);
          transition: opacity 150ms ease, transform 150ms ease;
        }
        .bc-status.visible {
          opacity: 1;
          transform: translateY(0);
        }
        .bc-dot {
          width: 8px;
          height: 8px;
          border-radius: 50%;
          background: #38bdf8;
          box-shadow: 0 0 8px #38bdf8;
          animation: bc-pulse 1.3s ease-in-out infinite;
        }
        @keyframes bc-pulse {
          0%, 100% { opacity: 1; transform: scale(1); }
          50% { opacity: 0.55; transform: scale(0.8); }
        }
      </style>
      <div class="bc-layer" id="bc-layer" aria-hidden="true">
        <div class="bc-frame" id="bc-frame"></div>
        <div class="bc-highlight" id="bc-highlight"></div>
        <div class="bc-cursor" id="bc-cursor">
          <svg viewBox="0 0 18 18" fill="none">
            <path
              d="M3.04536 4.45259C2.7582 3.60299 3.60299 2.7582 4.45259 3.04536L14.1828 6.33403C15.1637 6.66558 15.0872 8.08006 14.0715 8.39045L10.2994 9.54319C9.93919 9.65327 9.65327 9.93919 9.54319 10.2994L8.39046 14.0715C8.08007 15.0872 6.66558 15.1637 6.33404 14.1828L3.04536 4.45259Z"
              fill="#0ea5e9"
              stroke="#ffffff"
              stroke-width="1.35"
              stroke-linejoin="round"
            />
          </svg>
        </div>
        <div class="bc-status" id="bc-status">
          <span class="bc-dot"></span>
          <span id="bc-status-text">Browser Pilot 正在操作…</span>
        </div>
      </div>
    `;

    (document.documentElement || document.body).appendChild(host);
    state.host = host;
    state.shadow = shadow;
    state.frameEl = shadow.getElementById('bc-frame');
    state.cursorEl = shadow.getElementById('bc-cursor');
    state.highlightEl = shadow.getElementById('bc-highlight');
    state.statusBarEl = shadow.getElementById('bc-status');
    state.statusTextEl = shadow.getElementById('bc-status-text');

    if (!IS_TOP_FRAME && state.cursorEl) {
      state.cursorEl.style.display = 'none';
    }

    if (state.frameEl && typeof state.frameEl.animate === 'function') {
      state.frameAnim = state.frameEl.animate(
        [
          {
            opacity: 0.55,
            boxShadow:
              'inset 0 0 0 1.5px rgba(2, 132, 199, 0.34), inset 0 0 14px rgba(14, 165, 233, 0.22), inset 0 0 32px rgba(37, 99, 235, 0.09)',
          },
          {
            opacity: 1,
            boxShadow:
              'inset 0 0 0 2.5px rgba(2, 132, 199, 0.62), inset 0 0 24px rgba(14, 165, 233, 0.42), inset 0 0 54px rgba(37, 99, 235, 0.20)',
          },
        ],
        {
          duration: 2000,
          direction: 'alternate',
          easing: 'ease-in-out',
          iterations: Infinity,
        }
      );
      state.frameAnim.finished?.catch(() => {});
    }

    installRootObserver();
    ensureSim({ x: state.lastX, y: state.lastY });
    renderSim(performance.now());
  }

  function showInitialCursor() {
    if (!IS_TOP_FRAME) return;
    ensureRoot();
    const sim = ensureSim({ x: state.lastX, y: state.lastY });
    sim.visibility.target = 1;
    if (!sim.motion && sim.thinkStartedAt == null) {
      sim.thinkStartedAt = performance.now();
    }
    kickSim();
  }

  function showStatus(text, autoHideMs = 0) {
    ensureRoot();
    if (state.statusTimer) {
      clearTimeout(state.statusTimer);
      state.statusTimer = null;
    }
    state.statusTextEl.textContent = text || 'Browser Pilot 正在操作…';
    state.statusBarEl.classList.add('visible');
    if (autoHideMs > 0) {
      state.statusTimer = setTimeout(() => {
        state.statusBarEl?.classList.remove('visible');
      }, autoHideMs);
    }
  }

  function showHighlight(rect, inputMode = false) {
    if (!rect || rect.width <= 0 || rect.height <= 0) return;
    ensureRoot();
    if (state.highlightTimer) {
      clearTimeout(state.highlightTimer);
      state.highlightTimer = null;
    }
    const el = state.highlightEl;
    el.style.transform = `translate3d(${Math.round(rect.left)}px, ${Math.round(rect.top)}px, 0)`;
    el.style.width = `${Math.round(rect.width)}px`;
    el.style.height = `${Math.round(rect.height)}px`;
    el.classList.toggle('input-mode', Boolean(inputMode));
    el.classList.add('visible');
  }

  function clearHighlight() {
    if (state.highlightTimer) {
      clearTimeout(state.highlightTimer);
      state.highlightTimer = null;
    }
    state.highlightEl?.classList.remove('visible', 'input-mode');
  }

  async function moveCursor(x, y) {
    if (!IS_TOP_FRAME) return;
    ensureRoot();
    const target = {
      x: clamp(Number(x) || 0, 0, window.innerWidth),
      y: clamp(Number(y) || 0, 0, window.innerHeight),
    };
    const sim = ensureSim({ x: state.lastX, y: state.lastY });
    state.lastX = target.x;
    state.lastY = target.y;

    // Keep cursor continuously visible while attached (only hides on cleanup/release)
    sim.visibility.target = 1;

    if (document.visibilityState === 'hidden') {
      sim.motion = null;
      snapSpring(sim.posX, target.x);
      snapSpring(sim.posY, target.y);
      snapSpring(sim.visibility, 1);
      sim.point = { ...target };
      renderSim(performance.now());
      return;
    }

    const start = { ...sim.point };
    const dx = target.x - start.x;
    const dy = target.y - start.y;
    const distance = Math.hypot(dx, dy);

    if (distance < 1.5) {
      sim.motion = null;
      sim.posX.target = target.x;
      sim.posY.target = target.y;
      sim.thinkStartedAt = performance.now();
      kickSim();
      return;
    }

    if (distance > LONG_MOVE_THRESHOLD) {
      const perpX = -dy / distance;
      const perpY = dx / distance;
      const arc = clamp(distance * 0.18, 16, 56);
      const path = {
        p0: start,
        p1: { x: start.x + dx * 0.38 + perpX * arc, y: start.y + dy * 0.38 + perpY * arc },
        p2: { x: target.x - dx * 0.18 + perpX * arc * 0.55, y: target.y - dy * 0.18 + perpY * arc * 0.55 },
        p3: target,
      };
      const response = clamp((distance / 1400) * 0.85, 0.14, 0.36);
      sim.posX.response = 0.055;
      sim.posY.response = 0.055;
      sim.posX.dampingFraction = 0.85;
      sim.posY.dampingFraction = 0.85;
      sim.motion = {
        mode: 'bezier',
        path,
        end: target,
        progress: makeSpring(0, 1, { response, dampingFraction: 0.9 }),
      };
    } else {
      const axisDeg = (Math.atan2(dy, dx) * 180) / Math.PI;
      const wagDeg = clamp((dx / Math.max(1, distance)) * 0.75 + (-dy / Math.max(1, distance)) * 0.62, -1, 1) * 32;
      sim.posX.response = 0.16;
      sim.posY.response = 0.16;
      sim.posX.dampingFraction = 0.84;
      sim.posY.dampingFraction = 0.84;
      sim.motion = {
        mode: 'scoot',
        start,
        end: target,
        axisDeg,
        wagDeg,
        progress: makeSpring(0, 1, { response: 0.15, dampingFraction: 0.9 }),
      };
    }

    if (state.arriveResolver) {
      const old = state.arriveResolver;
      state.arriveResolver = null;
      old();
    }

    await new Promise((resolve) => {
      const fallbackTimer = setTimeout(() => {
        if (state.arriveResolver === wrapped) {
          state.arriveResolver = null;
          resolve();
        }
      }, 420);
      const wrapped = () => {
        clearTimeout(fallbackTimer);
        resolve();
      };
      state.arriveResolver = wrapped;
      kickSim();
    });
  }

  async function playClickSpring(x, y) {
    if (!IS_TOP_FRAME || !state.host?.isConnected || document.visibilityState === 'hidden') return;
    const sim = ensureSim({ x, y });
    sim.clickScale.target = 0.76;
    sim.clickTilt.target = -6;
    spawnRipple(x, y);
    kickSim();

    await sleep(50);
    if (state.sim) {
      state.sim.clickScale.target = 1;
      state.sim.clickTilt.target = 0;
      kickSim();
    }
  }

  function spawnRipple(x, y) {
    ensureRoot();
    const layer = state.shadow.getElementById('bc-layer');
    const ripple = document.createElement('div');
    ripple.className = 'bc-ripple';
    ripple.style.left = `${x}px`;
    ripple.style.top = `${y}px`;
    layer.appendChild(ripple);
    setTimeout(() => ripple.remove(), 440);
  }

  let pendingFaviconRestores = [];

  function isPilotFaviconHref(href) {
    if (typeof href !== 'string' || !href.startsWith('data:image/svg+xml')) {
      return false;
    }
    try {
      const decoded = decodeURIComponent(href);
      return (
        href.includes(FAVICON_MARKER) ||
        decoded.includes(FAVICON_MARKER) ||
        href.includes(LEGACY_FAVICON_MARKER) ||
        decoded.includes(LEGACY_FAVICON_MARKER)
      );
    } catch {
      return false;
    }
  }

  function flushPendingFaviconRestores() {
    const items = pendingFaviconRestores;
    pendingFaviconRestores = [];
    for (const item of items) {
      if (item.created || isPilotFaviconHref(item.link.getAttribute('href'))) {
        item.link.remove();
      } else if (item.link.rel === 'apple-touch-icon') {
        item.link.rel = item.origRel;
      }
    }
  }

  function installFaviconBadge(href) {
    if (!IS_TOP_FRAME || !href) return;

    flushPendingFaviconRestores();

    const links = Array.from(document.querySelectorAll('link[rel~="icon"], link[rel="shortcut icon"]'));
    if (links.length > 0) {
      for (const link of links) {
        const cur = link.getAttribute('href') || '';
        if (!isPilotFaviconHref(cur) && link.dataset.bcBadge !== '1') {
          if (link.hasAttribute('href')) {
            link.dataset.bcOrigHref = cur;
          } else {
            link.dataset.bcNoOrigHref = '1';
          }
          if (link.hasAttribute('type')) {
            link.dataset.bcOrigType = link.getAttribute('type') || '';
          } else {
            link.dataset.bcNoOrigType = '1';
          }
          link.dataset.bcOrigRel = link.getAttribute('rel') || 'icon';
        }
        link.dataset.bcBadge = '1';
        link.type = 'image/svg+xml';
        link.href = href;
      }
    } else {
      const link = document.createElement('link');
      link.rel = 'icon';
      link.type = 'image/svg+xml';
      link.dataset.bcBadge = '1';
      link.dataset.bcCreated = '1';
      link.href = href;
      (document.head || document.documentElement).prepend(link);
    }
  }

  function restoreFaviconBadge() {
    const allLinks = Array.from(
      document.querySelectorAll('link[data-bc-badge="1"], link[rel~="icon"], link[rel="shortcut icon"]')
    );
    const seen = new Set();
    for (const link of allLinks) {
      if (seen.has(link)) continue;
      seen.add(link);
      const cur = link.getAttribute('href') || '';
      if (link.dataset.bcBadge !== '1' && !isPilotFaviconHref(cur)) continue;

      const created =
        link.dataset.bcCreated === '1' ||
        (!link.dataset.bcOrigHref && link.dataset.bcNoOrigHref !== '1' && isPilotFaviconHref(cur));
      const origRel = link.dataset.bcOrigRel || link.getAttribute('rel') || 'icon';

      pendingFaviconRestores.push({ link, origRel, created });
      // Force Blink's FaviconDriver to drop the SVG badge immediately via rel change
      link.rel = 'apple-touch-icon';

      if (!created) {
        if (link.dataset.bcNoOrigHref === '1') {
          link.removeAttribute('href');
        } else if (typeof link.dataset.bcOrigHref === 'string') {
          link.href = link.dataset.bcOrigHref;
        }
        if (link.dataset.bcNoOrigType === '1') {
          link.removeAttribute('type');
        } else if (typeof link.dataset.bcOrigType === 'string') {
          link.type = link.dataset.bcOrigType;
        }
      }

      delete link.dataset.bcBadge;
      delete link.dataset.bcCreated;
      delete link.dataset.bcOrigHref;
      delete link.dataset.bcNoOrigHref;
      delete link.dataset.bcOrigType;
      delete link.dataset.bcNoOrigType;
      delete link.dataset.bcOrigRel;
    }

    return new Promise((resolve) => {
      setTimeout(() => {
        flushPendingFaviconRestores();
        resolve();
      }, 0);
    });
  }

  async function performCleanup({ immediate = false } = {}) {
    const cleanupEpoch = ++state.epoch;
    state.cleanedUp = true;
    state.rootObserver?.disconnect();
    state.rootObserver = null;

    const port = state.port;
    state.port = null;
    try {
      port?.disconnect();
    } catch {
      // Ignore
    }

    if (state.arriveResolver) {
      const r = state.arriveResolver;
      state.arriveResolver = null;
      r();
    }

    const faviconRestorePromise = restoreFaviconBadge();
    if (state.statusTimer) {
      clearTimeout(state.statusTimer);
      state.statusTimer = null;
    }
    clearHighlight();
    if (state.sim) {
      state.sim.visibility.target = 0;
      kickSim();
    }
    if (!immediate && state.host) {
      state.host.style.opacity = '0';
      await sleep(190);
    } else {
      await faviconRestorePromise;
    }
    if (state.epoch !== cleanupEpoch) {
      return;
    }
    if (state.rafId != null) {
      cancelAnimationFrame(state.rafId);
      state.rafId = null;
    }
    state.frameAnim?.cancel();
    state.frameAnim = null;
    if (state.host) {
      state.host.remove();
    }
    for (const stale of document.querySelectorAll(`#${ROOT_ID}`)) {
      stale.remove();
    }
    state.host = null;
    state.shadow = null;
    state.frameEl = null;
    state.cursorEl = null;
    state.highlightEl = null;
    state.statusBarEl = null;
    state.statusTextEl = null;
    state.sim = null;
  }

  async function handleAction(msg) {
    switch (msg.action) {
      case 'showFrame': {
        if (state.cleanedUp) state.epoch++;
        ensureRoot();
        showInitialCursor();
        return { ok: true };
      }
      case 'setFavicon': {
        if (state.cleanedUp) {
          return { ok: true, ignored: true };
        }
        ensureOverlayPort();
        installFaviconBadge(msg.href);
        return { ok: true };
      }
      case 'showStatus': {
        if (state.cleanedUp) state.epoch++;
        showStatus(msg.text, msg.autoHideMs || 0);
        showInitialCursor();
        return { ok: true };
      }
      case 'hover': {
        if (state.cleanedUp) state.epoch++;
        showStatus(msg.statusText || 'Browser Pilot 正在悬停…');
        if (msg.rect) {
          showHighlight(msg.rect, false);
        }
        await moveCursor(msg.x, msg.y);
        return { ok: true };
      }
      case 'moveAndClick': {
        if (state.cleanedUp) state.epoch++;
        const opEpoch = state.epoch;
        showStatus(msg.statusText || 'Browser Pilot 正在操作…');
        if (msg.rect) {
          showHighlight(msg.rect, false);
        }
        await moveCursor(msg.x, msg.y);
        if (state.cleanedUp || state.epoch !== opEpoch) {
          return { ok: true, cancelled: true };
        }
        await playClickSpring(msg.x, msg.y);
        if (state.cleanedUp || state.epoch !== opEpoch) {
          return { ok: true, cancelled: true };
        }
        if (state.highlightTimer) clearTimeout(state.highlightTimer);
        state.highlightTimer = setTimeout(() => {
          state.highlightEl?.classList.remove('visible');
        }, 420);
        return { ok: true };
      }
      case 'highlightInput': {
        if (state.cleanedUp) state.epoch++;
        showStatus(msg.statusText || 'Browser Pilot 正在输入…');
        if (msg.rect) {
          showHighlight(msg.rect, true);
        }
        if (msg.x !== undefined && msg.y !== undefined) {
          await moveCursor(msg.x, msg.y);
        }
        return { ok: true };
      }
      case 'clearHighlight': {
        clearHighlight();
        return { ok: true };
      }
      case 'setVisibility': {
        if (state.host) {
          state.host.style.setProperty('display', msg.visible ? 'block' : 'none', 'important');
        }
        return { ok: true };
      }
      case 'cleanup': {
        await performCleanup();
        return { ok: true };
      }
      default:
        return { ok: false, error: `Unknown overlay action: ${msg.action}` };
    }
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || message.channel !== 'browser-pilot-overlay') {
      return false;
    }
    (async () => {
      try {
        const res = await handleAction(message);
        sendResponse(res);
      } catch (err) {
        sendResponse({ ok: false, error: err?.message || String(err) });
      }
    })();
    return true;
  });
})();
