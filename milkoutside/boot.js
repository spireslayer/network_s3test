import {
  getHfBase,
  hfFetch,
  hfFetchRange,
  hfFetchGzResponse,
  hfFetchGzJson,
  hfCompileWasmGz,
} from "../lib/hf-transport.js";

const BUILD = "milkout-sota-r6";
const CACHE_NAME = "milkout-sota-r6-edge";
const params = new URLSearchParams(location.search);
const USE_HF_BOOT = Boolean(params.get("hf")) || params.get("boot") === "hf";
const HF_BASE = params.get("hf")
  ? new URL(params.get("hf"), location.href).href
  : getHfBase("milkoutside/");
const scope = new URL("./", location.href);
const rootScope = new URL("../", location.href);

// Evict stale r1 Cache Storage so mobile Safari doesn't retain old blobs
caches.keys?.().then(keys => {
  for (const k of keys) {
    if (k.startsWith("milkout-sota-") && k !== CACHE_NAME) caches.delete(k).catch(() => {});
  }
}).catch(() => {});

const stageEl = document.querySelector("#stage");
const rotateOverlay = document.querySelector("#rotate-overlay");
const rotateStatus = document.querySelector("#rotate-status");
const bootOverlay = document.querySelector("#boot-overlay");
const bootMessage = document.querySelector("#boot-message");
const bootRetry = document.querySelector("#boot-retry");
const cutsceneLayer = document.querySelector("#cutscene-layer");
const cutsceneVideo = document.querySelector("#cutscene-video");
const cutsceneTap = document.querySelector("#cutscene-tap");
const fsBtn = document.querySelector("#fs-btn");
const iosHint = document.querySelector("#ios-hint");
const diagBtn = document.querySelector("#diag-btn");
const diagPanel = document.querySelector("#diag-panel");
const diagStats = document.querySelector("#diag-stats");
const diagCopy = document.querySelector("#diag-copy");
const diagClose = document.querySelector("#diag-close");
const diagJson = document.querySelector("#diag-json");

const isMobileUA = /Mobile|Android|iPad|iPhone/i.test(navigator.userAgent) ||
  (navigator.userAgent.includes("Mac") && navigator.maxTouchPoints > 1);
const isTouchDevice = matchMedia("(pointer: coarse)").matches || ("ontouchstart" in window) || navigator.maxTouchPoints > 0;
const isPhoneLike = isMobileUA && isTouchDevice;
const isIPhone = /iPhone|iPod/i.test(navigator.userAgent);
const isStandalone = window.matchMedia?.("(display-mode: fullscreen), (display-mode: standalone)").matches ||
  window.navigator.standalone === true;

if (isIPhone && !isStandalone && iosHint) iosHint.hidden = false;

function setStatusText(msg) {
  if (bootMessage) bootMessage.textContent = msg;
  if (rotateStatus) rotateStatus.textContent = msg;
}

// ---------------- Strict 16:9 Stage + Forced Mobile Landscape ----------------
let lastValidStageW = 1280;
let lastValidStageH = 720;
let lastDispatchedW = 0;
let lastDispatchedH = 0;
let resizeSyncTimer = 0;
let landscapeResolvers = [];

function isPortraitLocked() {
  if (!isPhoneLike) return false;
  const vw = window.visualViewport?.width || window.innerWidth || 0;
  const vh = window.visualViewport?.height || window.innerHeight || 0;
  return vh > vw;
}

function measureStage16x9() {
  if (isPortraitLocked()) return [lastValidStageW, lastValidStageH];
  const rect = stageEl?.getBoundingClientRect();
  let w = rect ? Math.round(rect.width) : 0;
  let h = rect ? Math.round(rect.height) : 0;
  if (w < 16 || h < 9) {
    const vw = window.visualViewport?.width || window.innerWidth || 1280;
    const vh = window.visualViewport?.height || window.innerHeight || 720;
    w = Math.round(Math.min(vw, vh * 16 / 9));
    h = Math.round(w * 9 / 16);
  }
  const exactH = Math.max(9, Math.round(w * 9 / 16));
  if (Math.abs(h - exactH) <= 2) h = exactH;
  lastValidStageW = w;
  lastValidStageH = h;
  return [w, h];
}

window.__milkoutStageW = () => measureStage16x9()[0];
window.__milkoutStageH = () => measureStage16x9()[1];
window.__milkoutBlockResize = () => isPortraitLocked();

function dispatchStageResize(force = false) {
  if (isPortraitLocked()) return;
  const [w, h] = measureStage16x9();
  if (!force && lastDispatchedW && Math.abs(w - lastDispatchedW) < 4 && Math.abs(h - lastDispatchedH) < 4) return;
  lastDispatchedW = w;
  lastDispatchedH = h;
  window.dispatchEvent(new Event("resize"));
}

function scheduleStageResize(force = false, delayMs = 160) {
  if (resizeSyncTimer) clearTimeout(resizeSyncTimer);
  resizeSyncTimer = setTimeout(() => {
    resizeSyncTimer = 0;
    dispatchStageResize(force);
  }, delayMs);
}

function syncOrientation() {
  const blocked = isPortraitLocked();
  if (rotateOverlay) rotateOverlay.hidden = !blocked;
  if (!blocked) {
    measureStage16x9();
    if (landscapeResolvers.length) {
      const list = landscapeResolvers.splice(0);
      for (const fn of list) fn();
    }
    scheduleStageResize(false, 160);
  }
}

function waitForLandscape() {
  syncOrientation();
  if (!isPortraitLocked()) return Promise.resolve();
  return new Promise(resolve => landscapeResolvers.push(resolve));
}

// ---------------- Fullscreen ----------------
function canFullscreen() {
  return Boolean(document.fullscreenEnabled || document.webkitFullscreenEnabled);
}
function inFullscreen() {
  return Boolean(document.fullscreenElement || document.webkitFullscreenElement);
}
function tryLockLandscape() {
  try { const l = screen.orientation?.lock?.("landscape"); if (l?.catch) l.catch(() => {}); } catch {}
}
function requestFS() {
  const el = document.documentElement;
  const req = el.requestFullscreen || el.webkitRequestFullscreen;
  if (req) {
    try { const p = req.call(el, { navigationUI: "hide" }); if (p?.catch) p.catch(() => {}); } catch {}
  }
  tryLockLandscape();
}
function syncFSButton() {
  if (fsBtn) fsBtn.hidden = !canFullscreen() || inFullscreen();
}
fsBtn?.addEventListener("click", () => { requestFS(); syncFSButton(); });
document.addEventListener("fullscreenchange", () => { syncFSButton(); scheduleStageResize(true, 120); });
document.addEventListener("webkitfullscreenchange", () => { syncFSButton(); scheduleStageResize(true, 120); });
syncFSButton();

if (isPhoneLike) {
  window.addEventListener("pointerdown", tryLockLandscape, { passive: true, once: true });
}
window.visualViewport?.addEventListener("resize", () => syncOrientation());
window.addEventListener("orientationchange", () => setTimeout(syncOrientation, 150));
window.addEventListener("resize", () => {
  const blocked = isPortraitLocked();
  if (rotateOverlay) rotateOverlay.hidden = !blocked;
  if (!blocked) {
    measureStage16x9();
    if (landscapeResolvers.length) {
      const list = landscapeResolvers.splice(0);
      for (const fn of list) fn();
    }
  }
});
syncOrientation();

// Auto-resume WebAudio + bless persistent <video> element for unmuted iOS Safari playback on first gesture
let videoBlessed = false;
function unlockAudioAndVideo() {
  try {
    const ctxs = [];
    if (window.renpyAudio?.context) ctxs.push(window.renpyAudio.context);
    if (window.SDL?.audioContext) ctxs.push(window.SDL.audioContext);
    if (window.Module?.SDL2?.audioContext) ctxs.push(window.Module.SDL2.audioContext);
    if (window.AL?.currentCtx?.audioCtx) ctxs.push(window.AL.currentCtx.audioCtx);
    for (const c of ctxs) {
      if (c && (c.state === "suspended" || c.state === "interrupted")) c.resume().catch(() => {});
    }
  } catch {}
  if (!videoBlessed && cutsceneVideo && cutsceneLayer?.hidden) {
    videoBlessed = true;
    try {
      cutsceneVideo.muted = true;
      const p = cutsceneVideo.play();
      if (p?.then) p.then(() => { cutsceneVideo.pause(); cutsceneVideo.muted = false; }).catch(() => { cutsceneVideo.muted = false; });
      else { cutsceneVideo.pause(); cutsceneVideo.muted = false; }
    } catch { cutsceneVideo.muted = false; }
  }
}
window.addEventListener("pointerdown", unlockAudioAndVideo, { passive: true });
window.addEventListener("keydown", unlockAudioAndVideo, { passive: true });

// ---------------- Reliable IDBFS Save Persistence ----------------
let saveSyncInFlight = false;
let saveSyncQueued = false;
let lastSaveSync = "none";
let saveSyncCount = 0;

function syncSavesToIDB() {
  if (typeof FS === "undefined" || typeof FS.syncfs !== "function") return;
  if (saveSyncInFlight) {
    saveSyncQueued = true;
    return;
  }
  saveSyncInFlight = true;
  try {
    FS.syncfs(false, err => {
      saveSyncInFlight = false;
      if (err) {
        lastSaveSync = "err:" + String(err);
        diagnostics.errors.push("IDBFS_SYNC: " + String(err));
      } else {
        saveSyncCount++;
        lastSaveSync = `ok #${saveSyncCount} (${Math.round((performance.now() - diagnostics.boot) / 1000)}s)`;
      }
      if (saveSyncQueued) {
        saveSyncQueued = false;
        setTimeout(syncSavesToIDB, 400);
      }
    });
  } catch (e) {
    saveSyncInFlight = false;
    lastSaveSync = "err:" + String(e);
  }
}
window.milkoutSyncSaves = syncSavesToIDB;
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") syncSavesToIDB();
});
window.addEventListener("pagehide", () => syncSavesToIDB());

// ---------------- Real Memory & Diagnostics Profiler ----------------
const diagnostics = {
  session: "milkout-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 7),
  build: BUILD,
  bootOrigin: USE_HF_BOOT ? "hf" : "edge-same-origin",
  hfBase: HF_BASE,
  boot: performance.now(),
  mode: "native-1080p+stream-audio",
  currentLabel: "boot",
  artPack: "pending",
  video: "idle",
  labels: [],
  downloads: [],
  errors: [],
  marks: [],
  wasmPeak: 0,
  gpuPeak: 0,
  audioPcmPeak: 0,
  memfsPeak: 0,
  jsPeak: 0,
  netReqs: 0,
  netBytes: 0,
  notice: "",
};
window.milkoutDiagnostics = diagnostics;

function mark(name) {
  diagnostics.marks.push([name, Math.round(performance.now() - diagnostics.boot), window.HEAPU8?.byteLength || 0]);
}

function measureMemfsBytes(dir = "/game") {
  if (typeof FS === "undefined") return 0;
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    let entries;
    try { entries = FS.readdir(cur); } catch { continue; }
    for (const name of entries) {
      if (name === "." || name === "..") continue;
      const p = cur + "/" + name;
      try {
        const st = FS.stat(p);
        if (FS.isDir(st.mode)) stack.push(p);
        else total += st.size || 0;
      } catch {}
    }
  }
  return total;
}

let cachedMemfs = 0;
let lastMemfsAt = 0;

function sampleMem(includeMemfs = false) {
  const wasm = window.HEAPU8?.byteLength || 0;
  const gpu = window.playTextureMemory?.() || 0;
  const audio = window.milkoutAudioMem?.() || { pcmBytes: 0, streamCount: 0 };
  const js = performance.memory?.usedJSHeapSize || 0;
  const now = performance.now();
  if (includeMemfs || now - lastMemfsAt > 4000) {
    cachedMemfs = measureMemfsBytes("/game");
    lastMemfsAt = now;
  }
  if (wasm > diagnostics.wasmPeak) diagnostics.wasmPeak = wasm;
  if (gpu > diagnostics.gpuPeak) diagnostics.gpuPeak = gpu;
  if (audio.pcmBytes > diagnostics.audioPcmPeak) diagnostics.audioPcmPeak = audio.pcmBytes;
  if (cachedMemfs > diagnostics.memfsPeak) diagnostics.memfsPeak = cachedMemfs;
  if (js > diagnostics.jsPeak) diagnostics.jsPeak = js;
  return { wasm, gpu, audioPcm: audio.pcmBytes, audioStreams: audio.streamCount, memfs: cachedMemfs, js };
}

function buildSnapshot() {
  const mem = sampleMem(true);
  const marksObj = {};
  for (const [k, ms] of diagnostics.marks) marksObj[k] ??= ms;
  return {
    session: diagnostics.session,
    build: diagnostics.build,
    bootOrigin: diagnostics.bootOrigin,
    mode: diagnostics.mode,
    hfBase: diagnostics.hfBase,
    browser: navigator.userAgent.slice(0, 180),
    viewport: [innerWidth, innerHeight, devicePixelRatio],
    scene: diagnostics.currentLabel,
    artPack: diagnostics.artPack,
    video: diagnostics.video,
    saves: lastSaveSync,
    marks: marksObj,
    memory: {
      wasmMB: +(mem.wasm / 1048576).toFixed(1),
      wasmPeakMB: +(diagnostics.wasmPeak / 1048576).toFixed(1),
      gpuTrackedMB: +(mem.gpu / 1048576).toFixed(1),
      gpuPeakMB: +(diagnostics.gpuPeak / 1048576).toFixed(1),
      audioPcmMB: +(mem.audioPcm / 1048576).toFixed(2),
      audioPcmPeakMB: +(diagnostics.audioPcmPeak / 1048576).toFixed(2),
      audioStreams: mem.audioStreams,
      memfsMB: +(mem.memfs / 1048576).toFixed(1),
      jsUsedMB: +(mem.js / 1048576).toFixed(1),
    },
    network: {
      requests: diagnostics.netReqs,
      bytesMB: +(diagnostics.netBytes / 1048576).toFixed(2),
    },
    bsBridge: window.__bsBridgeStats || null,
    quickResume: window.__bsQrStats || null,
    labels: diagnostics.labels.slice(-40),
    recentDownloads: diagnostics.downloads.slice(-30),
    errors: diagnostics.errors.slice(-24),
  };
}
window.milkoutReadLog = buildSnapshot;

function renderDiag() {
  const s = buildSnapshot();
  diagStats.textContent = [
    `Build:  ${s.build} (${s.bootOrigin})`,
    `Scene:  ${s.scene} · art: ${s.artPack} · vid: ${s.video}`,
    `Marks:  wasm ${s.marks.wasm_instantiated ?? "–"}ms · ready ${s.marks.ready ?? "–"}ms`,
    `WASM:   ${s.memory.wasmMB} MiB (peak ${s.memory.wasmPeakMB}) · MEMFS ${s.memory.memfsMB} MiB`,
    `GPU:    ${s.memory.gpuTrackedMB} MiB (peak ${s.memory.gpuPeakMB})`,
    `Audio:  PCM ${s.memory.audioPcmMB} MiB (peak ${s.memory.audioPcmPeakMB}) · streams ${s.memory.audioStreams}`,
    `Saves:  ${s.saves} · JS ${s.memory.jsUsedMB} MiB`,
    s.bsBridge ? `Direct: ${s.bsBridge.directUploads} GPU (saved ${(s.bsBridge.wasmBytesAvoided/1048576).toFixed(1)} MiB) · pack ${s.bsBridge.packHits} · pf ${s.bsBridge.prefetchHits}` : "",
    s.quickResume ? `QRes:   saves ${s.quickResume.saves} · restored ${s.quickResume.restored}` : "",
    `Net:    ${s.network.requests} req · ${s.network.bytesMB} MiB · errors ${s.errors.length}`,
    diagnostics.notice,
  ].filter(Boolean).join("\n");
}

function toggleDiag() {
  diagPanel.hidden = !diagPanel.hidden;
  window.__bsDiagOpen = !diagPanel.hidden;
  if (!diagPanel.hidden) renderDiag();
}
diagBtn?.addEventListener("click", toggleDiag);
diagClose?.addEventListener("click", () => { diagPanel.hidden = true; window.__bsDiagOpen = false; });
diagCopy?.addEventListener("click", async () => {
  const text = JSON.stringify(buildSnapshot(), null, 2);
  diagJson.value = text;
  diagJson.hidden = false;
  let ok = false;
  try { await navigator.clipboard.writeText(text); ok = true; }
  catch { diagJson.select(); try { ok = document.execCommand("copy"); } catch {} }
  diagnostics.notice = ok ? "Copied JSON" : "Select JSON below";
  renderDiag();
});
addEventListener("keydown", e => {
  if (e.code === "Backslash" || e.code === "F12") { e.preventDefault(); toggleDiag(); }
}, true);
setInterval(() => {
  sampleMem(false);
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

const hfUrl = name => new URL(name, HF_BASE).href;
// Same-origin Fastly Edge CDN URLs for zero-redirect cold boot (with automatic HF fallback)
const bootAssetUrl = name => {
  if (USE_HF_BOOT) return hfUrl(name);
  if (name === "renpy.wasm.gz" || name === "renpy.data.gz") {
    return new URL("engine/" + name + "?v=r5", rootScope).href;
  }
  if (name === "start.zip.gz" || name === "index.json.gz") {
    return new URL("boot/" + name + "?v=r6", scope).href;
  }
  if (name === "media/art.bin") {
    return new URL("boot/art.bin?v=r5", scope).href;
  }
  return hfUrl(name);
};

let directCatalog = null;
function getCatalog() {
  if (!directCatalog) {
    directCatalog = hfFetchGzJson(bootAssetUrl("index.json.gz"), { cacheName: CACHE_NAME, priority: "high" })
      .catch(() => hfFetchGzJson(hfUrl("index.json.gz"), { cacheName: CACHE_NAME, priority: "high" }));
  }
  return directCatalog;
}

function loadScript(url) {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = url;
    script.onload = resolve;
    script.onerror = () => reject(new Error("Could not load " + url));
    document.head.append(script);
  });
}

// ---------------- Native Hardware HTML5 <video> Cutscene Bridge ----------------
let movieState = "done";
let movieStartedAt = 0;
let movieCleanup = null;

function finishMovie(state) {
  if (movieCleanup) {
    movieCleanup();
    movieCleanup = null;
  }
  movieState = state;
  diagnostics.video = state;
  if (cutsceneTap) cutsceneTap.hidden = true;
  if (cutsceneLayer) cutsceneLayer.hidden = true;
  if (cutsceneVideo) {
    try { cutsceneVideo.pause(); } catch {}
    cutsceneVideo.removeAttribute("src");
    try { cutsceneVideo.load(); } catch {}
  }
}

window.milkoutMovieState = () => movieState;
window.milkoutPlayMovie = (hfRelPath, volume = 0.8, loops = 0) => {
  finishMovie("playing");
  movieState = "playing";
  movieStartedAt = performance.now();
  diagnostics.video = "playing:" + hfRelPath;
  mark("video_" + hfRelPath.split("/").pop());

  if (!cutsceneLayer || !cutsceneVideo) {
    finishMovie("done");
    return;
  }

  const url = hfUrl(hfRelPath);
  let remainingLoops = Math.max(0, Number(loops) || 0);
  cutsceneVideo.muted = false;
  cutsceneVideo.volume = Math.max(0, Math.min(1, Number(volume) || 0));
  cutsceneVideo.loop = false;
  cutsceneVideo.src = url;
  cutsceneLayer.hidden = false;
  if (cutsceneTap) cutsceneTap.hidden = true;

  const onEnded = () => {
    if (remainingLoops > 0) {
      remainingLoops--;
      cutsceneVideo.currentTime = 0;
      cutsceneVideo.play().catch(() => finishMovie("done"));
      return;
    }
    finishMovie("done");
  };
  const onError = () => {
    diagnostics.errors.push("VIDEO_ERR: " + hfRelPath);
    finishMovie("done");
  };
  const onSkipPointer = e => {
    if (e.target === cutsceneTap || cutsceneTap?.contains(e.target)) return;
    if (performance.now() - movieStartedAt < 400) return;
    e.preventDefault();
    e.stopPropagation();
    finishMovie("skipped");
  };
  const onSkipKey = e => {
    if (performance.now() - movieStartedAt < 400) return;
    if (e.code === "Escape" || e.code === "Space" || e.code === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      finishMovie("skipped");
    }
  };
  const onTapPlay = e => {
    e.preventDefault();
    e.stopPropagation();
    if (cutsceneTap) cutsceneTap.hidden = true;
    cutsceneVideo.muted = false;
    movieStartedAt = performance.now();
    cutsceneVideo.play().catch(() => finishMovie("done"));
  };

  cutsceneVideo.addEventListener("ended", onEnded);
  cutsceneVideo.addEventListener("error", onError);
  cutsceneLayer.addEventListener("pointerdown", onSkipPointer, true);
  window.addEventListener("keydown", onSkipKey, true);
  cutsceneTap?.addEventListener("click", onTapPlay);

  movieCleanup = () => {
    cutsceneVideo.removeEventListener("ended", onEnded);
    cutsceneVideo.removeEventListener("error", onError);
    cutsceneLayer.removeEventListener("pointerdown", onSkipPointer, true);
    window.removeEventListener("keydown", onSkipKey, true);
    cutsceneTap?.removeEventListener("click", onTapPlay);
  };

  const p = cutsceneVideo.play();
  if (p?.catch) {
    p.catch(() => {
      if (movieState === "playing" && cutsceneTap) cutsceneTap.hidden = false;
    });
  }
};

// ---------------- Single-Shot Background Art Pack (1.93 MiB -> Permanent MEMFS) ----------------
let artBulkStarted = false;
async function startBackgroundArtUnpack() {
  if (artBulkStarted) return;
  artBulkStarted = true;
  diagnostics.artPack = "loading";
  const t0 = performance.now();
  try {
    const idx = await getCatalog();
    const primaryUrl = bootAssetUrl("media/art.bin");
    const cacheKey = new URL("__milkout_art_r3__", scope).href;
    let cache = null;
    try { cache = await caches.open(CACHE_NAME); } catch {}
    let buf = null;
    let fromCache = false;
    if (cache) {
      const hit = await cache.match(cacheKey);
      if (hit) {
        buf = new Uint8Array(await hit.arrayBuffer());
        fromCache = true;
      }
    }
    if (!buf) {
      let resp = await hfFetch(primaryUrl, { priority: "low", signal: AbortSignal.timeout(45000) }).catch(() => null);
      if (!resp || !resp.ok) {
        resp = await hfFetch(hfUrl("media/art.bin"), { priority: "low", signal: AbortSignal.timeout(45000) });
      }
      if (!resp.ok) throw new Error("art.bin HTTP " + resp.status);
      buf = new Uint8Array(await resp.arrayBuffer());
      diagnostics.netReqs++;
      diagnostics.netBytes += buf.byteLength;
      if (cache) {
        cache.put(cacheKey, new Response(buf, { headers: { "Content-Type": "application/octet-stream" } })).catch(() => {});
      }
    }
    const entries = [];
    for (const [rel, entry] of Object.entries(idx.files)) {
      if (entry[0] !== "media/art.bin") continue;
      entries.push([rel, entry[1], entry[2]]);
    }
    const byteLen = buf.byteLength;
    let count = 0;
    if (typeof window.__bsRegisterPack === "function") {
      // Zero-MEMFS-copy pack backing: keeps 1 single JS Uint8Array, 0 FS.writeFile calls!
      count = window.__bsRegisterPack(buf, entries);
    } else {
      while (typeof FS === "undefined") {
        await new Promise(r => setTimeout(r, 30));
      }
      const createdDirs = new Set();
      for (const [rel, off, len] of entries) {
        const full = "/game/" + rel;
        if (FS.analyzePath(full).exists) { count++; continue; }
        const dir = full.slice(0, full.lastIndexOf("/"));
        if (!createdDirs.has(dir)) {
          FS.mkdirTree(dir);
          createdDirs.add(dir);
        }
        FS.writeFile(full, buf.slice(off, off + len), { canOwn: true });
        count++;
      }
      buf = null;
    }
    const ms = Math.round(performance.now() - t0);
    diagnostics.artPack = `ready (${count} zero-copy, ${ms}ms${fromCache ? ", cache" : ""})`;
    diagnostics.downloads.push(["media/art.bin", 200, ms, byteLen, fromCache ? "cache" : "bulk"]);
    mark("art_ready");
  } catch (err) {
    diagnostics.artPack = "range-fallback";
    diagnostics.errors.push("ART_BULK: " + String(err));
  }
}

// ---------------- Ren'Py Webloader Delivery Bridge ----------------
function installDelivery() {
  window.tinyMobile = isPhoneLike;
  window.tinyDPR = ratio => {
    const [w, h] = measureStage16x9();
    const cap1080 = Math.max(1920 / Math.max(1, w), 1080 / Math.max(1, h));
    if (isPhoneLike) {
      const min720 = Math.max(1280 / Math.max(1, w), 720 / Math.max(1, h));
      return Math.max(1, Math.min(2.5, ratio, cap1080, Math.max(1.6, min720)));
    }
    return Math.max(1, Math.min(2, ratio, cap1080));
  };

  const files = new Map(), loaded = [];
  let active = 0;
  const fsPath = name => "/game/" + name;

  window.tinyVideoURL = path => hfUrl(path);
  window.tinyAssetStatus = path => {
    if (window.__bsHasBlob?.(path)) return "ready";
    if (typeof FS !== "undefined" && FS.analyzePath(fsPath(path)).exists) return "ready";
    const job = files.get(path);
    return job ? (job.error ? "error" : "loading") : "missing";
  };
  window.tinyTakeLoaded = () => loaded.length ? JSON.stringify(loaded.splice(0)) : "";

  async function fetchRangeCached(path) {
    const idx = await getCatalog();
    const entry = idx.files[path];
    if (!entry) throw new Error("Asset not found: " + path);
    const [shard, offset, length] = entry;
    const end = offset + length - 1;
    const cacheKey = new URL("__milkout_asset_r3__/" + encodeURIComponent(path), scope).href;
    const t0 = performance.now();
    let cache = null;
    try { cache = await caches.open(CACHE_NAME); } catch {}
    if (cache) {
      const hit = await cache.match(cacheKey);
      if (hit) {
        const data = new Uint8Array(await hit.arrayBuffer());
        diagnostics.downloads.push([path, 200, Math.round(performance.now() - t0), data.byteLength, "cache"]);
        return data;
      }
    }
    const shardUrl = shard === "media/art.bin" ? bootAssetUrl(shard) : hfUrl(shard);
    const resp = await hfFetchRange(shardUrl, offset, end, { signal: AbortSignal.timeout(25000) });
    const data = new Uint8Array(await resp.arrayBuffer());
    diagnostics.netReqs++;
    diagnostics.netBytes += data.byteLength;
    diagnostics.downloads.push([path, resp.status, Math.round(performance.now() - t0), data.byteLength]);
    if (cache) {
      cache.put(cacheKey, new Response(data, { headers: { "Content-Type": "application/octet-stream" } })).catch(() => {});
    }
    return data;
  }

  async function fetchAsset(job) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        let data;
        if (job.kind === "stdlib") {
          const resp = await hfFetch(hfUrl("stdlib-extra.zip"), { signal: AbortSignal.timeout(30000) });
          if (!resp.ok) throw new Error("HTTP " + resp.status);
          data = new Uint8Array(await resp.arrayBuffer());
          diagnostics.netReqs++;
          diagnostics.netBytes += data.byteLength;
        } else {
          data = await fetchRangeCached(job.path);
        }
        if (job.kind === "image" && !job.path.toLowerCase().endsWith(".svg") && typeof window.__bsPutBlob === "function") {
          window.__bsPutBlob(job.path, data);
          return;
        }
        const file = fsPath(job.path);
        FS.mkdirTree(file.slice(0, file.lastIndexOf("/")));
        FS.writeFile(file, data, { canOwn: true });
        if (job.kind !== "image") loaded.push(job.path);
        return;
      } catch (error) {
        if (attempt === 1) throw error;
        await new Promise(resolve => setTimeout(resolve, 180));
      }
    }
  }

  function runQueue() {
    while (active < 4) {
      const queued = [...files.values()].filter(job => !job.started && !job.error);
      const job = queued.find(j => j.urgent) || queued[0];
      if (!job) return;
      active++;
      job.started = true;
      fetchAsset(job).then(() => files.delete(job.path), error => {
        job.error = error;
        diagnostics.errors.push(job.path + " " + error);
      }).finally(() => {
        active--;
        runQueue();
      });
    }
  }

  window.__bsFetchImageBlob = path => fetchRangeCached(path);
  window.tinyEnsure = (path, kind, urgent) => {
    if (kind === "image" && window.__bsHasBlob?.(path)) return;
    if (typeof FS !== "undefined" && FS.analyzePath(fsPath(path)).exists) return;
    let job = files.get(path);
    if (!job) {
      job = { path, kind, urgent };
      files.set(path, job);
    }
    if (urgent) job.urgent = true;
    runQueue();
  };
  window.tinyLabel = name => {
    diagnostics.currentLabel = String(name);
    diagnostics.labels.push([name, Math.round(performance.now() - diagnostics.boot), window.HEAPU8?.byteLength || 0]);
    if (bootOverlay && !bootOverlay.hidden && !window.__bsQuickResumeHasPending?.() && !window.__bsQrRestoring) {
      bootOverlay.hidden = true;
      mark("ready");
    }
    startBackgroundArtUnpack();
  };
}

async function launchImmediately() {
  mark("boot_start");
  installDelivery();
  setStatusText("Загрузка движка и игры…");

  // Same-origin Fastly Edge boot (0 redirects, 0 CORS preflight) with seamless HF fallback
  const wasmP = hfCompileWasmGz(bootAssetUrl("renpy.wasm.gz"), { cacheName: CACHE_NAME, priority: "high" })
    .catch(() => hfCompileWasmGz(hfUrl("renpy.wasm.gz"), { cacheName: CACHE_NAME, priority: "high" }));
  const dataP = hfFetchGzResponse(bootAssetUrl("renpy.data.gz"), "application/octet-stream", { cacheName: CACHE_NAME, priority: "high" })
    .catch(() => hfFetchGzResponse(hfUrl("renpy.data.gz"), "application/octet-stream", { cacheName: CACHE_NAME, priority: "high" }));
  const starterP = hfFetchGzResponse(bootAssetUrl("start.zip.gz"), "application/zip", { cacheName: CACHE_NAME, priority: "high" })
    .catch(() => hfFetchGzResponse(hfUrl("start.zip.gz"), "application/zip", { cacheName: CACHE_NAME, priority: "high" }));
  const catalogP = getCatalog();
  wasmP.catch(() => {}); dataP.catch(() => {}); starterP.catch(() => {}); catalogP.catch(() => {});
  // Start downloading art.bin (all 709 images, zero-MEMFS-copy pack) as soon as start.zip finishes,
  // in parallel with Python init so scene transitions never wait on LTE!
  starterP.then(() => startBackgroundArtUnpack()).catch(() => {});

  window.tinyStarter = starterP;

  const dataUrl = new URL("./renpy.data", scope).href;
  const nativeFetch = window.fetch;
  window.fetch = function (request, ...options) {
    const u = typeof request === "string" ? new URL(request, location.href).href : request?.url;
    if (u === dataUrl) return dataP;
    return nativeFetch.call(window, request, ...options);
  };

  await waitForLandscape();
  measureStage16x9();

  window.Module = {
    locateFile: filename => new URL(filename, scope).href,
    instantiateWasm(imports, receive) {
      wasmP.then(async code => {
        mark("wasm_compiled");
        const inst = await WebAssembly.instantiate(code, imports);
        mark("wasm_instantiated");
        receive(inst, code);
      }).catch(failBoot);
      return {};
    },
    onExit(status) {
      syncSavesToIDB();
      if (status === 0) location.href = "../";
    },
    onAbort: failBoot,
  };

  await loadScript("./renpy-pre.js?v=r2");

  const origPresplashEnd = window.presplashEnd;
  window.presplashEnd = () => {
    origPresplashEnd?.();
    if (window.__bsQuickResumeHasPending?.() || window.__bsQrRestoring) {
      setStatusText("Восстановление сессии…");
      let done = false;
      const reveal = () => {
        if (done) return;
        done = true;
        if (bootOverlay) bootOverlay.hidden = true;
        mark("ready");
        requestAnimationFrame(() => dispatchStageResize(true));
      };
      window.__bsQuickResumeOnRestored?.(reveal);
      setTimeout(reveal, 3500);
    } else {
      if (bootOverlay) bootOverlay.hidden = true;
      mark("ready");
      requestAnimationFrame(() => dispatchStageResize(true));
    }
    startBackgroundArtUnpack();
  };

  await loadScript("./renpy.js?v=r2");
}

addEventListener("error", e => diagnostics.errors.push("ERR: " + (e.message || "unknown")));
addEventListener("unhandledrejection", e => diagnostics.errors.push("REJ: " + String(e.reason)));

launchImmediately().catch(failBoot);
