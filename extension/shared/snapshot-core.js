/**
 * Pure Accessibility Tree snapshot formatter, foreground-first popup sorter,
 * sensitive value redactor, incremental diff formatter, and @eN ref mapper.
 * Shared between the MV3 extension and Node.js server/tests so ref IDs match 1:1.
 */

export const INTERACTIVE_ROLES = new Set([
  'button',
  'link',
  'textbox',
  'searchbox',
  'combobox',
  'listbox',
  'option',
  'checkbox',
  'radio',
  'switch',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'slider',
  'spinbutton',
  'treeitem',
  'gridcell',
]);

export const CONTEXT_ROLES = new Set([
  'heading',
  'dialog',
  'alertdialog',
  'navigation',
  'main',
  'form',
  'region',
  'alert',
  'status',
  'img',
]);

const POPUP_ROLES = new Set([
  'dialog',
  'alertdialog',
  'listbox',
  'menu',
]);

const SKIP_ROLES = new Set([
  'none',
  'presentation',
  'generic',
  'InlineTextBox',
]);

const SENSITIVE_NAME_RE =
  /password|passcode|passwd|secret|pin\b|one[-_ ]?time[-_ ]?code|\botp\b|\b(?:2fa|mfa)\b|密码|验证码|口令/i;

function readPropMap(node) {
  const map = new Map();
  if (Array.isArray(node.properties)) {
    for (const prop of node.properties) {
      if (prop && prop.name) {
        map.set(prop.name, prop.value?.value);
      }
    }
  }
  return map;
}

function cleanText(raw, maxLen = 120) {
  if (raw === undefined || raw === null) return '';
  const collapsed = String(raw).replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, maxLen - 1)}…`;
}

function formatStates(role, props) {
  const states = [];
  if (role === 'heading') {
    const lvl = props.get('level');
    if (lvl) states.push(`level=${lvl}`);
  }
  const checked = props.get('checked');
  if (checked === true || checked === 'true') states.push('checked');
  else if (checked === 'mixed') states.push('mixed');

  if (props.get('selected') === true) states.push('selected');
  if (props.get('expanded') === true) states.push('expanded');
  if (props.get('disabled') === true) states.push('disabled');
  if (props.get('focused') === true) states.push('focused');
  if (props.get('required') === true) states.push('required');
  if (props.get('readonly') === true) states.push('readonly');
  const pressed = props.get('pressed');
  if (pressed === true || pressed === 'true') states.push('pressed');

  return states;
}

function computeForegroundNodeIds(axNodes) {
  const byId = new Map();
  for (const node of axNodes) {
    if (node && node.nodeId !== undefined) {
      byId.set(node.nodeId, node);
    }
  }

  const foregroundIds = new Set();
  const stack = [];
  for (const node of axNodes) {
    if (!node || node.ignored) continue;
    const role = (node.role?.value || '').toLowerCase();
    const props = readPropMap(node);
    const isExpandedPopup = POPUP_ROLES.has(role) || (role === 'combobox' && props.get('expanded') === true);
    if (isExpandedPopup && Array.isArray(node.childIds)) {
      for (const cid of node.childIds) {
        stack.push(cid);
      }
    }
  }

  while (stack.length > 0) {
    const id = stack.pop();
    if (foregroundIds.has(id)) continue;
    foregroundIds.add(id);
    const child = byId.get(id);
    if (child && Array.isArray(child.childIds)) {
      for (const cid of child.childIds) {
        stack.push(cid);
      }
    }
  }

  return foregroundIds;
}

function formatEntryLine(entry) {
  const parts = [];
  if (entry.refId) parts.push(entry.refId);
  parts.push(`[${entry.role}]`);
  if (entry.name) parts.push(`"${entry.name}"`);
  if (entry.value !== '') parts.push(`value="${entry.value}"`);
  if (entry.states.length > 0) parts.push(`(${entry.states.join(', ')})`);
  return parts.join(' ');
}

function buildHeaderLines(meta, shownCount, totalInteractive, filter) {
  const title = cleanText(meta.title || 'Untitled', 120);
  const url = meta.url || '';
  const vp = meta.viewport ? `${meta.viewport.width}x${meta.viewport.height}` : 'unknown';
  const scroll = meta.scroll
    ? `${Math.round(meta.scroll.x || 0)},${Math.round(meta.scroll.y || 0)}/${Math.round(meta.scroll.height || 0)}`
    : '0,0/0';

  const filterRaw = typeof filter === 'string' ? filter.trim() : '';
  return [
    `Page: ${title} (${url}) | viewport ${vp} | scroll ${scroll}`,
    filterRaw
      ? `Elements: ${shownCount} matched "${filterRaw}" (of ${totalInteractive} interactive)`
      : `Elements: ${shownCount} shown (of ${totalInteractive} interactive)`,
  ];
}

/**
 * Convert raw CDP Accessibility.getFullAXTree nodes into a compact text snapshot + ref map.
 */
export function buildSnapshot(axNodes = [], meta = {}, options = {}) {
  const interactiveOnly = options.interactiveOnly !== false;
  const filterRaw = typeof options.filter === 'string' ? options.filter.trim().toLowerCase() : '';
  const maxElements = Math.max(1, Math.min(Number(options.maxElements) || 150, 400));

  const foregroundIds = computeForegroundNodeIds(axNodes);
  const fgInteractive = [];
  const bgInteractive = [];
  const contextEntries = [];

  for (const node of axNodes) {
    if (!node || node.ignored) continue;
    const roleRaw = node.role?.value || '';
    if (!roleRaw || SKIP_ROLES.has(roleRaw)) continue;

    const role = roleRaw.toLowerCase();
    const name = cleanText(node.name?.value, 140);
    const props = readPropMap(node);
    const isSensitive =
      (role === 'textbox' || role === 'searchbox' || role === 'spinbutton') &&
      (props.get('protected') === true || SENSITIVE_NAME_RE.test(name));

    let value = node.value?.value !== undefined ? cleanText(node.value.value, 80) : '';
    if (isSensitive && value !== '') {
      value = '***';
    }

    const states = formatStates(role, props);
    const backendDOMNodeId = node.backendDOMNodeId;

    const isInteractive = INTERACTIVE_ROLES.has(role) && Number.isInteger(backendDOMNodeId);
    const isContext = !isInteractive && CONTEXT_ROLES.has(role) && Boolean(name || value);

    if (!isInteractive && !isContext) continue;
    if (interactiveOnly && !isInteractive && role !== 'heading' && role !== 'dialog' && role !== 'alertdialog') {
      continue;
    }

    if (isInteractive) {
      const entry = {
        refId: null,
        backendDOMNodeId,
        role,
        name,
        value,
        states,
        isInteractive: true,
        isForeground: foregroundIds.has(node.nodeId),
      };
      if (entry.isForeground) fgInteractive.push(entry);
      else bgInteractive.push(entry);
    } else {
      contextEntries.push({
        refId: null,
        backendDOMNodeId: null,
        role,
        name,
        value,
        states,
        isInteractive: false,
      });
    }
  }

  // Assign @e1, @e2... with foreground popups/dialogs first so open menus are never truncated away
  const orderedInteractive = [...fgInteractive, ...bgInteractive];
  const refs = {};
  for (let i = 0; i < orderedInteractive.length; i++) {
    const entry = orderedInteractive[i];
    const refId = `@e${i + 1}`;
    entry.refId = refId;
    refs[refId] = {
      backendDOMNodeId: entry.backendDOMNodeId,
      role: entry.role,
      name: entry.name,
    };
  }

  const allEntries = interactiveOnly
    ? [
        ...contextEntries.filter((e) => e.role === 'dialog' || e.role === 'alertdialog' || e.role === 'heading').slice(0, 12),
        ...orderedInteractive,
      ]
    : [...contextEntries, ...orderedInteractive];

  const matchedEntries = filterRaw
    ? allEntries.filter((entry) => {
        const haystack = `${entry.role} ${entry.name} ${entry.value} ${entry.states.join(' ')}`.toLowerCase();
        return haystack.includes(filterRaw);
      })
    : allEntries;

  const shownEntries = matchedEntries.slice(0, maxElements);
  const truncated = matchedEntries.length > shownEntries.length;

  const lines = buildHeaderLines(meta, shownEntries.length, orderedInteractive.length, options.filter);
  const items = [];

  for (const entry of shownEntries) {
    const line = formatEntryLine(entry);
    lines.push(line);
    items.push({
      refId: entry.refId,
      sig: `${entry.refId}|${entry.role}|${entry.name}|${entry.value}|${entry.states.join(',')}`,
      line,
    });
  }

  if (truncated) {
    lines.push(
      `... truncated ${matchedEntries.length - shownEntries.length} more elements. Pass filter="keyword" or higher maxElements to narrow down.`
    );
  }

  if (shownEntries.length === 0) {
    lines.push(
      filterRaw
        ? `No elements matched filter "${options.filter.trim()}". Try a broader keyword or omit filter.`
        : 'No interactive elements found on this page.'
    );
  }

  return {
    text: lines.join('\n'),
    refs,
    items,
    meta,
    totalInteractive: orderedInteractive.length,
    shownCount: shownEntries.length,
    truncated,
  };
}

/**
 * Compute an incremental diff between a previous snapshot's items and the new snapshot.
 * Falls back to full snapshot text when no previous items exist or >70% changed.
 */
export function diffSnapshot(prevItems = [], nextSnapshot, options = {}) {
  if (!Array.isArray(prevItems) || prevItems.length === 0) {
    return nextSnapshot.text;
  }

  const nextItems = nextSnapshot.items || [];
  const prevCounts = new Map();
  for (const item of prevItems) {
    prevCounts.set(item.sig, (prevCounts.get(item.sig) || 0) + 1);
  }

  const nextCounts = new Map();
  for (const item of nextItems) {
    nextCounts.set(item.sig, (nextCounts.get(item.sig) || 0) + 1);
  }

  const added = [];
  const removed = [];
  const seenNext = new Map();

  for (const item of nextItems) {
    const used = (seenNext.get(item.sig) || 0) + 1;
    seenNext.set(item.sig, used);
    if (used > (prevCounts.get(item.sig) || 0)) {
      added.push(item.line);
    }
  }

  const seenPrev = new Map();
  for (const item of prevItems) {
    const used = (seenPrev.get(item.sig) || 0) + 1;
    seenPrev.set(item.sig, used);
    if (used > (nextCounts.get(item.sig) || 0)) {
      removed.push(item.line);
    }
  }

  const totalBase = Math.max(prevItems.length, nextItems.length, 1);
  if ((added.length + removed.length) / totalBase > 0.7) {
    return nextSnapshot.text;
  }

  const header = buildHeaderLines(
    nextSnapshot.meta || {},
    nextSnapshot.shownCount,
    nextSnapshot.totalInteractive,
    options.filter
  );
  const out = [...header, `Diff: +${added.length} added, -${removed.length} removed`];

  if (added.length === 0 && removed.length === 0) {
    out.push('No accessibility changes.');
    return out.join('\n');
  }

  for (const line of added) {
    out.push(`+ ${line}`);
  }
  for (const line of removed) {
    out.push(`- ${line}`);
  }
  return out.join('\n');
}

/**
 * Find a unique matching AX node by (role, name) when a stored ref detached during partial DOM re-render.
 * Prefers foreground popup/dialog nodes; returns null if absent or ambiguous.
 */
export function findUniqueMatchingNode(axNodes = [], { role = '', name = '' } = {}) {
  const targetRole = String(role || '').trim().toLowerCase();
  const targetName = cleanText(name, 140);
  if (!targetRole || !targetName) return null;

  const foregroundIds = computeForegroundNodeIds(axNodes);
  const fgMatches = [];
  const allMatches = [];

  for (const node of axNodes) {
    if (!node || node.ignored) continue;
    const nodeRole = (node.role?.value || '').toLowerCase();
    if (nodeRole !== targetRole) continue;
    if (!Number.isInteger(node.backendDOMNodeId)) continue;
    const nodeName = cleanText(node.name?.value, 140);
    if (nodeName !== targetName) continue;

    allMatches.push(node);
    if (foregroundIds.has(node.nodeId)) {
      fgMatches.push(node);
    }
  }

  if (fgMatches.length === 1) {
    return { backendDOMNodeId: fgMatches[0].backendDOMNodeId, role: targetRole, name: targetName };
  }
  if (fgMatches.length === 0 && allMatches.length === 1) {
    return { backendDOMNodeId: allMatches[0].backendDOMNodeId, role: targetRole, name: targetName };
  }
  return null;
}
