import { boot } from "../lib/bs-renpy-boot.js?v=llq1";

boot({
  game: "longlivethequeen",
  build: "llq-r1",
  v: "r1",
  stage: [128, 75],
  size: [1024, 600],
  dprCap: 2,
  engineV: "r3",
  sharedEngine: true,
  edgeFiles: ["start.zip.gz", "index.json.gz", "renpy.js.gz", "renpy-pre.js.gz"],
  bulkAfterReady: ["media/core.bin", "media/sfx.bin"],
  loadingText: "Загрузка…",
});
