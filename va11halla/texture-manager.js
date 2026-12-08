// VA-11 Hall-A SOTA Texture Manager (Direct HF Bucket atlases.bin + sliced WebGL2 upload + VRAM LRU)

export function createTextureManager(manifest, initialLocale, stats, isMobile, hfBase) {
  const atlasesUrl = new URL("atlases.bin", hfBase).href;
  const worker = new Worker(new URL("./decode-worker.js?v=r4-hf", location.href), { type: "module" });
  worker.postMessage({ type: "init", url: atlasesUrl, size: manifest.atlasesSize });

  let locale = initialLocale;
  let pages = manifest.locales[locale].pages;
  let pinnedSet = new Set(manifest.locales[locale].pinnedPages || []);

  let glCtx = null;
  let glTexTable = null;
  let pageTexIds = null;
  let pagePalIds = null;
  let pageCount = 0;

  const decodedReady = new Map();
  const urgentWaiters = new Map();
  const prefetchedHashes = new Set();
  const loadedInGpu = new Set();
  const slicedQueue = [];
  const slicedSet = new Set();
  let activePrefetchSet = new Set();
  let activeSlice = null;

  const vramBudgetBytes = (isMobile ? 20 : 32) * 1024 * 1024;
  let metrics = {
    uploadsSync: 0,
    uploadsAsync: 0,
    uploadsSliced: 0,
    evictions: 0,
    vramBytes: 0,
    vramPeak: 0,
  };

  function hashToPageIds(hash) {
    const ids = [];
    for (let i = 0; i < pages.length; i++) {
      if (pages[i].hash === hash) ids.push(i);
    }
    return ids;
  }

  worker.onmessage = (ev) => {
    const msg = ev.data;
    if (msg.type === "decoded") {
      const dec = {
        w: msg.w, h: msg.h, mode: msg.mode, palH: msg.palH,
        vram: msg.vram, palette: msg.palette, indices: msg.indices,
      };
      decodedReady.set(msg.hash, dec);
      prefetchedHashes.delete(msg.hash);
      const waiter = urgentWaiters.get(msg.hash);
      if (waiter) {
        urgentWaiters.delete(msg.hash);
        waiter.resolve(dec);
      }
      if (glCtx && pageTexIds) {
        for (const pid of hashToPageIds(msg.hash)) {
          if (!loadedInGpu.has(pid) && !slicedSet.has(pid)) {
            slicedSet.add(pid);
            slicedQueue.push(pid);
          }
        }
      }
      let stageBytes = 0;
      for (const v of decodedReady.values()) stageBytes += v.indices.byteLength;
      while (stageBytes > 8 * 1024 * 1024 && decodedReady.size > 2) {
        const oldestKey = decodedReady.keys().next().value;
        if (activeSlice && activeSlice.hash === oldestKey) break;
        stageBytes -= decodedReady.get(oldestKey).indices.byteLength;
        decodedReady.delete(oldestKey);
      }
    } else if (msg.type === "error") {
      prefetchedHashes.delete(msg.hash);
      const waiter = urgentWaiters.get(msg.hash);
      if (waiter) {
        urgentWaiters.delete(msg.hash);
        waiter.reject(new Error(msg.message));
      }
      console.error("[SOTA TextureWorker]", msg.hash, msg.message);
    }
  };

  function requestDecodeUrgent(pageId) {
    const meta = pages[pageId];
    if (!meta) return Promise.resolve(null);
    const ready = decodedReady.get(meta.hash);
    if (ready) return Promise.resolve(ready);
    const existing = urgentWaiters.get(meta.hash);
    if (existing) return existing.promise;

    let resolve, reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    urgentWaiters.set(meta.hash, { promise, resolve, reject });
    worker.postMessage({
      type: "decodeUrgent",
      item: { hash: meta.hash, offset: meta.offset, size: meta.size, pageIds: [pageId] },
    });
    return promise;
  }

  function prefetchPages(pageIds) {
    if (!pageIds?.length) return;
    const batch = [];
    const seen = new Set();
    for (const pid of pageIds) {
      if (pid < 0 || pid >= pages.length) continue;
      if (loadedInGpu.has(pid) || slicedSet.has(pid)) continue;
      const meta = pages[pid];
      if (decodedReady.has(meta.hash)) {
        if (glCtx && pageTexIds && !slicedSet.has(pid)) {
          slicedSet.add(pid);
          slicedQueue.push(pid);
        }
        continue;
      }
      if (urgentWaiters.has(meta.hash) || prefetchedHashes.has(meta.hash) || seen.has(meta.hash)) continue;
      seen.add(meta.hash);
      prefetchedHashes.add(meta.hash);
      batch.push({ hash: meta.hash, offset: meta.offset, size: meta.size, pageIds: [pid] });
    }
    if (batch.length) worker.postMessage({ type: "prefetchBatch", items: batch });
  }

  function uploadFullTexture(gl, dec, texObj, palObj) {
    const prevActive = gl.getParameter(gl.ACTIVE_TEXTURE);
    const prevAlign = gl.getParameter(gl.UNPACK_ALIGNMENT);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);

    gl.activeTexture(gl.TEXTURE2);
    const prevTex2 = gl.getParameter(gl.TEXTURE_BINDING_2D);
    gl.bindTexture(gl.TEXTURE_2D, palObj);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 256, dec.palH, 0, gl.RGBA, gl.UNSIGNED_BYTE, dec.palette);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindTexture(gl.TEXTURE_2D, prevTex2);

    gl.activeTexture(gl.TEXTURE1);
    const prevTex1 = gl.getParameter(gl.TEXTURE_BINDING_2D);
    gl.bindTexture(gl.TEXTURE_2D, texObj);
    const intFmt = dec.mode === 1 ? gl.R8 : gl.RG8;
    const fmt = dec.mode === 1 ? gl.RED : gl.RG;
    gl.texImage2D(gl.TEXTURE_2D, 0, intFmt, dec.w, dec.h, 0, fmt, gl.UNSIGNED_BYTE, dec.indices);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
    gl.bindTexture(gl.TEXTURE_2D, prevTex1);

    gl.pixelStorei(gl.UNPACK_ALIGNMENT, prevAlign);
    gl.activeTexture(prevActive);
  }

  function finishActiveSliceSync(gl) {
    if (!activeSlice) return;
    const s = activeSlice;
    const dec = s.dec;
    const prevActive = gl.getParameter(gl.ACTIVE_TEXTURE);
    const prevAlign = gl.getParameter(gl.UNPACK_ALIGNMENT);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.activeTexture(gl.TEXTURE1);
    const prevTex1 = gl.getParameter(gl.TEXTURE_BINDING_2D);
    gl.bindTexture(gl.TEXTURE_2D, s.texObj);

    const fmt = dec.mode === 1 ? gl.RED : gl.RG;
    const bpp = dec.mode === 1 ? 1 : 2;
    if (s.y < dec.h) {
      const rows = dec.h - s.y;
      const slice = dec.indices.subarray(s.y * dec.w * bpp, dec.h * dec.w * bpp);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, s.y, dec.w, rows, fmt, gl.UNSIGNED_BYTE, slice);
      s.y = dec.h;
    }

    gl.bindTexture(gl.TEXTURE_2D, prevTex1);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, prevAlign);
    gl.activeTexture(prevActive);
    activeSlice = null;
  }

  function markLoaded(pageId, hash, dec) {
    loadedInGpu.add(pageId);
    slicedSet.delete(pageId);
    metrics.vramBytes += dec.vram;
    if (metrics.vramBytes > metrics.vramPeak) metrics.vramPeak = metrics.vramBytes;
    decodedReady.delete(hash);
  }

  return {
    vramBudgetBytes,
    metrics,
    setLocale(nextLocale) {
      locale = nextLocale;
      pages = manifest.locales[locale].pages;
      pinnedSet = new Set(manifest.locales[locale].pinnedPages || []);
      loadedInGpu.clear();
      slicedQueue.length = 0;
      slicedSet.clear();
      activeSlice = null;
      metrics.vramBytes = 0;
    },
    isPinned(pageId) { return pinnedSet.has(pageId); },
    onRendererInit(gl, texTable, count, texIds, palIds) {
      glCtx = gl;
      glTexTable = texTable;
      pageCount = count;
      pageTexIds = new Uint32Array(texIds);
      pagePalIds = new Uint32Array(palIds);
      loadedInGpu.clear();
      slicedQueue.length = 0;
      slicedSet.clear();
      activeSlice = null;
      metrics.vramBytes = 0;
      for (let i = 0; i < pages.length; i++) {
        if (decodedReady.has(pages[i].hash)) {
          slicedSet.add(i);
          slicedQueue.push(i);
        }
      }
    },
    onRendererDestroy() {
      glCtx = null; glTexTable = null; pageTexIds = null; pagePalIds = null;
      loadedInGpu.clear(); slicedQueue.length = 0; slicedSet.clear();
      activeSlice = null; metrics.vramBytes = 0;
    },
    onEvicted(pageId) {
      if (loadedInGpu.delete(pageId)) {
        const meta = pages[pageId];
        if (meta) metrics.vramBytes = Math.max(0, metrics.vramBytes - meta.vram);
        metrics.evictions++;
      }
    },
    prefetchPages,
    prefetchRoom(roomName) {
      const list = manifest.locales[locale].roomPrefetch[roomName];
      if (!list) return;
      if (roomName !== "boot" && roomName !== "splashscreen1" && roomName !== "splashscreen2" && roomName !== "splashscreen3") {
        prefetchedHashes.clear();
        activePrefetchSet.clear();
        worker.postMessage({ type: "clearPrefetch" });
      }
      for (const pid of list) activePrefetchSet.add(pid);
      prefetchPages(list);
    },
    prefetchScript(scriptPath) {
      const norm = scriptPath.replace(/\\/g, "/");
      const list = manifest.locales[locale].scriptPrefetch[norm];
      if (list) {
        for (const pid of list) activePrefetchSet.add(pid);
        prefetchPages(list);
      }
    },
    uploadSyncIfReady(gl, pageId, texObj, palObj) {
      const meta = pages[pageId];
      if (!meta) return null;
      if (activeSlice && activeSlice.pageId === pageId) {
        const dec = activeSlice.dec;
        finishActiveSliceSync(gl);
        markLoaded(pageId, meta.hash, dec);
        metrics.uploadsSync++;
        return [dec.w, dec.h, dec.mode, dec.vram];
      }
      const dec = decodedReady.get(meta.hash);
      if (!dec) return null;
      uploadFullTexture(gl, dec, texObj, palObj);
      markLoaded(pageId, meta.hash, dec);
      metrics.uploadsSync++;
      return [dec.w, dec.h, dec.mode, dec.vram];
    },
    async uploadAsync(gl, pageId, texObj, palObj) {
      const t0 = performance.now();
      const meta = pages[pageId];
      if (!meta) return null;
      const dec = await requestDecodeUrgent(pageId);
      if (!dec) return null;
      if (activeSlice && activeSlice.pageId === pageId) finishActiveSliceSync(gl);
      else uploadFullTexture(gl, dec, texObj, palObj);
      markLoaded(pageId, meta.hash, dec);
      metrics.uploadsAsync++;
      const dt = Math.round(performance.now() - t0);
      if (stats?.waits) stats.waits.push({ kind: "tex", pageId, cluster: meta.cluster, size: meta.size, elapsed: dt });
      return [dec.w, dec.h, dec.mode, dec.vram];
    },
    pumpUploads(gl, budgetMs) {
      if (!pageTexIds || !glTexTable) return null;
      const t0 = performance.now();
      while (!activeSlice && slicedQueue.length > 0) {
        const pid = slicedQueue.shift();
        if (loadedInGpu.has(pid) || pid >= pageCount) { slicedSet.delete(pid); continue; }
        if (metrics.vramBytes >= vramBudgetBytes * 0.92 && !activePrefetchSet.has(pid)) { slicedSet.delete(pid); continue; }
        const meta = pages[pid];
        const dec = meta ? decodedReady.get(meta.hash) : null;
        if (!dec) { slicedSet.delete(pid); continue; }
        const texObj = glTexTable[pageTexIds[pid]];
        const palObj = glTexTable[pagePalIds[pid]];
        if (!texObj || !palObj) { slicedSet.delete(pid); continue; }
        activeSlice = { pageId: pid, hash: meta.hash, dec, y: 0, texObj, palObj, allocated: false };
      }
      if (!activeSlice) return null;

      const s = activeSlice;
      const dec = s.dec;
      const prevActive = gl.getParameter(gl.ACTIVE_TEXTURE);
      const prevAlign = gl.getParameter(gl.UNPACK_ALIGNMENT);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);

      if (!s.allocated) {
        gl.activeTexture(gl.TEXTURE2);
        const prevTex2 = gl.getParameter(gl.TEXTURE_BINDING_2D);
        gl.bindTexture(gl.TEXTURE_2D, s.palObj);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 256, dec.palH, 0, gl.RGBA, gl.UNSIGNED_BYTE, dec.palette);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.bindTexture(gl.TEXTURE_2D, prevTex2);

        gl.activeTexture(gl.TEXTURE1);
        const prevTex1 = gl.getParameter(gl.TEXTURE_BINDING_2D);
        gl.bindTexture(gl.TEXTURE_2D, s.texObj);
        const intFmt = dec.mode === 1 ? gl.R8 : gl.RG8;
        const fmt = dec.mode === 1 ? gl.RED : gl.RG;
        gl.texImage2D(gl.TEXTURE_2D, 0, intFmt, dec.w, dec.h, 0, fmt, gl.UNSIGNED_BYTE, null);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
        gl.bindTexture(gl.TEXTURE_2D, prevTex1);
        s.allocated = true;
      }

      gl.activeTexture(gl.TEXTURE1);
      const prevTex1 = gl.getParameter(gl.TEXTURE_BINDING_2D);
      gl.bindTexture(gl.TEXTURE_2D, s.texObj);

      const fmt = dec.mode === 1 ? gl.RED : gl.RG;
      const bpp = dec.mode === 1 ? 1 : 2;
      const stripRows = dec.w >= 1024 ? 128 : 256;

      while (s.y < dec.h) {
        const rows = Math.min(stripRows, dec.h - s.y);
        const startByte = s.y * dec.w * bpp;
        const endByte = (s.y + rows) * dec.w * bpp;
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, s.y, dec.w, rows, fmt, gl.UNSIGNED_BYTE, dec.indices.subarray(startByte, endByte));
        s.y += rows;
        if (performance.now() - t0 >= budgetMs) break;
      }

      gl.bindTexture(gl.TEXTURE_2D, prevTex1);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, prevAlign);
      gl.activeTexture(prevActive);

      if (s.y >= dec.h) {
        const pid = s.pageId;
        activeSlice = null;
        markLoaded(pid, s.hash, dec);
        metrics.uploadsSliced++;
        return [pid, dec.w, dec.h, dec.mode, dec.vram];
      }
      return null;
    },
  };
}
