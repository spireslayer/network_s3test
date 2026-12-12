export function diagnostics(flavor) {
  const session = "stp-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
  const panel = document.querySelector("#diagnostics"), stats = document.querySelector("#stats"), log = document.querySelector("#log-text");
  const history = [], errors = new Map(), counts = {};
  const phases = {}, scenePeaks = {};
  let current = "menu", wasmPeak = 0, gpuPeak = 0, usedJS = 0, prefetch = 0, voiceBytes = 0, voiceMax = 0, notice = "";
  const errorTypes = new Set(["fatal", "runtime-error", "asset-error", "handoff-mismatch", "context-lost", "video-error", "intro-voice-error", "menu-media-error"]);
  const phaseNames = new Set(["menu-paint", "menu-music", "menu-motion", "start", "engine-request", "engine-document", "ready", "title", "intro-voice", "intro-menu", "handoff", "handoff-request", "present", "save-fs", "save-slot", "loaded", "no-save", "intro-wait"]);
  const trim = (text, n = 250) => String(text).slice(0, n);
  const time = () => Math.round(performance.now());
  const event = (name, value) => {
    if (name === "label" && value?.file?.startsWith("renpy/")) return;
    counts[name] = (counts[name] ?? 0) + 1;
    if (phaseNames.has(name)) phases[name] ??= time();
    if (name === "label") current = trim(value.label, 95);
    if (name === "prefetch") prefetch += value.count;
    if (name === "voice-fetch") { voiceBytes += value.bytes; voiceMax = Math.max(voiceMax, value.ms); }
    if (errorTypes.has(name)) {
      const key = name + " " + trim(value?.path ?? value?.message ?? value?.error ?? JSON.stringify(value), 180);
      const previous = errors.get(key);
      if (previous) previous.count++;
      else if (errors.size < 24) errors.set(key, { at: time(), name, value, count: 1 });
    } else if (phaseNames.has(name) || ["label", "prefetch", "scene-wait", "scene-assets-ready", "scene-bundle", "scene-bundle-fallback", "frame-wait", "image-wait", "asset-retry", "locale-fetch", "language"].includes(name)) {
      if (history.length >= 90) history.shift();
      history.push({ at: time(), name, value });
    }
    if (!panel.hidden) render();
  };
  const memory = (wasm, gpu) => {
    wasmPeak = Math.max(wasmPeak, wasm); gpuPeak = Math.max(gpuPeak, gpu);
    usedJS = Math.max(usedJS, performance.memory?.usedJSHeapSize ?? 0);
    const old = scenePeaks[current] ?? [0, 0];
    if ((wasm > old[0] || gpu > old[1]) && (current in scenePeaks || Object.keys(scenePeaks).length < 90)) {
      scenePeaks[current] = [Math.max(old[0], wasm), Math.max(old[1], gpu)];
    }
  };
  const snapshot = () => ({
    session, build: window.playConfig.version, hfBase: window.playConfig.hfBase, flavor,
    browser: trim(navigator.userAgent, 180),
    secure: isSecureContext, viewport: [innerWidth, innerHeight, devicePixelRatio],
    phases, counts,
    startup: window.stpStartup, engine: window.stpEngineDiag?.(),
    memory: { wasmPeak, gpuTrackedPeak: gpuPeak, jsUsedPeak: usedJS, scenePeaks },
    prefetch, voiceBytes, maxVoiceWaitMs: voiceMax,
    events: [...history, ...errors.values()].sort((a, b) => a.at - b.at),
  });
  const mib = b => Math.round(b / 1048576);
  function render() {
    stats.textContent = [
      `${window.playConfig.version} · ${flavor.toUpperCase()}`,
      `Scene  ${current}`,
      `First menu frame  ${phases["menu-paint"] ?? "–"} ms`,
      `Ren’Py ready  ${phases.ready ?? "–"} ms`,
      "Boot  " + (window.stpEngineDiag?.()?.mode || "loading") + " · retries " + (window.stpStartup?.retries.length ?? 0),
      `WASM ${mib(wasmPeak)} MiB · GPU ${mib(gpuPeak)} MiB · JS ${mib(usedJS)} MiB`,
      `Prefetch ${prefetch} · slowest voice ${voiceMax} ms · errors ${errors.size}`,
      notice,
    ].filter(Boolean).join("\n");
  }
  async function exportLog() {
    panel.hidden = false;
    const text = JSON.stringify(snapshot(), null, 2);
    log.value = text; log.hidden = false;
    let copied = false;
    try { await navigator.clipboard.writeText(text); copied = true; }
    catch { log.select(); try { copied = document.execCommand("copy"); } catch {} }
    notice = copied ? "Copied JSON" : "Select JSON below";
    render();
    return text;
  }
  function toggle() { panel.hidden = !panel.hidden; render(); }
  document.querySelector("#diagnostics-toggle").onclick = toggle;
  document.querySelector("#close-log").onclick = toggle;
  document.querySelector("#copy-log").onclick = exportLog;
  return { event, memory, snapshot, render, key(code) { if (code === "BracketRight") void exportLog(); else toggle(); } };
}
