// The Sekimeiya: Spun Glass — Ren'Py 7.4 -> 8.6.2 web port (Branchstate). All runtime logic lives in the shared library.
import { boot } from "../lib/bs-renpy-boot.js?v=5";

boot({
  game: "spunglass",
  build: "spunglass-r1",
  v: "r1",
  stage: [16, 9],
  size: [1280, 720],
  dprCap: 1.5,               // text/UI up to 1920x1080; the art itself is 1280x720
  engineV: "r3",             // shared engine: HF _engine/r3/ + edge engine/, one cross-game cache
  sharedEngine: true,
  edgeFiles: ["start.zip.gz", "index.json.gz", "renpy.js.gz", "renpy-pre.js.gz"],
  bulkAfterReady: ["media/sfx.bin"],
  videoFallback: { ".webm": ".mp4" },   // original VP9 where playable, H.264 otherwise (Safari/iOS)
  intro: { mp4: "movies/splashscreen.mp4", webm: "movies/splashscreen.webm" },   // authored splash plays over the boot
  loadingText: "Загрузка…",
});
