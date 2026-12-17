export function isIframeRef(ref) {
  return typeof ref === 'string' && /^@?f\d+$/i.test(ref.trim());
}

export function normalizeIframeRef(ref) {
  const s = String(ref || '').trim();
  return s.startsWith('@') ? `@${s.slice(1).toLowerCase()}` : `@${s.toLowerCase()}`;
}

export function buildWaitConditionExpr({ text, selector, goneText, goneSelector } = {}) {
  return `(() => {
    const docs = [document];
    const seen = new Set([document]);
    const walk = (d) => {
      let frames = [];
      try { frames = d.querySelectorAll('iframe, frame'); } catch {}
      for (const f of frames) {
        try {
          const cd = f.contentDocument;
          if (cd && !seen.has(cd)) {
            seen.add(cd);
            docs.push(cd);
            walk(cd);
          }
        } catch {}
      }
    };
    walk(document);

    const textArg = ${JSON.stringify(text || '')};
    const selArg = ${JSON.stringify(selector || '')};
    const goneTextArg = ${JSON.stringify(goneText || '')};
    const goneSelArg = ${JSON.stringify(goneSelector || '')};

    if (textArg) {
      return {
        matched: docs.some((d) => Boolean(d?.body?.innerText && d.body.innerText.includes(textArg))),
        reason: 'text=' + JSON.stringify(textArg),
      };
    }
    if (selArg) {
      try { document.querySelector(selArg); } catch (e) {
        return { invalidSelector: true, error: 'Invalid CSS selector ' + JSON.stringify(selArg) };
      }
      return {
        matched: docs.some((d) => { try { return Boolean(d.querySelector(selArg)); } catch { return false; } }),
        reason: 'selector=' + JSON.stringify(selArg),
      };
    }
    if (goneTextArg) {
      if (document.readyState === 'loading' || !document.body) {
        return { matched: false };
      }
      const present = docs.some((d) => Boolean(d?.body?.innerText && d.body.innerText.includes(goneTextArg)));
      return { matched: !present, reason: 'goneText=' + JSON.stringify(goneTextArg) };
    }
    if (goneSelArg) {
      try { document.querySelector(goneSelArg); } catch (e) {
        return { invalidSelector: true, error: 'Invalid CSS selector ' + JSON.stringify(goneSelArg) };
      }
      const present = docs.some((d) => { try { return Boolean(d.querySelector(goneSelArg)); } catch { return false; } });
      return { matched: !present, reason: 'goneSelector=' + JSON.stringify(goneSelArg) };
    }
    return { matched: false };
  })()`;
}

export function buildIframeSnapshotExpr({ filter = '', interactiveOnly = true, maxElements = 150 } = {}) {
  const cap = Math.max(1, Math.min(200, Number(maxElements) || 150));
  return `(() => {
    const firstFrames = document.querySelectorAll('iframe, frame');
    let hasAccessibleFrame = false;
    for (const f of firstFrames) {
      try { if (f.contentDocument) { hasAccessibleFrame = true; break; } } catch {}
    }
    if (!hasAccessibleFrame) return { hasIframes: false, total: 0, shown: 0, items: [] };

    const refs = [];
    const items = [];
    const filterQ = ${JSON.stringify(String(filter || '').trim().toLowerCase())};
    const interactiveSel = 'a[href], button, input:not([type="hidden"]), textarea, select, [role="button"], [role="checkbox"], [role="radio"], [role="tab"], [role="menuitem"], [role="option"], [role="textbox"], [role="combobox"], [contenteditable="true"], .el-button, .ant-btn, .el-date-table td.available';
    const extraSel = interactiveSel + (${interactiveOnly ? 'false' : 'true'} ? ', h1, h2, h3, [role="dialog"], .el-dialog__title, .ant-modal-title' : '');

    const isVisible = (el, win) => {
      try {
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return false;
        const cs = win.getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') return false;
        return true;
      } catch { return false; }
    };

    const getRole = (el) => {
      const r = el.getAttribute('role');
      if (r) return r;
      const tag = (el.tagName || '').toLowerCase();
      if (tag === 'a') return 'link';
      if (tag === 'button' || el.classList?.contains('el-button') || el.classList?.contains('ant-btn')) return 'button';
      if (tag === 'textarea') return 'textbox';
      if (tag === 'select') return 'combobox';
      if (tag === 'input') {
        const t = (el.getAttribute('type') || 'text').toLowerCase();
        if (t === 'checkbox') return 'checkbox';
        if (t === 'radio') return 'radio';
        if (t === 'submit' || t === 'button') return 'button';
        return 'textbox';
      }
      if (tag === 'td') return 'button';
      if (/^h[1-3]$/.test(tag)) return 'heading';
      return tag || 'element';
    };

    const getName = (el, doc) => {
      const clean = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
      const aria = clean(el.getAttribute('aria-label'));
      if (aria) return aria.slice(0, 80);
      const id = el.id;
      if (id && doc) {
        try {
          const lb = doc.querySelector('label[for="' + id.replace(/"/g, '\\"') + '"]');
          if (lb) {
            const lt = clean(lb.innerText);
            if (lt) return lt.slice(0, 80);
          }
        } catch {}
      }
      const title = clean(el.getAttribute('title'));
      if (title) return title.slice(0, 80);
      const ph = clean(el.getAttribute('placeholder'));
      if (ph) return ph.slice(0, 80);
      const txt = clean(el.innerText);
      if (txt) return txt.slice(0, 80);
      if (typeof el.value === 'string' && el.value.trim()) return clean(el.value).slice(0, 80);
      return '';
    };

    let total = 0;
    const walk = (doc, frameChain) => {
      const win = doc.defaultView || window;
      if (frameChain.length > 0) {
        let nodes = [];
        try { nodes = doc.querySelectorAll(extraSel); } catch {}
        for (const el of nodes) {
          if (!isVisible(el, win)) continue;
          const role = getRole(el);
          const name = getName(el, doc);
          const val = typeof el.value === 'string' ? el.value.replace(/\\s+/g, ' ').trim().slice(0, 60) : '';
          if (filterQ) {
            const hay = (role + ' ' + name + ' ' + val).toLowerCase();
            if (!hay.includes(filterQ)) continue;
          }
          total += 1;
          if (items.length < ${cap}) {
            const idx = refs.length + 1;
            const ref = '@f' + idx;
            refs.push({ el, frameChain: frameChain.slice() });
            items.push({
              ref,
              role,
              name,
              value: val && val !== name ? val : '',
              checked: typeof el.checked === 'boolean' ? el.checked : undefined,
              disabled: Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true'),
            });
          }
        }
      }
      let frames = [];
      try { frames = doc.querySelectorAll('iframe, frame'); } catch {}
      for (const f of frames) {
        try {
          const cd = f.contentDocument;
          if (cd) walk(cd, frameChain.concat(f));
        } catch {}
      }
    };
    walk(document, []);
    window.__bpIframeRefs = refs;
    return { hasIframes: true, total, shown: items.length, items };
  })()`;
}

export function buildResolveIframeRefExpr(ref) {
  const norm = normalizeIframeRef(ref);
  const idx = Number(norm.slice(2)) - 1;
  return `(() => {
    const entry = Array.isArray(window.__bpIframeRefs) ? window.__bpIframeRefs[${idx}] : null;
    if (!entry || !entry.el || !entry.el.isConnected) {
      return { ok: false, error: 'Iframe ref ${norm} is no longer attached to the DOM. Run browser_snapshot again.' };
    }
    const { el, frameChain } = entry;
    const calcRect = () => {
      let ox = 0;
      let oy = 0;
      for (const f of (frameChain || [])) {
        if (!f || !f.isConnected) return null;
        const fr = f.getBoundingClientRect();
        ox += fr.left;
        oy += fr.top;
      }
      const r = el.getBoundingClientRect();
      const left = ox + r.left;
      const top = oy + r.top;
      return {
        left,
        top,
        right: left + r.width,
        bottom: top + r.height,
        width: r.width,
        height: r.height,
      };
    };
    let rect = calcRect();
    if (!rect) return { ok: false, error: 'Parent iframe for ${norm} is no longer attached.' };
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;
    if (rect.top < 0 || rect.bottom > vh || rect.left < 0 || rect.right > vw) {
      try { el.scrollIntoView({ block: 'center', inline: 'nearest' }); } catch {}
      rect = calcRect();
    }
    if (!rect || rect.width <= 0 || rect.height <= 0) {
      return { ok: false, error: 'Element ${norm} has zero size or is not visible.' };
    }
    const lbl = (el.innerText || el.getAttribute?.('aria-label') || el.getAttribute?.('placeholder') || el.value || '').replace(/\\s+/g, ' ').trim().slice(0, 60);
    return {
      ok: true,
      x: Math.round(rect.left + rect.width / 2),
      y: Math.round(rect.top + rect.height / 2),
      label: lbl,
    };
  })()`;
}

export function formatIframeSnapshotSection(data) {
  if (!data || !data.hasIframes || !Array.isArray(data.items) || data.items.length === 0) {
    return '';
  }
  const lines = data.items.map((it) => {
    const parts = [`${it.ref} [${it.role}]`];
    if (it.name) parts.push(JSON.stringify(it.name));
    if (it.value) parts.push(`value=${JSON.stringify(it.value)}`);
    if (it.checked === true) parts.push('[checked]');
    if (it.disabled) parts.push('[disabled]');
    return parts.join(' ');
  });
  return `\n\n[Same-origin iframe elements: ${data.shown} shown (of ${data.total})]\n${lines.join('\n')}`;
}

export function buildScrollIframeRefExpr(ref) {
  const norm = normalizeIframeRef(ref);
  const idx = Number(norm.slice(2)) - 1;
  return `(() => {
    /* __bpIframeScroll */
    const entry = Array.isArray(window.__bpIframeRefs) ? window.__bpIframeRefs[${idx}] : null;
    if (!entry || !entry.el || !entry.el.isConnected) {
      return { ok: false, error: 'Iframe ref ${norm} is no longer attached to the DOM. Run browser_snapshot again.' };
    }
    const { el } = entry;
    try { el.scrollIntoView({ block: 'center', inline: 'nearest' }); } catch {}
    const doc = el.ownerDocument || document;
    const win = doc.defaultView || window;
    const se = doc.scrollingElement || doc.documentElement || doc.body;
    return {
      ok: true,
      scrollX: Math.round(win.scrollX || (se ? se.scrollLeft : 0) || 0),
      scrollY: Math.round(win.scrollY || (se ? se.scrollTop : 0) || 0),
    };
  })()`;
}
