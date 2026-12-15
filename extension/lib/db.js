// SPDX-License-Identifier: MPL-2.0
import { migrate, clone, stamp, uid, safeURL } from './model.js';
let connection;
export function journalSummary({ before, beforeCollection,afterCollection, tabs, snapshot, sourceGroups, blocks, after, pages, ...operation }) {
  return { ...operation, ...(pages ? { pages: pages.map(journalSummary) } : {}), recoverable: !!snapshot, undoable: operation.undoable || !!before };
}
function closedRows(operation) {
  const closed = new Set(operation.closed || []);
  return (operation.tabs || [])
    .filter((tab) => closed.has(tab.id))
    .flatMap((tab) => {
      const url = safeURL(tab.resourceUrl || tab.pendingUrl || tab.url);
      return url
        ? [
            {
              id: `${operation.id}:${tab.id}`,
              title: tab.title || url,
              url,
              at: operation.at,
              collectionId: operation.collectionId || null,
              operationId: operation.id,
            },
          ]
        : [];
    });
}
export function openDB() {
  return (connection ||= new Promise((resolve, reject) => {
    const request = indexedDB.open('neo-library', 4);
    request.onupgradeneeded = () => {
      for (const name of [
        'state',
        'journal',
        'previews',
        'parked',
        'journalMeta',
        'closed',
        'timeline',
        'favicons',
      ]) {
        if (!request.result.objectStoreNames.contains(name))
          request.result.createObjectStore(name, { keyPath: 'id' });
      }
      const cursor = request.transaction.objectStore('journal').openCursor();
      cursor.onsuccess = () => {
        const item = cursor.result;
        if (!item) return;
        request.transaction.objectStore('journalMeta').put(journalSummary(item.value));
        for (const row of closedRows(item.value))
          request.transaction.objectStore('closed').put(row);
        item.continue();
      };
    };
    request.onsuccess = () => {
      request.result.onversionchange = () => {
        request.result.close();
        connection = null;
      };
      resolve(request.result);
    };
    request.onerror = () => {
      connection = null;
      reject(request.error);
    };
  }));
}
export async function read(store, id) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const r = db.transaction(store).objectStore(store).get(id);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
export async function all(store) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const r = db.transaction(store).objectStore(store).getAll();
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
export async function write(store, value) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(
      store === 'journal' ? ['journal', 'journalMeta', 'closed', 'timeline'] : store,
      'readwrite',
      { durability: 'strict' },
    );
    if (store === 'journal') {
      const previous = tx.objectStore('journal').get(value.id);
      previous.onsuccess = () => {
        const existing = new Set(previous.result?.closed || []);
        for (const row of closedRows({
          ...value,
          closed: (value.closed || []).filter((id) => !existing.has(id)),
        }))
          tx.objectStore('closed').put(row);
      };
      tx.objectStore('journalMeta').put(journalSummary(value));
    }
    tx.objectStore(store).put(value);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Save interrupted. Try again.'));
  });
}
export async function remove(store, id) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(
      store === 'journal' ? ['journal', 'journalMeta'] : store,
      'readwrite',
    );
    tx.objectStore(store).delete(id);
    if (store === 'journal') tx.objectStore('journalMeta').delete(id);
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
}
// Check a capture's generation inside the transaction, after earlier queued
// writes finish. A stale capture leaves the existing cached image untouched.
export async function writeIf(store, value, allowed) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    let written = false;
    const request = tx.objectStore(store).get(value.id);
    request.onsuccess = () => {
      if (allowed()) {
        tx.objectStore(store).put(value);
        written = true;
      }
    };
    tx.oncomplete = () => resolve(written);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || Error('Save interrupted. Try again.'));
  });
}
export function timelineEntryMeta(row) {
  return {
    id: row.id,
    at: row.at,
    windowId: row.windowId ?? null,
    collectionId: row.collectionId ?? null,
    version: !!row.version,
  };
}
function syncTimelineMetaInTx(tx, upsertedRows = [], onError = () => {}) {
  const history = tx.objectStore('timeline');
  const stateStore = tx.objectStore('state');
  let metaLoaded = false, countLoaded = false, storedMeta, totalCount, failed = false;
  const guard = (fn) => () => {
    if (failed) return;
    try {
      fn();
    } catch (error) {
      failed = true;
      onError(error);
    }
  };
  const finish = (meta) => {
    // Keep oldest-to-newest order in byId before reversing so same-ms ties prefer the newer write.
    const byId = new Map([...meta].reverse().map((entry) => [entry.id, entry]));
    for (const row of upsertedRows) {
      history.put(row);
      byId.delete(row.id);
      byId.set(row.id, timelineEntryMeta(row));
    }
    const cutoff = stamp() - 30 * 86400000;
    const sorted = [...byId.values()].reverse().sort((a, b) => b.at - a.at);
    const kept = [];
    for (let i = 0; i < sorted.length; i++) {
      const entry = sorted[i];
      if (i >= 200 || entry.at < cutoff) history.delete(entry.id);
      else kept.push(entry);
    }
    stateStore.put({ id: 'timelineMeta', value: kept });
  };
  const proceed = () => {
    if (!metaLoaded || !countLoaded) return;
    if (Array.isArray(storedMeta) && storedMeta.length === totalCount) {
      finish(storedMeta);
      return;
    }
    const rebuilt = [];
    const cursorReq = history.openCursor();
    cursorReq.onsuccess = guard(() => {
      const cursor = cursorReq.result;
      if (!cursor) {
        finish(rebuilt);
        return;
      }
      rebuilt.push(timelineEntryMeta(cursor.value));
      cursor.continue();
    });
  };
  const metaReq = stateStore.get('timelineMeta');
  metaReq.onsuccess = guard(() => {
    storedMeta = metaReq.result?.value;
    metaLoaded = true;
    proceed();
  });
  const countReq = history.count();
  countReq.onsuccess = guard(() => {
    totalCount = countReq.result;
    countLoaded = true;
    proceed();
  });
}
export async function appendTimeline(row) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['timeline', 'state'], 'readwrite', { durability: 'strict' });
    let settled = false;
    const fail = (error) => {
      if (!settled) {
        settled = true;
        reject(error);
      }
      try { tx.abort(); } catch {}
    };
    syncTimelineMetaInTx(tx, [row], fail);
    tx.oncomplete = () => { if (!settled) { settled = true; resolve(); } };
    tx.onerror = () => { if (!settled) { settled = true; reject(tx.error); } };
    tx.onabort = () => { if (!settled) { settled = true; reject(tx.error || new Error('Save interrupted. Try again.')); } };
  });
}
async function persistRebuiltTimelineMeta(db, expectedCount, rebuiltMeta) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['timeline', 'state'], 'readwrite');
    let settled = false;
    const fail = (error) => {
      if (!settled) {
        settled = true;
        reject(error);
      }
      try { tx.abort(); } catch {}
    };
    const countReq = tx.objectStore('timeline').count();
    countReq.onsuccess = () => {
      try {
        if (countReq.result === expectedCount) {
          tx.objectStore('state').put({ id: 'timelineMeta', value: rebuiltMeta });
        }
      } catch (error) {
        fail(error);
      }
    };
    tx.oncomplete = () => { if (!settled) { settled = true; resolve(); } };
    tx.onerror = () => { if (!settled) { settled = true; reject(tx.error); } };
    tx.onabort = () => { if (!settled) { settled = true; reject(tx.error || new Error('Save interrupted. Try again.')); } };
  });
}
export async function latestTimelineRow(windowId, collectionId = null) {
  const db = await openDB();
  const { result, rebuiltMeta, totalCount } = await new Promise((resolve, reject) => {
    const tx = db.transaction(['timeline', 'state'], 'readonly');
    const history = tx.objectStore('timeline');
    const stateStore = tx.objectStore('state');
    let metaLoaded = false, countLoaded = false, storedMeta, totalCount, result, rebuiltMeta = null;
    let settled = false, failed = false;
    const targetCollection = collectionId || null;
    const fail = (error) => {
      failed = true;
      if (!settled) {
        settled = true;
        reject(error);
      }
      try { tx.abort(); } catch {}
    };
    const guard = (fn) => () => {
      if (failed) return;
      try { fn(); } catch (error) { fail(error); }
    };
    const proceed = () => {
      if (!metaLoaded || !countLoaded) return;
      if (Array.isArray(storedMeta) && storedMeta.length === totalCount) {
        const match = storedMeta.find(
          (r) => !r.version && r.windowId === windowId && (r.collectionId || null) === targetCollection,
        );
        if (!match) return;
        const getReq = history.get(match.id);
        getReq.onsuccess = guard(() => {
          result = getReq.result;
        });
        return;
      }
      const allReq = history.getAll();
      allReq.onsuccess = guard(() => {
        const sorted = allReq.result.sort((a, b) => b.at - a.at);
        result = sorted.find(
          (r) => !r.version && r.windowId === windowId && (r.collectionId || null) === targetCollection,
        );
        rebuiltMeta = sorted.map(timelineEntryMeta);
      });
    };
    const metaReq = stateStore.get('timelineMeta');
    metaReq.onsuccess = guard(() => {
      storedMeta = metaReq.result?.value;
      metaLoaded = true;
      proceed();
    });
    const countReq = history.count();
    countReq.onsuccess = guard(() => {
      totalCount = countReq.result;
      countLoaded = true;
      proceed();
    });
    tx.oncomplete = () => { if (!settled) { settled = true; resolve({ result, rebuiltMeta, totalCount }); } };
    tx.onerror = () => { if (!settled) { settled = true; reject(tx.error); } };
    tx.onabort = () => { if (!settled) { settled = true; reject(tx.error || new Error('Read interrupted. Try again.')); } };
  });
  if (rebuiltMeta) {
    await persistRebuiltTimelineMeta(db, totalCount, rebuiltMeta).catch(() => {});
  }
  return result;
}
export async function getState() {
  return migrate((await read('state', 'library'))?.value);
}
// Automatic mirroring keeps a collection version, not a full-library Undo
// snapshot on every page-title change. Recheck inside the write transaction so
// a concurrent edit or pause cannot be overwritten by the read-only probe.
export async function mutateCollection(label, collectionId, transform, windowId) {
  const current = (await getState()).collections.find(c => c.id === collectionId);
  if (!current || !transform(clone(current))) return {changed:false};
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['state', 'timeline'], 'readwrite', {durability:'strict'});
    let changed = false, settled = false;
    const fail = (error) => {
      if (!settled) { settled = true; reject(error); }
      try { tx.abort(); } catch {}
    };
    tx.oncomplete = () => { if (!settled) { settled = true; resolve({changed}); } };
    tx.onerror = () => { if (!settled) { settled = true; reject(tx.error); } };
    tx.onabort = () => { if (!settled) { settled = true; reject(tx.error || Error('Save interrupted. Try again.')); } };
    const request = tx.objectStore('state').get('library');
    request.onsuccess = () => {
      try {
        const state = migrate(request.result?.value);
        const index = state.collections.findIndex(c => c.id === collectionId);
        if (index < 0) return;
        const before = state.collections[index], next = transform(clone(before));
        if (!next) return;
        if (next.then) throw Error('Collection transforms must be synchronous.');
        state.collections[index] = next;
        if (state.collections.reduce((n,c)=>n+c.links.length,0)>50000)
          throw Error('Library limit reached: 50,000 links.');
        state.revision++;
        syncTimelineMetaInTx(tx, [
          {id:uid(),at:stamp(),windowId,collectionId,name:before.name,reason:label,snapshot:before,version:true},
        ], fail);
        tx.objectStore('state').put({id:'library',value:state});
        changed = true;
      } catch (error) { fail(error); }
    };
  });
}
// One read-write transaction atomically commits the library and its recovery record.
export async function mutate(label, transform) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['state', 'journal', 'journalMeta', 'timeline'], 'readwrite', {
      durability: 'strict',
    });
    let result, settled = false;
    const fail = (error) => {
      if (!settled) { settled = true; reject(error); }
      try { tx.abort(); } catch {}
    };
    tx.onerror = () => { if (!settled) { settled = true; reject(tx.error); } };
    tx.onabort = () => { if (!settled) { settled = true; reject(tx.error || new Error('Save interrupted. Try again.')); } };
    tx.oncomplete = () => { if (!settled) { settled = true; resolve(result); } };
    const request = tx.objectStore('state').get('library');
    request.onsuccess = () => {
      try {
        const before = migrate(request.result?.value),
          next = clone(before);
        const detail = transform(next);
        if (detail?.then) throw new Error('Library transforms must be synchronous.');
        if (
          next.collections.length > 2000 ||
          next.collections.reduce((sum, c) => sum + c.links.length, 0) > 50000
        )
          throw new Error(
            'Library limit reached: 2,000 collections or 50,000 links. Remove collections to add more.',
          );
        if (detail?.unchanged) {
          result = { state: before, operation: null };
          return;
        }
        const versions = before.collections.filter((c) => {
          const after = next.collections.find((x) => x.id === c.id);
          return (
            after &&
            JSON.stringify([c.links, c.groups, c.note]) !==
              JSON.stringify([after.links, after.groups, after.note])
          );
        });
        if (versions.length) {
          syncTimelineMetaInTx(
            tx,
            versions.map((c) => ({
              id: uid(),
              at: stamp(),
              windowId: detail?.versionWindowId,
              collectionId: c.id,
              name: c.name,
              reason: label,
              snapshot: clone(c),
              version: true,
            })),
            fail,
          );
        }
        next.revision = before.revision + 1;
        const operation = {
          id: uid(),
          label,
          at: stamp(),
          status: 'committed',
          before,
          revision: next.revision,
          ...detail,
        };
        tx.objectStore('state').put({ id: 'library', value: next });
        tx.objectStore('journal').put(operation);
        tx.objectStore('journalMeta').put(journalSummary(operation));
        result = { state: next, operation };
      } catch (e) {
        fail(e);
      }
    };
  });
}
export async function undoLibrary(id) {
  const op = await read('journal', id);
  if (!op?.before) throw new Error('Can\'t undo this library change');
  return mutate(`Undo ${op.label}`, (state) => {
    if (state.revision !== op.revision)
      throw new Error(
        'Can\'t undo after newer edits. Restore a copy from Recovery.',
      );
    for (const key of Object.keys(state)) delete state[key];
    Object.assign(state, clone(op.before));
    return { undoes: id };
  });
}
export async function trimJournal() {
  const entries = (await all('journalMeta')).sort((a, b) => b.at - a.at);
  // Never prune incomplete operations. Keep at most 20 completed library snapshots.
  for (const e of entries
    .filter((e) => ['committed', 'complete', 'undone'].includes(e.status))
    .slice(20))
    await remove('journal', e.id);
  const closed = (await all('closed')).sort((a, b) => b.at - a.at);
  for (let i = 0; i < closed.length; i++)
    if (i >= 1000 || closed[i].at < Date.now() - 30 * 86400000)
      await remove('closed', closed[i].id);
}
