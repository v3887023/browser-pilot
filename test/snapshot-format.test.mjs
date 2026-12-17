import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSnapshot, diffSnapshot } from '../server/snapshot-format.mjs';
import { findUniqueMatchingNode } from '../extension/shared/snapshot-core.js';

const SAMPLE_NODES = [
  { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Example App' } },
  { nodeId: '2', ignored: true, role: { value: 'generic' }, backendDOMNodeId: 10 },
  { nodeId: '3', role: { value: 'generic' }, backendDOMNodeId: 11 },
  { nodeId: '4', role: { value: 'InlineTextBox' }, name: { value: 'Skip me' } },
  {
    nodeId: '5',
    role: { value: 'heading' },
    name: { value: 'Dashboard Settings' },
    properties: [{ name: 'level', value: { value: 1 } }],
  },
  {
    nodeId: '6',
    role: { value: 'textbox' },
    name: { value: 'Search users' },
    value: { value: 'alice' },
    backendDOMNodeId: 101,
    properties: [{ name: 'focused', value: { value: true } }],
  },
  {
    nodeId: '7',
    role: { value: 'button' },
    name: { value: 'Submit Form' },
    backendDOMNodeId: 102,
  },
  {
    nodeId: '8',
    role: { value: 'checkbox' },
    name: { value: 'Enable notifications' },
    backendDOMNodeId: 103,
    properties: [{ name: 'checked', value: { value: true } }],
  },
  {
    nodeId: '9',
    role: { value: 'link' },
    name: { value: 'Billing Portal' },
    backendDOMNodeId: 104,
  },
];

const SAMPLE_META = {
  title: 'Example App',
  url: 'https://app.example.com/settings',
  viewport: { width: 1440, height: 900 },
  scroll: { x: 0, y: 120, height: 2400 },
};

test('buildSnapshot formats interactive elements with @eN refs and prunes noise', () => {
  const res = buildSnapshot(SAMPLE_NODES, SAMPLE_META);

  assert.equal(res.totalInteractive, 4);
  assert.equal(res.truncated, false);
  assert.deepEqual(res.refs['@e1'], { backendDOMNodeId: 101, role: 'textbox', name: 'Search users' });
  assert.deepEqual(res.refs['@e2'], { backendDOMNodeId: 102, role: 'button', name: 'Submit Form' });
  assert.deepEqual(res.refs['@e3'], { backendDOMNodeId: 103, role: 'checkbox', name: 'Enable notifications' });
  assert.deepEqual(res.refs['@e4'], { backendDOMNodeId: 104, role: 'link', name: 'Billing Portal' });

  assert.match(res.text, /Page: Example App \(https:\/\/app\.example\.com\/settings\)/);
  assert.match(res.text, /\[heading\] "Dashboard Settings" \(level=1\)/);
  assert.match(res.text, /@e1 \[textbox\] "Search users" value="alice" \(focused\)/);
  assert.match(res.text, /@e2 \[button\] "Submit Form"/);
  assert.match(res.text, /@e3 \[checkbox\] "Enable notifications" \(checked\)/);
  assert.doesNotMatch(res.text, /InlineTextBox|Skip me/);
});

test('buildSnapshot supports keyword filter while preserving canonical @eN ref IDs', () => {
  const res = buildSnapshot(SAMPLE_NODES, SAMPLE_META, { filter: 'billing' });
  assert.equal(res.shownCount, 1);
  assert.match(res.text, /@e4 \[link\] "Billing Portal"/);
  assert.doesNotMatch(res.text, /Submit Form/);
  assert.equal(res.refs['@e4'].backendDOMNodeId, 104);
});

test('buildSnapshot enforces maxElements and appends truncation guidance', () => {
  const manyNodes = Array.from({ length: 10 }, (_, idx) => ({
    nodeId: String(idx + 1),
    role: { value: 'button' },
    name: { value: `Action ${idx + 1}` },
    backendDOMNodeId: 200 + idx,
  }));

  const res = buildSnapshot(manyNodes, SAMPLE_META, { maxElements: 3 });
  assert.equal(res.totalInteractive, 10);
  assert.equal(res.shownCount, 3);
  assert.equal(res.truncated, true);
  assert.match(res.text, /truncated 7 more elements/);
});

test('buildSnapshot prioritizes foreground listbox/dialog options and redacts sensitive inputs', () => {
  const nodes = [
    { nodeId: '1', role: { value: 'link' }, name: { value: 'Background Link' }, backendDOMNodeId: 10 },
    {
      nodeId: '2',
      role: { value: 'textbox' },
      name: { value: 'Account Password' },
      value: { value: 'my-secret-123' },
      backendDOMNodeId: 11,
    },
    {
      nodeId: '3',
      role: { value: 'listbox' },
      name: { value: 'Channel' },
      childIds: ['4', '5'],
    },
    { nodeId: '4', role: { value: 'option' }, name: { value: '微信' }, backendDOMNodeId: 12 },
    { nodeId: '5', role: { value: 'option' }, name: { value: '世界聊天' }, backendDOMNodeId: 13 },
  ];

  const res = buildSnapshot(nodes, SAMPLE_META);
  assert.equal(res.refs['@e1'].name, '微信');
  assert.equal(res.refs['@e2'].name, '世界聊天');
  const otpRes = buildSnapshot(
    [
      ...nodes,
      { nodeId: '6', role: { value: 'spinbutton' }, name: { value: '短信验证码' }, value: { value: '654321' }, backendDOMNodeId: 14 },
    ],
    SAMPLE_META
  );
  assert.match(otpRes.text, /\[spinbutton\] "短信验证码" value="\*\*\*"/);
  assert.doesNotMatch(otpRes.text, /654321/);
});

test('diffSnapshot outputs concise +/- changes and falls back when major changes occur', () => {
  const prevNodes = [
    { nodeId: '1', role: { value: 'button' }, name: { value: 'Save' }, backendDOMNodeId: 1 },
    { nodeId: '2', role: { value: 'button' }, name: { value: 'Cancel' }, backendDOMNodeId: 2 },
    { nodeId: '3', role: { value: 'textbox' }, name: { value: 'Title' }, value: { value: 'A' }, backendDOMNodeId: 3 },
    { nodeId: '4', role: { value: 'link' }, name: { value: 'Help' }, backendDOMNodeId: 4 },
  ];
  const nextNodes = [
    { nodeId: '1', role: { value: 'button' }, name: { value: 'Save' }, backendDOMNodeId: 1 },
    { nodeId: '2', role: { value: 'button' }, name: { value: 'Cancel' }, backendDOMNodeId: 2 },
    { nodeId: '3', role: { value: 'textbox' }, name: { value: 'Title' }, value: { value: 'A' }, backendDOMNodeId: 3 },
    { nodeId: '4', role: { value: 'link' }, name: { value: 'Help' }, backendDOMNodeId: 4 },
    { nodeId: '5', role: { value: 'option' }, name: { value: '微信' }, backendDOMNodeId: 5 },
  ];

  const prev = buildSnapshot(prevNodes, SAMPLE_META);
  const next = buildSnapshot(nextNodes, SAMPLE_META);
  const diffText = diffSnapshot(prev.items, next);

  assert.match(diffText, /Diff: \+1 added, -0 removed/);
  assert.match(diffText, /\+ @e5 \[option\] "微信"/);
  assert.doesNotMatch(diffText, /\[button\] "Save"/);

  const sameDiff = diffSnapshot(next.items, next);
  assert.match(sameDiff, /No accessibility changes\./);

  // Removal + >70% change fallback
  const fewRemoved = diffSnapshot(next.items, prev);
  assert.match(fewRemoved, /Diff: \+0 added, -1 removed/);
  assert.match(fewRemoved, /- @e5 \[option\] "微信"/);

  const majorNext = buildSnapshot(
    [
      { nodeId: '10', role: { value: 'link' }, name: { value: 'Dashboard' }, backendDOMNodeId: 10 },
      { nodeId: '11', role: { value: 'button' }, name: { value: 'Create' }, backendDOMNodeId: 11 },
      { nodeId: '12', role: { value: 'button' }, name: { value: 'Export' }, backendDOMNodeId: 12 },
      { nodeId: '13', role: { value: 'button' }, name: { value: 'Settings' }, backendDOMNodeId: 13 },
    ],
    SAMPLE_META
  );
  const fallbackText = diffSnapshot(prev.items, majorNext);
  assert.doesNotMatch(fallbackText, /^Diff:/m);
  assert.match(fallbackText, /@e1 \[link\] "Dashboard"/);

  // Ref renumbering when a foreground element inserts at @e1 must appear in diff
  const shifted = buildSnapshot(
    [
      { nodeId: '99', role: { value: 'dialog' }, name: { value: 'Confirm' }, childIds: ['100'] },
      { nodeId: '100', role: { value: 'button' }, name: { value: 'OK' }, backendDOMNodeId: 100 },
      ...prevNodes,
    ],
    SAMPLE_META
  );
  const shiftedDiff = diffSnapshot(prev.items, shifted);
  assert.match(shiftedDiff, /Diff: \+5 added, -4 removed|@e1 \[button\] "OK"/);
});

test('findUniqueMatchingNode safely rebinds unique or foreground-unique nodes and rejects ambiguity', () => {
  const uniqueNodes = [
    { nodeId: '1', role: { value: 'button' }, name: { value: '确定' }, backendDOMNodeId: 101 },
  ];
  assert.deepEqual(
    findUniqueMatchingNode(uniqueNodes, { role: 'button', name: '确定' }),
    { backendDOMNodeId: 101, role: 'button', name: '确定' }
  );

  const fgBeatsBgNodes = [
    { nodeId: '1', role: { value: 'button' }, name: { value: '确定' }, backendDOMNodeId: 201 },
    { nodeId: '2', role: { value: 'dialog' }, name: { value: '选择时间' }, childIds: ['3'] },
    { nodeId: '3', role: { value: 'button' }, name: { value: '确定' }, backendDOMNodeId: 202 },
  ];
  assert.deepEqual(
    findUniqueMatchingNode(fgBeatsBgNodes, { role: 'button', name: '确定' }),
    { backendDOMNodeId: 202, role: 'button', name: '确定' }
  );

  const ambiguousNodes = [
    { nodeId: '1', role: { value: 'button' }, name: { value: '确定' }, backendDOMNodeId: 301 },
    { nodeId: '2', role: { value: 'button' }, name: { value: '确定' }, backendDOMNodeId: 302 },
  ];
  assert.equal(findUniqueMatchingNode(ambiguousNodes, { role: 'button', name: '确定' }), null);
});
