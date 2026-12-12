import { boot } from "../lib/bs-renpy-boot.js?v=llq2";

boot({
  game: "longlivethequeen",
  build: "llq-r2",
  v: "r2",
  stage: [128, 75],
  size: [1024, 600],
  dprCap: 2,
  engineV: "r3",
  sharedEngine: true,
  // Boot files from the site's own CDN first (no HF 302 hop, ~1.3 s on LTE), HF as the fallback origin.
  preferEdge: true,
  // Engine split along profiled journeys + Brotli boot files (streaming WASM decoder in lib/hf-transport.js).
  wasmSplit: { primary: "engine/primary.wasm.br", secondary: "engine/secondary.wasm.br" },
  dataFile: "engine/renpy.data.br",
  starter: "start.zip.br",
  starterPart2: "start-game.zip.br",
  edgeFiles: ["start.zip.br", "start-game.zip.br", "index.json.gz", "renpy.js.gz", "renpy-pre.js.gz", "engine/primary.wasm.br", "engine/secondary.wasm.br", "engine/renpy.data.br"],
  bulkAfterReady: ["media/core.bin", "media/sfx.bin"],
  loadingText: "Загрузка…",
});
