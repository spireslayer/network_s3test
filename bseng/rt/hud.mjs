// Shared Dual-Format Diagnostics HUD for all bs_engine games.
// Default view: human-readable scannable summary (old-style readable metrics).
// Toggle button switches between Summary and Raw JSON, with one-click Copy for both.

export class DiagnosticsHUD {
  constructor({ rootEl, build, game, getSnapshot, onMainMenu, onFreshStart }) {
    this.root = rootEl
    this.build = build
    this.game = game
    this.getSnapshot = getSnapshot
    this.onMainMenu = onMainMenu || (() => {})
    this.onFreshStart = onFreshStart || (() => {})
    this.mode = "summary" // "summary" | "json"
    this.open = false
    this._timer = null
    this._fpsFrames = 0
    this._fpsLast = performance.now()
    this.fps = 0
    this._raf = null

    this._mount()
    this._startFps()
  }

  _startFps() {
    const tick = (now) => {
      this._fpsFrames++
      if (now - this._fpsLast >= 500) {
        this.fps = Math.round((this._fpsFrames * 1000) / (now - this._fpsLast))
        this._fpsFrames = 0
        this._fpsLast = now
      }
      this._raf = requestAnimationFrame(tick)
    }
    this._raf = requestAnimationFrame(tick)
  }

  _mount() {
    this.root.innerHTML = `
      <div class="bshud-head">
        <span class="bshud-title">bs_engine · ${this.game}</span>
        <div class="bshud-tabs">
          <button data-tab="summary" class="active">Summary</button>
          <button data-tab="json">JSON</button>
        </div>
      </div>
      <div class="bshud-body">
        <div class="bshud-summary" id="bshud-summary"></div>
        <pre class="bshud-json" id="bshud-json" style="display:none"></pre>
      </div>
      <div class="bshud-foot">
        <button data-act="copy">Copy</button>
        <button data-act="menu">Main Menu</button>
        <button data-act="fresh">Fresh Start</button>
        <button data-act="close">Close</button>
      </div>
    `
    this.summaryEl = this.root.querySelector("#bshud-summary")
    this.jsonEl = this.root.querySelector("#bshud-json")
    this.tabBtns = [...this.root.querySelectorAll("[data-tab]")]

    for (const b of this.tabBtns) {
      b.addEventListener("click", () => {
        this.mode = b.dataset.tab
        for (const tb of this.tabBtns) tb.classList.toggle("active", tb.dataset.tab === this.mode)
        this.summaryEl.style.display = this.mode === "summary" ? "block" : "none"
        this.jsonEl.style.display = this.mode === "json" ? "block" : "none"
        this.refresh()
      })
    }

    this.root.querySelector('[data-act="copy"]').addEventListener("click", async (e) => {
      const btn = e.currentTarget
      const snap = this._collect()
      const txt = this.mode === "json" ? JSON.stringify(snap, null, 2) : this._formatPlainText(snap)
      try {
        await navigator.clipboard.writeText(txt)
        btn.textContent = "Copied!"
        setTimeout(() => { btn.textContent = "Copy" }, 1100)
      } catch {}
    })
    this.root.querySelector('[data-act="menu"]').addEventListener("click", () => {
      this.hide()
      this.onMainMenu()
    })
    this.root.querySelector('[data-act="fresh"]').addEventListener("click", () => {
      this.hide()
      this.onFreshStart()
    })
    this.root.querySelector('[data-act="close"]').addEventListener("click", () => this.hide())
  }

  _collect() {
    const snap = this.getSnapshot() || {}
    return { ...snap, fps: this.fps }
  }

  _formatPlainText(s) {
    const m = s.marks || {}
    const st = s.engine || {}
    const gl = s.stage || {}
    const ct = s.coreTrace || {}
    const lt = s.layout || {}
    const net = s.net || {}
    const lines = [
      `[${s.build || this.build}] ${s.game || this.game} (${s.screenSize?.join("x") || "?"})`,
      `Boot: total=${m.ready ?? "?"}ms | boot=${m.boot ?? "?"}ms | ui=${m.ui ?? "?"}ms | firstFrame=${m.firstFrame ?? "?"}ms | FPS=${s.fps}`,
      `State: label=${s.label || "-"} | chunk=${s.chunk || "-"} | lang=${s.lang || "en"} | mode=${s.screen || "game"}`,
      `Memory: WASM=0 MB | VRAM=${s.vramMB ?? 0} MB (${gl.imagesLoaded ?? 0} tex) | JSHeap=${s.jsHeapMB ?? "n/a"} MB`,
      `Core: graphReads=${ct.graphReads ?? 0} | pyIR=${ct.pyIrBlocks ?? 0} | pyRtOps=${ct.pyRtOps ?? 0} | ckpts=${ct.checkpointsDepth ?? 0} | heap=${ct.heapObjects ?? 0}`,
      `Layout/GPU: screens=${lt.screensLaidOut ?? 0} | boxes=${lt.boxesComputed ?? 0} | barriers=${gl.rasterBarriers ?? 0} | shaders=${gl.shadersCompiled ?? 0} | maxWait=${gl.maxWaitMs ?? 0}ms`,
      `Net: reqs=${net.reqs ?? 0} | bytes=${((net.bytes || 0) / 1048576).toFixed(2)} MB | chunks=${st.chunksLoaded ?? 0} | voice=${s.audio?.voicesPlayed ?? 0} | errs=${(s.errors || []).length}`,
    ]
    if (s.errors?.length) lines.push(`Errors: ${s.errors.slice(-3).join(" | ")}`)
    return lines.join("\n")
  }

  _renderSummary(s) {
    const m = s.marks || {}
    const st = s.engine || {}
    const gl = s.stage || {}
    const ct = s.coreTrace || {}
    const lt = s.layout || {}
    const net = s.net || {}
    const mb = (b) => `${((b || 0) / 1048576).toFixed(2)} MB`
    const row = (k, v, cls = "") => `<div class="bshud-row"><span class="k">${k}</span><span class="v ${cls}">${v}</span></div>`
    const errs = s.errors || []
    this.summaryEl.innerHTML = [
      `<div class="bshud-sec">Runtime</div>`,
      row("Build", `${s.build || this.build} · ${s.screenSize?.join("×") || "?"}`),
      row("Boot", `ready ${m.ready ?? "—"} ms · boot ${m.boot ?? "—"} ms · ui ${m.ui ?? "—"} ms`, "ok"),
      row("FPS / State", `${s.fps} fps · ${s.label || "menu"} · chunk ${s.chunk || "—"} · ${String(s.lang || "en").toUpperCase()}`),
      `<div class="bshud-sec">Memory (Zero-WASM)</div>`,
      row("WASM / Python", "0.0 MB (native JS + WebGL2)", "ok"),
      row("GPU VRAM", `${s.vramMB ?? 0} MB (${gl.imagesLoaded ?? 0} loaded, ${gl.imagesFailed ?? 0} fail)`),
      row("JS Heap", s.jsHeapMB != null ? `${s.jsHeapMB} MB` : "n/a (Safari/FF)"),
      `<div class="bshud-sec">Staged Core &amp; Render IR</div>`,
      row("Core Graph", `${ct.graphReads ?? 0} reads · ${ct.heapObjects ?? 0} objs · ${ct.checkpointsDepth ?? 0} undo`),
      row("Python IR", `${ct.pyIrBlocks ?? 0} blocks · ${ct.pyRtOps ?? 0} ops · ${st.steps ?? 0} steps`),
      row("Layout / GPU", `${lt.screensLaidOut ?? 0} screens · ${lt.boxesComputed ?? 0} boxes · ${gl.rasterBarriers ?? 0} barriers · ${gl.shadersCompiled ?? 0} shaders`),
      row("Atomic Waits", `${gl.atomicWaits ?? 0} waits · max ${gl.maxWaitMs ?? 0} ms`),
      `<div class="bshud-sec">Network &amp; Media</div>`,
      row("Transfer", `${mb(net.bytes)} across ${net.reqs ?? 0} reqs · ${st.chunksLoaded ?? 0} chunks`),
      row("Audio", `voice ${s.audio?.voicesPlayed ?? 0} · decoded ${s.audio?.decoded ?? 0}`),
      row("Errors", errs.length ? errs.slice(-2).join("; ") : "0", errs.length ? "err" : "ok"),
    ].join("")
  }

  refresh() {
    if (!this.open) return
    const snap = this._collect()
    if (this.mode === "json") {
      this.jsonEl.textContent = JSON.stringify(snap, null, 2)
    } else {
      this._renderSummary(snap)
    }
  }

  show() {
    this.open = true
    this.root.classList.add("open")
    this.refresh()
    clearInterval(this._timer)
    this._timer = setInterval(() => this.refresh(), 450)
  }

  hide() {
    this.open = false
    this.root.classList.remove("open")
    clearInterval(this._timer)
    this._timer = null
  }

  toggle() {
    if (this.open) this.hide()
    else this.show()
  }

  destroy() {
    clearInterval(this._timer)
    if (this._raf) cancelAnimationFrame(this._raf)
  }
}

export const HUD_CSS = `
  #hud {
    position: fixed; right: 12px; top: 12px; z-index: 60;
    width: min(430px, calc(100vw - 24px));
    background: rgba(10, 9, 12, 0.94);
    border: 1px solid rgba(255, 255, 255, 0.18);
    border-radius: 10px; padding: 11px 12px;
    font: 12px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace;
    color: #e6dfd4; display: none; backdrop-filter: blur(10px);
    box-shadow: 0 12px 34px rgba(0,0,0,0.65);
  }
  #hud.open { display: block; }
  .bshud-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px; padding-bottom: 6px; border-bottom: 1px solid rgba(255,255,255,0.12); }
  .bshud-title { font-weight: 700; color: #f0c29e; font-size: 12px; letter-spacing: 0.03em; }
  .bshud-tabs { display: flex; gap: 4px; }
  .bshud-tabs button { background: rgba(255,255,255,0.06); border: 1px solid rgba(255,255,255,0.15); color: #bbb; padding: 3px 8px; border-radius: 5px; cursor: pointer; font: 600 11px/1 ui-sans-serif, system-ui, sans-serif; }
  .bshud-tabs button.active { background: rgba(168, 66, 50, 0.55); border-color: rgba(255,255,255,0.35); color: #fff; }
  .bshud-body { max-height: 58vh; overflow: auto; margin-bottom: 9px; }
  .bshud-sec { font: 700 10px/1 ui-sans-serif, system-ui, sans-serif; text-transform: uppercase; letter-spacing: 0.08em; color: #9c8f83; margin: 7px 0 3px; }
  .bshud-sec:first-child { margin-top: 0; }
  .bshud-row { display: flex; justify-content: space-between; gap: 10px; padding: 2px 0; border-bottom: 1px dashed rgba(255,255,255,0.06); font-size: 11.5px; }
  .bshud-row .k { color: #9c958c; flex: 0 0 auto; }
  .bshud-row .v { color: #f2ece1; text-align: right; word-break: break-word; }
  .bshud-row .v.ok { color: #8ce09b; }
  .bshud-row .v.err { color: #ff7f7f; }
  .bshud-json { margin: 0; white-space: pre-wrap; word-break: break-word; font-size: 11px; color: #d8d1c7; }
  .bshud-foot { display: flex; flex-wrap: wrap; gap: 6px; }
  .bshud-foot button { background: rgba(255,255,255,0.08); border: 1px solid rgba(255,255,255,0.2); color: #f2ece1; padding: 5px 9px; border-radius: 5px; cursor: pointer; font: 600 11px/1 ui-sans-serif, system-ui, sans-serif; }
  .bshud-foot button:hover { background: rgba(168, 66, 50, 0.48); }
`
