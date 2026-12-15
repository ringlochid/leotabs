import test from 'node:test';
import assert from 'node:assert/strict';
import { settleParked, repairParkedTabs, shouldRepairParkedForAction } from '../extension/lib/parked.js';
import fs from 'node:fs/promises';
const url = 'chrome-extension://neo/parked.html?id=old';
const ready = {
  id: 1,
  url,
  title: 'Original page',
  favIconUrl: 'data:image/png;base64,cached',
  status: 'complete',
  active: false,
};
test('waits for metadata without immediately discarding the local placeholder', async () => {
  let step = 0,
    discarded = 0;
  const browser = {
    tabs: {
      get: async () =>
        step === 0
          ? { ...ready, title: 'Parked page', favIconUrl: '' }
          : step === 1
            ? { ...ready, favIconUrl: '' }
            : ready,
      discard: async () => {
        discarded++;
        assert.equal(step, 2);
        return { ...ready, id: 10, discarded: true };
      },
    },
  };
  const result = await settleParked(browser, ready, url, 'Original page', async () => step++);
  assert.equal(discarded, 0);
  assert.equal(step, 2);
  assert.equal(result.id, 1);
});
test('metadata timeout keeps placeholder alive; activation and navigation end the wait', async () => {
  for (const patch of [
    { title: 'Parked page', favIconUrl: '' },
    { active: true },
    { url: 'https://elsewhere.test/' },
  ]) {
    let discarded = false;
    const browser = {
      tabs: {
        get: async () => ({ ...ready, ...patch }),
        discard: async () => {
          discarded = true;
        },
      },
    };
    await settleParked(browser, ready, url, 'Original page', async () => {});
    assert.equal(discarded, false);
  }
});
test('upgrade repairs only inactive owned placeholders and never active or missing records', async () => {
  const tabs = [
    { ...ready, title: 'Parked page', favIconUrl: '' },
    { ...ready, id: 2, active: true },
    { ...ready, id: 3, url: 'https://example.test/' },
    { ...ready, id: 4, url: url.replace('old', 'missing') },
    { ...ready, id: 5, discarded: true },
    { ...ready, id: 6, discarded: false },
  ];
  const reloaded = [],
    discarded = [];
  const browser = {
    runtime: { getURL: (p) => 'chrome-extension://neo/' + p },
    tabs: {
      query: async () => tabs,
      get: async (id) => tabs.find((t) => t.id === id),
      reload: async (id) => {
        reloaded.push(id);
        Object.assign(
          tabs.find((t) => t.id === id),
          { ...ready, id, discarded: false },
        );
      },
      discard: async (id) => {
        discarded.push(id);
        return ready;
      },
    },
  };
  await repairParkedTabs(browser, {
    read: async (_, id) =>
      id === 'old' ? { url: 'https://example.test/', title: 'Original page' } : null,
  });
  assert.deepEqual(reloaded, [1, 5]);
  assert.deepEqual(discarded, []);
});

test('discard replacement IDs preserve retained collection tab ownership', async () => {
  const { sessionManager } = await import('../extension/lib/sessions.js');
  let value = {
    neoSessions: {
      active: {},
      parked: { one: { tabIds: [1, 2], markerId: 3 }, two: { tabIds: [8], markerId: 9 } },
    },
  };
  const browser = {
    runtime: { getURL: (p) => p },
    storage: {
      session: {
        get: async () => structuredClone(value),
        set: async (v) => {
          value = v;
        },
      },
    },
  };
  const sessions = sessionManager({ browser, db: {}, ops: {} });
  await sessions.replaceTab(2, 12);
  await sessions.replaceTab(3, 13);
  assert.deepEqual(value.neoSessions.parked.one, { tabIds: [1, 12], markerId: 13 });
  assert.deepEqual(value.neoSessions.parked.two, { tabIds: [8], markerId: 9 });
});

test('later worker wakes leave healthy browser-discarded placeholders asleep', async () => {
  let reloads = 0;
  const tab = { ...ready, discarded: true };
  await repairParkedTabs(
    {
      runtime: { getURL: (p) => 'chrome-extension://neo/' + p },
      tabs: { query: async () => [tab], get: async () => tab, reload: async () => reloads++ },
    },
    { read: async () => ({ url: 'https://example.test/', title: ready.title }) },
    { repairDiscarded: false },
  );
  assert.equal(reloads, 0);
});

test('parked repair scheduling covers undo-action and collection-version-restore outside notification filtering', async () => {
  for (const action of [
    'resume',
    'resume-run',
    'switch',
    'timeline-restore',
    'recover',
    'collection-version-restore',
    'undo-action',
  ]) {
    assert.equal(shouldRepairParkedForAction(action), true, `${action} must trigger parked repair`);
  }
  for (const action of ['load', 'edit', 'close', 'settings', 'preview', 'favicon']) {
    assert.equal(shouldRepairParkedForAction(action), false, `${action} must not trigger parked repair`);
  }
  // Verify collection-version-restore is not blocked by the changed() notification exclusion guard in background.js.
  const bg = await fs.readFile(new URL('../extension/background.js', import.meta.url), 'utf8');
  const guardMatch = bg.match(/changed\(\);\s*db\.trimJournal\(\)\.catch\(\(\) => \{\}\);\s*\}\s*if \(shouldRepairParkedForAction\(message\.action\)\)/);
  assert(guardMatch, 'shouldRepairParkedForAction must run outside the changed() notification exclusion guard');
});

test('deferred parked tabs recreated by undo are repaired if initial metadata wait timed out', async () => {
  const parked = new Map();
  const tabs = [];
  let nextTabId = 10;
  const reloaded = [];
  const browser = {
    runtime: { getURL: (p) => 'chrome-extension://neo/' + p },
    tabs: {
      create: async ({ url, windowId, active }) => {
        const tab = {
          id: ++nextTabId,
          url,
          windowId,
          active: !!active,
          pinned: false,
          groupId: -1,
          title: 'Parked page',
          favIconUrl: '',
          status: 'loading',
          discarded: false,
        };
        tabs.push(tab);
        return tab;
      },
      get: async (id) => tabs.find((t) => t.id === id),
      query: async () => tabs,
      reload: async (id) => {
        reloaded.push(id);
        const t = tabs.find((x) => x.id === id);
        const rec = parked.get(new URL(t.url).searchParams.get('id'));
        Object.assign(t, { title: rec.title, favIconUrl: 'data:image/png;base64,ok', status: 'complete' });
      },
    },
    tabGroups: { query: async () => [] },
  };
  const { operations } = await import('../extension/lib/operations.js');
  const journal = new Map([
    [
      'op-close',
      {
        id: 'op-close',
        label: 'Close tabs',
        status: 'complete',
        closed: [1],
        tabs: [{ id: 1, url: 'https://restored.example/', title: 'Restored page', groupId: -1 }],
        sourceGroups: [],
      },
    ],
  ]);
  const db = {
    read: async (store, id) => (store === 'parked' ? parked.get(id) : journal.get(id)),
    write: async (store, val) => {
      if (store === 'parked') parked.set(val.id, val);
      else journal.set(val.id, val);
    },
    getState: async () => ({ revision: 1 }),
  };
  const ops = operations({ browser, db });
  // Simulate undo recreating a deferred parked tab whose settle wait timed out (title/icon never populated).
  await ops.undo('op-close', 1);
  assert.equal(tabs.length, 1);
  assert(tabs[0].url.startsWith('chrome-extension://neo/parked.html?id='));
  await repairParkedTabs(browser, db, { repairDiscarded: false });
  assert.deepEqual(reloaded, [tabs[0].id]);
  assert.equal(tabs[0].title, 'Restored page');
});
