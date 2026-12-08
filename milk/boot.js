import {
  getHfBase,
  hfFetch,
  hfFetchRange,
  hfFetchGzResponse,
  hfFetchGzJson,
  hfCompileWasmGz,
} from "../lib/hf-transport.js";

const BUILD = "milk-sota-r1";
const CACHE_NAME = "milk-sota-r1-hf";
const params = new URLSearchParams(location.search);
const HF_BASE = params.get("hf")
  ? new URL(params.get("hf"), location.href).href
  : getHfBase("milk/");
const scope = new URL("./", location.href);

const stageEl = document.querySelector("#stage");
const rotateOverlay = document.querySelector("#rotate-overlay");
const rotateStatus = document.querySelector("#rotate-status");
const bootOverlay = document.querySelector("#boot-overlay");
const bootMessage = document.querySelector("#boot-message");
const bootRetry = document.querySelector("#boot-retry");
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

// ---------------- Strict 4:3 Stage + Forced Mobile Landscape ----------------
let lastValidStageW = 1280;
let lastValidStageH = 960;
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

function measureStage4x3() {
  if (isPortraitLocked()) return [lastValidStageW, lastValidStageH];
  const rect = stageEl?.getBoundingClientRect();
  let w = rect ? Math.round(rect.width) : 0;
  let h = rect ? Math.round(rect.height) : 0;
  if (w < 16 || h < 12) {
    const vw = window.visualViewport?.width || window.innerWidth || 1280;
    const vh = window.visualViewport?.height || window.innerHeight || 960;
    w = Math.round(Math.min(vw, vh * 4 / 3));
    h = Math.round(w * 3 / 4);
  }
  const exactH = Math.max(12, Math.round(w * 3 / 4));
  if (Math.abs(h - exactH) <= 2) h = exactH;
  lastValidStageW = w;
  lastValidStageH = h;
  return [w, h];
}

window.__milkStageW = () => measureStage4x3()[0];
window.__milkStageH = () => measureStage4x3()[1];
window.__milkBlockResize = () => isPortraitLocked();

function dispatchStageResize(force = false) {
  if (isPortraitLocked()) return;
  const [w, h] = measureStage4x3();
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
    measureStage4x3();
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
    measureStage4x3();
    if (landscapeResolvers.length) {
      const list = landscapeResolvers.splice(0);
      for (const fn of list) fn();
    }
  }
});
syncOrientation();

// Auto-resume WebAudio context on first gesture (no Play gate)
function unlockAudio() {
  try {
    const ctxs = [];
    if (window.SDL?.audioContext) ctxs.push(window.SDL.audioContext);
    if (window.Module?.SDL2?.audioContext) ctxs.push(window.Module.SDL2.audioContext);
    if (window.AL?.currentCtx?.audioCtx) ctxs.push(window.AL.currentCtx.audioCtx);
    for (const c of ctxs) {
      if (c && c.state === "suspended") c.resume().catch(() => {});
    }
  } catch {}
}
window.addEventListener("pointerdown", unlockAudio, { passive: true });
window.addEventListener("keydown", unlockAudio, { passive: true });

// ---------------- Diagnostics HUD ----------------
const diagnostics = {
  session: "milk-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 7),
  build: BUILD,
  hfBase: HF_BASE,
  boot: performance.now(),
  mode: "stream-sota",
  currentLabel: "boot",
  labels: [],
  downloads: [],
  errors: [],
  marks: [],
  wasmPeak: 0,
  gpuPeak: 0,
  jsPeak: 0,
  netReqs: 0,
  netBytes: 0,
  notice: "",
};
window.milkDiagnostics = diagnostics;

function mark(name) {
  diagnostics.marks.push([name, Math.round(performance.now() - diagnostics.boot), window.HEAPU8?.byteLength || 0]);
}

function sampleMem() {
  const wasm = window.HEAPU8?.byteLength || 0;
  const gpu = window.playTextureMemory?.() || 0;
  const js = performance.memory?.usedJSHeapSize || 0;
  if (wasm > diagnostics.wasmPeak) diagnostics.wasmPeak = wasm;
  if (gpu > diagnostics.gpuPeak) diagnostics.gpuPeak = gpu;
  if (js > diagnostics.jsPeak) diagnostics.jsPeak = js;
  return { wasm, gpu, js };
}

function buildSnapshot() {
  const mem = sampleMem();
  const marksObj = {};
  for (const [k, ms] of diagnostics.marks) marksObj[k] ??= ms;
  return {
    session: diagnostics.session,
    build: diagnostics.build,
    mode: diagnostics.mode,
    hfBase: diagnostics.hfBase,
    browser: navigator.userAgent.slice(0, 180),
    viewport: [innerWidth, innerHeight, devicePixelRatio],
    scene: diagnostics.currentLabel,
    marks: marksObj,
    memory: {
      wasmMB: +(mem.wasm / 1048576).toFixed(1),
      wasmPeakMB: +(diagnostics.wasmPeak / 1048576).toFixed(1),
      gpuTrackedMB: +(mem.gpu / 1048576).toFixed(1),
      gpuPeakMB: +(diagnostics.gpuPeak / 1048576).toFixed(1),
      jsUsedMB: +(mem.js / 1048576).toFixed(1),
    },
    network: {
      requests: diagnostics.netReqs,
      bytesMB: +(diagnostics.netBytes / 1048576).toFixed(2),
    },
    labels: diagnostics.labels.slice(-40),
    recentDownloads: diagnostics.downloads.slice(-30),
    errors: diagnostics.errors.slice(-24),
  };
}
window.milkReadLog = buildSnapshot;

function renderDiag() {
  const s = buildSnapshot();
  diagStats.textContent = [
    `Build:  ${s.build} (${s.mode})`,
    `Scene:  ${s.scene}`,
    `Marks:  wasm ${s.marks.wasm_instantiated ?? "–"}ms · ready ${s.marks.ready ?? "–"}ms`,
    `WASM:   ${s.memory.wasmMB} MiB (peak ${s.memory.wasmPeakMB})`,
    `GPU:    ${s.memory.gpuTrackedMB} MiB (peak ${s.memory.gpuPeakMB})`,
    `JS:     ${s.memory.jsUsedMB} MiB`,
    `Net:    ${s.network.requests} req · ${s.network.bytesMB} MiB · errors ${s.errors.length}`,
    diagnostics.notice,
  ].filter(Boolean).join("\n");
}

function toggleDiag() {
  diagPanel.hidden = !diagPanel.hidden;
  if (!diagPanel.hidden) renderDiag();
}
diagBtn?.addEventListener("click", toggleDiag);
diagClose?.addEventListener("click", toggleDiag);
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
  sampleMem();
  if (!diagPanel.hidden) renderDiag();
}, 750);

function failBoot(error) {
  diagnostics.errors.push(String(error));
  setStatusText(String(error));
  if (bootRetry) bootRetry.hidden = false;
  if (bootOverlay) bootOverlay.hidden = false;
}
window.tinyStartError = failBoot;
bootRetry?.addEventListener("click", () => location.reload());

const hfUrl = name => new URL(name, HF_BASE).href;
let directCatalog = null;
function getCatalog() {
  if (!directCatalog) {
    directCatalog = hfFetchGzJson(hfUrl("index.json.gz"), { cacheName: CACHE_NAME, priority: "high" });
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

// Install Ren'Py webloader JS bridge (reuses exact engine hooks)
function installDelivery() {
  window.tinyMobile = isPhoneLike;
  window.tinyDPR = ratio => {
    const [w, h] = measureStage4x3();
    // Native Milk resolution is 1280x960 (4:3): keep buffer crisp at native 1280x960 cap
    const cap1280 = Math.max(1280 / Math.max(1, w), 960 / Math.max(1, h));
    if (isPhoneLike) {
      const min960 = Math.max(960 / Math.max(1, w), 720 / Math.max(1, h));
      return Math.max(1, Math.min(2.5, ratio, cap1280, Math.max(1.5, min960)));
    }
    return Math.max(1, Math.min(2, ratio, cap1280));
  };

  const files = new Map(), loaded = [];
  let active = 0;
  const fsPath = name => "/game/" + name;

  window.tinyVideoURL = path => hfUrl(path);
  window.tinyAssetStatus = path => {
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
    const cacheKey = new URL("__milk_asset__/" + encodeURIComponent(path), scope).href;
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
    const resp = await hfFetchRange(hfUrl(shard), offset, end, { signal: AbortSignal.timeout(25000) });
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
        const file = fsPath(job.path);
        FS.mkdirTree(file.slice(0, file.lastIndexOf("/")));
        FS.writeFile(file, data, { canOwn: true });
        loaded.push(job.path);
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

  window.tinyEnsure = (path, kind, urgent) => {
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
    if (bootOverlay && !bootOverlay.hidden) {
      bootOverlay.hidden = true;
      mark("ready");
    }
  };
}

async function launchImmediately() {
  mark("boot_start");
  installDelivery();
  setStatusText("Загрузка движка и игры…");

  // Download & decompress ALL 4 boot files in parallel from HF CDN + Cache Storage!
  const wasmP = hfCompileWasmGz(hfUrl("renpy.wasm.gz"), { cacheName: CACHE_NAME, priority: "high" });
  const dataP = hfFetchGzResponse(hfUrl("renpy.data.gz"), "application/octet-stream", { cacheName: CACHE_NAME, priority: "high" });
  const starterP = hfFetchGzResponse(hfUrl("start.zip.gz"), "application/zip", { cacheName: CACHE_NAME, priority: "high" });
  const catalogP = getCatalog();
  wasmP.catch(() => {}); dataP.catch(() => {}); starterP.catch(() => {}); catalogP.catch(() => {});

  window.tinyStarter = starterP;

  // Intercept renpy.data fetch from Emscripten's loadPackage so it reads our parallel decompressed stream
  const dataUrl = new URL("./renpy.data", scope).href;
  const nativeFetch = window.fetch;
  window.fetch = function (request, ...options) {
    const u = typeof request === "string" ? new URL(request, location.href).href : request?.url;
    if (u === dataUrl) return dataP;
    return nativeFetch.call(window, request, ...options);
  };

  // Hold launch until landscape on phones (while downloads finish in parallel!)
  await waitForLandscape();
  measureStage4x3();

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
    onAbort: failBoot,
  };

  await loadScript("./renpy-pre.js?v=r1");

  // Hook presplashEnd to dismiss our clean boot overlay as soon as first GL frame renders
  const origPresplashEnd = window.presplashEnd;
  window.presplashEnd = () => {
    origPresplashEnd?.();
    if (bootOverlay) bootOverlay.hidden = true;
    mark("ready");
    requestAnimationFrame(() => dispatchStageResize(true));
  };

  await loadScript("./renpy.js?v=r1");
}

addEventListener("error", e => diagnostics.errors.push("ERR: " + (e.message || "unknown")));
addEventListener("unhandledrejection", e => diagnostics.errors.push("REJ: " + String(e.reason)));

launchImmediately().catch(failBoot);
