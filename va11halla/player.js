import {
  getHfBase,
  hfFetchGzJson,
  hfFetchGzBytes,
  hfCompileWasmGz,
} from "../lib/hf-transport.js";
import { createTextureManager } from "./texture-manager.js?v=r4-hf";
import { createAudioEngine } from "./audio-engine.js?v=r4-hf";
import { startSaves, writeMemoryFile } from "./saves.js?v=r4-hf";

const BUILD = "va11-sota-r4-hf";
const CACHE_NAME = "va11-sota-r4-hf";
const HF_BASE = getHfBase("va11halla/");
const hfUrl = rel => new URL(rel, HF_BASE).href;

const params = new URLSearchParams(location.search);
const canvas = document.querySelector("#canvas");
const stage = document.querySelector("#stage");
const launch = document.querySelector("#launch");
const statusEl = document.querySelector("#status");
const touchView = document.querySelector("#touch-view");
const langSettingsBtn = document.querySelector("#language");
const hudLangBtn = document.querySelector("#hud-lang");
const hudFsBtn = document.querySelector("#hud-fs");
const hudDiagBtn = document.querySelector("#hud-diag");
const diagPanel = document.querySelector("#diag-panel");
const diagBody = document.querySelector("#diag-body");
const diagCopyBtn = document.querySelector("#diag-copy");
const iosHint = document.querySelector("#ios-hint");
const saveWarning = document.querySelector("#save-warning");

const coarsePointer = matchMedia("(pointer: coarse)");
const portrait = matchMedia("(orientation: portrait)");
const isIOS = /iPhone|iPad|iPod/i.test(navigator.userAgent) ||
  (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const isStandalone = window.matchMedia("(display-mode: fullscreen), (display-mode: standalone)").matches ||
  navigator.standalone === true;
const isMobile = coarsePointer.matches || isIOS;
let touchMode = coarsePointer.matches;

let savedLanguage;
try { savedLanguage = localStorage.getItem("va11-language"); } catch {}
const requestedLang = params.get("lang") || savedLanguage;
let language = requestedLang === "en" ? "en" : "ru";
const GAME_ROOT = "/butterscotch/game";
const DATA_PATH = `${GAME_ROOT}/data.win`;

const nowMs = () => performance.now();
const stats = (window.probe = {
  build: BUILD,
  hfBase: HF_BASE,
  mode: "sota",
  language,
  mobile: isMobile,
  marks: {},
  logs: [],
  waits: [],
  langSwitches: [],
  frames: [],
  maxGapMs: 0,
  hitches: [],
});

function mark(name) { stats.marks[name] ??= Math.round(nowMs()); }

let runtime = null;
let textureManager = null;
let audioEngine = null;
let manifest = null;
let playing = false;
let currentRoom = "boot";
let canvasAspect = 0;
let lastFrameTs = 0;
let scriptsLoadedLang = null;
let scriptsPromise = null;
let switchingLanguage = false;
let pendingSwap = null;
let activeMetaBytes = null;

// ---------------- UI Labels & Touch Views ----------------
const viewButtons = [...touchView.querySelectorAll("button")];
function updateLocaleUI() {
  const isRu = language === "ru";
  langSettingsBtn.textContent = isRu ? "English" : "Русский";
  langSettingsBtn.lang = isRu ? "en" : "ru";
  langSettingsBtn.setAttribute("aria-label", isRu ? "Switch to English" : "Переключиться на русский");
  hudLangBtn.textContent = isRu ? "EN" : "RU";
  hudLangBtn.title = isRu ? "Switch to English (instant)" : "Переключить на русский (мгновенно)";
  updateTouchView();
}

function setTouchView(view) {
  stage.dataset.view = view;
  for (const b of viewButtons) b.setAttribute("aria-pressed", String(b.dataset.view === view));
}

function updateTouchView() {
  const available = touchMode && portrait.matches && (currentRoom === "bar" || currentRoom === "jill_room");
  if (available) {
    const isRu = language === "ru";
    const labels = currentRoom === "bar"
      ? (isRu ? ["Целиком", "Рецепты", "Микшер"] : ["Full", "Recipes", "Mixer"])
      : (isRu ? ["Целиком", "Телефон", "Комната"] : ["Full", "Phone", "Room"]);
    for (let i = 0; i < viewButtons.length; i++) viewButtons[i].textContent = labels[i];
  }
  touchView.hidden = !available;
  if (!available) setTouchView("full");
}

viewButtons.forEach(btn => btn.addEventListener("click", () => setTouchView(btn.dataset.view)));
portrait.addEventListener("change", updateTouchView);

// ---------------- Fullscreen & iOS Hint ----------------
async function setBrowserFullscreen(wantFs) {
  const doc = document;
  const el = doc.documentElement;
  try {
    if (wantFs && !doc.fullscreenElement && !doc.webkitFullscreenElement) {
      if (el.requestFullscreen) await el.requestFullscreen({ navigationUI: "hide" });
      else if (el.webkitRequestFullscreen) el.webkitRequestFullscreen();
      else if (isIOS && !isStandalone) { showIosHint(); return; }
      if (isMobile && screen.orientation?.lock) screen.orientation.lock("landscape").catch(() => {});
    } else if (!wantFs && (doc.fullscreenElement || doc.webkitFullscreenElement)) {
      if (doc.exitFullscreen) await doc.exitFullscreen();
      else if (doc.webkitExitFullscreen) doc.webkitExitFullscreen();
    }
  } catch {
    if (isIOS && !isStandalone && wantFs) showIosHint();
  }
}

let iosHintTimer = null;
function showIosHint() {
  if (!iosHint || isStandalone) return;
  iosHint.textContent = language === "ru"
    ? "Полный экран на iPhone: Поделиться → На экран «Домой»"
    : "iPhone Fullscreen: Share → Add to Home Screen";
  iosHint.hidden = false;
  clearTimeout(iosHintTimer);
  iosHintTimer = setTimeout(() => { iosHint.hidden = true; }, 6500);
}
iosHint?.addEventListener("click", () => { iosHint.hidden = true; });
hudFsBtn.addEventListener("click", () => {
  const active = Boolean(document.fullscreenElement || document.webkitFullscreenElement);
  void setBrowserFullscreen(!active);
});

// ---------------- Diagnostics HUD ----------------
let diagOpen = params.has("diag");
diagPanel.hidden = !diagOpen;
let vramStatsPtr = 0;

function collectTelemetry() {
  let cVram = 0, cLoaded = 0, cEvicted = 0, cFrame = 0;
  if (runtime && runtime._getSotaVramStats && vramStatsPtr) {
    runtime._getSotaVramStats(vramStatsPtr);
    const base = vramStatsPtr >> 2;
    cVram = runtime.HEAP32[base];
    cLoaded = runtime.HEAP32[base + 1];
    cEvicted = runtime.HEAP32[base + 2];
    cFrame = runtime.HEAP32[base + 3];
  }
  const sortedFrames = [...stats.frames].sort((a, b) => a - b);
  const p95 = sortedFrames.length ? sortedFrames[Math.floor(sortedFrames.length * 0.95)] : 0;
  return {
    build: BUILD,
    hfBase: HF_BASE,
    lang: language,
    room: currentRoom,
    frame: cFrame,
    wasmMB: Number(((runtime?.HEAPU8?.length || 0) / 1048576).toFixed(1)),
    jsMB: Number(((performance.memory?.usedJSHeapSize || 0) / 1048576).toFixed(1)),
    vramTexMB: Number((cVram / 1048576).toFixed(2)),
    vramPeakMB: Number(((textureManager?.metrics.vramPeak || 0) / 1048576).toFixed(2)),
    pagesLoaded: cLoaded,
    pagesEvicted: cEvicted,
    texUploads: textureManager ? {
      sliced: textureManager.metrics.uploadsSliced,
      sync: textureManager.metrics.uploadsSync,
      async: textureManager.metrics.uploadsAsync,
    } : null,
    sfxPcmMB: Number(((audioEngine?.metrics.sfxPcmBytes || 0) / 1048576).toFixed(2)),
    musicActive: audioEngine?.metrics.activeMusic || 0,
    p95GapMs: p95,
    maxGapMs: stats.maxGapMs,
    hitches: stats.hitches.length,
    marks: stats.marks,
    langSwitches: stats.langSwitches,
  };
}
window.getSotaTelemetry = collectTelemetry;

function renderDiag() {
  if (!diagOpen) return;
  const t = collectTelemetry();
  diagBody.textContent =
    `Build: ${t.build} (${t.lang.toUpperCase()})\n` +
    `Room:  ${t.room} (f#${t.frame})\n` +
    `WASM:  ${t.wasmMB} MB | JS: ${t.jsMB} MB\n` +
    `VRAM:  ${t.vramTexMB} MB (peak ${t.vramPeakMB} MB)\n` +
    `Pages: ${t.pagesLoaded} resident, ${t.pagesEvicted} evicted\n` +
    `Audio: ${t.musicActive} stream, ${t.sfxPcmMB} MB SFX PCM\n` +
    `Frame: p95 ${t.p95GapMs}ms | max ${t.maxGapMs}ms | hitches ${t.hitches}\n` +
    `Start: frame ${t.marks.frame ?? "-"}ms | title ${t.marks.title_screen ?? "-"}ms`;
}

hudDiagBtn.addEventListener("click", () => {
  diagOpen = !diagOpen;
  diagPanel.hidden = !diagOpen;
  if (diagOpen) renderDiag();
});
// same shortcut as every Branchstate game: F12 or \ (physical key), captured before the game's own key handler
addEventListener("keydown", e => {
  if ((e.code === "F12" || e.code === "Backslash" || e.key === "F12" || e.key === "\\") && !e.ctrlKey && !e.metaKey && !e.altKey) {
    e.preventDefault(); e.stopImmediatePropagation(); hudDiagBtn.click();
  }
}, true);
diagCopyBtn?.addEventListener("click", () => {
  navigator.clipboard?.writeText(JSON.stringify(collectTelemetry(), null, 2)).catch(() => {});
  diagCopyBtn.textContent = "Copied!";
  setTimeout(() => { diagCopyBtn.textContent = "Copy JSON"; }, 1200);
});
setInterval(renderDiag, 500);

// ---------------- Asset Packs (HF .gz -> DecompressionStream + CacheStorage) ----------------
function fetchGzPack(relGz) {
  return hfFetchGzBytes(hfUrl(relGz), { cacheName: CACHE_NAME, priority: "high" });
}

function unpackScriptsToFS(fs, packBytes) {
  const dv = new DataView(packBytes.buffer, packBytes.byteOffset, packBytes.byteLength);
  const count = dv.getUint32(0, true);
  let pos = 4;
  const dec = new TextDecoder();
  for (let i = 0; i < count; i++) {
    const nlen = dv.getUint16(pos, true); pos += 2;
    const rel = dec.decode(packBytes.subarray(pos, pos + nlen)); pos += nlen;
    const dlen = dv.getUint32(pos, true); pos += 4;
    const data = packBytes.subarray(pos, pos + dlen); pos += dlen;
    writeMemoryFile(fs, `${GAME_ROOT}/${rel}`, data);
  }
}

function startBackgroundScripts(lang) {
  if (scriptsLoadedLang === lang && runtime?.sotaScriptsReady) return Promise.resolve();
  scriptsPromise = fetchGzPack(`scripts-${lang}.pack.gz`)
    .then(bytes => {
      if (runtime?.FS && lang === language) {
        unpackScriptsToFS(runtime.FS, bytes);
        scriptsLoadedLang = lang;
        runtime.sotaScriptsReady = true;
      }
      return bytes;
    })
    .catch(err => { console.error("[SOTA Scripts]", err); throw err; });
  return scriptsPromise;
}

// ---------------- Instant In-Process Language Switch ----------------
async function switchLanguage(nextLang) {
  if (switchingLanguage || nextLang === language || !runtime || !playing) return;
  switchingLanguage = true;
  const t0 = nowMs();
  hudLangBtn.disabled = true;
  langSettingsBtn.disabled = true;
  try {
    const [nextMeta, nextScripts] = await Promise.all([
      fetchGzPack(`meta-${nextLang}.bin.gz`),
      fetchGzPack(`scripts-${nextLang}.pack.gz`),
    ]);
    const nextLocaleInfo = manifest.locales[nextLang];
    const prePages = [
      ...(nextLocaleInfo.clusterPages["00_fonts"] || []),
      ...(nextLocaleInfo.clusterPages["02_boot_title"] || []),
      ...(nextLocaleInfo.clusterPages["01_boot_splash"] || []),
    ];
    pendingSwap = { lang: nextLang, metaBytes: nextMeta, scriptsBytes: nextScripts, startedAt: t0, prePages };
    const pathPtr = runtime.stringToNewUTF8(DATA_PATH);
    runtime._requestLanguageSwitch(pathPtr, 1);
    runtime._free(pathPtr);
  } catch (err) {
    console.error("[SOTA LangSwitch] Failed:", err);
    switchingLanguage = false;
    hudLangBtn.disabled = false;
    langSettingsBtn.disabled = false;
  }
}

langSettingsBtn.addEventListener("click", () => switchLanguage(language === "ru" ? "en" : "ru"));
hudLangBtn.addEventListener("click", () => switchLanguage(language === "ru" ? "en" : "ru"));

// ---------------- Range Source (In-Memory Meta) ----------------
function makeMemoryMetaSource(bytes) {
  activeMetaBytes = bytes;
  const size = bytes.byteLength;
  return {
    path: DATA_PATH,
    size,
    readCached(heap, target, offset, length) {
      if (!activeMetaBytes || offset + length > activeMetaBytes.byteLength) return false;
      heap.set(activeMetaBytes.subarray(offset, offset + length), target);
      return true;
    },
    async readRemote(offset, length) {
      if (!activeMetaBytes || offset + length > activeMetaBytes.byteLength) {
        throw new Error(`Unexpected remote WAD read ${offset}+${length}`);
      }
      return activeMetaBytes.subarray(offset, offset + length);
    },
    release() { activeMetaBytes = null; },
  };
}

// ---------------- Logging & Frame Timing ----------------
function onEngineLog(line) {
  if (stats.logs.length < 4000) stats.logs.push(line);
  const m = /^Runner: Room loaded: (\w+)/.exec(line);
  if (m) {
    const prev = currentRoom;
    currentRoom = m[1];
    if (currentRoom !== prev) setTouchView("full");
    mark(currentRoom);
    updateTouchView();
    hudLangBtn.hidden = currentRoom !== "title_screen";

    if (currentRoom === "title_screen" && switchingLanguage) {
      const elapsed = Math.round(nowMs() - (pendingSwap?.startedAt || nowMs()));
      stats.langSwitches.push({ to: language, elapsedMs: elapsed, at: Math.round(nowMs()) });
      switchingLanguage = false;
      pendingSwap = null;
      hudLangBtn.disabled = false;
      langSettingsBtn.disabled = false;
    }

    textureManager?.prefetchRoom(currentRoom);
    if (currentRoom === "title_screen") audioEngine?.warmMusicHeaders([21, 34, 33]);
    else if (currentRoom === "week1_intro" || currentRoom === "jill_room") audioEngine?.warmMusicHeaders([22, 49, 21]);
  }
}

const webGLProto = globalThis.WebGL2RenderingContext?.prototype;
const origBlit = webGLProto?.blitFramebuffer;
if (origBlit) {
  webGLProto.blitFramebuffer = function (...args) {
    const result = origBlit.apply(this, args);
    if (this.canvas === canvas && playing) {
      const t = nowMs();
      if (lastFrameTs > 0) {
        const gap = t - lastFrameTs;
        if (stats.frames.length < 18000) stats.frames.push(Math.round(gap));
        if (gap > stats.maxGapMs) stats.maxGapMs = Math.round(gap);
        if (gap > 60 && !switchingLanguage) stats.hitches.push({ at: Math.round(t), gap: Math.round(gap), room: currentRoom });
      }
      lastFrameTs = t;

      const aspect = canvas.width / canvas.height;
      if (aspect > 0 && canvasAspect !== aspect) {
        canvasAspect = aspect;
        canvas.style.setProperty("--canvas-width", `${aspect * 100}dvh`);
      }

      if (!stats.marks.frame) {
        mark("frame");
        launch.hidden = true;
        runtime?.wadRangeSource?.release?.();
        void startBackgroundScripts(language);
        audioEngine?.warmSfxPack();
        textureManager?.prefetchRoom("splashscreen1");
      }
    }
    return result;
  };
}

// ---------------- Boot Sequence ----------------
function callStart(args) {
  const ptrs = args.map(a => runtime.stringToNewUTF8(a));
  const argv = runtime._malloc((args.length + 1) * 4);
  ptrs.forEach((v, i) => runtime.setValue(argv + 4 * i, v, "i32"));
  runtime.setValue(argv + 4 * ptrs.length, 0, "i32");
  return runtime.ccall("startRunner", "number", ["number", "number"], [args.length, argv], { async: true })
    .finally(() => {
      ptrs.forEach(v => runtime._free(v));
      runtime._free(argv);
    });
}

async function launchGame() {
  mark("boot");
  updateLocaleUI();
  try {
    if (!globalThis.WebAssembly) throw new Error("WebAssembly is required.");
    if (!webGLProto) throw new Error("WebGL 2 is required.");

    const useAsyncify = !globalThis.WebAssembly?.Suspending || params.get("runtime") === "asyncify";
    const wasmRelDir = useAsyncify ? "wasm-asyncify/" : "wasm-jspi/";
    stats.runtime = useAsyncify ? "asyncify" : "jspi";

    const saves = startSaves(err => {
      stats.storageError = String(err);
      if (saveWarning) {
        saveWarning.textContent = language === "ru"
          ? "Сохранения доступны только в этой вкладке."
          : "Saves are only available in this tab.";
        saveWarning.hidden = false;
      }
    });

    const manifestPromise = hfFetchGzJson(hfUrl("sota-manifest.json.gz"), { cacheName: CACHE_NAME, priority: "high" });
    const metaPromise = fetchGzPack(`meta-${language}.bin.gz`);
    const mjsPromise = import(`./${wasmRelDir}butterscotch.mjs`);
    const wasmCompiledPromise = hfCompileWasmGz(hfUrl(`${wasmRelDir}butterscotch.wasm.gz`), { cacheName: CACHE_NAME, priority: "high" });

    const managersPromise = manifestPromise.then(m => {
      manifest = m;
      mark("manifest");
      textureManager = createTextureManager(manifest, language, stats, isMobile, HF_BASE);
      audioEngine = createAudioEngine(manifest.audio, stats, HF_BASE);
      textureManager.prefetchRoom("boot");
      const prewarmGl = canvas.getContext("webgl2", {
        alpha: false, antialias: false, depth: true, stencil: false,
        premultipliedAlpha: true, preserveDrawingBuffer: false,
        powerPreference: "default", failIfMajorPerformanceCaveat: false,
      });
      if (!prewarmGl) throw new Error("WebGL 2 context unavailable.");
      mark("glPrewarm");
      return { textureManager, audioEngine };
    });

    const [metaBytes, { default: createModule }, compiledWasm] = await Promise.all([
      metaPromise,
      mjsPromise,
      wasmCompiledPromise,
      managersPromise,
    ]);
    mark("assetsReady");

    runtime = await createModule({
      canvas,
      print: onEngineLog,
      printErr: onEngineLog,
      touchMode,
      allowHiddenRun: params.has("perf") || params.has("bg"),
      onSaveChange: saves.changed,
      sotaTextures: textureManager,
      sotaAudio: audioEngine,
      sotaScriptsReady: false,
      instantiateWasm(imports, receiveInstance) {
        receiveInstance(new WebAssembly.Instance(compiledWasm, imports), compiledWasm);
      },
      useTimerClock: params.get("clock") === "timer",
      onSettingsVisibility(visible) {
        langSettingsBtn.hidden = !visible;
        if (visible) mark("settings");
      },
      onSetFullscreen(fs) { void setBrowserFullscreen(fs); },
      onScriptOpen(relPath) { textureManager?.prefetchScript(relPath); },
      async ensureScriptsReady() {
        if (runtime.sotaScriptsReady) return;
        await (scriptsPromise || startBackgroundScripts(language));
      },
      async onLanguageSwap() {
        if (!pendingSwap) return;
        const swap = pendingSwap;
        language = swap.lang;
        stats.language = language;
        try { localStorage.setItem("va11-language", language); } catch {}
        const u = new URL(location.href);
        u.searchParams.set("lang", language);
        history.replaceState(null, "", u);

        unpackScriptsToFS(runtime.FS, swap.scriptsBytes);
        scriptsLoadedLang = language;
        runtime.sotaScriptsReady = true;
        runtime.wadRangeSource = makeMemoryMetaSource(swap.metaBytes);
        textureManager.setLocale(language);
        textureManager.prefetchPages(swap.prePages);
        updateLocaleUI();
        lastFrameTs = 0;
      },
    });
    window.labRuntime = runtime;
    vramStatsPtr = runtime._malloc(16);
    mark("wasm");

    await saves.restore(runtime.FS);
    runtime.FS.mkdirTree(GAME_ROOT);
    runtime.wadRangeSource = makeMemoryMetaSource(metaBytes);
    mark("engineStart");

    const args = ["--save-folder", "/butterscotch/saves", "--load-type", "load-per-chunk", "--lazy-textures", "--lazy-audio"];
    if (params.has("debug")) args.push("--debug");
    args.push(DATA_PATH);

    playing = true;
    canvas.focus({ preventScroll: true });
    await callStart(args);
    playing = false;
    statusEl.textContent = language === "ru" ? "Игра завершена." : "Game closed.";
    offerReload(language === "ru" ? "Перезапустить" : "Restart");
  } catch (err) {
    playing = false;
    stats.failure = String(err);
    statusEl.textContent = stats.failure;
    offerReload("Retry");
    console.error(err);
  }
}

function offerReload(label) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.textContent = label;
  btn.addEventListener("click", () => location.reload());
  launch.replaceChildren(statusEl, btn);
  launch.hidden = false;
}

// ---------------- Input & Touch ----------------
const mouse = new Map([[0, 1], [1, 3], [2, 2]]);
const buttons = new Set();
const keys = new Set();

function canvasPoint(event) {
  const box = canvas.getBoundingClientRect();
  return [
    (event.clientX - box.left) * canvas.width / box.width,
    (event.clientY - box.top) * canvas.height / box.height,
  ];
}

const tapSlop = 12;
const swipeStep = 28;
const touchAction = { tap: 0, dragStart: 2, dragMove: 3, dragEnd: 4 };
let touch;

function isMixerDragArea(x, y) {
  return currentRoom === "bar" && x / canvas.width >= 0.555 &&
    y / canvas.height >= 0.335 && y / canvas.height <= 0.67;
}

function updatePointerMode(event) {
  const next = event.pointerType !== "mouse";
  if (next === touchMode) return;
  touchMode = next;
  if (runtime) runtime.touchMode = next;
  updateTouchView();
}

canvas.addEventListener("pointermove", event => {
  if (!playing || !event.isPrimary) return;
  if (event.pointerType === "mouse") {
    updatePointerMode(event);
    runtime._onMouseMove(...canvasPoint(event));
    return;
  }
  if (touch?.id !== event.pointerId) return;
  if (touch.drag) { runtime._queueTouchInput(...canvasPoint(event), touchAction.dragMove); return; }
  const vertical = event.clientY - touch.y;
  const horizontal = event.clientX - touch.x;
  if (Math.hypot(horizontal, vertical) > tapSlop) touch.moved = true;
  if (Math.abs(vertical) < Math.abs(horizontal) || Math.abs(event.clientY - touch.lastY) < swipeStep) return;
  const direction = Math.sign(event.clientY - touch.lastY);
  touch.lastY = event.clientY;
  runtime._queueTouchInput?.(...canvasPoint(event), direction);
});

langSettingsBtn.addEventListener("pointermove", event => {
  if (playing && !touchMode) runtime._onMouseMove(...canvasPoint(event));
});

let firstGestureDone = false;
canvas.addEventListener("pointerdown", event => {
  audioEngine?.unlock();
  if (!firstGestureDone) {
    firstGestureDone = true;
    if (isMobile && !isIOS && !portrait.matches && !document.fullscreenElement) void setBrowserFullscreen(true);
  }
  if (!playing || !event.isPrimary || !mouse.has(event.button)) return;
  event.preventDefault();
  canvas.focus({ preventScroll: true });
  try { canvas.setPointerCapture(event.pointerId); } catch {}
  updatePointerMode(event);
  if (touchMode && runtime._queueTouchInput) {
    const pt = canvasPoint(event);
    const drag = isMixerDragArea(...pt);
    touch = { id: event.pointerId, x: event.clientX, y: event.clientY, lastY: event.clientY, moved: false, drag };
    if (drag) runtime._queueTouchInput(...pt, touchAction.dragStart);
    return;
  }
  runtime._onMouseMove(...canvasPoint(event));
  const btn = mouse.get(event.button);
  buttons.add(btn);
  runtime._onMouseDown(btn);
});

canvas.addEventListener("pointerup", event => {
  if (!playing || !event.isPrimary) return;
  if (touch?.id === event.pointerId) {
    if (touch.drag) runtime._queueTouchInput(...canvasPoint(event), touchAction.dragEnd);
    else if (!touch.moved) runtime._queueTouchInput(...canvasPoint(event), touchAction.tap);
    touch = undefined;
    return;
  }
  runtime._onMouseMove(...canvasPoint(event));
  const btn = mouse.get(event.button);
  if (buttons.delete(btn)) runtime._onMouseUp(btn);
});

canvas.addEventListener("wheel", event => {
  if (!playing || !runtime._onMouseWheel || event.ctrlKey) return;
  event.preventDefault();
  runtime._onMouseMove(...canvasPoint(event));
  runtime._onMouseWheel(-Math.sign(event.deltaY));
}, { passive: false });

function clearInput() {
  if (!playing) return;
  touch = undefined;
  runtime._cancelTouchInput?.();
  for (const code of keys) runtime._onKeyUp(code);
  for (const btn of buttons) runtime._onMouseUp(btn);
  keys.clear();
  buttons.clear();
}

canvas.addEventListener("pointercancel", clearInput);
canvas.addEventListener("lostpointercapture", event => { if (touch?.id === event.pointerId) clearInput(); });
canvas.addEventListener("contextmenu", event => event.preventDefault());
window.addEventListener("blur", clearInput);

window.addEventListener("keydown", event => {
  audioEngine?.unlock();
  if (!playing || event.metaKey || event.ctrlKey) return;
  if (event.key === "Tab") return;
  if (event.key === "F11") { event.preventDefault(); void setBrowserFullscreen(!document.fullscreenElement); return; }
  event.preventDefault();
  if (keys.has(event.keyCode)) return;
  keys.add(event.keyCode);
  runtime._onKeyDown(event.keyCode);
});

window.addEventListener("keyup", event => {
  if (keys.delete(event.keyCode)) runtime._onKeyUp(event.keyCode);
});

document.addEventListener("visibilitychange", () => {
  if (!audioEngine) return;
  if (document.hidden && !params.has("bg")) audioEngine.pauseAll();
  else audioEngine.resumeAll();
});

window.sotaSwitchLanguage = switchLanguage;

void launchGame();
