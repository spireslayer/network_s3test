import { boot } from "../lib/bs-renpy-boot.js?v=sg4";

// Keep the original menu controls and hover/keyboard handling in Ren'Py.
// The browser composites the silent 720p loop below the transparent menu.
function installMenu(url, mark) {
  const canvas = document.getElementById("canvas");
  const getContext = canvas.getContext;
  canvas.getContext = function(type, attrs) {
    if (!type.includes("webgl")) return getContext.call(this, type, attrs);
    const gl = getContext.call(this, type, { ...attrs, alpha: true, premultipliedAlpha: true });
    if (gl) {
      window.bsMenuAvailable = gl.getContextAttributes()?.alpha;
      delete canvas.getContext;
    }
    return gl;
  };

  window.bsInitialMenu = true;
  let current, shown = false, poster, pending;
  function showStill(v) {
    if (v !== current || !shown || poster || !v.paused) return;
    const path = "gui/main_menu_c1b.png";
    window.tinyEnsure(path, "image", true);
    function check() {
      if (v !== current || !shown || !v.paused || poster) return;
      const state = window.tinyAssetStatus(path);
      if (state === "loading") pending = setTimeout(check, 120);
      if (state === "ready") {
        poster = URL.createObjectURL(new Blob([window.FS.readFile("/game/" + path)], {type:"image/webp"}));
        v.poster = poster;
      }
    }
    check();
  }
  function release() {
    if (!current) return;
    const video = current;
    current = null;
    shown = false;
    clearTimeout(pending);
    if (poster) URL.revokeObjectURL(poster);
    poster = null;
    video.pause();
    video.removeAttribute("src");
    video.load();
    video.remove();
    canvas.style.background = "";
  }

  window.bsPrepareMenu = () => {
    if (current) return;
    mark("menu_preload");
    const v = current = document.createElement("video");
    v.muted = v.defaultMuted = v.playsInline = v.loop = true;
    v.disablePictureInPicture = true;
    v.style.cssText = "position:absolute;inset:0;width:100%;height:100%;pointer-events:none";
    v.preload = "auto";
    v.addEventListener("playing", () => mark("menu_playing"), {once:true});

    v.addEventListener("error", () => {
      if (current !== v) return;
      if (v.src.endsWith(".mp4")) return showStill(v);
      v.src = url("movies/ts.mp4");
      resume();
    });
    v.src = url("movies/ts.webm");
  };
  const resume = () => {
    const v = current;
    if (shown && v?.paused && !document.hidden) v.play().catch(() => showStill(v));
  };
  window.bsMenuVideo = show => {
    if (!show) return release();
    if (shown) return;
    window.bsPrepareMenu();
    shown = true;
    canvas.before(current);
    canvas.style.background = "transparent";
    resume();
  };
  document.addEventListener("pointerdown", resume, {passive:true});
  document.addEventListener("visibilitychange", () => document.hidden ? current?.pause() : resume());
}

const paged = new URLSearchParams(location.search).get("preview") === "r4";
const revision = paged ? "r4" : "r3";
boot({
  game: "spunglass",
  build: "spunglass-" + revision,
  // New scripts have distinct paths. Reuse unchanged R3 media and shell.
  v: "r3",
  cacheBuild: "spunglass-r3",
  stage: [16, 9],
  size: [1280, 720],
  dprCap: 1.5,
  engineV: "r3",
  sharedEngine: true,
  preferEdge: true,
  imageStagingMiB: {mobile: 6, desktop: 14},
  directFS: true,
  preJs: "r3/renpy-pre.js.gz",
  starter: revision + "/start.zip.gz",
  catalog: paged ? "r4/index.json.gz" : "index.json.gz",
  edgeFiles: [revision + "/start.zip.gz", paged ? "r4/index.json.gz" : "index.json.gz", "renpy.js.gz", "r3/renpy-pre.js.gz"],
  bulkAfterReady: ["media/sfx.bin"],
  videoFallback: { ".webm": ".mp4" },
  intro: { skippable: true, mp4: "movies/splashscreen.mp4", webm: "movies/splashscreen.webm" },
  installMenu,
  onLabel(name) {
    if (paged && name === "start") window.tinyEnsure("r4/_sg_page_000.bin", "script", false);
    if (name === "start" || name === "_after_load") window.bsMenuVideo(false);
  },
  loadingText: "Загрузка…",
});
