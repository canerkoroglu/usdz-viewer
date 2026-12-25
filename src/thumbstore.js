// IndexedDB persistence for gallery preview thumbnails.
// Every operation degrades gracefully: if IndexedDB is unavailable (private
// mode, storage disabled, quota) previews simply are not persisted.

const DB_NAME = 'usdz-viewer';
const STORE = 'thumbs';

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbPromise;
}

/** Load every stored thumbnail into `target` (a Map: name -> entry). */
export async function loadAllThumbs(target) {
  const db = await openDb();
  if (!db) return;
  await new Promise((resolve) => {
    try {
      // Two bulk reads instead of a cursor, which costs a round trip per entry.
      const tx = db.transaction(STORE, 'readonly');
      const keys = tx.objectStore(STORE).getAllKeys();
      const values = tx.objectStore(STORE).getAll();
      tx.oncomplete = () => {
        keys.result.forEach((key, i) => target.set(key, values.result[i])); // both in key order
        resolve();
      };
      tx.onerror = tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

/** Persist one thumbnail entry under `name` (fire-and-forget). */
export async function putThumb(name, entry) {
  const db = await openDb();
  if (!db) return;
  try {
    db.transaction(STORE, 'readwrite').objectStore(STORE).put(entry, name);
  } catch {
    /* quota / private mode — the in-memory copy still works */
  }
}
