import "./startup.js?v=stp6";
import { diagnostics } from "./telemetry.js?v=stp4";
import { prepareIntro, playIntro, stopIntroArt, syncIntroBoil } from "./intro.js";

const query = new URLSearchParams(location.search);
const flavor = query.get("audio") === "flac" ? "flac" : "opus";
const useBridge = query.has("bridge");
const nosnap = query.has("nosnap");
const nopreload = query.has("nopreload");
const hfBase = window.playConfig.hfBase;

let subtitleLanguage = null;
try { subtitleLanguage = localStorage.getItem("stp-language") || null; } catch {}
const mobile = matchMedia("(pointer:coarse)").matches || /Mobile|Android|iPad|iPhone/.test(navigator.userAgent);
const layout = mobile ? "mobile" : "desktop";
const $ = id => document.getElementById(id);
const menu = $("menu"), canvas = $("menu-art"), buttons = $("buttons"), shade = $("shade"), status = $("status");
let frame = $("engine");
const startupError = $("startup-error"), retry = $("startup-retry");
const diag = diagnostics(flavor);
window.stpReadLog = diag.snapshot;
window.stpEngineDiag = () => frame.contentWindow?.sotaEngineDiag || null;
let ready = false, done = false, continueButton, continueControl, saveAvailable = false, engineStarted = false;
let bootTimer, bootFailed = false;
function gate() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}
const readyGate = gate();
const shown = gate();
const delay = ms => new Promise(r => setTimeout(r, ms));
const send = (command, state) => frame.contentWindow.postMessage({ playCommand: true, command, state }, location.origin);
const image = async path => {
  const img = new Image();
  if (/^https?:/i.test(path)) img.crossOrigin = "anonymous";
  img.src = path;
  await img.decode();
  return img;
};
const motion = $("menu-motion"), sound = $("menu-sound");
const music = new Audio();
music.crossOrigin = "anonymous";
music.loop = true;
music.preload = "none";
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)");
let staticFrame, foreground, activeButton, pose, animated = false, paintRequest = 0;
let mediaAllowed = false, soundAttempt = false, motionAttempt = false, engineReady = false;
let menuPrefs = { motion: true, volume: 1, boil: true };
try { menuPrefs.boil = localStorage.getItem("stp-boil") !== "off"; } catch {}
const allowIntroBoil = () => menuPrefs.boil && !reduceMotion.matches;

function applyMenuPrefs(prefs) {
  if (!prefs) return;
  menuPrefs = { ...menuPrefs, ...prefs };
  try { localStorage.setItem("stp-boil", menuPrefs.boil ? "on" : "off"); } catch {}
  void syncIntroBoil();
}

const pictures = new Map();
const menuVisible = () => !done && !menu.hidden && !document.hidden;
function art(url) {
  if (!pictures.has(url)) pictures.set(url, image(url));
  return pictures.get(url);
}

async function paintMenu() {
  const serial = ++paintRequest;
  const background = animated ? foreground : staticFrame;
  if (!background) return;
  const button = activeButton;
  const basePath = animated ? new URL("menu-media/" + layout + "/", hfBase).href : (layout + "/");
  const names = [];
  if (continueControl && saveAvailable) {
    const states = continueControl.states;
    names.push([continueControl, (button === continueControl ? states[pose] : null) ?? states.normal]);
  }
  if (button && button !== continueControl) names.push([button, button.states[pose]]);
  const patches = await Promise.all(
    names.filter(([, name]) => name).map(async ([control, name]) => [control.rect, await art(basePath + name).catch(() => null)])
  );
  if (serial !== paintRequest) return;
  const ctx = canvas.getContext("2d");
  ctx.clearRect(0, 0, 960, 540);
  ctx.drawImage(background, 0, 0);
  for (const [[x, y, w, h], patch] of patches) {
    if (!patch) continue;
    ctx.clearRect(x, y, w, h);
    ctx.drawImage(patch, x, y);
  }
}

function stopMenuMedia() {
  music.pause();
  motion.pause();
  sound.hidden = true;
}

async function startMusic() {
  if (!menuVisible() || !mediaAllowed || menuPrefs.volume <= 0 || soundAttempt) return;
  soundAttempt = true;
  if (!music.getAttribute("src")) {
    const type = flavor === "flac" ? "audio/flac" : 'audio/ogg; codecs="opus"';
    const useSwTrack = Boolean(navigator.serviceWorker?.controller) && music.canPlayType(type);
    music.src = useSwTrack
      ? new URL(flavor + "/audio/_music/main_menu.flac", new URL(window.playConfig.mediaBase, location.href)).href
      : new URL("menu-media/music.m4a", hfBase).href;
  }
  music.volume = Math.min(1, menuPrefs.volume);
  try {
    await music.play();
    if (menuVisible()) {
      sound.hidden = true;
      if (!diag.snapshot().phases["menu-music"]) diag.event("menu-music", null);
    } else music.pause();
  } catch (error) {
    if (!menuVisible()) return;
    if (error.name === "NotAllowedError") { sound.hidden = false; return; }
    diag.event("menu-media-error", { media: "music", message: String(error) });
  } finally { soundAttempt = false; }
}
sound.onclick = () => void startMusic();

async function startMotion() {
  if (!menuVisible() || !engineReady || !menuPrefs.motion || reduceMotion.matches || motionAttempt || !motion.paused) return;
  motionAttempt = true;
  try {
    foreground ??= await art(new URL("menu-media/" + layout + "/idle.webp", hfBase).href);
    if (!menuVisible() || reduceMotion.matches || !menuPrefs.motion) return;
    if (!motion.getAttribute("src")) motion.src = new URL("menu-media/idle.mp4", hfBase).href;
    await motion.play();
    if (!menuVisible()) motion.pause();
  } catch (error) {
    if (menuVisible() && error.name !== "AbortError") diag.event("menu-media-error", { media: "motion", message: String(error) });
  } finally { motionAttempt = false; }
}
motion.addEventListener("playing", () => {
  if (!menuVisible() || reduceMotion.matches || !menuPrefs.motion) return;
  const first = !animated;
  animated = true;
  motion.hidden = false;
  void paintMenu();
  if (first && !diag.snapshot().phases["menu-motion"]) diag.event("menu-motion", null);
});

function syncMenuMedia() {
  if (!menuVisible()) { stopMenuMedia(); return; }
  if (!engineReady) return;
  if (menuPrefs.volume > 0) { music.volume = Math.min(1, menuPrefs.volume); if (music.paused) void startMusic(); }
  else { music.pause(); sound.hidden = true; }
  if (!menuPrefs.motion || reduceMotion.matches) {
    motion.pause(); motion.hidden = true; animated = false;
    void paintMenu();
  } else void startMotion();
}
document.addEventListener("visibilitychange", syncMenuMedia);
reduceMotion.addEventListener("change", () => { syncMenuMedia(); void syncIntroBoil(); });

const memoKey = "stp-continue";
const saveMemo = () => { try { return localStorage.getItem(memoKey) === "yes"; } catch { return false; } };
function showContinue(enabled) {
  saveAvailable = enabled;
  try { localStorage.setItem(memoKey, enabled ? "yes" : "no"); } catch {}
  if (continueButton) {
    continueButton.disabled = !enabled;
    void paintMenu();
  }
}

function showEngine() {
  if (frame.classList.contains("active")) return;
  frame.classList.add("active");
  $("intro").hidden = true;
  stopIntroArt();
  shade.classList.remove("darken");
  status.textContent = "";
  shown.resolve();
  setTimeout(() => {
    if (frame.classList.contains("active")) frame.contentWindow?.playWarmPause?.();
  }, 500);
}

let replayRequested = false;
addEventListener("message", e => {
  if (e.source !== frame.contentWindow || e.origin !== location.origin) return;
  if (e.data?.playKey) { diag.key(e.data.playKey); return; }
  if (!e.data?.play) return;
  const { kind, details } = e.data;
  diag.event(kind, details);
  if (kind === "language" || kind === "ready") {
    subtitleLanguage = (kind === "language" ? details : details.language) || null;
    try { localStorage.setItem("stp-language", subtitleLanguage || ""); } catch {}
  }
  if (kind === "ready") {
    if (bootFailed) return;
    clearTimeout(bootTimer);
    showContinue(details.continue);
    engineReady = true;
    applyMenuPrefs(details.menu);
    syncMenuMedia();
    ready = true;
    readyGate.resolve();
  }
  if (kind === "save-slot") showContinue(details);
  if (kind === "return-menu") {
    applyMenuPrefs(details);
    if (frame.classList.contains("active")) {
      frame.classList.remove("active"); menu.hidden = false; done = false; replayRequested = false;
    }
    syncMenuMedia();
  }
  if (kind === "quick-resume") {
    done = true;
    menu.hidden = true;
    stopMenuMedia();
    showEngine();
  }
  if (["present", "handoff", "loaded", "menu", "voice"].includes(kind)) {
    if (done && (!replayRequested || kind === "handoff")) requestAnimationFrame(showEngine);
  }
  if (kind === "no-save") { done = false; menu.hidden = false; shade.classList.remove("darken"); status.textContent = ""; syncMenuMedia(); }
  if (kind === "boot-error" || (kind === "fatal" && !engineReady)) failedBoot(details?.message ?? "Could not start the game.");
  else if (kind === "fatal") status.textContent = details?.message ?? "Ren’Py stopped";
});

addEventListener("keydown", e => {
  if (!["F12", "Backslash", "BracketRight"].includes(e.code) || e.target instanceof HTMLTextAreaElement) return;
  e.preventDefault(); diag.key(e.code);
}, true);

function failedBoot(message) {
  if (bootFailed || engineReady) return;
  clearTimeout(bootTimer);
  bootFailed = true;
  status.textContent = "";
  $("startup-error-message").textContent = message;
  startupError.hidden = false;
  retry.focus();
}

function engineLoaded() {
  if (!engineStarted || bootFailed) return;
  const child = frame.contentDocument;
  if (child?.URL === "about:blank") return;
  if (child?.getElementById("canvas")) { diag.event("engine-document", null); return; }
  const message = "Could not load the game engine.";
  diag.event("fatal", { message, stage: "engine-document" });
  failedBoot(message);
}
frame.addEventListener("load", engineLoaded);

retry.addEventListener("click", () => {
  if (!bootFailed) return;
  const replacement = frame.cloneNode(false);
  replacement.removeAttribute("src");
  frame.replaceWith(replacement);
  frame = replacement;
  frame.addEventListener("load", engineLoaded);
  bootFailed = false;
  engineStarted = false;
  startupError.hidden = true;
  if (done) status.textContent = "Loading…";
  boot();
});

async function ensureSwReady() {
  if (!navigator.serviceWorker || query.has("nosw")) return;
  try {
    const swUrl = new URL("./sw.js", location.href);
    swUrl.searchParams.set("hf", hfBase);
    const reg = await navigator.serviceWorker.register(swUrl.href, { updateViaCache: "none" });
    if (!navigator.serviceWorker.controller) {
      await Promise.race([
        new Promise(resolve => navigator.serviceWorker.addEventListener("controllerchange", resolve, { once: true })),
        new Promise(resolve => setTimeout(resolve, 2500)),
      ]);
    }
    if (!reg.active) await navigator.serviceWorker.ready;
    navigator.serviceWorker.controller?.postMessage({ type: "stp-config", hfBase });
  } catch {}
}

void ensureSwReady();

async function boot() {
  if (engineStarted) return;
  engineStarted = true;
  diag.event("engine-request", null);
  bootTimer = setTimeout(() => {
    const message = "The game engine is taking too long to start.";
    diag.event("fatal", { message, stage: "engine-timeout" });
    failedBoot(message);
  }, 45000);
  const qs = new URLSearchParams({ audio: flavor, v: "stp6" });
  if (query.has("mobile-art")) qs.set("mobile-art", "1");
  if (nosnap) qs.set("nosnap", "1");
  if (query.has("hf")) qs.set("hf", query.get("hf"));
  frame.src = "engine/index.html?" + qs.toString();
}

const fsToggle = $("fs-toggle"), iosFsHint = $("ios-fs-hint");
const isIPhone = /iPhone|iPod/i.test(navigator.userAgent);
const isStandalone = window.matchMedia?.("(display-mode: fullscreen), (display-mode: standalone)").matches || window.navigator.standalone === true;
const canFullscreen = () => Boolean(document.fullscreenEnabled || document.webkitFullscreenEnabled);
const inFullscreen = () => Boolean(document.fullscreenElement || document.webkitFullscreenElement);
function requestFullscreenNow() {
  const el = document.documentElement;
  const req = el.requestFullscreen || el.webkitRequestFullscreen;
  if (!req) return;
  try { const p = req.call(el, { navigationUI: "hide" }); if (p?.catch) p.catch(() => {}); } catch {}
  try { const l = screen.orientation?.lock?.("landscape"); if (l?.catch) l.catch(() => {}); } catch {}
}
function syncFullscreenBtn() {
  if (!fsToggle) return;
  fsToggle.hidden = !canFullscreen() || inFullscreen();
}
fsToggle?.addEventListener("click", () => { requestFullscreenNow(); syncFullscreenBtn(); });
document.addEventListener("fullscreenchange", syncFullscreenBtn);
document.addEventListener("webkitfullscreenchange", syncFullscreenBtn);
syncFullscreenBtn();
if (isIPhone && !isStandalone && iosFsHint) iosFsHint.hidden = false;

async function open(key) {
  if (done) return;
  done = true;
  if (mobile && canFullscreen() && !inFullscreen()) requestFullscreenNow();
  if (iosFsHint) iosFsHint.hidden = true;
  stopMenuMedia();
  diag.event("start", { action: key });
  void boot();
  const bridge = key === "start" && useBridge && !subtitleLanguage;
  const audio = bridge ? new AudioContext() : null;
  if (audio) void audio.resume().catch(() => {});
  shade.classList.add("darken");
  await delay(180);
  menu.hidden = true;
  if (bridge) {
    shade.classList.remove("darken");
    try {
      const state = await playIntro({ audio, flavor, ready: () => ready, diag, motion: allowIntroBoil });
      replayRequested = true;
      if (!ready) {
        diag.event("intro-wait", { line: state.line });
        if (!bootFailed) status.textContent = "Loading the next scene…";
        await readyGate.promise;
      }
      diag.event("handoff-request", { line: state.line, choices: state.choices.length });
      send("replay", state);
      return;
    } catch (error) {
      diag.event("fatal", { message: String(error) });
      $("intro").hidden = true;
      stopIntroArt();
    }
  }
  if (!ready && !bootFailed) status.textContent = "Loading…";
  await readyGate.promise;
  send(key);
}

async function setup() {
  const response = fetch("./atlas.json").then(r => r.json());
  staticFrame = await art(layout + "/idle.webp");
  await paintMenu();
  $("poster").hidden = true;
  requestAnimationFrame(() => diag.event("menu-paint", null));
  const atlas = (await response)[layout];
  for (const p of atlas) {
    const b = document.createElement("button");
    const key = p.key === "controls" ? "help" : p.key;
    b.type = "button"; b.dataset.action = key; b.textContent = p.label;
    b.style.left = p.rect[0] / 9.6 + "%"; b.style.top = p.rect[1] / 5.4 + "%";
    b.style.width = p.rect[2] / 9.6 + "%"; b.style.height = p.rect[3] / 5.4 + "%";
    b.disabled = !p.enabled;
    if (key === "continue") { continueControl = p; continueButton = b; showContinue(saveMemo() || saveAvailable); }
    b.onclick = () => void open(key);
    const paint = state => { activeButton = state ? p : null; pose = state; void paintMenu(); };
    if (!mobile) b.onpointerenter = () => paint("hover");
    b.onpointerleave = () => paint(null);
    b.onpointerdown = () => paint("pressed");
    b.onpointerup = () => paint(mobile ? null : "hover");
    b.onpointercancel = () => paint(null);
    buttons.append(b);
  }
}

const shell = setup();
if (!nopreload) void boot();
void shell.then(() => {
  if (useBridge && !subtitleLanguage) prepareIntro(flavor);
  if (!nopreload) {
    requestAnimationFrame(() => {
      mediaAllowed = true;
      syncMenuMedia();
    });
  } else {
    mediaAllowed = true;
    syncMenuMedia();
  }
});

setInterval(() => {
  const engine = frame.contentWindow;
  diag.memory(engine?.playMemory?.() ?? 0, engine?.playTextureMemory?.() ?? 0);
  if (!$("diagnostics").hidden) diag.render();
}, 650);
