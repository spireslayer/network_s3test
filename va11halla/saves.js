// Fast non-blocking IndexedDB saves (compatible with existing va11-saves store)
const saveDirectory = "/butterscotch/saves";
const validRelativePath = path =>
  path.split("/").every(part => part && part !== "." && part !== ".." && !part.includes("\\"));

export function writeMemoryFile(fs, fullPath, bytes) {
  const dir = fullPath.slice(0, fullPath.lastIndexOf("/"));
  if (dir) fs.mkdirTree(dir);
  try { fs.unlink(fullPath); } catch {}
  fs.writeFile(fullPath, bytes);
}

function idbResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function within(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Storage timeout")), ms); }),
  ]).finally(() => clearTimeout(timer));
}

export function startSaves(onUnavailable) {
  const changes = new Set();
  let db, fs;

  function commit(files) {
    const tx = db.transaction("files", "readwrite");
    tx.onabort = () => onUnavailable?.(tx.error);
    const store = tx.objectStore("files");
    for (const f of files) {
      if (f.deleted) store.delete(f.path);
      else store.put(f);
    }
  }

  const opening = (async () => {
    const open = indexedDB.open("va11-saves", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("files", { keyPath: "path" });
    db = await within(idbResult(open), 800);
    return await within(idbResult(db.transaction("files").objectStore("files").getAll()), 600);
  })().catch(err => {
    db = undefined;
    onUnavailable?.(err);
    return [];
  });

  function flush() {
    if (!db || !fs) return;
    const files = [];
    for (const path of changes) {
      try {
        files.push({ path, bytes: fs.readFile(`${saveDirectory}/${path}`) });
      } catch (err) {
        if (err.errno === 44) files.push({ path, deleted: true });
        else onUnavailable?.(err);
      }
    }
    changes.clear();
    try { commit(files); } catch (err) { onUnavailable?.(err); }
  }

  return {
    async restore(runtimeFS) {
      fs = runtimeFS;
      fs.mkdirTree(saveDirectory);
      for (const { path, bytes } of await opening) {
        if (bytes && validRelativePath(path)) writeMemoryFile(fs, `${saveDirectory}/${path}`, bytes);
      }
    },
    changed(fullPath) {
      const prefix = saveDirectory + "/";
      if (!db || !fullPath.startsWith(prefix)) return;
      const path = fullPath.slice(prefix.length);
      if (!validRelativePath(path)) return;
      if (!changes.size) queueMicrotask(flush);
      changes.add(path);
    },
  };
}
