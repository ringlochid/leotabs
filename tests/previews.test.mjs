// SPDX-License-Identifier: MPL-2.0
import test from 'node:test';
import assert from 'node:assert/strict';

test('maybeTrimPreviews deletes expired previews when previewCapture is off and throttles repeated wakes', async (t) => {
  const stores = new Map();
  let previewGetAllCalls = 0;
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
            getAll: () => wrap(() => {
              if (name === 'previews') previewGetAllCalls++;
              return [...map.values()].map((v) => structuredClone(v));
            }),
            put: (value) => wrap(() => {
              map.set(value.id, structuredClone(value));
              return value.id;
            }),
            delete: (key) => wrap(() => {
              map.delete(key);
            }),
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
  const db = await import('../extension/lib/db.js?previews-test=' + Date.now());
  const previews = await import('../extension/lib/previews.js?previews-test=' + Date.now());
  t.after(() => {
    fakeDB.onversionchange?.();
    if (originalIDB === undefined) delete globalThis.indexedDB;
    else globalThis.indexedDB = originalIDB;
  });

  // Seed library with previewCapture explicitly disabled.
  await db.mutate('Disable preview capture', (s) => {
    s.settings.previewCapture = false;
    s.settings.previewLimitMB = 50;
  });

  const baseNow = Date.now();
  const expiredAt = baseNow - 15 * 86400000;
  const freshAt = baseNow - 1000;
  stores.get('previews').set('https://expired.example/', { id: 'https://expired.example/', bytes: 1000, at: expiredAt });
  stores.get('previews').set('https://fresh.example/', { id: 'https://fresh.example/', bytes: 1000, at: freshAt });

  const localStore = {};
  const storage = {
    get: async (k) => ({ [k]: localStore[k] }),
    set: async (v) => Object.assign(localStore, v),
  };

  // 1. First periodic sweep deletes expired preview even though previewCapture is false.
  let clock = baseNow;
  const ranFirst = await previews.maybeTrimPreviews({
    storage,
    getState: db.getState,
    trim: previews.trimPreviews,
    now: () => clock,
    useMemoryCache: false,
  });
  assert.equal(ranFirst, true);
  assert.equal(stores.get('previews').has('https://expired.example/'), false, 'expired preview must be deleted with previewCapture off');
  assert.equal(stores.get('previews').has('https://fresh.example/'), true, 'fresh preview must remain');
  assert.equal(previewGetAllCalls, 1);

  // 2. Subsequent worker wake within the interval skips scanning previews.
  clock += 60_000;
  const ranSecond = await previews.maybeTrimPreviews({
    storage,
    getState: db.getState,
    trim: previews.trimPreviews,
    now: () => clock,
    useMemoryCache: false,
  });
  assert.equal(ranSecond, false);
  assert.equal(previewGetAllCalls, 1, 'throttled wake must not rescan previews');

  // 3. After interval elapses, another expired preview is cleaned up without new captures.
  stores.get('previews').set('https://expired-2.example/', { id: 'https://expired-2.example/', bytes: 1000, at: expiredAt });
  clock += previews.PREVIEW_TRIM_INTERVAL_MS;
  const ranThird = await previews.maybeTrimPreviews({
    storage,
    getState: db.getState,
    trim: previews.trimPreviews,
    now: () => clock,
    useMemoryCache: false,
  });
  assert.equal(ranThird, true);
  assert.equal(stores.get('previews').has('https://expired-2.example/'), false);
  assert.equal(previewGetAllCalls, 2);
});
