// Roadwarden — Ren'Py 7.5 -> 8.6.2 web port (Branchstate). All runtime logic lives in the shared library.
import { boot } from "../lib/bs-renpy-boot.js?v=3";

boot({
  game: "roadwarden",
  build: "roadwarden-r3",
  v: "r3",
  langs: { en: "", ru: "-ru" },   // RU: full translation (community mod), same saves
  stage: [16, 9],
  size: [1920, 1080],
  dprCap: 1,                 // never render above the game's own 1920x1080
  engineV: "r3",             // shared engine: HF _engine/r3/ + edge engine/, one cross-game cache
  sharedEngine: true,
  edgeFiles: ["start.zip.gz", "index.json.gz", "start-ru.zip.gz", "index-ru.json.gz", "media/scripts-ru.bin", "media/morph-ru.bin", "renpy.js.gz", "renpy-pre.js.gz", "media/art.bin", "media/scripts.bin", "media/extra.bin"],
  bulkAfterReady: ["media/art.bin"],
  loadingText: "Загрузка…",
});
