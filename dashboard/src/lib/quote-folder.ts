// Mark's quotes folder (Mark 2026-12-16: "creating a shared folder for the code to look for and have them pull from there and have a choice to tell the
// app to look for new info in the folder"). Chrome reads a folder he picks once, and only when he presses the button: nothing runs in the background and no
// Google or iCloud sign-in is stored. The folder can be a Google Drive folder on his Mac, so anyone he shares it with can drop PDFs in. Only reading is
// asked for, never writing. The choice is remembered in this browser (IndexedDB), not on the server.
export interface FolderPdf { name: string; path: string; size: number; modified: number; file: File }
type Handle = any;   // FileSystemDirectoryHandle: not in this project's TypeScript library
const DB = "saf-quote-folder", STORE = "handles", KEY = "folder";
const MAX_FILES = 400, MAX_DEPTH = 3;

export const folderSupported = (): boolean => typeof (window as any).showDirectoryPicker === "function";

function store<T>(mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest): Promise<T> {
  return new Promise((ok, no) => {
    const open = indexedDB.open(DB, 1);
    open.onupgradeneeded = () => open.result.createObjectStore(STORE);
    open.onerror = () => no(open.error);
    open.onsuccess = () => { const q = run(open.result.transaction(STORE, mode).objectStore(STORE)); q.onsuccess = () => { ok(q.result as T); open.result.close(); }; q.onerror = () => { no(q.error); open.result.close(); }; };
  });
}
export const savedFolder = (): Promise<Handle | null> => store<Handle>("readonly", (s) => s.get(KEY)).then((h) => h ?? null).catch(() => null);

/** Mark picks the folder. null = he closed the window without picking. */
export async function pickFolder(): Promise<Handle | null> {
  try {
    const h = await (window as any).showDirectoryPicker({ id: "saf-client-quotes", mode: "read" });
    await store("readwrite", (s) => s.put(h, KEY));
    return h;
  } catch (e) {
    if ((e as Error).name === "AbortError") return null;
    throw e;
  }
}
/** Chrome asks again after a restart, unless he chose "Allow on every visit". */
export async function mayRead(h: Handle): Promise<boolean> {
  return (await h.queryPermission({ mode: "read" })) === "granted" || (await h.requestPermission({ mode: "read" })) === "granted";
}
/** Every PDF in the folder and the folders inside it, newest first. */
export async function listPdfs(h: Handle, at = "", depth = 0, out: FolderPdf[] = []): Promise<FolderPdf[]> {
  for await (const e of h.values()) {
    if (out.length >= MAX_FILES) break;
    if (e.name.startsWith(".")) continue;
    if (e.kind === "directory") { if (depth < MAX_DEPTH) await listPdfs(e, `${at}${e.name}/`, depth + 1, out); continue; }
    if (!/\.pdf$/i.test(e.name)) continue;
    const f: File = await e.getFile();
    out.push({ name: e.name, path: at + e.name, size: f.size, modified: f.lastModified, file: f });
  }
  return depth ? out : out.sort((a, b) => b.modified - a.modified);
}
/** The name as the server files it, so a PDF already read is recognised by its name and size. */
export const filedName = (name: string): string => name.replace(/[^\w.() -]+/g, "_").slice(0, 120);
/** Does this file look like it is for this client: their last name in the file's name or in the folder it sits in. */
export const forClient = (path: string, client: string): boolean => {
  const last = client.trim().split(/\s+/).at(-1) ?? "";
  return last.length > 2 && path.toLowerCase().includes(last.toLowerCase());
};
export const asBase64 = (f: Blob): Promise<string> => new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(String(r.result)); r.onerror = () => no(new Error("The file could not be read")); r.readAsDataURL(f); });
