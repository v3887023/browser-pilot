import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {
  buildIframeSnapshotExpr,
  buildResolveIframeRefExpr,
  buildScrollIframeRefExpr,
  buildWaitConditionExpr,
  formatIframeSnapshotSection,
  isIframeRef,
} from '../server/iframe-helpers.mjs';

function makeMockDom({ hasFrame = true } = {}) {
  const innerBtn = {
    tagName: 'BUTTON',
    innerText: '上传',
    disabled: false,
    isConnected: true,
    classList: { contains: () => false },
    getAttribute: () => null,
    getBoundingClientRect: () => ({ left: 100, top: 200, right: 180, bottom: 236, width: 80, height: 36 }),
  };
  const iframeDoc = {
    body: { innerText: '上传成功 6.5.206' },
    querySelectorAll: (sel) => (sel.includes('button') ? [innerBtn] : []),
    querySelector: (sel) => (sel === '.ok-badge' ? innerBtn : null),
  };
  const iframeEl = {
    isConnected: true,
    contentDocument: hasFrame ? iframeDoc : null,
    getBoundingClientRect: () => ({ left: 260, top: 60, right: 1400, bottom: 800, width: 1140, height: 740 }),
  };
  iframeDoc.defaultView = {
    getComputedStyle: () => ({ display: 'inline-block', visibility: 'visible', opacity: '1' }),
  };
  const topDoc = {
    readyState: 'complete',
    body: { innerText: 'Top level page' },
    querySelectorAll: (sel) => (sel.includes('iframe') && hasFrame ? [iframeEl] : []),
    querySelector: () => null,
  };
  const ctx = {
    document: topDoc,
    window: {
      innerWidth: 1680,
      innerHeight: 868,
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    },
  };
  return ctx;
}

test('isIframeRef detects @fN refs', () => {
  assert.equal(isIframeRef('@f1'), true);
  assert.equal(isIframeRef('f12'), true);
  assert.equal(isIframeRef('@e1'), false);
  assert.equal(isIframeRef(undefined), false);
});

test('buildWaitConditionExpr matches text and selector inside same-origin iframe', () => {
  const ctx = makeMockDom({ hasFrame: true });
  const r1 = vm.runInNewContext(buildWaitConditionExpr({ text: '上传成功' }), ctx);
  assert.equal(r1.matched, true);

  const r2 = vm.runInNewContext(buildWaitConditionExpr({ selector: '.ok-badge' }), ctx);
  assert.equal(r2.matched, true);

  const r3 = vm.runInNewContext(buildWaitConditionExpr({ goneText: '上传成功' }), ctx);
  assert.equal(r3.matched, false);
});

test('buildIframeSnapshotExpr and buildResolveIframeRefExpr pierce iframes and compute viewport coords', () => {
  const noFrameCtx = makeMockDom({ hasFrame: false });
  const emptySnap = vm.runInNewContext(buildIframeSnapshotExpr({}), noFrameCtx);
  assert.equal(emptySnap.hasIframes, false);
  assert.equal(formatIframeSnapshotSection(emptySnap), '');

  const ctx = makeMockDom({ hasFrame: true });
  const snap = vm.runInNewContext(buildIframeSnapshotExpr({}), ctx);
  assert.equal(snap.hasIframes, true);
  assert.equal(snap.items.length, 1);
  assert.equal(snap.items[0].ref, '@f1');
  assert.equal(snap.items[0].name, '上传');

  const section = formatIframeSnapshotSection(snap);
  assert.ok(section.includes('@f1 [button] "上传"'));

  const resolved = vm.runInNewContext(buildResolveIframeRefExpr('@f1'), ctx);
  assert.equal(resolved.ok, true);
  assert.equal(resolved.x, 400);
  assert.equal(resolved.y, 278);
});

test('buildScrollIframeRefExpr scrolls connected iframe element into view', () => {
  let scrolled = false;
  const innerBtn = {
    isConnected: true,
    scrollIntoView: () => { scrolled = true; },
    ownerDocument: {
      defaultView: { scrollX: 0, scrollY: 420 },
      scrollingElement: { scrollLeft: 0, scrollTop: 420 },
    },
  };
  const ctx = {
    document: {},
    window: {
      __bpIframeRefs: [{ el: innerBtn, frameChain: [] }],
    },
  };
  const res = vm.runInNewContext(buildScrollIframeRefExpr('@f1'), ctx);
  assert.equal(res.ok, true);
  assert.equal(scrolled, true);
  assert.equal(res.scrollY, 420);
});

test('buildResolveIframeRefExpr scrolls below-the-fold iframe element into view', () => {
  let scrolled = false;
  const offscreenBtn = {
    isConnected: true,
    innerText: '提交',
    getAttribute: () => null,
    scrollIntoView: () => { scrolled = true; },
    getBoundingClientRect: () => (
      scrolled
        ? { left: 100, top: 400, right: 180, bottom: 440, width: 80, height: 40 }
        : { left: 100, top: 900, right: 180, bottom: 940, width: 80, height: 40 }
    ),
  };
  const iframeEl = {
    isConnected: true,
    getBoundingClientRect: () => ({ left: 260, top: 60, right: 1400, bottom: 800, width: 1140, height: 740 }),
  };
  const ctx = {
    document: {},
    window: {
      innerWidth: 1680,
      innerHeight: 868,
      __bpIframeRefs: [{ el: offscreenBtn, frameChain: [iframeEl] }],
    },
  };
  const resolved = vm.runInNewContext(buildResolveIframeRefExpr('@f1'), ctx);
  assert.equal(resolved.ok, true);
  assert.equal(scrolled, true);
  assert.equal(resolved.y, 480);
});
