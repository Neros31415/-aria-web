// OMNIA local persistence (IndexedDB): map session = geometry, edits, selection, view.
// Device-local only; no credential or conversation content is stored here.
const DB = "omnia", STORE = "kv", VERSION = 1;
let dbp = null;
function db() {
  if (!("indexedDB" in self)) return Promise.reject(new Error("IndexedDB indisponible"));
  dbp ||= new Promise((res, rej) => {
    const r = indexedDB.open(DB, VERSION);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
  return dbp;
}
const tx = async (mode, fn) => { const d = await db(); return new Promise((res, rej) => { const t = d.transaction(STORE, mode); const req = fn(t.objectStore(STORE)); t.oncomplete = () => res(req?.result); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error); }); };
export const idbGet = (key) => tx("readonly", (s) => s.get(key));
export const idbSet = (key, value) => tx("readwrite", (s) => s.put(value, key));
export const idbDel = (key) => tx("readwrite", (s) => s.delete(key));
