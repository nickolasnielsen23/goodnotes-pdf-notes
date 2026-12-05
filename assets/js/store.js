// Everything is kept in this browser (IndexedDB). Nothing is uploaded anywhere.
//   docs  : library entries   {id, name, size, pages, added, opened, noteCount, title}
//   files : the PDF bytes      {id, data}
//   user  : your work on a doc {docId, entries[], outline[], settings{}, lastPage}
//   text  : search index       {docId, pages[]}

const DB = 'inkmark';
let dbp = null;

function db() {
  if (!dbp) {
    dbp = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB, 1);
      req.onupgradeneeded = () => {
        const d = req.result;
        d.createObjectStore('docs', { keyPath: 'id' });
        d.createObjectStore('files', { keyPath: 'id' });
        d.createObjectStore('user', { keyPath: 'docId' });
        d.createObjectStore('text', { keyPath: 'docId' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbp;
}

async function run(store, mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction(store, mode);
    const req = fn(t.objectStore(store));
    t.oncomplete = () => resolve(req ? req.result : undefined);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

export const get = (store, key) => run(store, 'readonly', (s) => s.get(key));
export const put = (store, value) => run(store, 'readwrite', (s) => s.put(value));
export const del = (store, key) => run(store, 'readwrite', (s) => s.delete(key));
export const all = (store) => run(store, 'readonly', (s) => s.getAll());

export async function removeDoc(id) {
  await Promise.all([del('docs', id), del('files', id), del('user', id), del('text', id), del('files', 'orig:' + id)]);
}

export async function askPersistent() {
  try { if (navigator.storage?.persist) await navigator.storage.persist(); } catch { /* ignore */ }
}
