import {
  getHfBase,
  hfFetch,
  hfFetchRange,
  hfStreamGz,
  hfFetchGzResponse,
  hfFetchGzJson,
  hfCompileWasmGz,
} from "../lib/hf-transport.js";

const BUILD = "tb-sota-r7";
const CACHE_NAME = "tb-sota-r7-edge";
const params = new URLSearchParams(location.search);
const USE_HF_BOOT = Boolean(params.get("hf")) || params.get("boot") === "hf";
const HF_BASE = getHfBase("tinybunny/");
const scope = new URL("./", location.href);
const rootScope = new URL("../", location.href);

// Evict stale r3 caches so browser doesn't hold outdated start.zip.gz
caches.keys?.().then(keys => {
  for (const k of keys) {
    if (k.startsWith("tb-sota-") && k !== CACHE_NAME) caches.delete(k).catch(() => {});
  }
}).catch(() => {});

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
  if (isPortraitLocked()) {
    return [lastValidStageW, lastValidStageH];
  }
  const rect = stageEl?.getBoundingClientRect();
  let w = rect ? Math.round(rect.width) : 0;
  let h = rect ? Math.round(rect.height) : 0;
  if (w < 16 || h < 9) {
    const vw = window.visualViewport?.width || window.innerWidth || 1280;
    const vh = window.visualViewport?.height || window.innerHeight || 720;
    w = Math.round(Math.min(vw, vh * 16 / 9));
    h = Math.round(w * 9 / 16);
  }
  // Enforce exact 16:9 even against subpixel rounding
  const exactH = Math.max(9, Math.round(w * 9 / 16));
  if (Math.abs(h - exactH) <= 2) h = exactH;
  lastValidStageW = w;
  lastValidStageH = h;
  return [w, h];
}

window.__tbStageW = () => measureStage16x9()[0];
window.__tbStageH = () => measureStage16x9()[1];
window.__tbBlockResize = () => {
  if (isPortraitLocked()) return true;
  const [w, h] = measureStage16x9();
  // Suppress micro-jitter resizes (e.g. Safari URL bar +/- 1-2px)
  if (lastDispatchedW && Math.abs(w - lastDispatchedW) < 4 && Math.abs(h - lastDispatchedH) < 4) {
    return false;
  }
  lastDispatchedW = w;
  lastDispatchedH = h;
  return false;
};

function dispatchStageResize(force = false) {
  if (isPortraitLocked()) return;
  const [w, h] = measureStage16x9();
  if (!force && lastDispatchedW && Math.abs(w - lastDispatchedW) < 4 && Math.abs(h - lastDispatchedH) < 4) {
    return;
  }
  lastDispatchedW = w;
  lastDispatchedH = h;
  window.dispatchEvent(new Event("resize"));
}

function scheduleStageResize(force = false, delayMs = 180) {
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
  try {
    const l = screen.orientation?.lock?.("landscape");
    if (l?.catch) l.catch(() => {});
  } catch {}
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

// Try landscape lock on first mobile gesture (works on Android Chrome / PWA)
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

// Auto-resume WebAudio context on first user gesture (needed because there is no Play button gate!)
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

// ---------------- Diagnostics HUD (matches STP & VA-11) ----------------
const diagnostics = {
  session: "tb-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 7),
  build: BUILD,
  hfBase: HF_BASE,
  boot: performance.now(),
  mode: "normal",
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
window.tinyDiagnostics = diagnostics;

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
    bsBridge: window.__bsBridgeStats || null,
    quickResume: window.__bsQrStats || null,
    labels: diagnostics.labels.slice(-40),
    recentDownloads: diagnostics.downloads.slice(-30),
    errors: diagnostics.errors.slice(-24),
  };
}
window.tinyReadLog = buildSnapshot;

function renderDiag() {
  const s = buildSnapshot();
  diagStats.textContent = [
    `Build:  ${s.build} (${s.mode})`,
    `Scene:  ${s.scene}`,
    `Marks:  wasm ${s.marks.wasm_instantiated ?? "–"}ms · snap ${s.marks.snap_fs_restored ?? "–"}ms`,
    `WASM:   ${s.memory.wasmMB} MiB (peak ${s.memory.wasmPeakMB})`,
    `GPU:    ${s.memory.gpuTrackedMB} MiB (peak ${s.memory.gpuPeakMB})`,
    `JS:     ${s.memory.jsUsedMB} MiB`,
    s.bsBridge ? `Direct: ${s.bsBridge.directUploads} GPU (saved ${(s.bsBridge.wasmBytesAvoided/1048576).toFixed(1)} MiB) · pf ${s.bsBridge.prefetchHits}` : "",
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
  sampleMem();
  if (!diagPanel.hidden) renderDiag();
}, 750);

// ---------------- Error & Boot Status ----------------
function failBoot(error) {
  diagnostics.errors.push(String(error));
  bootMessage.textContent = String(error);
  bootRetry.hidden = false;
  bootOverlay.hidden = false;
}
window.tinyStartError = failBoot;
bootRetry?.addEventListener("click", () => location.reload());

// Device classification matching Ren'Py choose_variants()
function snapClass() {
  const ua = navigator.userAgent;
  const mobile = /Mobile|Android|iPad|iPhone/.test(ua) || (ua.includes("Mac") && navigator.maxTouchPoints > 1);
  const touch = ("ontouchstart" in window) || navigator.maxTouchPoints > 0 || navigator.msMaxTouchPoints > 0;
  if (!mobile) return "desktop";
  if (!touch) return null;
  return (screen.width < 768 || screen.height < 768) ? "phone" : "tablet";
}
window.snapClass = snapClass;

const hfUrl = name => new URL(name, HF_BASE).href;
// Same-origin Fastly Edge CDN boot (0 HF 302 redirects, shared /engine/ cache across games!) with HF fallback
const bootAssetUrl = name => {
  if (USE_HF_BOOT) return hfUrl(name);
  if (name === "renpy.wasm.gz" || name === "renpy.data.gz") {
    return new URL("engine/" + name + "?v=r5", rootScope).href;
  }
  if (name === "start.zip.gz" || name === "index.json.gz") {
    return new URL("boot/" + name + "?v=r7", scope).href;
  }
  return hfUrl(name);
};
let useSW = false;
let directCatalog = null;

async function getDirectCatalog() {
  if (!directCatalog) {
    directCatalog = hfFetchGzJson(bootAssetUrl("index.json.gz"), { cacheName: CACHE_NAME, priority: "high" })
      .catch(() => hfFetchGzJson(hfUrl("index.json.gz"), { cacheName: CACHE_NAME, priority: "high" }));
  }
  return directCatalog;
}

navigator.serviceWorker?.addEventListener("message", event => {
  if (event.data?.type === "tiny-network") {
    const d = event.data.details;
    diagnostics.netReqs++;
    diagnostics.netBytes += Number(d[3] || 0);
    if (diagnostics.downloads.length >= 400) diagnostics.downloads.shift();
    diagnostics.downloads.push(d);
  }
});

function loadScript(url) {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = url;
    script.onload = resolve;
    script.onerror = () => reject(new Error("Could not load " + url));
    document.head.append(script);
  });
}

function installDelivery() {
  window.tinyMobile = matchMedia("(pointer: coarse)").matches || /iPhone|iPad|Android/i.test(navigator.userAgent);
  window.tinyDPR = ratio => {
    const [w, h] = measureStage16x9();
    if (window.tinyMobile) {
      // Keep at least 720p backing buffer so narrow Cyrillic fonts stay crisp on phones (e.g. iPhone landscape Safari 551x310 @ 3x -> 1280x720)
      const min720 = Math.max(1280 / Math.max(1, w), 720 / Math.max(1, h));
      const max900 = Math.max(1600 / Math.max(1, w), 900 / Math.max(1, h));
      return Math.max(1, Math.min(2.5, ratio, max900, Math.max(1.5, min720)));
    }
    const nativeCap = Math.max(1920 / Math.max(1, w), 1080 / Math.max(1, h));
    return Math.max(1, Math.min(2, ratio, nativeCap));
  };
  const files = new Map(), loaded = [];
  let active = 0, background = 0;

  const fsPath = name => "/game/" + name;
  const assetUrl = (kind, path) => new URL("files/" + kind + "/" + path.split("/").map(encodeURIComponent).join("/"), scope).href;
  window.tinyVideoURL = path => assetUrl("video", path);
  window.tinyAssetStatus = path => {
    if (window.__bsHasBlob?.(path)) return "ready";
    if (typeof FS !== "undefined" && FS.analyzePath(fsPath(path)).exists) return "ready";
    const job = files.get(path);
    return job ? (job.error ? "error" : "loading") : "missing";
  };
  window.tinyTakeLoaded = () => loaded.length ? JSON.stringify(loaded.splice(0)) : "";

  async function fetchDirectRange(path) {
    const idx = await getDirectCatalog();
    const entry = idx.files[path];
    if (!entry) throw new Error("Asset not found: " + path);
    const [shard, offset, length] = entry;
    const end = offset + length - 1;
    const t0 = performance.now();
    const resp = await hfFetchRange(hfUrl(shard), offset, end, { signal: AbortSignal.timeout(20000) });
    const data = new Uint8Array(await resp.arrayBuffer());
    diagnostics.netReqs++;
    diagnostics.netBytes += data.byteLength;
    diagnostics.downloads.push([path, resp.status, Math.round(performance.now() - t0), data.byteLength]);
    return data;
  }

  async function fetchAsset(job) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        let data;
        if (job.kind === "locale") {
          const resp = await hfFetch(hfUrl("locales/" + job.path.split("/").at(-1)), { signal: AbortSignal.timeout(30000) });
          if (!resp.ok) throw new Error("HTTP " + resp.status);
          data = new Uint8Array(await resp.arrayBuffer());
          diagnostics.netReqs++;
          diagnostics.netBytes += data.byteLength;
        } else if (job.kind === "stdlib") {
          const resp = await hfFetch(hfUrl("stdlib-extra.zip"), { signal: AbortSignal.timeout(30000) });
          if (!resp.ok) throw new Error("HTTP " + resp.status);
          data = new Uint8Array(await resp.arrayBuffer());
          diagnostics.netReqs++;
          diagnostics.netBytes += data.byteLength;
        } else if (!useSW) {
          data = await fetchDirectRange(job.path);
        } else {
          const resp = await fetch(assetUrl(job.kind, job.path), {
            signal: AbortSignal.timeout(22000),
            priority: job.urgent ? "high" : "low",
          });
          if (!resp.ok) throw new Error("HTTP " + resp.status);
          data = new Uint8Array(await resp.arrayBuffer());
        }
        if (job.kind === "image" && !job.path.toLowerCase().endsWith(".svg") && typeof window.__bsPutBlob === "function") {
          window.__bsPutBlob(job.path, data);
          loaded.push(job.path);
          return;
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
    const limit = window.tinyMobile ? 6 : 10;
    while (active < limit) {
      const queued = [...files.values()].filter(job => !job.started && !job.error);
      const job = queued.find(job => job.urgent) || (background < 2 && queued[0]);
      if (!job) return;
      active++;
      const low = !job.urgent;
      if (low) background++;
      job.started = true;
      fetchAsset(job).then(() => files.delete(job.path), error => {
        job.error = error;
        diagnostics.errors.push(job.path + " " + error);
      }).finally(() => {
        active--;
        if (low) background--;
        runQueue();
      });
    }
  }

  window.__bsFetchImageBlob = async path => {
    if (!useSW) return fetchDirectRange(path);
    const resp = await fetch(assetUrl("image", path), { signal: AbortSignal.timeout(22000), priority: "low" });
    if (!resp.ok) throw new Error("HTTP " + resp.status);
    return new Uint8Array(await resp.arrayBuffer());
  };
  window.tinyEnsure = (path, kind, urgent) => {
    if (kind === "image" && window.__bsHasBlob?.(path)) return;
    if (typeof FS !== "undefined" && FS.analyzePath(fsPath(path)).exists) return;
    let job = files.get(path);
    if (!job) {
      if (!urgent && files.size >= 24) return;
      job = { path, kind, urgent };
      files.set(path, job);
    }
    if (urgent) job.urgent = true;
    runQueue();
  };
  window.tinyLabel = name => {
    diagnostics.currentLabel = String(name);
    diagnostics.labels.push([name, Math.round(performance.now() - diagnostics.boot), window.HEAPU8?.byteLength || 0]);
  };
}

async function detectSnapshot() {
  // Only opt-in legacy r1 snapshots explicitly; default path uses upgraded r5 DirectGPU + QuickResume runtime!
  if (!params.has("snapshot") || params.has("nosnap")) return null;
  const cls = snapClass();
  if (!cls) return null;
  try {
    const r = await hfFetch(hfUrl("snap-manifest.json"), { priority: "high" });
    if (!r.ok) return null;
    const m = await r.json();
    if (m.variants && m.variants.includes(cls)) {
      return { cls, base: "snap-" + cls, version: m.version || "1" };
    }
  } catch {}
  return null;
}

async function controlPage() {
  if (!navigator.serviceWorker || params.has("nosw")) {
    useSW = false;
    return;
  }
  try {
    const swUrl = new URL("./sw.js", scope);
    swUrl.searchParams.set("hf", HF_BASE);
    const reg = await navigator.serviceWorker.register(swUrl.href, { updateViaCache: "none" });
    if (!navigator.serviceWorker.controller) {
      await Promise.race([
        new Promise(resolve => navigator.serviceWorker.addEventListener("controllerchange", resolve, { once: true })),
        new Promise(resolve => setTimeout(resolve, 2500)),
      ]);
    }
    if (!reg.active) await navigator.serviceWorker.ready;
    useSW = Boolean(navigator.serviceWorker.controller);
    if (useSW) {
      navigator.serviceWorker.controller.postMessage({ type: "tiny-config", hfBase: HF_BASE });
      navigator.serviceWorker.controller.postMessage("tiny-warm-catalog");
    }
  } catch (e) {
    console.warn("SW unavailable, using direct HF range mode:", e);
    useSW = false;
  }
}

async function launchImmediately() {
  mark("boot_start");
  installDelivery();

  // Launch ALL critical boot assets + SW registration AT t=0ms IN PARALLEL!
  // Never block start.zip.gz / renpy.data.gz behind SW registration (saves 0.5-2.5s on cold visits!).
  setStatusText("Загрузка движка…");
  const swReadyP = controlPage();
  const wasmPromise = hfCompileWasmGz(bootAssetUrl("renpy.wasm.gz"), { cacheName: CACHE_NAME, priority: "high" })
    .catch(() => hfCompileWasmGz(hfUrl("renpy.wasm.gz"), { cacheName: CACHE_NAME, priority: "high" }));
  const dataP = hfFetchGzResponse(bootAssetUrl("renpy.data.gz"), "application/octet-stream", { cacheName: CACHE_NAME, priority: "high" })
    .catch(() => hfFetchGzResponse(hfUrl("renpy.data.gz"), "application/octet-stream", { cacheName: CACHE_NAME, priority: "high" }));
  const starterP = hfFetchGzResponse(bootAssetUrl("start.zip.gz"), "application/zip", { cacheName: CACHE_NAME, priority: "high" })
    .catch(() => hfFetchGzResponse(hfUrl("start.zip.gz"), "application/zip", { cacheName: CACHE_NAME, priority: "high" }));
  const catalogP = getDirectCatalog();
  wasmPromise.catch(() => {}); dataP.catch(() => {}); starterP.catch(() => {}); catalogP.catch(() => {});
  const snapP = detectSnapshot();

  // Only wait briefly (<=350ms) for SW controller; if not ready yet, direct Range fetch handles early assets seamlessly
  const [, snap] = await Promise.all([
    Promise.race([swReadyP, new Promise(r => setTimeout(r, 350))]),
    snapP,
  ]);

  let job;
  if (snap) {
    diagnostics.mode = "snapshot:" + snap.cls;
    setStatusText("Загрузка снапшота…");
    const sMeta = hfFetchGzJson(hfUrl(snap.base + ".json.gz"), { cacheName: CACHE_NAME, priority: "high" });
    const sFs = hfFetchGzResponse(hfUrl(snap.base + ".fs.gz"), "application/octet-stream", { cacheName: CACHE_NAME, priority: "high" })
      .then(r => r.arrayBuffer());
    const sMemStream = hfStreamGz(hfUrl(snap.base + ".mem.gz"), { cacheName: CACHE_NAME, priority: "high" });
    sMeta.catch(() => {}); sFs.catch(() => {}); sMemStream.catch(() => {});
    job = { snap, wasm: wasmPromise, sMeta, sFs, sMemStream };

    window.snapNow = 0;
    window.snapFallback = why => {
      console.warn("Tiny Bunny snapshot fallback:", why);
      const u = new URL(location.href);
      u.searchParams.set("nosnap", "1");
      location.replace(u);
    };
    window.snapResume = async () => {
      let meta, fsBytes;
      try {
        mark("snap_resume_start");
        const [m, ab, stream] = await Promise.all([job.sMeta, job.sFs, job.sMemStream]);
        meta = m;
        fsBytes = new Uint8Array(ab);
        if (meta.v !== 1 || meta.table !== wasmTable.length) throw new Error("snapshot mismatch");
        const needMem = Math.max(meta.memSize, meta.rawHeapBeforeTrim || 0);
        if (HEAPU8.length < needMem) growMemory(needMem);
        let off = 0, lastPct = -1;
        for (const rd = stream.getReader(); ;) {
          const { done, value } = await rd.read();
          if (done) break;
          HEAPU8.set(value, off);
          off += value.length;
          const pct = Math.min(99, Math.floor((off * 100) / meta.memSize));
          if (pct >= lastPct + 5) {
            lastPct = pct;
            setStatusText(`Загрузка… ${pct}%`);
          }
        }
        if (off !== meta.memSize) throw new Error(`snapshot memory truncated: ${off} vs ${meta.memSize}`);
        mark("snap_mem_restored");
        for (const f of meta.files) {
          if (f.d) FS.mkdirTree(f.p);
          else {
            FS.writeFile(f.p, fsBytes.subarray(f.o, f.o + f.n), { canOwn: true });
            FS.utime(f.p, f.m, f.m);
          }
        }
        for (const s of meta.fds) {
          const st = FS.open(s.p, s.f & ~512);
          st.position = s.pos;
          if (st.fd !== s.i) {
            FS.streams[s.i] = st;
            FS.streams[st.fd] = null;
            st.fd = s.i;
          }
        }
        mark("snap_fs_restored");
      } catch (e) {
        return window.snapFallback(String(e));
      }
      // On phones, hold presentation until landscape so SDL3 never initializes into a vertical viewport
      setStatusText("Готово к запуску");
      await waitForLandscape();
      measureStage16x9();
      window.snapNow = meta.now - performance.now();
      if (typeof Module !== "undefined" && !Module.SDL3) {
        Module.SDL3 = { JSVarToCPtr: v => v, CPtrToHeap32Index: ptr => ptr >>> 2 };
      }
      for (const s of meta.scripts) (0, eval)(s);
      window.snapResumed = true;
      bootOverlay.hidden = true;
      mark("ready");
      stackRestore(meta.sp);
      let mainFn;
      for (const [o, w] of Asyncify.funcWrappers) if (w === _main) mainFn = o;
      Asyncify.callStackIdToFunc.set(meta.id, mainFn);
      Asyncify.callstackFuncToId.set(mainFn, meta.id);
      Asyncify.callStackId = meta.id + 1;
      Asyncify.currData = meta.cd;
      Asyncify.handleSleepReturnValue = 0;
      Asyncify.state = Asyncify.State.Rewinding;
      _asyncify_start_rewind(meta.cd);
      Asyncify.doRewind(meta.cd);
      // Force SDL3 to adopt the exact 16:9 stage dimensions & sharp DPR right after snapshot rewind
      requestAnimationFrame(() => requestAnimationFrame(() => dispatchStageResize(true)));
      setTimeout(() => dispatchStageResize(true), 250);
    };
  } else {
    diagnostics.mode = USE_HF_BOOT ? "normal-hf" : "edge-same-origin";
    window.tinyStarter = starterP;
    const dataUrl = new URL("./renpy.data", scope).href;
    const nativeFetch = window.fetch;
    window.fetch = function (request, ...options) {
      const u = typeof request === "string" ? new URL(request, location.href).href : request?.url;
      if (u === dataUrl) return dataP;
      return nativeFetch.call(window, request, ...options);
    };
    job = { snap: null, wasm: wasmPromise };
    await waitForLandscape();
  }

  window.Module = {
    locateFile: filename => new URL(filename, scope).href,
    instantiateWasm(imports, receive) {
      job.wasm.then(async code => {
        mark("wasm_compiled");
        const inst = await WebAssembly.instantiate(code, imports);
        mark("wasm_instantiated");
        receive(inst, code);
      }).catch(failBoot);
      return {};
    },
    onAbort: failBoot,
  };

  if (!snap) {
    if (window.__bsQuickResumeHasPending?.()) {
      setStatusText("Восстановление сессии…");
      let revealed = false;
      const reveal = () => { if (revealed) return; revealed = true; bootOverlay.hidden = true; };
      window.__bsQuickResumeOnRestored?.(reveal);
      setTimeout(reveal, 4000);
    } else {
      bootOverlay.hidden = true;
    }
  }
  await loadScript(snap ? "./renpy-pre.snap.js?v=r4" : "./renpy-pre.js?v=r4");
  await loadScript(snap ? "./renpy.snap.js?v=r4" : "./renpy.js?v=r4");
}

addEventListener("error", e => diagnostics.errors.push("ERR: " + (e.message || "unknown")));
addEventListener("unhandledrejection", e => diagnostics.errors.push("REJ: " + String(e.reason)));

launchImmediately().catch(failBoot);
