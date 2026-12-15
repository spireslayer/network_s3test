// BranchState Unified Ren'Py WASM Browser Bridge (v4):
//   1. Zero-MEMFS-Copy Off-WASM Blob Store (pack backing for art.bin + bounded LRU for Range shards)
//   2. Browser-Native Direct GPU Texture Pipeline (createImageBitmap -> gl.texImage2D -> bitmap.close)
//   3. AOT Scene-Graph Predictive ImageBitmap Prefetcher (0 WASM RAM, 0ms scene switch)
//   4. Ultra-Fast Quick Resume (IndexedDB + visibilitychange/pagehide + Cmd+Shift+R / ?reset=1 + iframe support)
(() => {
  if (window.__bsWasmBridgeInstalled) return;
  window.__bsWasmBridgeInstalled = true;

  const isMobile = /Mobile|Android|iPad|iPhone/i.test(navigator.userAgent) ||
    (navigator.userAgent.includes("Mac") && navigator.maxTouchPoints > 1);

  // Detect same-origin parent window (e.g. Slay the Princess runs engine inside an iframe)
  let topWin = window;
  try {
    if (window.parent && window.parent !== window && window.parent.location?.origin === location.origin) {
      topWin = window.parent;
    }
  } catch {}

  // ------------------------------------------------------------------ 1. Off-WASM Compressed Blob Store
  const BLOB_LRU_LIMIT = isMobile ? 14 * 1024 * 1024 : 28 * 1024 * 1024;
  const blobLru = new Map(); // lowerKey -> { orig: relpath, bytes: Uint8Array }
  let blobLruBytes = 0;

  // Bulk pack backing (e.g. Milk Outside art.bin: 1 single Uint8Array, 0 MEMFS copies!)
  let packBuf = null;
  const packIndex = new Map(); // lowerKey -> [offset, length, origRel]

  const stats = {
    blobHits: 0,
    packHits: 0,
    memfsHits: 0,
    memfsMaterialized: 0,
    directUploads: 0,
    directPredecodes: 0,
    prefetchHits: 0,
    prefetchRequested: 0,
    directFallbacks: 0,
    wasmBytesAvoided: 0,
    decodeMsTotal: 0,
    uploadMsTotal: 0,
    blobLruBytes: 0,
    packCount: 0,
  };
  window.__bsBridgeStats = stats;

  function normRel(p) {
    let s = String(p || "").replace(/^\/+/, "");
    if (s.startsWith("game/")) s = s.slice(5);
    return s;
  }

  function normKey(p) {
    return normRel(p).toLowerCase();
  }

  function guessMime(p) {
    const low = String(p || "").toLowerCase();
    if (low.endsWith(".webp")) return "image/webp";
    if (low.endsWith(".jpg") || low.endsWith(".jpeg")) return "image/jpeg";
    if (low.endsWith(".png")) return "image/png";
    if (low.endsWith(".avif")) return "image/avif";
    return "application/octet-stream";
  }

  window.__bsRegisterPack = function (uint8Array, entries) {
    packBuf = uint8Array;
    packIndex.clear();
    let count = 0;
    for (const [rel, off, len] of entries) {
      const nr = normRel(rel);
      packIndex.set(nr.toLowerCase(), [off, len, nr]);
      count++;
    }
    stats.packCount = count;
    return count;
  };

  window.__bsPutBlob = function (relpath, uint8Array) {
    const nr = normRel(relpath);
    const k = nr.toLowerCase();
    const prev = blobLru.get(k);
    if (prev) {
      blobLruBytes -= prev.bytes.byteLength;
      blobLru.delete(k);
    }
    const len = uint8Array.byteLength;
    while (blobLruBytes + len > BLOB_LRU_LIMIT && blobLru.size > 0) {
      const oldestKey = blobLru.keys().next().value;
      const old = blobLru.get(oldestKey);
      blobLru.delete(oldestKey);
      blobLruBytes -= old.bytes.byteLength;
    }
    blobLru.set(k, { orig: nr, bytes: uint8Array });
    blobLruBytes += len;
    stats.blobLruBytes = blobLruBytes;
    return 1;
  };

  function findOffWasmEntry(relpath) {
    const k = normKey(relpath);
    const candidates = k.startsWith("images/") ? [k] : [k, "images/" + k];
    for (const ck of candidates) {
      const lru = blobLru.get(ck);
      if (lru) {
        blobLru.delete(ck);
        blobLru.set(ck, lru);
        stats.blobHits++;
        return { orig: lru.orig, bytes: lru.bytes, fromPack: false };
      }
      const pe = packIndex.get(ck);
      if (pe && packBuf) {
        stats.packHits++;
        return { orig: pe[2], bytes: packBuf.subarray(pe[0], pe[0] + pe[1]), fromPack: true };
      }
    }
    return null;
  }

  window.__bsHasBlob = function (relpath) {
    const k = normKey(relpath);
    if (blobLru.has(k) || packIndex.has(k)) return 1;
    if (!k.startsWith("images/") && (blobLru.has("images/" + k) || packIndex.has("images/" + k))) return 1;
    return 0;
  };

  // On-demand fallback for <1% CPU im.* operations (im.Crop, im.AlphaMask, get_pixel)
  window.__bsMaterializeMemfs = function (relpath) {
    const FS = window.FS || window.Module?.FS;
    if (!FS) return 0;
    const nr = normRel(relpath);
    const fullReq = "/game/" + nr;
    try {
      if (FS.analyzePath(fullReq).exists) return 1;
    } catch {}
    const found = findOffWasmEntry(nr);
    if (!found) return 0;
    const full = "/game/" + found.orig;
    try {
      if (FS.analyzePath(full).exists) return 1;
    } catch {}
    try {
      const dir = full.slice(0, full.lastIndexOf("/"));
      if (dir) FS.mkdirTree(dir);
      // Copy slice if backed by shared packBuf so MEMFS unlink cannot mutate packBuf
      const copy = found.fromPack ? found.bytes.slice() : found.bytes;
      FS.writeFile(full, copy, { canOwn: true });
      stats.memfsMaterialized++;
      return 1;
    } catch {
      return 0;
    }
  };

  // ------------------------------------------------------------------ 2. Browser-Native Direct GPU Pipeline
  const MAX_BITMAPS = isMobile ? 8 : 14;
  const bmpCache = new Map(); // lowerKey -> { state: 0|1|-1, bitmap, w, h, t0, fromPrefetch }

  function evictBitmapsIfNeeded() {
    while (bmpCache.size >= MAX_BITMAPS) {
      const oldestKey = bmpCache.keys().next().value;
      const old = bmpCache.get(oldestKey);
      bmpCache.delete(oldestKey);
      if (old?.bitmap) try { old.bitmap.close(); } catch {}
    }
  }

  function startBitmapDecode(key, bytes, fromPrefetch) {
    const existing = bmpCache.get(key);
    if (existing) {
      if (!fromPrefetch && existing.fromPrefetch && existing.state === 1) {
        stats.prefetchHits++;
        existing.fromPrefetch = false;
      }
      return existing.state;
    }
    evictBitmapsIfNeeded();
    const job = { state: 0, bitmap: null, w: 0, h: 0, t0: performance.now(), fromPrefetch: !!fromPrefetch };
    bmpCache.set(key, job);
    stats.directPredecodes++;

    const blob = new Blob([bytes], { type: guessMime(key) });
    createImageBitmap(blob, {
      premultiplyAlpha: "premultiply",
      colorSpaceConversion: "none",
    })
      .then((bmp) => {
        if (bmpCache.get(key) !== job) {
          try { bmp.close(); } catch {}
          return;
        }
        job.bitmap = bmp;
        job.w = bmp.width;
        job.h = bmp.height;
        job.state = 1;
        stats.decodeMsTotal += performance.now() - job.t0;
      })
      .catch(() => {
        job.state = -1;
        stats.directFallbacks++;
      });
    return 0;
  }

  // Called by Python Cache.get: checks Off-WASM BlobStore FIRST, then MEMFS fallback!
  window.__bsDirectPrepare = function (relpath, memfsPath, isPredict) {
    const key = normKey(relpath || memfsPath);
    if (key.endsWith(".svg") || typeof createImageBitmap !== "function") {
      stats.directFallbacks++;
      return -1;
    }
    const existing = bmpCache.get(key) || (!key.startsWith("images/") ? bmpCache.get("images/" + key) : null);
    if (existing) {
      if (!bmpCache.has(key)) bmpCache.set(key, existing);
      if (!isPredict && existing.fromPrefetch && existing.state === 1) {
        stats.prefetchHits++;
        existing.fromPrefetch = false;
      }
      return existing.state;
    }

    let bytes = null;
    const found = findOffWasmEntry(key);
    if (found) {
      bytes = found.bytes;
    } else if (memfsPath) {
      const FS = window.FS || window.Module?.FS;
      if (FS) {
        try {
          bytes = FS.readFile(memfsPath);
          if (bytes && bytes.byteLength >= 16) stats.memfsHits++;
        } catch {}
      }
    }
    if (!bytes || bytes.byteLength < 16) {
      return -2; // Missing from both blob store & MEMFS -> caller should trigger network fetch
    }
    // Never evict live bitmaps or burn CPU decoding speculative predict=True images when pool is nearly full
    if (isPredict && bmpCache.size >= Math.max(4, MAX_BITMAPS - 2)) {
      return 0;
    }
    return startBitmapDecode(key, bytes, !!isPredict);
  };

  window.__bsDirectReady = function (relpath) {
    const j = bmpCache.get(normKey(relpath));
    return j ? j.state : -1;
  };

  window.__bsDirectUpload = function (relpath, glTexId, wantMipmap) {
    const key = normKey(relpath);
    const j = bmpCache.get(key);
    bmpCache.delete(key);
    if (!j || j.state !== 1 || !j.bitmap) {
      if (j?.bitmap) try { j.bitmap.close(); } catch {}
      stats.directFallbacks++;
      return "";
    }
    const bmp = j.bitmap;
    const w = j.w, h = j.h;
    try {
      const gl = window.GLctx;
      const GL = window.GL;
      if (!gl || !GL || !GL.textures) throw new Error("GLctx/GL unavailable");
      const glTex = GL.textures[glTexId];
      if (!glTex) throw new Error("Unknown GL texture id " + glTexId);

      const t0 = performance.now();
      const prevTex = gl.getParameter(gl.TEXTURE_BINDING_2D);
      const prevAlign = gl.getParameter(gl.UNPACK_ALIGNMENT);
      const prevFlipY = gl.getParameter(gl.UNPACK_FLIP_Y_WEBGL);
      const prevPremul = gl.getParameter(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL);

      gl.bindTexture(gl.TEXTURE_2D, glTex);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);

      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bmp);
      if (wantMipmap) {
        gl.generateMipmap(gl.TEXTURE_2D);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      } else {
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      }
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

      gl.pixelStorei(gl.UNPACK_ALIGNMENT, prevAlign);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, prevFlipY);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, prevPremul);
      gl.bindTexture(gl.TEXTURE_2D, prevTex);

      bmp.close();
      stats.directUploads++;
      stats.wasmBytesAvoided += w * h * 4;
      stats.uploadMsTotal += performance.now() - t0;
      return JSON.stringify([w, h]);
    } catch (e) {
      try { bmp.close(); } catch {}
      stats.directFallbacks++;
      console.error("bs_direct_gpu upload err:", e);
      return "";
    }
  };

  // ------------------------------------------------------------------ 3. AOT Scene-Graph Prefetcher
  let prefetchActive = 0;
  const prefetchQueue = [];
  const prefetchSeen = new Set();

  function pumpPrefetch() {
    while (prefetchActive < 2 && prefetchQueue.length > 0) {
      const rel = prefetchQueue.shift();
      const key = normKey(rel);
      if (bmpCache.has(key)) continue;
      const found = findOffWasmEntry(key);
      if (found) {
        startBitmapDecode(key, found.bytes, true);
        continue;
      }
      // Check MEMFS
      const FS = window.FS || window.Module?.FS;
      if (FS) {
        try {
          const mp = "/game/" + normRel(rel);
          if (FS.analyzePath(mp).exists) {
            const mb = FS.readFile(mp);
            if (mb && mb.byteLength >= 16) {
              startBitmapDecode(key, mb, true);
              continue;
            }
          }
        } catch {}
      }
      // Remote fetch via boot.js hook (bounded & opt-in; games with native playPrefetch skip extra network)
      if (typeof window.__bsFetchImageBlob === "function" && window.__bsAllowRemotePrefetch !== false) {
        prefetchActive++;
        const fetchRel = normRel(rel);
        Promise.resolve(window.__bsFetchImageBlob(fetchRel))
          .then((arr) => {
            if (arr && arr.byteLength >= 16) {
              window.__bsPutBlob(fetchRel, arr);
              startBitmapDecode(key, arr, true);
            }
          })
          .catch(() => {})
          .finally(() => {
            prefetchActive--;
            pumpPrefetch();
          });
      }
    }
  }

  window.__bsPrefetchImages = function (relpathsJson) {
    try {
      const list = typeof relpathsJson === "string" ? JSON.parse(relpathsJson) : relpathsJson;
      if (!Array.isArray(list)) return 0;
      let added = 0;
      const cap = (typeof window.__bsFetchImageBlob === "function" && window.__bsAllowRemotePrefetch !== false && !packBuf) ? 2 : 6;
      for (const raw of list) {
        if (added >= cap || prefetchQueue.length >= 10) break;
        const nr = normRel(raw);
        const key = nr.toLowerCase();
        if (!key || key.endsWith(".svg") || bmpCache.has(key)) continue;
        if (prefetchSeen.has(key)) continue;
        prefetchSeen.add(key);
        if (prefetchSeen.size > 120) prefetchSeen.clear();
        prefetchQueue.push(nr);
        stats.prefetchRequested++;
        added++;
      }
      pumpPrefetch();
      return added;
    } catch {
      return 0;
    }
  };

  // ------------------------------------------------------------------ 4. Ultra-Fast Quick Resume (IndexedDB)
  const localParams = new URLSearchParams(location.search);
  const topParams = new URLSearchParams(topWin.location.search);
  let hardReset = localParams.has("reset") || localParams.has("noresume") ||
    topParams.has("reset") || topParams.has("noresume");
  try {
    const resetTs = Number(topWin.sessionStorage.getItem("bs_qr_reset_ts") || 0);
    if (resetTs && Date.now() - resetTs < 5000) {
      hardReset = true;
      topWin.sessionStorage.removeItem("bs_qr_reset_ts");
    }
  } catch {}

  // Capture Cmd+Shift+R / Ctrl+Shift+R on both iframe and parent window so hard reload clears Quick Resume!
  function onHardReloadKey(e) {
    if ((e.metaKey || e.ctrlKey) && e.shiftKey && (e.code === "KeyR" || e.key === "r" || e.key === "R")) {
      try { topWin.sessionStorage.setItem("bs_qr_reset_ts", String(Date.now())); } catch {}
    }
  }
  window.addEventListener("keydown", onHardReloadKey, true);
  if (topWin !== window) {
    try { topWin.addEventListener("keydown", onHardReloadKey, true); } catch {}
  }

  const GAME_KEY = "qr2:" + topWin.location.pathname.replace(/\/+$/, "");
  const DB_NAME = "bs_quick_resume_v2";
  const STORE = "slots";
  let dbP = null, pendingB64 = null, pendingMeta = null, loadedReady = false;
  let latestBuffered = null; // { b64, meta }

  function openDb() {
    if (dbP) return dbP;
    dbP = new Promise((res, rej) => {
      const r = indexedDB.open(DB_NAME, 1);
      r.onupgradeneeded = () => { if (!r.result.objectStoreNames.contains(STORE)) r.result.createObjectStore(STORE); };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    return dbP;
  }

  async function idbOp(mode, fn) {
    const db = await openDb();
    return new Promise((res, rej) => {
      const tx = db.transaction(STORE, mode);
      const req = fn(tx.objectStore(STORE));
      if (req) {
        req.onsuccess = () => res(req.result ?? null);
        req.onerror = () => rej(req.error);
      } else {
        tx.oncomplete = () => res(null);
        tx.onerror = () => rej(tx.error);
      }
    });
  }

  const qrReadyP = (async () => {
    try {
      if (hardReset) {
        await idbOp("readwrite", (s) => s.delete(GAME_KEY));
        loadedReady = true;
        return;
      }
      const rec = await idbOp("readonly", (s) => s.get(GAME_KEY));
      if (rec && rec.b64) {
        pendingB64 = rec.b64;
        pendingMeta = rec.meta || null;
      }
    } catch (e) {
      console.warn("bs_qr preload:", e);
    } finally {
      loadedReady = true;
    }
  })();

  window.__bsQrReady = qrReadyP;
  window.__bsQrStats = { saves: 0, restored: false, hardReset, gameKey: GAME_KEY, lastMeta: null, lastError: null };
  window.__bsQrFlushRequested = 0;

  window.__bsQuickResumeReady = () => (loadedReady ? 1 : 0);
  window.__bsQuickResumeHasPending = () => (loadedReady && pendingB64 ? 1 : 0);
  window.__bsQuickResumeConsume = () => {
    if (!loadedReady || !pendingB64) return "";
    const out = pendingB64;
    pendingB64 = null;
    window.__bsQrStats.restored = true;
    window.__bsQrStats.restoredMeta = pendingMeta;
    return out;
  };
  window.__bsQuickResumeSave = (b64, meta) => {
    latestBuffered = { b64, meta };
    window.__bsQrStats.saves++;
    window.__bsQrStats.lastMeta = meta;
    window.__bsQrFlushRequested = 0;
    idbOp("readwrite", (s) => s.put({ b64, meta, savedAt: Date.now() }, GAME_KEY)).catch((e) => {
      window.__bsQrStats.lastError = String(e);
    });
  };
  window.__bsQuickResumeClear = () => {
    pendingB64 = null;
    latestBuffered = null;
    return idbOp("readwrite", (s) => s.delete(GAME_KEY)).catch(() => {});
  };

  function onHideFlush() {
    window.__bsQrFlushRequested = 1;
    if (latestBuffered) {
      idbOp("readwrite", (s) => s.put({ ...latestBuffered, savedAt: Date.now() }, GAME_KEY)).catch(() => {});
    }
  }
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") onHideFlush(); });
  window.addEventListener("pagehide", onHideFlush);
  if (topWin !== window) {
    try {
      topWin.document.addEventListener("visibilitychange", () => { if (topWin.document.visibilityState === "hidden") onHideFlush(); });
      topWin.addEventListener("pagehide", onHideFlush);
    } catch {}
  }
})();
