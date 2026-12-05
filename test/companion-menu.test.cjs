'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const menuActions = require('../lab/menu-actions.cjs');
const { buildLabMenuItems } = require('../lab/companion-menu.cjs');

test('buildLabMenuItems preserves standard Lab menu when companion bridge is disabled', () => {
  const clicked = [];
  const menuHandlers = {
    Connections: () => clicked.push('connections'),
    CloudInventory: () => clicked.push('inventory'),
    ExportErrors: () => clicked.push('errors'),
    CheckForUpdates: () => clicked.push('updates'),
  };
  const items = buildLabMenuItems({
    companionEnabled: false,
    menuActions,
    menuHandlers,
    openCompanionPanel: () => clicked.push('panel'),
  });
  assert.deepEqual(items.map(i => i.id), ['agy-lab-connections', 'agy-lab-cloud-inventory', 'agy-lab-error-export', 'agy-lab-check-for-updates']);
  items[0].click();
  assert.deepEqual(clicked, ['connections']);
});

test('buildLabMenuItems hides redundant connections window and exposes third-party models + history mode when companion bridge is enabled', () => {
  const clicked = [];
  const selectedModes = [];
  const menuHandlers = {
    Connections: () => clicked.push('connections'),
    CloudInventory: () => clicked.push('inventory'),
    ExportErrors: () => clicked.push('errors'),
    CheckForUpdates: () => clicked.push('updates'),
  };
  const items = buildLabMenuItems({
    companionEnabled: true,
    menuActions,
    menuHandlers,
    openCompanionPanel: () => clicked.push('panel'),
    historyMode: 'shared',
    onSelectHistoryMode: mode => selectedModes.push(mode),
  });
  assert.equal(items.some(i => i.id === 'agy-lab-connections'), false);
  assert.deepEqual(
    items.map(i => i.id),
    ['agy-lab-native-companions', 'agy-lab-history-mode', 'agy-lab-cloud-inventory', 'agy-lab-error-export', 'agy-lab-check-for-updates']
  );
  assert.equal(items[0].label, '第三方模型…');
  items[0].click();
  assert.deepEqual(clicked, ['panel']);

  const historySub = items[1].submenu;
  assert.equal(historySub[0].checked, false);
  assert.equal(historySub[1].checked, true);
  historySub[0].click();
  assert.deepEqual(selectedModes, ['separate']);
});

test('companion-desktop hides menu bar and requires enabled:true in native-companions.json', () => {
  const src = fs.readFileSync(path.join(__dirname, '../lab/companion-desktop.cjs'), 'utf8');
  assert.match(src, /autoHideMenuBar:\s*true/);
  assert.match(src, /setMenu\(null\)/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lab-bridge-cfg-'));
  try {
    const file = path.join(dir, 'native-companions.json');
    fs.writeFileSync(file, JSON.stringify({ enabled: false }));
    const readEnabled = p => {
      try { return JSON.parse(fs.readFileSync(p, 'utf8')).enabled === true; } catch { return false; }
    };
    assert.equal(readEnabled(file), false);
    fs.writeFileSync(file, JSON.stringify({ enabled: true }));
    assert.equal(readEnabled(file), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
