// SPDX-License-Identifier: MPL-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { isOverlaySender, openSwitcher } from '../extension/lib/overlay.js';
test('overlay capability is bound to a specific tab document, expires, and rejects page frames', async () => {
  const session = { token: 'private', documentId: 'document-a', expires: Date.now() + 10000 };
  globalThis.chrome = { storage: { session: { get: async (key) => ({ 'overlay:4': session }) } } };
  const sender = { tab: { id: 4 }, frameId: 0, documentId: 'document-a' };
  assert(await isOverlaySender({ overlayToken: 'private' }, sender));
  assert.equal(await isOverlaySender({ overlayToken: 'wrong' }, sender), false);
  assert.equal(
    await isOverlaySender({ overlayToken: 'private' }, { ...sender, frameId: 1 }),
    false,
  );
  assert.equal(
    await isOverlaySender({ overlayToken: 'private' }, { ...sender, documentId: 'document-b' }),
    false,
  );
  assert.equal(
    await isOverlaySender({ overlayToken: 'private' }, { ...sender, tab: { id: 5 } }),
    false,
  );
  session.expires = 0;
  assert.equal(await isOverlaySender({ overlayToken: 'private' }, sender), false);
  delete globalThis.chrome;
});
test('rapid repeated shortcut actions serialize to one mount followed by close', async () => {
  let mounts = 0,
    mounted = false;
  globalThis.chrome = {
    tabs: { get: async () => ({ active: true, url: 'chrome://test' }) },
    storage: { session: { set: async () => {}, remove: async () => {} } },
    scripting: {
      executeScript: async (options) => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        if (options.func) return [{ result: options.func(...options.args), documentId: 'doc' }];
        mounts++;
        mounted = true;
        globalThis.__neoCloseOverlay = () => {
          mounted = false;
          globalThis.__neoCloseOverlay = null;
        };
        return [];
      },
    },
  };
  await Promise.all([openSwitcher({ id: 4, windowId: 1 }), openSwitcher({ id: 4, windowId: 1 })]);
  assert.equal(mounts, 1);
  assert.equal(mounted, false);
  delete globalThis.chrome;
  delete globalThis.__neoOverlayContext;
  delete globalThis.__neoCloseOverlay;
});

test('Alt+Q closes a search-mode overlay without mounting a replacement', async () => {
  let closed = 0,
    mounts = 0;
  globalThis.__neoOverlayContext = { mode: 'search' };
  globalThis.__neoCloseOverlay = () => {
    closed++;
    globalThis.__neoCloseOverlay = null;
  };
  globalThis.chrome = {
    scripting: {
      executeScript: async (options) => {
        if (options.func) return [{ result: options.func(...options.args), documentId: 'doc' }];
        mounts++;
        return [];
      },
    },
  };
  try {
    await openSwitcher({ id: 12, windowId: 1 });
    assert.equal(closed, 1);
    assert.equal(mounts, 0);
  } finally {
    delete globalThis.chrome;
    delete globalThis.__neoOverlayContext;
    delete globalThis.__neoCloseOverlay;
  }
});

test('Alt+Q closes the owned fallback popup without affecting its source window', async () => {
  const removed = [];
  globalThis.chrome = {
    runtime: { getURL: (path) => 'chrome-extension://neo/' + path },
    windows: { get: async (id) => ({ id, type: 'popup' }), remove: async (id) => removed.push(id) },
  };
  try {
    await openSwitcher({
      id: 5,
      windowId: 9,
      url: 'chrome-extension://neo/quick.html?window=1&mode=switcher',
    });
    assert.deepEqual(removed, [9]);
  } finally {
    delete globalThis.chrome;
  }
});

test('openSwitcher reads saved switcherPreviewCapture setting without override', async (t) => {
  const stores = new Map();
  const originalIDB = globalThis.indexedDB;
  const fakeDB = {
    objectStoreNames: { contains: (name) => stores.has(name) },
    createObjectStore: (name) => {
      if (!stores.has(name)) stores.set(name, new Map());
      return {};
    },
    onversionchange: null,
    close() {},
    transaction(names) {
      const list = Array.isArray(names) ? names : [names];
      let pending = 0, finished = false;
      const tx = {
        error: null,
        oncomplete: null,
        onabort: null,
        onerror: null,
        abort() {},
        objectStore(name) {
          if (!list.includes(name)) throw Error('Store not in tx: ' + name);
          const map = stores.get(name);
          const wrap = (fn) => {
            pending++;
            const req = { result: undefined, error: null, onsuccess: null, onerror: null };
            queueMicrotask(() => {
              pending--;
              req.result = fn();
              req.onsuccess?.({ target: req });
              if (!finished && pending === 0) {
                finished = true;
                queueMicrotask(() => tx.oncomplete?.({ target: tx }));
              }
            });
            return req;
          };
          return {
            get: (key) => wrap(() => structuredClone(map.get(key))),
            getAll: () => wrap(() => [...map.values()].map((v) => structuredClone(v))),
            put: (value) => wrap(() => {
              map.set(value.id, structuredClone(value));
              return value.id;
            }),
            delete: (key) => wrap(() => { map.delete(key); }),
            openCursor: () => {
              const req = { result: null, onsuccess: null, onerror: null };
              queueMicrotask(() => req.onsuccess?.({ target: req }));
              return req;
            },
          };
        },
      };
      return tx;
    },
  };
  globalThis.indexedDB = {
    open() {
      const req = { result: fakeDB, error: null, onupgradeneeded: null, onsuccess: null, onerror: null, transaction: null };
      queueMicrotask(() => {
        for (const n of ['state', 'journal', 'previews', 'parked', 'journalMeta', 'closed', 'timeline', 'favicons']) {
          if (!stores.has(n)) stores.set(n, new Map());
        }
        req.transaction = fakeDB.transaction(['state', 'journal', 'journalMeta', 'closed', 'timeline']);
        req.onupgradeneeded?.({ target: req });
        req.onsuccess?.({ target: req });
      });
      return req;
    },
  };
  const db = await import('../extension/lib/db.js');
  let captureCalls = 0, mounts = 0;
  globalThis.chrome = {
    tabs: {
      get: async () => ({ active: true, incognito: false, windowId: 1, url: 'https://example.com/' }),
      captureVisibleTab: () => {
        captureCalls++;
        return new Promise(() => {}); // Stall if invoked to verify skip avoids 900ms wait.
      },
    },
    storage: { session: { set: async () => {}, remove: async () => {} } },
    scripting: {
      executeScript: async (options) => {
        if (options.func) return [{ result: options.func(...options.args), documentId: 'doc' }];
        mounts++;
        return [];
      },
    },
  };
  t.after(() => {
    fakeDB.onversionchange?.();
    if (originalIDB === undefined) delete globalThis.indexedDB;
    else globalThis.indexedDB = originalIDB;
    delete globalThis.chrome;
    delete globalThis.__neoOverlayContext;
    delete globalThis.__neoCloseOverlay;
  });

  // 1. Saved setting switcherPreviewCapture = false skips capture and 900ms wait,
  // while existing cached previews remain readable.
  const cachedBlob = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/webp' });
  await db.write('previews', {
    id: 'https://example.com/',
    blob: cachedBlob,
    bytes: cachedBlob.size,
    width: 64,
    height: 48,
    at: Date.now(),
  });
  await db.mutate('Disable switcher preview capture', (s) => {
    s.settings.previewCapture = false;
    s.settings.switcherPreviewCapture = false;
  });
  const startOff = Date.now();
  await openSwitcher({ id: 7, windowId: 1 });
  const elapsedOff = Date.now() - startOff;
  assert.equal(captureCalls, 0, 'captureVisibleTab must not be called when switcherPreviewCapture is false');
  assert.equal(mounts, 1);
  assert(elapsedOff < 300, `Expected immediate mount without 900ms wait, got ${elapsedOff}ms`);
  const { preview } = await import('../extension/lib/previews.js');
  const cached = await preview('https://example.com/');
  assert(cached?.data.startsWith('data:image/webp;base64,'), 'existing cached preview must still be returned when switcher capture is off');

  // 2. Saved setting switcherPreviewCapture = true (default, even with previewCapture = false) runs capture.
  delete globalThis.__neoOverlayContext;
  delete globalThis.__neoCloseOverlay;
  await db.mutate('Enable switcher preview capture', (s) => {
    s.settings.previewCapture = false;
    s.settings.switcherPreviewCapture = true;
  });
  globalThis.chrome.tabs.captureVisibleTab = async () => {
    captureCalls++;
    throw Error('stop after invoking capture');
  };
  const realNow = Date.now;
  Date.now = () => realNow() + 2000;
  try {
    await openSwitcher({ id: 8, windowId: 1 });
  } finally {
    Date.now = realNow;
  }
  assert.equal(captureCalls, 1, 'captureVisibleTab must be invoked when switcherPreviewCapture is true');
  assert.equal(mounts, 2);
});
