import { ensureAttached, getAttachedTabIds, sendCdp, sendOverlayMessage, touchTabActivity } from './debugger-manager.js';
import { resolveTargetTabId } from './tab-manager.js';
import { maybeCaptureFollowupSnapshot, resolveRefTarget } from './snapshot-engine.js';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const KEY_DEFS = {
  Enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  Space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  ' ': { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  Home: { key: 'Home', code: 'Home', keyCode: 36 },
  End: { key: 'End', code: 'End', keyCode: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
};

const MODIFIER_BITS = {
  Alt: 1,
  Control: 2,
  Ctrl: 2,
  Meta: 4,
  Command: 4,
  Shift: 8,
};

const PUNCTUATION_KEYS = {
  '.': { code: 'Period', keyCode: 190 },
  '>': { code: 'Period', keyCode: 190, shift: true },
  ',': { code: 'Comma', keyCode: 188 },
  '<': { code: 'Comma', keyCode: 188, shift: true },
  '-': { code: 'Minus', keyCode: 189 },
  '_': { code: 'Minus', keyCode: 189, shift: true },
  '=': { code: 'Equal', keyCode: 187 },
  '+': { code: 'Equal', keyCode: 187, shift: true },
  '/': { code: 'Slash', keyCode: 191 },
  '?': { code: 'Slash', keyCode: 191, shift: true },
  ';': { code: 'Semicolon', keyCode: 186 },
  ':': { code: 'Semicolon', keyCode: 186, shift: true },
  "'": { code: 'Quote', keyCode: 222 },
  '"': { code: 'Quote', keyCode: 222, shift: true },
  '[': { code: 'BracketLeft', keyCode: 219 },
  '{': { code: 'BracketLeft', keyCode: 219, shift: true },
  ']': { code: 'BracketRight', keyCode: 221 },
  '}': { code: 'BracketRight', keyCode: 221, shift: true },
  '\\': { code: 'Backslash', keyCode: 220 },
  '|': { code: 'Backslash', keyCode: 220, shift: true },
  '`': { code: 'Backquote', keyCode: 192 },
  '~': { code: 'Backquote', keyCode: 192, shift: true },
  '!': { code: 'Digit1', keyCode: 49, shift: true },
  '@': { code: 'Digit2', keyCode: 50, shift: true },
  '#': { code: 'Digit3', keyCode: 51, shift: true },
  '$': { code: 'Digit4', keyCode: 52, shift: true },
  '%': { code: 'Digit5', keyCode: 53, shift: true },
  '^': { code: 'Digit6', keyCode: 54, shift: true },
  '&': { code: 'Digit7', keyCode: 55, shift: true },
  '*': { code: 'Digit8', keyCode: 56, shift: true },
  '(': { code: 'Digit9', keyCode: 57, shift: true },
  ')': { code: 'Digit0', keyCode: 48, shift: true },
};

function parseKeySpec(keySpec, extraModifiers = []) {
  const raw = String(keySpec ?? '');
  let modMask = 0;
  for (const mod of extraModifiers) {
    modMask |= MODIFIER_BITS[mod] || 0;
  }

  let mainKey = '';
  if (raw === ' ') {
    mainKey = ' ';
  } else if (raw === '+' || raw.endsWith('++')) {
    const prefix = raw.slice(0, -1);
    for (const part of prefix.split('+').map((s) => s.trim()).filter(Boolean)) {
      const bit = MODIFIER_BITS[part];
      if (bit) modMask |= bit;
    }
    mainKey = '+';
  } else {
    const parts = raw.split('+').map((s) => s.trim()).filter(Boolean);
    mainKey = parts[parts.length - 1] || '';
    for (let i = 0; i < parts.length - 1; i++) {
      const bit = MODIFIER_BITS[parts[i]];
      if (bit) modMask |= bit;
    }
  }

  if (KEY_DEFS[mainKey]) {
    return { ...KEY_DEFS[mainKey], modifiers: modMask };
  }
  if (PUNCTUATION_KEYS[mainKey]) {
    const p = PUNCTUATION_KEYS[mainKey];
    const effectiveMod = modMask | (p.shift ? MODIFIER_BITS.Shift : 0);
    return {
      key: mainKey,
      code: p.code,
      keyCode: p.keyCode,
      text: (effectiveMod & ~MODIFIER_BITS.Shift) === 0 ? mainKey : undefined,
      modifiers: effectiveMod,
    };
  }
  if (mainKey.length === 1) {
    const upper = mainKey.toUpperCase();
    const isLetter = /^[A-Z]$/.test(upper);
    const isDigit = /^[0-9]$/.test(mainKey);
    const code = isLetter ? `Key${upper}` : (isDigit ? `Digit${mainKey}` : mainKey);
    const keyCode = isLetter || isDigit ? upper.charCodeAt(0) : 0;
    return {
      key: mainKey,
      code,
      keyCode,
      text: modMask === 0 || modMask === 8 ? mainKey : undefined,
      modifiers: modMask,
    };
  }
  return { key: mainKey, code: mainKey, keyCode: 0, modifiers: modMask };
}

async function dispatchKeyCombo(tabId, keySpec, extraModifiers = []) {
  const def = parseKeySpec(keySpec, extraModifiers);
  await sendCdp(tabId, 'Input.dispatchKeyEvent', {
    type: 'rawKeyDown',
    key: def.key,
    code: def.code,
    windowsVirtualKeyCode: def.keyCode,
    nativeVirtualKeyCode: def.keyCode,
    modifiers: def.modifiers,
  });
  if (def.text) {
    await sendCdp(tabId, 'Input.dispatchKeyEvent', {
      type: 'char',
      text: def.text,
      key: def.key,
      code: def.code,
      windowsVirtualKeyCode: def.keyCode,
      modifiers: def.modifiers,
    });
  }
  await sendCdp(tabId, 'Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: def.key,
    code: def.code,
    windowsVirtualKeyCode: def.keyCode,
    nativeVirtualKeyCode: def.keyCode,
    modifiers: def.modifiers,
  });
}

async function resolvePoint(tabId, params) {
  if (params.ref) {
    return await resolveRefTarget(tabId, params.ref);
  }
  if (params.x === undefined || params.y === undefined) {
    throw new Error('Either "ref" or both "x" and "y" are required.');
  }
  return {
    ref: null,
    rect: null,
    name: '',
    x: Number(params.x),
    y: Number(params.y),
  };
}

export async function clickAction(params = {}) {
  const clientId = params._clientId || '';
  const tabId = await resolveTargetTabId(params.tabId, clientId);
  await ensureAttached(tabId, { clientId });
  const target = await resolvePoint(tabId, params);

  await sendOverlayMessage(tabId, {
    action: 'moveAndClick',
    x: target.x,
    y: target.y,
    rect: target.rect,
    ref: target.ref,
    label: target.name,
  });

  const button = params.button || 'left';
  const clickCount = Math.max(1, Math.min(3, Number(params.clickCount) || 1));

  await sendCdp(tabId, 'Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: target.x,
    y: target.y,
  });
  for (let i = 1; i <= clickCount; i++) {
    await sendCdp(tabId, 'Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: target.x,
      y: target.y,
      button,
      clickCount: i,
    });
    await sendCdp(tabId, 'Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: target.x,
      y: target.y,
      button,
      clickCount: i,
    });
  }

  const snapshot = await maybeCaptureFollowupSnapshot(tabId, {
    ...params,
    waitForSettle: params.waitMs === undefined,
  });

  return {
    tabId,
    ref: target.ref,
    label: target.name || '',
    x: target.x,
    y: target.y,
    snapshotText: snapshot?.snapshotText || null,
  };
}

export async function hoverAction(params = {}) {
  const clientId = params._clientId || '';
  const tabId = await resolveTargetTabId(params.tabId, clientId);
  await ensureAttached(tabId, { clientId });
  const target = await resolvePoint(tabId, params);

  await sendOverlayMessage(tabId, {
    action: 'hover',
    x: target.x,
    y: target.y,
    rect: target.rect,
    ref: target.ref,
    label: target.name,
  });

  await sendCdp(tabId, 'Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: target.x,
    y: target.y,
  });

  return {
    tabId,
    ref: target.ref,
    x: target.x,
    y: target.y,
  };
}

async function selectAllFocused(tabId) {
  try {
    await sendCdp(tabId, 'Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key: 'a',
      code: 'KeyA',
      windowsVirtualKeyCode: 65,
      commands: ['selectAll'],
    });
    await sendCdp(tabId, 'Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'a',
      code: 'KeyA',
      windowsVirtualKeyCode: 65,
    });
  } catch {
    // Fallback to DOM selection below
  }
  try {
    await sendCdp(tabId, 'Runtime.evaluate', {
      expression: `(() => {
        let el = document.activeElement;
        while (el && (el.tagName === 'IFRAME' || el.tagName === 'FRAME')) {
          try {
            const nx = el.contentDocument && el.contentDocument.activeElement;
            if (!nx) break;
            el = nx;
          } catch { break; }
        }
        if (!el) return false;
        if (typeof el.select === 'function') {
          el.select();
          return true;
        }
        if (typeof el.setSelectionRange === 'function' && typeof el.value === 'string') {
          el.setSelectionRange(0, el.value.length);
          return true;
        }
        if (el.isContentEditable) {
          const doc = el.ownerDocument || document;
          const win = doc.defaultView || window;
          const sel = win.getSelection && win.getSelection();
          if (sel) {
            const range = doc.createRange();
            range.selectNodeContents(el);
            sel.removeAllRanges();
            sel.addRange(range);
            return true;
          }
        }
        return false;
      })()`,
      returnByValue: true,
    });
  } catch {
    // Ignore if element doesn't support selection APIs
  }
}

async function focusAndMaybeClear(tabId, target, clear, hasReplacementText = false) {
  await sendCdp(tabId, 'Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: target.x,
    y: target.y,
  });
  await sendCdp(tabId, 'Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x: target.x,
    y: target.y,
    button: 'left',
    clickCount: 1,
  });
  await sendCdp(tabId, 'Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x: target.x,
    y: target.y,
    button: 'left',
    clickCount: 1,
  });
  if (target.backendDOMNodeId) {
    try {
      await sendCdp(tabId, 'DOM.focus', { backendNodeId: target.backendDOMNodeId });
    } catch {
      // Ignore if element doesn't support DOM.focus directly
    }
  }
  if (clear) {
    await selectAllFocused(tabId);
    if (!hasReplacementText) {
      await dispatchKeyCombo(tabId, 'Backspace');
    }
  }
}

async function applyControlledInputFallback(tabId, backendDOMNodeId, value) {
  const resolved = await sendCdp(tabId, 'DOM.resolveNode', { backendNodeId: backendDOMNodeId });
  const objectId = resolved?.object?.objectId;
  if (!objectId) return;

  try {
    await sendCdp(tabId, 'Runtime.callFunctionOn', {
      objectId,
      arguments: [{ value }],
      functionDeclaration: `function(val) {
        if (this.isContentEditable) {
          if (this.textContent !== val) {
            this.textContent = val;
            this.dispatchEvent(new InputEvent('input', { bubbles: true, data: val }));
          }
          return;
        }
        if ('value' in this && this.value !== val) {
          let proto = null;
          if (this instanceof window.HTMLTextAreaElement) {
            proto = window.HTMLTextAreaElement.prototype;
          } else if (this instanceof window.HTMLInputElement) {
            proto = window.HTMLInputElement.prototype;
          } else if (this instanceof window.HTMLSelectElement) {
            proto = window.HTMLSelectElement.prototype;
          }
          const setter = proto ? Object.getOwnPropertyDescriptor(proto, 'value')?.set : null;
          if (setter) setter.call(this, val);
          else this.value = val;
          this.dispatchEvent(new Event('input', { bubbles: true }));
          this.dispatchEvent(new Event('change', { bubbles: true }));
        }
      }`,
      returnByValue: true,
    });
  } finally {
    await sendCdp(tabId, 'Runtime.releaseObject', { objectId }).catch(() => {});
  }
}

export async function fillAction(params = {}) {
  const clientId = params._clientId || '';
  const tabId = await resolveTargetTabId(params.tabId, clientId);
  await ensureAttached(tabId, { clientId });
  const target = await resolveRefTarget(tabId, params.ref);
  const value = String(params.value ?? '');
  const clear = params.clear !== false;

  await sendOverlayMessage(tabId, {
    action: 'highlightInput',
    x: target.x,
    y: target.y,
    rect: target.rect,
  });

  try {
    await focusAndMaybeClear(tabId, target, clear, value.length > 0);
    if (value.length > 0) {
      await sendCdp(tabId, 'Input.insertText', { text: value });
    }
    if (clear) {
      await applyControlledInputFallback(tabId, target.backendDOMNodeId, value);
    }

    if (params.submit) {
      await dispatchKeyCombo(tabId, 'Enter');
    }
  } finally {
    await sendOverlayMessage(tabId, { action: 'clearHighlight' });
  }

  const snapshot = await maybeCaptureFollowupSnapshot(tabId, {
    ...params,
    waitForSettle: params.waitMs === undefined && Boolean(params.submit),
  });
  return { tabId, ref: target.ref, snapshotText: snapshot?.snapshotText || null };
}

export async function typeAction(params = {}) {
  const clientId = params._clientId || '';
  const tabId = await resolveTargetTabId(params.tabId, clientId);
  await ensureAttached(tabId, { clientId });
  const text = String(params.text ?? '');
  const delayMs = Math.max(0, Math.min(500, Number(params.delayMs) || 0));

  let refUsed = null;
  if (params.ref) {
    const target = await resolveRefTarget(tabId, params.ref);
    refUsed = target.ref;
    await sendOverlayMessage(tabId, {
      action: 'highlightInput',
      x: target.x,
      y: target.y,
      rect: target.rect,
    });
    try {
      await focusAndMaybeClear(tabId, target, Boolean(params.clear), text.length > 0);
    } catch (err) {
      await sendOverlayMessage(tabId, { action: 'clearHighlight' });
      throw err;
    }
  } else if (params.clear) {
    await selectAllFocused(tabId);
    if (text.length === 0) {
      await dispatchKeyCombo(tabId, 'Backspace');
    }
  }

  try {
    for (const ch of text) {
      if (ch === '\n' || ch === '\r') {
        await dispatchKeyCombo(tabId, 'Enter');
      } else if (ch === '\t') {
        await dispatchKeyCombo(tabId, 'Tab');
      } else if (ch === ' ' || /^[A-Za-z0-9]$/.test(ch)) {
        await dispatchKeyCombo(tabId, ch);
      } else {
        await sendCdp(tabId, 'Input.insertText', { text: ch });
      }
      if (delayMs > 0) await sleep(delayMs);
    }

    if (params.submit) {
      await dispatchKeyCombo(tabId, 'Enter');
    }
  } finally {
    if (refUsed) {
      await sendOverlayMessage(tabId, { action: 'clearHighlight' });
    }
  }

  const snapshot = await maybeCaptureFollowupSnapshot(tabId, {
    ...params,
    waitForSettle: params.waitMs === undefined && Boolean(params.submit),
  });
  return { tabId, ref: refUsed, snapshotText: snapshot?.snapshotText || null };
}

export async function pressKeyAction(params = {}) {
  const key = String(params.key ?? '').trim();
  if (!key) {
    throw new Error('browser_press_key requires a non-empty "key".');
  }
  const clientId = params._clientId || '';
  const tabId = await resolveTargetTabId(params.tabId, clientId);
  await ensureAttached(tabId, { clientId });
  await dispatchKeyCombo(tabId, key, params.modifiers || []);
  const snapshot = await maybeCaptureFollowupSnapshot(tabId, {
    ...params,
    waitForSettle: params.waitMs === undefined && key === 'Enter',
  });
  return { tabId, key, snapshotText: snapshot?.snapshotText || null };
}

export async function scrollAction(params = {}) {
  const clientId = params._clientId || '';
  const tabId = await resolveTargetTabId(params.tabId, clientId);
  await ensureAttached(tabId, { clientId });

  if (params.ref) {
    const target = await resolveRefTarget(tabId, params.ref);
    await sendOverlayMessage(tabId, {
      action: 'showStatus',
      text: `Browser Pilot 已滚动到 ${target.ref}`,
      autoHideMs: 1800,
    });
  } else {
    const direction = params.direction || 'down';
    const amount = Number(params.amount) || 500;
    let deltaX = 0;
    let deltaY = 0;
    if (direction === 'down') deltaY = amount;
    else if (direction === 'up') deltaY = -amount;
    else if (direction === 'right') deltaX = amount;
    else if (direction === 'left') deltaX = -amount;

    const vpRes = await sendCdp(tabId, 'Runtime.evaluate', {
      expression: '({ w: window.innerWidth, h: window.innerHeight })',
      returnByValue: true,
    });
    const vp = vpRes?.result?.value || { w: 800, h: 600 };
    const x = params.x !== undefined ? Number(params.x) : Math.round(vp.w / 2);
    const y = params.y !== undefined ? Number(params.y) : Math.round(vp.h / 2);

    await sendCdp(tabId, 'Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x,
      y,
      deltaX,
      deltaY,
    });
    await sleep(120);
  }

  const posRes = await sendCdp(tabId, 'Runtime.evaluate', {
    expression: '({ x: window.scrollX, y: window.scrollY })',
    returnByValue: true,
  });
  const pos = posRes?.result?.value || { x: 0, y: 0 };
  return { tabId, scrollX: pos.x, scrollY: pos.y };
}

export async function waitAction(params = {}) {
  const hasCondition = Boolean(params.text || params.selector || params.goneText || params.goneSelector);
  if (!hasCondition && params.ms === undefined) {
    throw new Error('browser_wait requires at least one of ms, text, selector, goneText, or goneSelector.');
  }

  const clientId = params._clientId || '';
  const tabId = await resolveTargetTabId(params.tabId, clientId);
  if (params.ms !== undefined && !hasCondition) {
    const ms = Math.max(0, Math.min(30000, Number(params.ms) || 0));
    const attached = await getAttachedTabIds();
    if (attached.has(tabId)) {
      await ensureAttached(tabId, { clientId });
      await touchTabActivity(tabId, Math.max(30000, ms + 5000));
    }
    await sleep(ms);
    if (attached.has(tabId)) {
      await touchTabActivity(tabId);
    }
    return { tabId, reason: `ms=${params.ms}` };
  }

  await ensureAttached(tabId, { clientId });
  if (params.ms !== undefined && params.ms > 0) {
    await sleep(Math.min(5000, Number(params.ms) || 0));
  }
  const timeoutMs = Math.max(100, Math.min(60000, Number(params.timeoutMs) || 10000));
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    try {
      const docsHelper = `(() => { const ds=[document], s=new Set([document]); const w=(d)=>{ try{ for(const f of d.querySelectorAll('iframe,frame')){ try{ if(f.contentDocument && !s.has(f.contentDocument)){ s.add(f.contentDocument); ds.push(f.contentDocument); w(f.contentDocument); } }catch{} } }catch{} }; w(document); return ds; })()`;
      if (params.text) {
        const res = await sendCdp(tabId, 'Runtime.evaluate', {
          expression: `${docsHelper}.some(d => Boolean(d.body && d.body.innerText.includes(${JSON.stringify(params.text)})))`,
          returnByValue: true,
        });
        if (res?.result?.value === true) {
          return { tabId, reason: `text="${params.text}"` };
        }
      }
      if (params.selector) {
        const res = await sendCdp(tabId, 'Runtime.evaluate', {
          expression: `(() => { document.querySelector(${JSON.stringify(params.selector)}); return ${docsHelper}.some(d => Boolean(d.querySelector(${JSON.stringify(params.selector)}))); })()`,
          returnByValue: true,
        });
        if (res?.exceptionDetails) {
          throw new Error(`Invalid CSS selector "${params.selector}"`);
        }
        if (res?.result?.value === true) {
          return { tabId, reason: `selector="${params.selector}"` };
        }
      }
      if (params.goneText) {
        const res = await sendCdp(tabId, 'Runtime.evaluate', {
          expression: `document.readyState !== 'loading' && Boolean(document.body) && !${docsHelper}.some(d => Boolean(d.body && d.body.innerText.includes(${JSON.stringify(params.goneText)})))`,
          returnByValue: true,
        });
        if (res?.result?.value === true) {
          return { tabId, reason: `goneText="${params.goneText}"` };
        }
      }
      if (params.goneSelector) {
        const res = await sendCdp(tabId, 'Runtime.evaluate', {
          expression: `(() => { document.querySelector(${JSON.stringify(params.goneSelector)}); return !${docsHelper}.some(d => Boolean(d.querySelector(${JSON.stringify(params.goneSelector)}))); })()`,
          returnByValue: true,
        });
        if (res?.exceptionDetails) {
          throw new Error(`Invalid CSS selector "${params.goneSelector}"`);
        }
        if (res?.result?.value === true) {
          return { tabId, reason: `goneSelector="${params.goneSelector}"` };
        }
      }
    } catch (err) {
      if (String(err?.message || '').startsWith('Invalid CSS selector')) {
        throw err;
      }
      // Ignore transient navigation execution-context destruction and retry
    }
    await sleep(160);
  }

  const targetDesc = params.text
    ? `text "${params.text}"`
    : params.selector
      ? `selector "${params.selector}"`
      : params.goneText
        ? `goneText "${params.goneText}"`
        : `goneSelector "${params.goneSelector}"`;
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${targetDesc}`);
}

export async function screenshotAction(params = {}) {
  const clientId = params._clientId || '';
  const tabId = await resolveTargetTabId(params.tabId, clientId);
  await ensureAttached(tabId, { clientId });

  const includeOverlay = Boolean(params.includeOverlay);
  if (!includeOverlay) {
    await sendOverlayMessage(tabId, { action: 'setVisibility', visible: false });
    await sleep(50);
  }

  try {
    const format = params.format === 'jpeg' ? 'jpeg' : 'png';
    const captureParams = {
      format,
      fromSurface: true,
      captureBeyondViewport: Boolean(params.fullPage),
    };
    if (format === 'jpeg') {
      captureParams.quality = Math.max(10, Math.min(100, Number(params.quality) || 85));
    }
    const shot = await sendCdp(tabId, 'Page.captureScreenshot', captureParams);
    return {
      tabId,
      data: shot.data,
      mimeType: format === 'jpeg' ? 'image/jpeg' : 'image/png',
    };
  } finally {
    if (!includeOverlay) {
      chrome.tabs
        .sendMessage(tabId, { channel: 'browser-pilot-overlay', action: 'setVisibility', visible: true })
        .catch(() => {});
    }
  }
}

export async function evalAction(params = {}) {
  const clientId = params._clientId || '';
  const tabId = await resolveTargetTabId(params.tabId, clientId);
  await ensureAttached(tabId, { clientId });
  const res = await sendCdp(tabId, 'Runtime.evaluate', {
    expression: params.expression,
    awaitPromise: params.awaitPromise !== false,
    returnByValue: true,
  });

  if (res?.exceptionDetails) {
    const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Evaluation error';
    throw new Error(desc);
  }
  return {
    tabId,
    value: res?.result?.value,
  };
}

export async function batchAction(params = {}) {
  const steps = Array.isArray(params.steps) ? params.steps : [];
  if (steps.length === 0 || steps.length > 20) {
    throw new Error('browser_batch requires between 1 and 20 steps.');
  }

  const clientId = params._clientId || '';
  const tabId = await resolveTargetTabId(params.tabId, clientId);
  await ensureAttached(tabId, { clientId });

  const completed = [];
  let failedError = null;

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i] || {};
    const stepArgs = { ...step, tabId, returnSnapshot: false, _clientId: clientId };
    try {
      switch (step.action) {
        case 'click': {
          const r = await clickAction(stepArgs);
          completed.push(`#${i + 1} click ${r.ref || `(${Math.round(r.x)},${Math.round(r.y)})`}`);
          break;
        }
        case 'hover': {
          const r = await hoverAction(stepArgs);
          completed.push(`#${i + 1} hover ${r.ref || `(${Math.round(r.x)},${Math.round(r.y)})`}`);
          break;
        }
        case 'fill': {
          const r = await fillAction(stepArgs);
          completed.push(`#${i + 1} fill ${r.ref}`);
          break;
        }
        case 'type': {
          const r = await typeAction(stepArgs);
          completed.push(`#${i + 1} type ${r.ref || 'focused'}`);
          break;
        }
        case 'press_key': {
          const r = await pressKeyAction(stepArgs);
          completed.push(`#${i + 1} press_key "${r.key}"`);
          break;
        }
        case 'scroll': {
          await scrollAction(stepArgs);
          completed.push(`#${i + 1} scroll`);
          break;
        }
        case 'wait': {
          await waitAction(stepArgs);
          completed.push(`#${i + 1} wait`);
          break;
        }
        default:
          throw new Error(`Unknown batch step action: ${step.action}`);
      }
      if (i < steps.length - 1) {
        await sleep(75);
      }
    } catch (err) {
      failedError = `Step #${i + 1} (${step.action}) failed: ${err?.message || String(err)}`;
      break;
    }
  }

  const wantSnapshot = params.returnSnapshot !== false;
  let snapshot = null;
  if (wantSnapshot || failedError) {
    try {
      snapshot = await maybeCaptureFollowupSnapshot(tabId, {
        returnSnapshot: true,
        waitMs: params.waitMs,
        waitForSettle: params.waitMs === undefined && !failedError,
        snapshotFilter: params.snapshotFilter,
        maxElements: params.maxElements,
        diff: Boolean(params.diff),
        _clientId: clientId,
      });
    } catch {
      // Ignore snapshot failure on error recovery
    }
  }

  return {
    tabId,
    completed,
    failedError,
    snapshotText: snapshot?.snapshotText || null,
  };
}
