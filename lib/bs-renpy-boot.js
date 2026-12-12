// Branchstate Ren'Py 8.6.2 web runtime (shared by every port; generalized from Analogue r3).
//   * delivery: HF bucket (AWS CloudFront) primary for every boot file, optional same-site mirror
//     under a watchdog (stall / too slow -> switch origin, remembered for 3 days)
//   * demand assets: catalog (index.json) of shard ranges, bounded speculative pump, Cache Storage
//   * streamed audio: remote "stream" files are plain URLs played by <audio> (window.tinyStreamURL)
//   * stage: strict aspect, forced landscape on phones, DPR cap, fullscreen, IDBFS save flushes
//   * honest HUD (measured: wasm heap, GPU texture bytes, MEMFS, audio PCM/streams, origins)
import {
  getHfBase, hfFetch, hfFetchRange, hfFetchGzResponse, hfCompileWasmGz,
} from "./hf-transport.js?v=br2";

export function boot(cfg) {
  const { game, build: BUILD, v: V } = cfg;
  const [STAGE_AW, STAGE_AH] = cfg.stage;
  const [GAME_W, GAME_H] = cfg.size;
  const CACHE_NAME = game + "-" + (cfg.cacheBuild || BUILD);
  const params = new URLSearchParams(location.search);
  const HF_BASE = params.get("hf")
    ? new URL(params.get("hf").replace(/\/?$/, "/") + game + "/", location.href).href
    : getHfBase(game + "/");
  // Shared engine: renpy.wasm/renpy.data are byte-identical across games (checked at stage time), so
  // they live once on HF under _engine/<engineV>/ with one cross-game Cache Storage entry.
  const ENGINE_FILES = new Set(["renpy.wasm.gz", "renpy.data.gz"]);
  const ENGINE_CACHE = "bs-engine-" + cfg.engineV;
  const ENGINE_HF = cfg.sharedEngine
    ? (params.get("hf") ? new URL(params.get("hf").replace(/\/?$/, "/") + "_engine/" + cfg.engineV + "/", location.href).href
      : getHfBase("_engine/" + cfg.engineV + "/"))
    : null;
  const cacheFor = name => ENGINE_HF && ENGINE_FILES.has(name) ? ENGINE_CACHE : CACHE_NAME;
  // Language variants (cfg.langs = { en: "", ru: "-ru" }): each language has its own start.zip and
  // catalog (scripts), everything else is shared. ?lang= > saved choice > browser language.
  const LANGS = cfg.langs || null, LANG_KEY = game + "-lang";
  let LANG = null;
  if (LANGS) {
    let saved = null;
    try { saved = localStorage.getItem(LANG_KEY); } catch {}
    const q = params.get("lang");
    const browserRu = (navigator.languages || [navigator.language]).some(l => /^(ru|be|uk|kk)\b/i.test(l || ""));
    LANG = (q && q in LANGS) ? q : (saved && saved in LANGS) ? saved : (browserRu && "ru" in LANGS) ? "ru" : Object.keys(LANGS)[0];
    try {
      if (sessionStorage.getItem(LANG_KEY + "-resume") === LANG) window.bsLangResume = 1;
      sessionStorage.removeItem(LANG_KEY + "-resume");
    } catch {}
    document.documentElement.lang = LANG;
  }
  const langFile = n => {
    const sfx = LANGS && LANGS[LANG];
    if (!sfx) return n;
    return n === "start.zip.gz" ? "start" + sfx + ".zip.gz" : n === "index.json.gz" ? "index" + sfx + ".json.gz" : n;
  };
  const scope = new URL("./", location.href);
  const rootScope = new URL("../", location.href);

  caches.keys?.().then(keys => {
    for (const k of keys) {
      if (k.startsWith(game + "-") && k !== CACHE_NAME) caches.delete(k).catch(() => {});
      if (cfg.sharedEngine && k.startsWith("bs-engine-") && k !== ENGINE_CACHE) caches.delete(k).catch(() => {});
    }
  }).catch(() => {});

  const $ = s => document.querySelector(s);
  const stageEl = $("#stage"), rotateOverlay = $("#rotate-overlay"), rotateStatus = $("#rotate-status");
  const bootOverlay = $("#boot-overlay"), bootMessage = $("#boot-message"), bootRetry = $("#boot-retry");
  const fsBtn = $("#fs-btn"), iosHint = $("#ios-hint");
  const diagBtn = $("#diag-btn"), diagPanel = $("#diag-panel"), diagStats = $("#diag-stats");
  const diagCopy = $("#diag-copy"), diagClose = $("#diag-close"), diagJson = $("#diag-json");

  const isMobileUA = /Mobile|Android|iPad|iPhone/i.test(navigator.userAgent) ||
    (navigator.userAgent.includes("Mac") && navigator.maxTouchPoints > 1);
  const isTouchDevice = matchMedia("(pointer: coarse)").matches || ("ontouchstart" in window) || navigator.maxTouchPoints > 0;
  const isPhoneLike = isMobileUA && isTouchDevice;
  const isIPhone = /iPhone|iPod/i.test(navigator.userAgent);
  const isStandalone = window.matchMedia?.("(display-mode: fullscreen), (display-mode: standalone)").matches || window.navigator.standalone === true;
  if (isIPhone && !isStandalone && iosHint) iosHint.hidden = false;
  document.documentElement.classList.toggle("bs-touch", isTouchDevice);

  const setStatusText = msg => { if (bootMessage) bootMessage.textContent = msg; if (rotateStatus) rotateStatus.textContent = msg; };

  // ---------------- strict-aspect stage + forced phone landscape ----------------
  let lastW = GAME_W, lastH = GAME_H, sentW = 0, sentH = 0, resizeTimer = 0;
  const landscapeWaiters = [];
  const isPortraitLocked = () => {
    if (!isPhoneLike) return false;
    const vw = window.visualViewport?.width || innerWidth || 0, vh = window.visualViewport?.height || innerHeight || 0;
    return vh > vw;
  };
  function measureStage() {
    if (isPortraitLocked()) return [lastW, lastH];
    const r = stageEl?.getBoundingClientRect();
    let w = r ? Math.round(r.width) : 0, h = r ? Math.round(r.height) : 0;
    if (w < 16 || h < 10) {
      const vw = window.visualViewport?.width || innerWidth || GAME_W, vh = window.visualViewport?.height || innerHeight || GAME_H;
      w = Math.round(Math.min(vw, vh * STAGE_AW / STAGE_AH));
      h = Math.round(w * STAGE_AH / STAGE_AW);
    }
    const exactH = Math.max(10, Math.round(w * STAGE_AH / STAGE_AW));
    if (Math.abs(h - exactH) <= 2) h = exactH;
    lastW = w; lastH = h;
    return [w, h];
  }
  window.__bsStageW = () => measureStage()[0];
  window.__bsStageH = () => measureStage()[1];
  window.__bsBlockResize = () => isPortraitLocked();
  function dispatchStageResize(force = false) {
    if (isPortraitLocked()) return;
    const [w, h] = measureStage();
    if (!force && sentW && Math.abs(w - sentW) < 4 && Math.abs(h - sentH) < 4) return;
    sentW = w; sentH = h;
    window.dispatchEvent(new Event("resize"));
  }
  const scheduleStageResize = (force = false, ms = 160) => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => dispatchStageResize(force), ms); };
  function syncOrientation() {
    const blocked = isPortraitLocked();
    if (rotateOverlay) rotateOverlay.hidden = !blocked;
    if (!blocked) { measureStage(); landscapeWaiters.splice(0).forEach(fn => fn()); scheduleStageResize(false, 160); }
  }
  const waitForLandscape = () => { syncOrientation(); return isPortraitLocked() ? new Promise(r => landscapeWaiters.push(r)) : Promise.resolve(); };

  // ---------------- fullscreen ----------------
  const canFullscreen = () => Boolean(document.fullscreenEnabled || document.webkitFullscreenEnabled);
  const inFullscreen = () => Boolean(document.fullscreenElement || document.webkitFullscreenElement);
  const tryLockLandscape = () => { try { screen.orientation?.lock?.("landscape")?.catch?.(() => {}); } catch {} };
  function requestFS() {
    const el = document.documentElement, req = el.requestFullscreen || el.webkitRequestFullscreen;
    try { req?.call(el, { navigationUI: "hide" })?.catch?.(() => {}); } catch {}
    tryLockLandscape();
  }
  const syncFSButton = () => { if (fsBtn) fsBtn.hidden = !canFullscreen() || inFullscreen(); };
  fsBtn?.addEventListener("click", () => { requestFS(); syncFSButton(); });
  for (const ev of ["fullscreenchange", "webkitfullscreenchange"]) document.addEventListener(ev, () => { syncFSButton(); scheduleStageResize(true, 120); });
  syncFSButton();
  if (isPhoneLike) addEventListener("pointerdown", tryLockLandscape, { passive: true, once: true });
  window.visualViewport?.addEventListener("resize", syncOrientation);
  addEventListener("orientationchange", () => setTimeout(syncOrientation, 150));
  addEventListener("resize", () => {
    const blocked = isPortraitLocked();
    if (rotateOverlay) rotateOverlay.hidden = !blocked;
    if (!blocked) { measureStage(); landscapeWaiters.splice(0).forEach(fn => fn()); }
  });
  syncOrientation();

  // ---------------- audio unlock (WebAudio context + pooled <audio> stream elements) ----------------
  function unlockAudio() {
    try {
      for (const c of [window.renpyAudio?.context, window.SDL?.audioContext, window.Module?.SDL2?.audioContext]) {
        if (c && (c.state === "suspended" || c.state === "interrupted")) c.resume().catch(() => {});
      }
      window.bsUnlockMedia?.();
    } catch {}
  }
  addEventListener("pointerdown", unlockAudio, { passive: true });
  addEventListener("touchend", unlockAudio, { passive: true });
  addEventListener("keydown", unlockAudio, { passive: true });

  // ---------------- saves: IDBFS persistence ----------------
  let syncBusy = false, syncQueued = false, lastSaveSync = "none", syncCount = 0;
  function syncSavesToIDB() {
    if (typeof FS === "undefined" || typeof FS.syncfs !== "function") return;
    if (syncBusy) { syncQueued = true; return; }
    syncBusy = true;
    try {
      FS.syncfs(false, err => {
        syncBusy = false;
        if (err) { lastSaveSync = "err:" + err; diagnostics.errors.push("IDBFS_SYNC: " + err); }
        else { syncCount++; lastSaveSync = `ok #${syncCount} (${Math.round((performance.now() - diagnostics.boot) / 1000)}s)`; }
        if (syncQueued) { syncQueued = false; setTimeout(syncSavesToIDB, 400); }
      });
    } catch (e) { syncBusy = false; lastSaveSync = "err:" + e; }
  }
  window.bsSyncSaves = syncSavesToIDB;
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") syncSavesToIDB(); });
  addEventListener("pagehide", syncSavesToIDB);

  // ---------------- diagnostics HUD (measured, not estimated) ----------------
  let primaryOrigin;
  const diagnostics = {
    session: game + "-" + Date.now().toString(36), build: BUILD, lang: LANG,
    get bootOrigin() { return primaryOrigin; }, origins: {},
    boot: performance.now(), currentLabel: "boot", packs: {},
    labels: [], downloads: [], errors: [], marks: [],
    wasmPeak: 0, gpuPeak: 0, audioPcmPeak: 0, memfsPeak: 0, jsPeak: 0,
    netReqs: 0, netBytes: 0, notice: "", samples: [],
  };
  window.bsDiagnostics = diagnostics;
  const mark = name => diagnostics.marks.push([name, Math.round(performance.now() - diagnostics.boot), window.HEAPU8?.byteLength || 0]);

  function measureMemfs(dir = "/game") {
    if (typeof FS === "undefined") return 0;
    let total = 0;
    const stack = [dir];
    while (stack.length) {
      const cur = stack.pop();
      let names;
      try { names = FS.readdir(cur); } catch { continue; }
      for (const n of names) {
        if (n === "." || n === "..") continue;
        const p = cur + "/" + n;
        try { const st = FS.stat(p); if (FS.isDir(st.mode)) stack.push(p); else total += st.size || 0; } catch {}
      }
    }
    return total;
  }
  let memfsCached = 0, memfsAt = 0;
  function sampleMem(withMemfs = false) {
    const wasm = window.HEAPU8?.byteLength || 0, gpu = window.playTextureMemory?.() || 0;
    const streams = window.bsAudioStreams?.() || 0, js = performance.memory?.usedJSHeapSize || 0;
    const now = performance.now();
    if (withMemfs || now - memfsAt > 4000) { memfsCached = measureMemfs("/game"); memfsAt = now; }
    diagnostics.wasmPeak = Math.max(diagnostics.wasmPeak, wasm);
    diagnostics.gpuPeak = Math.max(diagnostics.gpuPeak, gpu);
    diagnostics.memfsPeak = Math.max(diagnostics.memfsPeak, memfsCached);
    diagnostics.jsPeak = Math.max(diagnostics.jsPeak, js);
    return { wasm, gpu, streams, memfs: memfsCached, js };
  }
  const MB = b => +(b / 1048576).toFixed(1);
  function snapshot() {
    const m = sampleMem(true);
    const marks = {};
    for (const [k, ms] of diagnostics.marks) marks[k] ??= ms;
    return {
      session: diagnostics.session, build: BUILD, bootOrigin: diagnostics.bootOrigin, origins: diagnostics.origins,
      browser: navigator.userAgent.slice(0, 180), viewport: [innerWidth, innerHeight, devicePixelRatio],
      scene: diagnostics.currentLabel, packs: diagnostics.packs, saves: lastSaveSync, marks,
      memory: {
        wasmMB: MB(m.wasm), wasmPeakMB: MB(diagnostics.wasmPeak), gpuTrackedMB: MB(m.gpu), gpuPeakMB: MB(diagnostics.gpuPeak),
        audioPcmMB: 0, audioStreams: m.streams, memfsMB: MB(m.memfs), memfsPeakMB: MB(diagnostics.memfsPeak), jsUsedMB: MB(m.js),
      },
      ...(window.sgLog ? { storyPages: window.sgLog.slice(-20) } : {}),
      network: { requests: diagnostics.netReqs, bytesMB: +(diagnostics.netBytes / 1048576).toFixed(2) },
      labels: diagnostics.labels.slice(-40), recentDownloads: diagnostics.downloads.slice(-40), errors: diagnostics.errors.slice(-24),
      samples: diagnostics.samples.slice(-120), nnVerify: window.bsNNVerify || null,
    };
  }
  window.bsReadLog = snapshot;
  function renderDiag() {
    const s = snapshot();
    diagStats.textContent = [
      `Build:  ${s.build} (${s.bootOrigin})`,
      `Scene:  ${s.scene}`,
      `Packs:  ${Object.entries(s.packs).map(([k, v]) => k + " " + v).join(" · ") || "–"}`,
      `Marks:  wasm ${s.marks.wasm_instantiated ?? "–"}ms · ready ${s.marks.ready ?? "–"}ms`,
      `WASM:   ${s.memory.wasmMB} MiB (peak ${s.memory.wasmPeakMB}) · MEMFS ${s.memory.memfsMB} MiB`,
      `GPU:    ${s.memory.gpuTrackedMB} MiB (peak ${s.memory.gpuPeakMB})`,
      `Audio:  PCM 0 MiB · streams ${s.memory.audioStreams}`,
      `Saves:  ${s.saves} · JS ${s.memory.jsUsedMB} MiB`,
      `Net:    ${s.network.requests} req · ${s.network.bytesMB} MiB · errors ${s.errors.length}`,
      diagnostics.notice,
    ].filter(Boolean).join("\n");
  }
  const toggleDiag = () => { diagPanel.hidden = !diagPanel.hidden; if (!diagPanel.hidden) renderDiag(); };
  diagBtn?.addEventListener("click", toggleDiag);

  // Language switch: in a game the engine snapshots the session into a transient slot (statement
  // names are aligned across languages) and flushes the save FS; the reloaded page resumes it.
  const langBtn = $("#lang-btn");
  if (LANGS && langBtn) {
    const keys = Object.keys(LANGS);
    langBtn.textContent = LANG.toUpperCase();
    langBtn.hidden = false;
    langBtn.addEventListener("click", async () => {
      const next = keys[(keys.indexOf(LANG) + 1) % keys.length];
      langBtn.disabled = true;
      langBtn.textContent = next.toUpperCase();
      let saved = 0;
      if (diagnostics.labels.length && typeof FS !== "undefined") {
        window.bsLangSaved = 0;
        window.bsLangSwitch = next;
        const t0 = performance.now();
        while (!window.bsLangSaved && performance.now() - t0 < 8000) await new Promise(r => setTimeout(r, 40));
        saved = window.bsLangSaved | 0;
      }
      diagnostics.langSwitch = [LANG, next, saved];
      try {
        localStorage.setItem(LANG_KEY, next);
        if (saved === 2) sessionStorage.setItem(LANG_KEY + "-resume", next);
      } catch {}
      const u = new URL(location.href);
      u.searchParams.delete("lang");
      location.replace(u.href);
    });
  }
  diagClose?.addEventListener("click", toggleDiag);
  diagCopy?.addEventListener("click", async () => {
    const text = JSON.stringify(snapshot(), null, 2);
    diagJson.value = text; diagJson.hidden = false;
    let ok = false;
    try { await navigator.clipboard.writeText(text); ok = true; } catch { diagJson.select(); try { ok = document.execCommand("copy"); } catch {} }
    diagnostics.notice = ok ? "Copied JSON" : "Select JSON below";
    renderDiag();
  });
  addEventListener("keydown", e => { if (e.code === "Backslash" || e.code === "F12") { e.preventDefault(); toggleDiag(); } }, true);
  setInterval(() => {
    const m = sampleMem(false);
    diagnostics.samples.push([Math.round((performance.now() - diagnostics.boot) / 1000), MB(m.wasm), MB(m.gpu), MB(m.memfs), MB(m.js)]);
    if (diagnostics.samples.length > 600) diagnostics.samples.splice(0, 100);
    for (const events of [diagnostics.labels, diagnostics.downloads, diagnostics.errors, diagnostics.marks]) {
      if (events.length > 512) events.splice(16, events.length - 256);
    }
    if (!diagPanel.hidden) renderDiag();
  }, 1000);

  function failBoot(error) {
    diagnostics.errors.push(String(error));
    setStatusText(String(error));
    if (bootRetry) bootRetry.hidden = false;
    if (bootOverlay) bootOverlay.hidden = false;
  }
  window.tinyStartError = failBoot;
  bootRetry?.addEventListener("click", () => location.reload());

  // ---------------- delivery: two independent origins ----------------
  const hfUrl = name => new URL(name, ENGINE_HF && ENGINE_FILES.has(name) ? ENGINE_HF : HF_BASE).href;
  const EDGE = {
    "renpy.wasm.gz": () => new URL("engine/renpy.wasm.gz?v=" + cfg.engineV, rootScope).href,
    "renpy.data.gz": () => new URL("engine/renpy.data.gz?v=" + cfg.engineV, rootScope).href,
  };
  for (const n of cfg.edgeFiles || []) EDGE[n] = () => new URL("boot/" + n.replace(/^media\//, "") + "?v=" + V, scope).href;
  const ORIGIN_KEY = "bs-boot-origin", ORIGIN_TTL = 3 * 864e5;
  function initialOrigin() {
    if (params.get("boot") === "hf") return "hf";
    if (params.get("boot") === "edge") return "edge";
    try {
      const o = JSON.parse(localStorage.getItem(ORIGIN_KEY) || "null");
      if (o && (o.o === "hf" || o.o === "edge") && Date.now() - o.t < ORIGIN_TTL) return o.o;
    } catch {}
    return cfg.preferEdge && !params.has("hf") ? "edge" : "hf";
  }
  primaryOrigin = initialOrigin();
  const urlFor = (origin, name) => origin === "edge" && EDGE[name] ? EDGE[name]() : hfUrl(name);
  const watchdog = () => ({ stallMs: 8000, graceMs: 5000, minBps: 64 * 1024 });
  async function viaOrigins(name, fn) {
    const first = cfg.preferEdge && !EDGE[name] ? "hf" : primaryOrigin, wd = watchdog();
    try {
      const r = await fn(urlFor(first, name), wd);
      diagnostics.origins[name] = first;
      return r;
    } catch (err) {
      if (!EDGE[name]) throw err;
      const second = first === "hf" ? "edge" : "hf";
      diagnostics.origins[name] = second + " (" + first + ": " + (wd.tripped ? wd.reason : String(err.message || err).slice(0, 60)) + ")";
      if (primaryOrigin === first) {
        primaryOrigin = second;
        try { localStorage.setItem(ORIGIN_KEY, JSON.stringify({ o: second, t: Date.now() })); } catch {}
      }
      return fn(urlFor(second, name), null);
    }
  }
  const gzBytes = (name, priority = "high", gate = null) => viaOrigins(name, async (url, wd) =>
    new Uint8Array(await (await hfFetchGzResponse(url, "application/octet-stream", { cacheName: cacheFor(name), priority, watchdog: wd || undefined, gate })).arrayBuffer()));

  let catalogP = null;
  const getCatalog = () => (catalogP ??= gzBytes(langFile(cfg.catalog || "index.json.gz")).then(b => JSON.parse(new TextDecoder().decode(b))));
  const loadScript = url => new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = url; s.onload = resolve; s.onerror = () => reject(new Error("Could not load " + url));
    document.head.append(s);
  });
  const fsReady = () => typeof FS !== "undefined" && Boolean(window.HEAP8);
  const waitFS = async () => { while (!fsReady()) await new Promise(r => setTimeout(r, 30)); };

  // Whole-shard materialization into MEMFS (one request; Cache Storage for repeat visits).
  const packState = {};
  // Unpacked shard bytes stay in memory (art.bin is ~2 MB): Ren'Py's webloader unlinks images from MEMFS
  // after use, and a later request is then served from here instead of a network Range request.
  const packBufs = {};
  const NO_BULK = params.has("nobulk");
  function unpackShard(shard) {
    if (NO_BULK) return Promise.resolve();
    if (packState[shard]) return packState[shard];
    diagnostics.packs[shard] = "loading";
    packState[shard] = (async () => {
      const t0 = performance.now();
      const idx = await getCatalog();
      const key = new URL("__bs_pack_" + V + "__/" + shard, scope).href;
      let cache = null;
      try { cache = await caches.open(CACHE_NAME); } catch {}
      let buf = null, fromCache = false;
      const hit = cache && await cache.match(key).catch(() => null);
      if (hit) { buf = new Uint8Array(await hit.arrayBuffer()); fromCache = true; }
      if (!buf) {
        buf = await viaOrigins(shard, async (u, wd) => {
          const resp = await hfFetch(u, { priority: "low", watchdog: wd || undefined, signal: wd ? undefined : AbortSignal.timeout(120000) });
          if (!resp.ok) throw new Error(shard + " HTTP " + resp.status);
          return new Uint8Array(await resp.arrayBuffer());
        });
        diagnostics.netReqs++; diagnostics.netBytes += buf.byteLength;
        cache?.put(key, new Response(buf, { headers: { "Content-Type": "application/octet-stream" } })).catch(() => {});
      }
      packBufs[shard] = buf;
      await waitFS();
      const dirs = new Set();
      let n = 0;
      for (const [rel, e] of Object.entries(idx.files)) {
        if (e[0] !== shard) continue;
        const full = "/game/" + rel;
        if (FS.analyzePath(full).exists) { n++; continue; }
        const dir = full.slice(0, full.lastIndexOf("/"));
        if (!dirs.has(dir)) { FS.mkdirTree(dir); dirs.add(dir); }
        FS.writeFile(full, buf.subarray(e[1], e[1] + e[2]), { canOwn: !!cfg.directFS });
        n++;
      }
      const ms = Math.round(performance.now() - t0);
      diagnostics.downloads.push([shard, 200, ms, buf.byteLength, fromCache ? "cache" : "bulk"]);
      diagnostics.packs[shard] = `${n} files ${ms}ms${fromCache ? " cache" : ""}`;
      mark(shard.replace(/\W+/g, "_") + "_ready");
    })().catch(err => { diagnostics.packs[shard] = "range-fallback"; diagnostics.errors.push(shard + ": " + err); });
    return packState[shard];
  }
  let afterReadyDone = false;
  function afterReady() {
    if (afterReadyDone) return;
    afterReadyDone = true;
    for (const s of cfg.bulkAfterReady || []) unpackShard(s);
  }

  function installDelivery() {
    window.tinyMobile = isPhoneLike;
    // Render at device resolution, capped at cfg.dprCap x the game resolution (sharp text, bounded fill).
    window.tinyDPR = ratio => {
      const [w, h] = measureStage();
      const capX = (cfg.dprCap || 1) * GAME_W / Math.max(1, w), capY = (cfg.dprCap || 1) * GAME_H / Math.max(1, h);
      return Math.max(1, Math.min(isPhoneLike ? 3 : 2, ratio, Math.max(capX, capY)));
    };
    const jobs = new Map(), loaded = [];
    let active = 0, activeSpec = 0;
    const fsPath = name => "/game/" + name;
    // cfg.videoFallback = { ".webm": ".mp4" }: serve the original file where the browser plays it,
    // otherwise its transcoded sibling (decided once per page with canPlayType).
    const vf = cfg.videoFallback || {}, vfProbe = document.createElement("video"), vfUse = {};
    const VF_TYPES = { ".webm": 'video/webm; codecs="vp9, opus"' };
    // ?forcemp4 takes the fallback branch on any browser (diagnostics: the Safari/iOS path in Chromium).
    for (const ext of Object.keys(vf)) vfUse[ext] = params.has("forcemp4") || vfProbe.canPlayType(VF_TYPES[ext] || "") !== "probably";
    const streamPath = path => {
      for (const ext of Object.keys(vf)) if (vfUse[ext] && path.endsWith(ext)) return path.slice(0, -ext.length) + vf[ext];
      return path;
    };
    diagnostics.videoFallback = Object.keys(vfUse).filter(e => vfUse[e]).join(",") || "none";
    window.tinyVideoURL = path => hfUrl(streamPath(path));
    cfg.installMenu?.(window.tinyVideoURL, mark);
    window.tinyStreamURL = path => hfUrl(streamPath(path));
    window.tinyAssetStatus = path => {
      if (fsReady() && FS.analyzePath(fsPath(path)).exists) return "ready";
      const j = jobs.get(path);
      if (j?.error && (j.attempts || 0) < 3) {
        j.attempts = (j.attempts || 0) + 1; j.error = null; j.started = false; j.urgent = true;
        pump();
        return "loading";
      }
      return j ? (j.error ? "error" : "loading") : "missing";
    };
    // The compressed file in MEMFS is only staging. Ren'Py owns the decoded
    // image, and Cache Storage can serve subsequent reads. Reap only between
    // frames, leaving a grace period for in-flight multi-layer renders.
    const imageLimit = (cfg.imageStagingMiB?.[isPhoneLike ? "mobile" : "desktop"] || 0) * 1048576;
    const staged = new Map();
    let stagedBytes = 0;
    function rememberImage(path, size) {
      stagedBytes -= staged.get(path)?.size || 0;
      staged.delete(path);
      staged.set(path, { size, time: performance.now() });
      stagedBytes += size;
    }
    function trimImages() {
      const now = performance.now();
      for (const [path, entry] of staged) {
        const age = now - entry.time;
        if (age < 1500 || (stagedBytes <= imageLimit && age < 30000)) break;
        if (jobs.has(path)) continue;
        const file = fsPath(path);
        if (FS.analyzePath(file).exists) FS.unlink(file);
        stagedBytes -= entry.size;
        staged.delete(path);
      }
    }
    window.tinyTakeLoaded = () => {
      if (staged.size) trimImages();
      return loaded.length ? JSON.stringify(loaded.splice(0)) : "";
    };
    let catalogSync = null;
    getCatalog().then(c => { catalogSync = c; }, () => {});
    const assetKey = (shard, path) => new URL("__bs_asset_" + V + "__/" + shard + "/" + encodeURIComponent(path), scope).href;
    const fromPack = (shard, off, len) => packBufs[shard] ? packBufs[shard].slice(off, off + len) : null;
    // One job = one or more files of the same shard fetched with a single Range request.
    async function fetchGroup(paths, urgent) {
      const idx = await getCatalog();
      const ents = paths.map(path => {
        const e = idx.files[path];
        if (!e) throw new Error("not in catalog: " + path);
        return { path, shard: e[0], off: e[1], len: e[2], data: null };
      });
      const shard = ents[0].shard;
      const t0 = performance.now();
      // a speculative request waits for a shard that is already being downloaded whole
      if (!urgent && packState[shard] && !packBufs[shard]) await packState[shard];
      let cache = null;
      for (const x of ents) {
        x.data = fromPack(shard, x.off, x.len);
        if (x.data) diagnostics.downloads.push([x.path, 200, 0, x.len, "pack"]);
      }
      let miss = ents.filter(x => !x.data);
      if (miss.length) {
        try { cache = await caches.open(CACHE_NAME); } catch {}
        for (const x of miss) {
          const hit = cache && await cache.match(assetKey(shard, x.path)).catch(() => null);
          if (hit) {
            x.data = new Uint8Array(await hit.arrayBuffer());
            diagnostics.downloads.push([x.path, 200, Math.round(performance.now() - t0), x.data.byteLength, "cache"]);
          }
        }
        miss = miss.filter(x => !x.data);
      }
      if (miss.length) {
        const lo = Math.min(...miss.map(x => x.off)), hi = Math.max(...miss.map(x => x.off + x.len));
        const resp = await viaOrigins(shard, (u, wd) => hfFetchRange(u, lo, hi - 1, { signal: AbortSignal.timeout(wd ? 12000 : 30000) }));
        // Never materialize the entire background archive if a mirror ignores Range.
        if (resp.status === 200 && idx.sizes?.[shard] > 16 * 1024 * 1024 && cfg.directFS) {
          await resp.body?.cancel();
          throw new Error(shard + ": server ignored Range");
        }
        const buf = new Uint8Array(await resp.arrayBuffer());
        const base = resp.status === 206 ? lo : 0;   // a 200 is the whole shard
        if (buf.byteLength < hi - base) throw new Error(`${shard}: short range ${buf.byteLength} < ${hi - base}`);
        diagnostics.netReqs++; diagnostics.netBytes += buf.byteLength;
        const ms = Math.round(performance.now() - t0);
        for (const x of miss) {
          x.data = buf.slice(x.off - base, x.off - base + x.len);
          diagnostics.downloads.push([x.path, resp.status, ms, x.len, miss.length > 1 ? "batch" + miss.length : undefined]);
          if (cache) cache.put(assetKey(shard, x.path), new Response(x.data)).catch(() => {});
        }
        if (miss.length > 1) diagnostics.batches = (diagnostics.batches || 0) + 1;
      }
      return ents;
    }
    async function run(job) {
      for (let attempt = 0; ; attempt++) {
        try {
          const ents = await fetchGroup(job.paths, job.urgent);
          await waitFS();
          for (const x of ents) {
            const file = fsPath(x.path);
            FS.mkdirTree(file.slice(0, file.lastIndexOf("/")));
            FS.writeFile(file, x.data, { canOwn: true });
            const j = jobs.get(x.path);
            if (j?.kind === "image" && imageLimit) rememberImage(x.path, x.data.byteLength);
            else if (j && j.kind !== "image") loaded.push(x.path);
          }
          return;
        } catch (err) {
          if (attempt >= 1) throw err;
          await new Promise(r => setTimeout(r, 200));
        }
      }
    }
    // Queued neighbours of the lead file in the same shard ride along in one Range request
    // (gap <= 64 KiB, span <= 1 MiB, <= 64 files). Files already in a downloaded pack need no request.
    const GAP = 65536, SPAN = 1 << 20, MAXF = 64;
    function companions(lead, queued) {
      const e0 = catalogSync?.files[lead.path];
      if (!e0 || packBufs[e0[0]]) return [lead];
      const near = [];
      for (const j of queued) {
        if (j === lead) continue;
        const e = catalogSync.files[j.path];
        if (e && e[0] === e0[0] && Math.abs(e[1] - e0[1]) <= SPAN) near.push([e[1], e[2], j]);
      }
      if (!near.length) return [lead];
      near.push([e0[1], e0[2], lead]);
      near.sort((a, b) => a[0] - b[0]);
      const at = near.findIndex(x => x[2] === lead);
      let i = at, k = at, lo = e0[1], hi = e0[1] + e0[2];
      while (k - i + 1 < MAXF) {
        const r = near[k + 1], l = near[i - 1];
        const gr = r ? r[0] - hi : Infinity, gl = l ? lo - (l[0] + l[1]) : Infinity;
        if (gr <= gl && gr <= GAP && Math.max(hi, r[0] + r[1]) - lo <= SPAN) { k++; hi = Math.max(hi, r[0] + r[1]); }
        else if (gl <= GAP && l && hi - l[0] <= SPAN) { i--; lo = l[0]; }
        else break;
      }
      return near.slice(i, k + 1).map(x => x[2]);
    }
    const exists = path => fsReady() && FS.analyzePath(fsPath(path)).exists;
    // Bounded speculation: urgent requests take all 4 slots; speculative ones run one at a time.
    function pump() {
      while (active < 4) {
        const queued = [];
        for (const j of jobs.values()) {
          if (j.started || j.error) continue;
          if (exists(j.path)) { jobs.delete(j.path); continue; }   // e.g. unpacked from a bulk shard meanwhile
          queued.push(j);
        }
        let job = queued.find(j => j.urgent);
        if (!job) { if (activeSpec >= 1) return; job = queued[0]; }
        if (!job) return;
        const group = companions(job, queued);
        const urgent = group.some(j => j.urgent);
        const spec = !urgent;
        active++; if (spec) activeSpec++;
        for (const j of group) j.started = true;
        run({ paths: group.map(j => j.path), urgent }).then(() => { for (const j of group) jobs.delete(j.path); },
          err => { for (const j of group) j.error = err; diagnostics.errors.push(group[0].path + (group.length > 1 ? ` (+${group.length - 1})` : "") + " " + err); })
          .finally(() => { active--; if (spec) activeSpec--; pump(); });
      }
    }
    window.tinyEnsure = (path, kind, urgent) => {
      if (fsReady() && FS.analyzePath(fsPath(path)).exists) return;
      let j = jobs.get(path);
      if (j?.error) { jobs.delete(path); j = null; }
      if (!j) { j = { path, kind, urgent }; jobs.set(path, j); }
      if (urgent) j.urgent = true;
      pump();
    };
    window.tinyLabel = name => {
      diagnostics.currentLabel = String(name);
      if (name === "splashscreen") mark("script_ready");
      cfg.onLabel?.(name);
      diagnostics.labels.push([name, Math.round(performance.now() - diagnostics.boot), window.HEAPU8?.byteLength || 0]);
      if (bootOverlay && !bootOverlay.hidden) { bootOverlay.hidden = true; mark("ready"); }
      afterReady();
    };
  }

  // ---------------- authored intro over the boot (cfg.intro = { mp4, webm }) ----------------
  // The game's own splash movie plays as a native <video> above the stage from the first second,
  // while the engine downloads and initializes underneath (the critical path hides behind it).
  // window.bsIntro: 0 unused/failed (the engine plays its own), 1 starting, 2 playing, 3 finished.
  function startIntro() {
    const it = cfg.intro;
    window.bsIntro = 0;
    if (!it || params.has("nointro") || !stageEl) return;
    const v = document.createElement("video");
    const mp4 = it.mp4 && v.canPlayType('video/mp4; codecs="avc1.640028, mp4a.40.2"') === "probably";
    v.src = hfUrl(mp4 ? it.mp4 : it.webm);
    v.playsInline = true; v.preload = "auto"; v.disablePictureInPicture = true;
    v.setAttribute("playsinline", "");
    v.style.cssText = "position:absolute;inset:0;width:100%;height:100%;object-fit:contain;background:#000;z-index:5;pointer-events:none;transition:opacity .3s linear";
    stageEl.appendChild(v);
    window.bsIntro = 1;
    diagnostics.intro = mp4 ? "mp4" : "webm";
    let timer = 0;
    const skip = e => {
      if (e.type === "keydown" && !["Enter", " ", "Escape"].includes(e.key)) return;
      if (window.bsIntro === 2) finish(3);
    };
    if (it.skippable) {
      stageEl.addEventListener("pointerup", skip);
      document.addEventListener("keydown", skip);
    }
    const finish = state => {
      stageEl.removeEventListener("pointerup", skip);
      document.removeEventListener("keydown", skip);
      if (window.bsIntro === 0 || window.bsIntro === 3) return;
      clearTimeout(timer);
      window.bsIntro = state;
      mark(state === 3 ? "intro_done" : "intro_failed");
      v.style.opacity = "0";
      setTimeout(() => { v.pause(); v.removeAttribute("src"); v.load(); v.remove(); }, 350);
      if (bootOverlay && !diagnostics.labels.length) bootOverlay.hidden = false;
    };
    v.addEventListener("playing", () => {
      clearTimeout(timer);
      if (window.bsIntro !== 1) return;
      window.bsIntro = 2;
      mark("intro_playing");
      if (bootOverlay) bootOverlay.hidden = true;
      timer = setTimeout(() => finish(3), (v.duration || 8) * 1000 + 4000);
    }, { once: true });
    v.addEventListener("ended", () => finish(3));
    v.addEventListener("error", () => finish(window.bsIntro === 2 ? 3 : 0));
    timer = setTimeout(() => finish(0), it.startTimeoutMs || 6000);
    v.muted = false;
    v.play().catch(() => { v.muted = true; diagnostics.intro += " muted"; v.play().catch(() => finish(0)); });
  }

  async function launch() {
    mark("boot_start");
    installDelivery();
    startIntro();
    setStatusText(cfg.loadingText || "Loading…");
    // cfg.wasmSplit = { primary, secondary }: the engine split by wasm-split along a profile of real journeys.
    // The primary holds every function any profiled run executed; the cold rest loads after the boot-critical
    // files, compiles off-thread and patches the shared table. A call into it before then: compiled -> sync
    // instantiate (allowed under 8 MB in Chrome), otherwise the session reloads once with the whole engine.
    const SPLIT_OFF_KEY = game + "-split-off";
    let split = cfg.wasmSplit && !params.has("nosplit") ? cfg.wasmSplit : null;
    try { if (split && localStorage.getItem(SPLIT_OFF_KEY) === BUILD) split = null; } catch {}
    diagnostics.split = split ? "on" : (cfg.wasmSplit ? "off" : "none");
    const wasmName = split ? split.primary : "renpy.wasm.gz";
    const wasmP = viaOrigins(wasmName, (u, wd) => hfCompileWasmGz(u, { cacheName: cacheFor(wasmName), priority: "high", watchdog: wd || undefined }));
    const dataP = gzBytes(cfg.dataFile || "renpy.data.gz");
    const starterP = gzBytes(cfg.starter || langFile("start.zip.gz")).then(b => cfg.directFS ? b : new Response(b, { headers: { "Content-Type": "application/zip" } }));
    const scriptUrl = name => gzBytes(name).then(b => URL.createObjectURL(new Blob([b], { type: "text/javascript" })));
    const preJsP = scriptUrl(cfg.preJs || "renpy-pre.js.gz"), mainJsP = scriptUrl("renpy.js.gz");
    const cat = getCatalog();
    for (const p of [wasmP, dataP, starterP, cat, preJsP, mainJsP]) p.catch(() => {});
    window.tinyStarter = starterP;
    // cfg.starterPart2: the game half of the starter (game/, renpy/common). Python starts on the engine half
    // while this is still on the wire; the game's pre-js unpacks it and Python waits for it before main().
    // Schedule (?p2= overrides cfg.starterPart2After): "critical" = after engine, stdlib and the engine half,
    // which then get the whole link; "after" = after the engine half; "now" = in parallel.
    let part2P = null;
    // Late HF files pay HF's 302 hop (~0.5 s) again when requested after the critical ones. A 1-byte range
    // request now records the signed CDN URL (hf-transport tickets), so the real fetch goes straight there.
    if (cfg.starterPart2 && primaryOrigin === "hf") {
      for (const n of [cfg.starterPart2, split && split.secondary].filter(Boolean))
        hfFetchRange(hfUrl(n), 0, 0).then(r => r.body?.cancel?.()).catch(() => {});
    }
    if (cfg.starterPart2) {
      const when = params.get("p2") || cfg.starterPart2After || "critical";
      const gate = when === "now" ? Promise.resolve() : when === "after" ? starterP : Promise.all([wasmP, dataP, starterP]);
      part2P = window.bsStarter2 = gzBytes(cfg.starterPart2, "low", gate);
      part2P.catch(() => {});
    }

    const dataUrl = new URL("./renpy.data", scope).href;
    const nativeFetch = window.fetch;
    if (!cfg.directFS) window.fetch = function (request, ...rest) {
      const u = typeof request === "string" ? new URL(request, location.href).href : request?.url;
      if (u === dataUrl) return dataP.then(b => new Response(b, { headers: { "Content-Type": "application/octet-stream" } }));
      return nativeFetch.call(window, request, ...rest);
    };
    await waitForLandscape();
    measureStage();
    window.Module = {
      locateFile: f => new URL(f, scope).href,
      instantiateWasm(imports, receive) {
        let secMod = null, secInst = null, primaryExports = null, table = null;
        if (split) {
          diagnostics.splitHits = 0;
          const miss = why => {
            diagnostics.errors.push("split miss: " + why);
            try { localStorage.setItem(SPLIT_OFF_KEY, BUILD); } catch {}
            setTimeout(() => location.reload(), 50);
            throw new Error("engine split: " + why);
          };
          const ensure = () => {
            if (secInst) return;
            if (!secMod) miss("secondary not downloaded yet");
            try { secInst = new WebAssembly.Instance(secMod, { primary: primaryExports }); mark("split_sync_instance"); }
            catch (e) { miss(String(e.message || e).slice(0, 80)); }
          };
          imports.placeholder = new Proxy({}, {
            get: (_, key) => typeof key !== "string" ? undefined : (...args) => {
              diagnostics.splitHits++;
              ensure();
              return table.get(+key)(...args);
            },
          });
          // Boot-critical bytes first; the cold half rides the network-idle window of Python init.
          Promise.all([wasmP, dataP, starterP, part2P && part2P.catch(() => {})]).then(() =>
            viaOrigins(split.secondary, (u, wd) => hfCompileWasmGz(u, { cacheName: cacheFor(split.secondary), priority: "low", watchdog: wd || undefined }))
          ).then(async m => {
            secMod = m;
            mark("split_compiled");
            while (!primaryExports) await new Promise(r => setTimeout(r, 20));
            if (secInst) return;
            const inst = await WebAssembly.instantiate(m, { primary: primaryExports });
            if (!secInst) { secInst = inst; mark("split_ready"); }
          }).catch(e => diagnostics.errors.push("split secondary: " + String(e.message || e).slice(0, 120)));
        }
        wasmP.then(async code => {
          mark("wasm_compiled");
          const inst = await WebAssembly.instantiate(code, imports);
          if (split) {
            primaryExports = inst.exports;
            table = Object.values(inst.exports).find(v => v instanceof WebAssembly.Table);
          }
          mark("wasm_instantiated");
          receive(inst, code);
        }).catch(failBoot);
        return {};
      },
      onExit(status) { syncSavesToIDB(); if (status === 0) location.href = "../"; },
      onAbort: failBoot,
    };
    const runBlob = async source => {
      const url = await source;
      try { await loadScript(url); } finally { URL.revokeObjectURL(url); }
    };
    await runBlob(preJsP);
    const origEnd = window.presplashEnd;
    window.presplashEnd = () => {
      origEnd?.();
      if (bootOverlay) bootOverlay.hidden = true;
      mark("ready");
      afterReady();
      requestAnimationFrame(() => dispatchStageResize(true));
    };
    if (cfg.directFS) {
      let data = await dataP;
      Module.getPreloadedPackage = () => {
        const blob = data.buffer;
        data = null;
        delete Module.getPreloadedPackage;
        return blob;
      };
    }
    await runBlob(mainJsP);
  }

  addEventListener("error", e => diagnostics.errors.push("ERR: " + (e.message || "unknown")));
  addEventListener("unhandledrejection", e => diagnostics.errors.push("REJ: " + String(e.reason)));
  launch().catch(failBoot);
  return { diagnostics, mark };
}
