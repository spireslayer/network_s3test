// WebGL2 GPU compositor for bs_engine (v4: atomic double-buffered scene commit with ZERO
// partial-layer pop-in, priority-queued texture loader, real compiled Ren'Py GLSL shaders,
// 9-tap blur, full Fade(out,hold,in,color)/flash/Dissolve/ImageDissolve/hpunch/vpunch transitions,
// exact Ren'Py default placement + Position/Transform/ATL math, MouseParallax, bounded VRAM LRU).

const VS = `#version 300 es
precision highp float;
in vec2 a_pos;
out vec2 v_tex_coord;
uniform vec4 u_rect;
uniform vec2 u_res;
uniform float u_rot;
uniform vec2 u_flip;
void main() {
  vec2 centered = (a_pos - 0.5) * u_rect.zw;
  float c = cos(u_rot), s = sin(u_rot);
  vec2 r = vec2(centered.x * c - centered.y * s, centered.x * s + centered.y * c);
  vec2 px = u_rect.xy + u_rect.zw * 0.5 + r;
  vec2 ndc = (px / u_res) * 2.0 - 1.0;
  ndc.y = -ndc.y;
  gl_Position = vec4(ndc, 0.0, 1.0);
  vec2 uv = a_pos;
  if (u_flip.x < 0.0) uv.x = 1.0 - uv.x;
  if (u_flip.y < 0.0) uv.y = 1.0 - uv.y;
  v_tex_coord = uv;
}`

const FS_BASE = `#version 300 es
precision highp float;
in vec2 v_tex_coord;
out vec4 outColor;
uniform sampler2D tex0;
uniform int u_solid;
uniform vec4 u_color;
uniform float u_alpha;
uniform float u_blur;
uniform vec2 u_texel;
uniform int u_sidemask;
void main() {
  if (u_solid == 1) {
    outColor = vec4(u_color.rgb * (u_color.a * u_alpha), u_color.a * u_alpha);
    return;
  }
  if (u_sidemask == 1) {
    vec2 uvRgb = vec2(v_tex_coord.x * 0.5, v_tex_coord.y);
    vec2 uvMask = vec2(0.5 + v_tex_coord.x * 0.5, v_tex_coord.y);
    vec4 c = texture(tex0, uvRgb);
    float m = texture(tex0, uvMask).r;
    outColor = vec4(c.rgb * m, m) * u_alpha;
    return;
  }
  if (u_blur > 0.25) {
    vec2 stepUv = u_texel * min(u_blur, 24.0) * 0.65;
    vec4 acc = texture(tex0, v_tex_coord) * 0.227027;
    acc += texture(tex0, clamp(v_tex_coord + vec2(stepUv.x, 0.0), 0.001, 0.999)) * 0.1945946;
    acc += texture(tex0, clamp(v_tex_coord - vec2(stepUv.x, 0.0), 0.001, 0.999)) * 0.1945946;
    acc += texture(tex0, clamp(v_tex_coord + vec2(0.0, stepUv.y), 0.001, 0.999)) * 0.1945946;
    acc += texture(tex0, clamp(v_tex_coord - vec2(0.0, stepUv.y), 0.001, 0.999)) * 0.1945946;
    acc += texture(tex0, clamp(v_tex_coord + stepUv * 1.4, 0.001, 0.999)) * 0.0472973;
    acc += texture(tex0, clamp(v_tex_coord - stepUv * 1.4, 0.001, 0.999)) * 0.0472973;
    acc += texture(tex0, clamp(v_tex_coord + vec2(stepUv.x, -stepUv.y) * 1.4, 0.001, 0.999)) * 0.0472973;
    acc += texture(tex0, clamp(v_tex_coord + vec2(-stepUv.x, stepUv.y) * 1.4, 0.001, 0.999)) * 0.0472973;
    outColor = acc * u_alpha;
    return;
  }
  outColor = texture(tex0, v_tex_coord) * u_alpha;
}`

const FS_IMAGEDISSOLVE = `#version 300 es
precision highp float;
in vec2 v_tex_coord;
out vec4 outColor;
uniform sampler2D texPrev;
uniform sampler2D texCur;
uniform sampler2D texMask;
uniform float u_prog;
uniform float u_reverse;
void main() {
  vec4 a = texture(texPrev, v_tex_coord);
  vec4 b = texture(texCur, v_tex_coord);
  float m = texture(texMask, vec2(v_tex_coord.x, 1.0 - v_tex_coord.y)).r;
  if (u_reverse > 0.5) m = 1.0 - m;
  float k = clamp((u_prog * 1.25 - m) / 0.25, 0.0, 1.0);
  outColor = mix(a, b, k);
}`

function compileShader(gl, type, src) {
  const s = gl.createShader(type)
  gl.shaderSource(s, src)
  gl.compileShader(s)
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(s)
    gl.deleteShader(s)
    throw new Error(log || "Shader compile failed")
  }
  return s
}

function linkProgram(gl, vsSrc, fsSrc) {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc)
  let fs
  try {
    fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc)
  } catch (e) {
    gl.deleteShader(vs)
    throw e
  }
  const prog = gl.createProgram()
  gl.attachShader(prog, vs)
  gl.attachShader(prog, fs)
  gl.linkProgram(prog)
  gl.deleteShader(vs)
  gl.deleteShader(fs)
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(prog)
    gl.deleteProgram(prog)
    throw new Error(log || "Program link failed")
  }
  return prog
}

function buildCustomFragSource(spec) {
  const decls = []
  const seen = new Set(["u_alpha"])
  for (const [gltype, name] of spec.variables?.uniforms || []) {
    if (seen.has(name)) continue
    seen.add(name)
    decls.push(`uniform ${gltype} ${name};`)
  }
  if (!seen.has("tex0")) decls.push("uniform sampler2D tex0;")
  decls.push("uniform float u_alpha;")

  const hooks = Object.entries(spec.fragment || {})
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([, body]) => body)
    .filter(Boolean)
    .join("\n")

  return `#version 300 es
precision highp float;
in vec2 v_tex_coord;
out vec4 outColor;
${decls.join("\n")}
float _bs_sstep(float a, float b, float x) { return abs(b - a) < 1e-5 ? step(a, x) : smoothstep(a, b, x); }
vec2 _bs_sstep(float a, float b, vec2 x) { return abs(b - a) < 1e-5 ? step(a, x) : smoothstep(a, b, x); }
vec3 _bs_sstep(float a, float b, vec3 x) { return abs(b - a) < 1e-5 ? step(a, x) : smoothstep(a, b, x); }
vec4 _bs_sstep(float a, float b, vec4 x) { return abs(b - a) < 1e-5 ? step(a, x) : smoothstep(a, b, x); }
vec2 _bs_sstep(vec2 a, vec2 b, vec2 x) { return mix(smoothstep(a, b, x), step(a, x), step(abs(b - a), vec2(1e-5))); }
#define smoothstep _bs_sstep
${spec.fragment_functions || ""}
void main() {
  outColor = texture(tex0, v_tex_coord);
  ${hooks}
  outColor *= u_alpha;
}`
}

function parseHexColor(c) {
  if (!c || typeof c !== "string") return [0, 0, 0, 1]
  const h = c.replace("#", "")
  if (h.length === 3) {
    return [parseInt(h[0] + h[0], 16) / 255, parseInt(h[1] + h[1], 16) / 255, parseInt(h[2] + h[2], 16) / 255, 1]
  }
  if (h.length >= 6) {
    const a = h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1
    return [parseInt(h.slice(0, 2), 16) / 255, parseInt(h.slice(2, 4), 16) / 255, parseInt(h.slice(4, 6), 16) / 255, a]
  }
  return [0, 0, 0, 1]
}

function posPx(val, total) {
  if (val === 0) return 0
  return Math.abs(val) <= 1.0 ? val * total : val
}

function anchorPx(val, size) {
  if (val === 0) return 0
  return Math.abs(val) <= 1.0 ? val * size : val
}

export class GLStage {
  constructor(canvas, { fetchAsset, maxVramMB, packScale, width = null, height = null } = {}) {
    this.canvas = canvas
    this.fetchAsset = fetchAsset
    this.packScale = packScale || (() => 1)
    this.W = Number(width) || canvas.width || 1920
    this.H = Number(height) || canvas.height || 1080
    canvas.width = this.W
    canvas.height = this.H
    const touch = typeof navigator !== "undefined" && navigator.maxTouchPoints > 0
    this.vramBudget = (maxVramMB || (touch ? 64 : 144)) << 20

    const gl = canvas.getContext("webgl2", {
      alpha: false,
      antialias: false,
      preserveDrawingBuffer: true,
      powerPreference: "high-performance",
    })
    if (!gl) throw new Error("WebGL2 unavailable")
    this.gl = gl

    this.baseProg = linkProgram(gl, VS, FS_BASE)
    this.baseU = {
      rect: gl.getUniformLocation(this.baseProg, "u_rect"),
      res: gl.getUniformLocation(this.baseProg, "u_res"),
      rot: gl.getUniformLocation(this.baseProg, "u_rot"),
      flip: gl.getUniformLocation(this.baseProg, "u_flip"),
      tex: gl.getUniformLocation(this.baseProg, "tex0"),
      solid: gl.getUniformLocation(this.baseProg, "u_solid"),
      color: gl.getUniformLocation(this.baseProg, "u_color"),
      alpha: gl.getUniformLocation(this.baseProg, "u_alpha"),
      blur: gl.getUniformLocation(this.baseProg, "u_blur"),
      texel: gl.getUniformLocation(this.baseProg, "u_texel"),
      sidemask: gl.getUniformLocation(this.baseProg, "u_sidemask"),
    }

    this.idProg = linkProgram(gl, VS, FS_IMAGEDISSOLVE)
    this.idU = {
      rect: gl.getUniformLocation(this.idProg, "u_rect"),
      res: gl.getUniformLocation(this.idProg, "u_res"),
      rot: gl.getUniformLocation(this.idProg, "u_rot"),
      flip: gl.getUniformLocation(this.idProg, "u_flip"),
      texPrev: gl.getUniformLocation(this.idProg, "texPrev"),
      texCur: gl.getUniformLocation(this.idProg, "texCur"),
      texMask: gl.getUniformLocation(this.idProg, "texMask"),
      prog: gl.getUniformLocation(this.idProg, "u_prog"),
      reverse: gl.getUniformLocation(this.idProg, "u_reverse"),
    }

    this.customShaders = new Map()

    const vao = gl.createVertexArray()
    gl.bindVertexArray(vao)
    const vbo = gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo)
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW)
    const loc = gl.getAttribLocation(this.baseProg, "a_pos")
    gl.enableVertexAttribArray(loc)
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0)
    this.vao = vao

    this.curFbo = this._makeFbo(this.W, this.H)
    this.prevFbo = this._makeFbo(this.W, this.H)

    this.texCache = new Map()
    this.movies = new Map()
    this.overlayRasterPasses = [] // Hybrid Render IR Rasterization Barrier passes (canvas -> WebGL2 shader)
    this.canvasTexCache = new Map() // key -> { tex, w, h, canvas }
    this.vramBytes = this.W * this.H * 4 * 2
    this.stats = {
      imagesLoaded: 0,
      imagesFailed: 0,
      moviesLoaded: 0,
      evictions: 0,
      draws: 0,
      shadersCompiled: 0,
      atomicWaits: 0,
      maxWaitMs: 0,
      rasterBarriers: 0,
    }

    // Priority-bounded texture loading queue (priority 0 = active scene, priority 1 = prefetch)
    this._loadQueue = []
    this._inFlight = 0
    this._maxConcurrent = 6

    // Atomic scene commit state
    this.hasCommittedFrame = false
    this._lastCommittedKey = ""
    this._waitingKey = ""
    this._waitStartMs = 0
    this.pendingTransition = null
    this.transition = null
    this.onSceneCommit = null

    this.mouseX = 0
    this.mouseY = 0
  }

  registerShaders(shadersDict) {
    if (!shadersDict || typeof shadersDict !== "object") return
    const gl = this.gl
    for (const [name, spec] of Object.entries(shadersDict)) {
      if (this.customShaders.has(name) || !spec?.fragment) continue
      try {
        const fsSrc = buildCustomFragSource(spec)
        const prog = linkProgram(gl, VS, fsSrc)
        const u = {
          rect: gl.getUniformLocation(prog, "u_rect"),
          res: gl.getUniformLocation(prog, "u_res"),
          rot: gl.getUniformLocation(prog, "u_rot"),
          flip: gl.getUniformLocation(prog, "u_flip"),
          tex: gl.getUniformLocation(prog, "tex0"),
          alpha: gl.getUniformLocation(prog, "u_alpha"),
          time: gl.getUniformLocation(prog, "u_time"),
          viewport: gl.getUniformLocation(prog, "u_viewport"),
        }
        const customUniforms = new Map()
        for (const [gltype, uname] of spec.variables?.uniforms || []) {
          if (uname === "tex0" || uname === "u_time" || uname === "u_viewport") continue
          const loc = gl.getUniformLocation(prog, uname)
          if (loc !== null) customUniforms.set(uname, [gltype, loc])
        }
        this.customShaders.set(name, { prog, u, customUniforms })
        this.stats.shadersCompiled++
      } catch (e) {
        console.warn("[bs_engine] custom shader compile fallback:", name, e.message)
      }
    }
  }

  _makeFbo(w, h) {
    const gl = this.gl
    const tex = gl.createTexture()
    gl.bindTexture(gl.TEXTURE_2D, tex)
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, w, h)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    const fbo = gl.createFramebuffer()
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    return { fbo, tex, w, h }
  }

  _coordKey(coord) {
    return Array.isArray(coord) ? `${coord[0]}:${coord[1]}:${coord[2]}` : String(coord)
  }

  preload(coord, priority = 1) {
    if (!coord) return
    this._ensureTex(coord, priority)
  }

  preloadMovie(coord, loop = true) {
    if (!coord) return
    this._ensureMovie(coord, loop, null, true)
  }

  finishTransition() {
    this.transition = null
    this.pendingTransition = null
  }

  isReady(coord) {
    if (!coord) return true
    const rec = this.texCache.get(this._coordKey(coord))
    return !!(rec && (rec.tex || rec.failed))
  }

  _pumpQueue() {
    while (this._inFlight < this._maxConcurrent && this._loadQueue.length > 0) {
      // Pick highest priority (lowest numeric priority value)
      let bestIdx = 0
      for (let i = 1; i < this._loadQueue.length; i++) {
        if (this._loadQueue[i].priority < this._loadQueue[bestIdx].priority) bestIdx = i
      }
      const job = this._loadQueue.splice(bestIdx, 1)[0]
      if (this.texCache.get(job.key) !== job.rec) continue
      this._inFlight++
      Promise.resolve(this.fetchAsset(job.coord))
        .then((blob) => createImageBitmap(blob, { premultiplyAlpha: "premultiply", colorSpaceConversion: "none" }))
        .then((bmp) => {
          if (this.texCache.get(job.key) !== job.rec) {
            bmp.close?.()
            return
          }
          const gl = this.gl
          const tex = gl.createTexture()
          gl.bindTexture(gl.TEXTURE_2D, tex)
          gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false)
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bmp)
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
          job.rec.tex = tex
          job.rec.w = bmp.width
          job.rec.h = bmp.height
          job.rec.bytes = bmp.width * bmp.height * 4
          job.rec.loading = false
          this.vramBytes += job.rec.bytes
          this.stats.imagesLoaded++
          bmp.close?.()
          this.gc(false)
        })
        .catch(() => {
          job.rec.loading = false
          job.rec.failed = true
          this.stats.imagesFailed++
        })
        .finally(() => {
          this._inFlight--
          this._pumpQueue()
        })
    }
  }

  _ensureTex(coord, priority = 0) {
    const key = this._coordKey(coord)
    let rec = this.texCache.get(key)
    if (rec) {
      rec.used = performance.now()
      // Promote queued speculative prefetch to Priority 0 if now actively needed!
      if (rec.loading && priority === 0) {
        const qItem = this._loadQueue.find((j) => j.key === key)
        if (qItem) qItem.priority = 0
      }
      return rec
    }
    const scale = this.packScale(coord) || 1
    rec = { tex: null, w: 0, h: 0, scale, bytes: 0, used: performance.now(), loading: true, failed: false }
    this.texCache.set(key, rec)
    // Trim stale speculative prefetches if queue grows too long
    if (priority > 0 && this._loadQueue.length > 24) {
      const dropIdx = this._loadQueue.findIndex((j) => j.priority > 0)
      if (dropIdx >= 0) {
        const dropped = this._loadQueue.splice(dropIdx, 1)[0]
        if (this.texCache.get(dropped.key) === dropped.rec) this.texCache.delete(dropped.key)
      }
    }
    this._loadQueue.push({ key, coord, rec, priority })
    this._pumpQueue()
    return rec
  }

  _ensureMovie(coord, loop = true, directUrl = null, preloadOnly = false) {
    const key = directUrl ? "url:" + directUrl : this._coordKey(coord)
    let rec = this.movies.get(key)
    if (rec) {
      rec.used = performance.now()
      if (!preloadOnly && rec.video.paused && rec.video.src) {
        if (!loop && rec.video.ended) {
          rec.video.currentTime = 0
        }
        rec.video.play().catch(() => {})
      }
      return rec
    }
    const video = document.createElement("video")
    video.crossOrigin = "anonymous"
    video.playsInline = true
    video.muted = true
    video.loop = loop
    video.preload = "auto"
    const gl = this.gl
    const tex = gl.createTexture()
    gl.bindTexture(gl.TEXTURE_2D, tex)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    rec = { video, blobUrl: null, directUrl, tex, w: 1920, h: 1080, bytes: 0, used: performance.now(), lastT: -1, failed: false }
    this.movies.set(key, rec)
    this.stats.moviesLoaded++
    if (directUrl) {
      video.onerror = () => {
        rec.failed = true
      }
      video.src = directUrl
      if (!preloadOnly) video.play().catch(() => {})
    } else {
      Promise.resolve(this.fetchAsset(coord))
        .then((blob) => {
          if (this.movies.get(key) !== rec) return
          rec.blobUrl = URL.createObjectURL(blob)
          video.src = rec.blobUrl
          if (!preloadOnly) video.play().catch(() => {})
        })
        .catch(() => {
          rec.failed = true
        })
    }
    return rec
  }

  capturePrevForTransition() {
    if (!this.hasCommittedFrame) return
    const gl = this.gl
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.curFbo.fbo)
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, this.prevFbo.fbo)
    gl.blitFramebuffer(0, 0, this.W, this.H, 0, 0, this.W, this.H, gl.COLOR_BUFFER_BIT, gl.NEAREST)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
  }

  startTransition(tr, maskCoord = null) {
    if (!tr || tr.kind === "none") return
    if (tr.kind === "dissolve" || tr.kind === "fade" || tr.kind === "hpunch" || tr.kind === "vpunch" || tr.kind === "imagedissolve") {
      if (maskCoord) this._ensureTex(maskCoord, 0)
      const outSec = tr.out ?? 0.5
      const holdSec = tr.hold ?? 0
      const inSec = tr.in ?? 0.5
      const totalSec = tr.kind === "fade" ? outSec + holdSec + inSec : (tr.dur ?? 0.5)
      this.pendingTransition = {
        kind: tr.kind,
        dur: Math.max(0.05, totalSec) * 1000,
        outMs: outSec * 1000,
        holdMs: holdSec * 1000,
        inMs: inSec * 1000,
        color: parseHexColor(tr.color || "#000000"),
        maskCoord,
        reverse: !!tr.reverse,
      }
    }
  }

  gc(aggressive = false, pinnedKeys = null) {
    const now = performance.now()
    if (!aggressive && this.vramBytes <= this.vramBudget) return
    const candidates = []
    for (const [k, rec] of this.texCache) {
      if (!rec.tex || (pinnedKeys && pinnedKeys.has(k))) continue
      if (aggressive || now - rec.used > 6000) candidates.push([k, rec])
    }
    candidates.sort((a, b) => a[1].used - b[1].used)
    for (const [k, rec] of candidates) {
      if (!aggressive && this.vramBytes <= this.vramBudget * 0.78) break
      this.gl.deleteTexture(rec.tex)
      this.vramBytes -= rec.bytes
      this.texCache.delete(k)
      this.stats.evictions++
    }
    for (const [k, rec] of this.movies) {
      if (pinnedKeys && pinnedKeys.has(k)) continue
      if (aggressive || now - rec.used > 8000) {
        rec.video.pause()
        rec.video.removeAttribute("src")
        rec.video.load()
        if (rec.blobUrl) URL.revokeObjectURL(rec.blobUrl)
        this.gl.deleteTexture(rec.tex)
        this.vramBytes -= rec.bytes
        this.movies.delete(k)
      }
    }
  }

  _drawQuadBase(tex, rect, { solid = false, color = [0, 0, 0, 1], alpha = 1, rot = 0, flipX = 1, flipY = 1, blur = 0, texW = 1920, texH = 1080, sideMask = false } = {}) {
    const gl = this.gl
    const u = this.baseU
    gl.useProgram(this.baseProg)
    gl.uniform4f(u.rect, rect[0], rect[1], rect[2], rect[3])
    gl.uniform2f(u.res, this.W, this.H)
    gl.uniform1f(u.rot, rot)
    gl.uniform2f(u.flip, flipX, flipY)
    gl.uniform1i(u.solid, solid ? 1 : 0)
    gl.uniform4f(u.color, color[0], color[1], color[2], color[3])
    gl.uniform1f(u.alpha, alpha)
    gl.uniform1f(u.blur, blur)
    gl.uniform2f(u.texel, 1 / Math.max(1, texW), 1 / Math.max(1, texH))
    gl.uniform1i(u.sidemask, sideMask ? 1 : 0)
    if (!solid && tex) {
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, tex)
      gl.uniform1i(u.tex, 0)
    }
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
    this.stats.draws++
  }

  _drawQuadShader(shaderName, tex, rect, { alpha = 1, rot = 0, flipX = 1, flipY = 1, time = 0, uniforms = {} } = {}) {
    const sh = this.customShaders.get(shaderName)
    if (!sh) {
      this._drawQuadBase(tex, rect, { alpha, rot, flipX, flipY })
      return
    }
    const gl = this.gl
    const u = sh.u
    gl.useProgram(sh.prog)
    gl.uniform4f(u.rect, rect[0], rect[1], rect[2], rect[3])
    gl.uniform2f(u.res, this.W, this.H)
    gl.uniform1f(u.rot, rot)
    gl.uniform2f(u.flip, flipX, flipY)
    gl.uniform1f(u.alpha, alpha)
    if (u.time !== null) gl.uniform1f(u.time, time)
    // In Ren'Py GL2, u_viewport is the full drawable viewport [0, 0, W, H], keeping static grain uniform across layers!
    if (u.viewport !== null) gl.uniform4f(u.viewport, 0, 0, this.W, this.H)
    for (const [uname, [gltype, loc]] of sh.customUniforms) {
      const val = uniforms[uname]
      if (gltype === "float") gl.uniform1f(loc, typeof val === "number" ? val : uname === "u_frame" ? 4.0 : 0.0)
      else if (gltype === "vec2" && Array.isArray(val)) gl.uniform2f(loc, val[0] || 0, val[1] || 0)
      else if (gltype === "vec3" && Array.isArray(val)) gl.uniform3f(loc, val[0] || 0, val[1] || 0, val[2] || 0)
      else if (gltype === "vec4" && Array.isArray(val)) gl.uniform4f(loc, val[0] || 0, val[1] || 0, val[2] || 0, val[3] || 0)
    }
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, tex)
    gl.uniform1i(u.tex, 0)
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
    this.stats.draws++
  }

  render(drawList, nowMs) {
    const gl = this.gl
    const tSec = nowMs * 0.001
    this.stats.draws = 0

    // 1. Atomic scene-readiness barrier: kick off ALL textures in drawList at Priority 0,
    // and check if every image in this scene is uploaded to GPU before committing!
    // Streaming/optional movies never block static backdrops underneath, and cutscene movies cap wait to 650ms.
    let allReady = true
    let onlyWaitingOnMovie = true
    const keyParts = []
    for (const item of drawList) {
      if (item.kind === "image" && item.coord) {
        const rec = this._ensureTex(item.coord, 0)
        keyParts.push(this._coordKey(item.coord))
        if (!rec.tex && !rec.failed) {
          allReady = false
          onlyWaitingOnMovie = false
        }
      } else if (item.kind === "movie" && (item.coord || item.url)) {
        const rec = this._ensureMovie(item.coord, item.loop !== false, item.url || null, false)
        if (!item.optional) {
          keyParts.push("m:" + (item.url || this._coordKey(item.coord)))
          if (rec.video.readyState < 2 && !rec.failed) allReady = false
        }
      } else if (item.kind === "solid") {
        keyParts.push("s:" + (item.color || "#000"))
      }
    }
    const sceneKey = keyParts.join("|")

    if (!allReady) {
      if (this._waitingKey !== sceneKey) {
        this._waitingKey = sceneKey
        this._waitStartMs = nowMs
        this.stats.atomicWaits++
      }
      const waited = nowMs - this._waitStartMs
      const maxHoldMs = onlyWaitingOnMovie ? 650 : 3500
      // Hold previous complete scene cleanly instead of flashing black or drawing partial layers!
      if (this.hasCommittedFrame && waited < maxHoldMs) {
        this._presentToScreen(nowMs)
        return
      }
    } else if (this._waitingKey === sceneKey && this._waitStartMs > 0) {
      const waited = Math.round(nowMs - this._waitStartMs)
      if (waited > this.stats.maxWaitMs) this.stats.maxWaitMs = waited
      this._waitingKey = ""
      this._waitStartMs = 0
    }

    // 2. If scene changed and we have a pending transition, snapshot prevFbo right before committing
    // and arm the transition cleanly from t = 0!
    if (this.pendingTransition && allReady) {
      if (this.hasCommittedFrame && sceneKey !== this._lastCommittedKey) {
        this.capturePrevForTransition()
      }
      this.transition = Object.assign({ startMs: nowMs }, this.pendingTransition)
      this.pendingTransition = null
    }
    if (allReady && sceneKey !== this._lastCommittedKey && this.onSceneCommit) {
      this.onSceneCommit(nowMs, sceneKey)
    }
    this._lastCommittedKey = sceneKey

    // 3. Render complete scene atomically into curFbo
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.curFbo.fbo)
    gl.viewport(0, 0, this.W, this.H)
    gl.enable(gl.BLEND)
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
    gl.clearColor(0.0, 0.0, 0.0, 1)
    gl.clear(gl.COLOR_BUFFER_BIT)
    gl.bindVertexArray(this.vao)

    for (const item of drawList) {
      const p = item.props || {}
      const alpha = p.alpha != null ? Math.max(0, Math.min(1, p.alpha)) : 1
      if (alpha <= 0.001) continue
      const rot = ((p.rotate || 0) * Math.PI) / 180
      const zoom = p.zoom != null ? p.zoom : 1
      const xzoom = (p.xzoom != null ? p.xzoom : 1) * zoom
      const yzoom = (p.yzoom != null ? p.yzoom : 1) * zoom
      const pxOff = Math.round((item.parallax || 0) * this.mouseX)
      const pyOff = Math.round((item.parallax || 0) * this.mouseY)
      const blur = typeof p.blur === "number" ? p.blur : 0

      if (item.kind === "solid") {
        this._drawQuadBase(null, [0, 0, this.W, this.H], { solid: true, color: parseHexColor(item.color), alpha })
        continue
      }

      let tex = null
      let baseW = this.W
      let baseH = this.H
      let rawW = this.W
      let rawH = this.H
      let sideMask = false
      if (item.kind === "movie") {
        const rec = this._ensureMovie(item.coord, item.loop !== false, item.url || null, false)
        if (rec.video.readyState >= 2) {
          sideMask = !!item.sideMask
          if (rec.video.currentTime !== rec.lastT) {
            gl.bindTexture(gl.TEXTURE_2D, rec.tex)
            gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, !sideMask)
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, rec.video)
            gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false)
            rec.lastT = rec.video.currentTime
            if (!rec.bytes && rec.video.videoWidth) {
              rec.w = rec.video.videoWidth
              rec.h = rec.video.videoHeight
              rec.bytes = rec.w * rec.h * 4
              this.vramBytes += rec.bytes
            }
          }
          tex = rec.tex
          rawW = sideMask ? Math.round(rec.w / 2) : rec.w
          rawH = rec.h
          if (Array.isArray(item.size) && item.size.length === 2) {
            baseW = item.size[0]
            baseH = item.size[1]
          } else if (item.fillScreen || (!sideMask && rawW < this.W && Math.abs(rawW / Math.max(1, rawH) - this.W / this.H) < 0.08)) {
            baseW = this.W
            baseH = this.H
          } else if (sideMask && rawW < this.W && Math.abs(rawW / Math.max(1, rawH) - this.W / this.H) < 0.12) {
            baseW = this.W
            baseH = this.H
          } else {
            baseW = rawW
            baseH = rawH
          }
        } else if (item.startCoord) {
          const srec = this._ensureTex(item.startCoord, 0)
          if (srec.tex) {
            tex = srec.tex
            rawW = srec.w
            rawH = srec.h
            baseW = srec.w * srec.scale
            baseH = srec.h * srec.scale
          }
        }
      } else if (item.kind === "image") {
        const rec = this._ensureTex(item.coord, 0)
        if (rec.tex) {
          tex = rec.tex
          rawW = rec.w
          rawH = rec.h
          baseW = rec.w * rec.scale
          baseH = rec.h * rec.scale
        }
      }
      if (!tex) continue

      const dw = (item.explicitSize ? item.explicitSize[0] : baseW) * Math.abs(xzoom)
      const dh = (item.explicitSize ? item.explicitSize[1] : baseH) * Math.abs(yzoom)
      const hasXalign = p.xalign != null || Array.isArray(p.align)
      const hasYalign = p.yalign != null || Array.isArray(p.align)
      const xalign = p.xalign != null ? p.xalign : Array.isArray(p.align) ? p.align[0] : 0.5
      const yalign = p.yalign != null ? p.yalign : Array.isArray(p.align) ? p.align[1] : 1.0
      const compW = item.compositeBox ? item.compositeBox[0] * Math.abs(xzoom) : dw
      const compH = item.compositeBox ? item.compositeBox[1] * Math.abs(yzoom) : dh
      const xpos = p.xpos != null ? posPx(p.xpos, this.W) : xalign * this.W
      const ypos = p.ypos != null ? posPx(p.ypos, this.H) : yalign * this.H
      // Exact Ren'Py ATL Transform anchor semantics: explicit xpos/ypos in an ATL transform
      // defaults its anchor to 0.0 (top-left) unless xanchor/yanchor/align or Position() is used!
      const defXanchor = p.xpos != null && !hasXalign && !p._fromPosition ? 0 : xalign * compW
      const defYanchor = p.ypos != null && !hasYalign && !p._fromPosition ? 0 : yalign * compH
      const xanchor = p.xanchor != null ? anchorPx(p.xanchor, compW) : defXanchor
      const yanchor = p.yanchor != null ? anchorPx(p.yanchor, compH) : defYanchor
      let subOx = item.compositeOffset ? item.compositeOffset[0] * Math.abs(xzoom) : 0
      let subOy = item.compositeOffset ? item.compositeOffset[1] * Math.abs(yzoom) : 0
      if (item.compositeBox && xzoom < 0) subOx = compW - subOx - dw
      if (item.compositeBox && yzoom < 0) subOy = compH - subOy - dh
      const x = xpos - xanchor + subOx + (p.xoffset || 0) + pxOff
      const y = ypos - yanchor + subOy + (p.yoffset || 0) + pyOff

      const shaderName = item.shader || (typeof p.shader === "string" ? p.shader : null)
      if (!sideMask && shaderName && this.customShaders.has(shaderName) && blur <= 0.25) {
        this._drawQuadShader(shaderName, tex, [x, y, dw, dh], {
          alpha,
          rot,
          flipX: xzoom < 0 ? -1 : 1,
          flipY: yzoom < 0 ? -1 : 1,
          time: tSec,
          uniforms: item.uniforms || p,
        })
      } else {
        this._drawQuadBase(tex, [x, y, dw, dh], {
          alpha,
          rot,
          flipX: xzoom < 0 ? -1 : 1,
          flipY: yzoom < 0 ? -1 : 1,
          blur,
          texW: rawW,
          texH: rawH,
          sideMask,
        })
      }
    }

    if (drawList.length > 0 && allReady) this.hasCommittedFrame = true
    this._presentToScreen(nowMs)
  }

  _presentToScreen(nowMs) {
    const gl = this.gl
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.viewport(0, 0, this.canvas.width, this.canvas.height)
    gl.enable(gl.BLEND)
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
    gl.clearColor(0, 0, 0, 1)
    gl.clear(gl.COLOR_BUFFER_BIT)
    gl.bindVertexArray(this.vao)

    if (this.transition) {
      const tr = this.transition
      const elapsed = nowMs - tr.startMs
      const progT = Math.min(1, elapsed / Math.max(1, tr.dur))
      if (progT >= 1) {
        this.transition = null
        this._drawQuadBase(this.curFbo.tex, [0, 0, this.W, this.H], { flipY: -1 })
      } else if (tr.kind === "dissolve") {
        this._drawQuadBase(this.prevFbo.tex, [0, 0, this.W, this.H], { flipY: -1, alpha: 1 })
        this._drawQuadBase(this.curFbo.tex, [0, 0, this.W, this.H], { flipY: -1, alpha: progT })
      } else if (tr.kind === "fade") {
        const col = tr.color || [0, 0, 0, 1]
        if (elapsed < tr.outMs) {
          const f = tr.outMs > 0 ? elapsed / tr.outMs : 1
          this._drawQuadBase(this.prevFbo.tex, [0, 0, this.W, this.H], { flipY: -1, alpha: 1 })
          this._drawQuadBase(null, [0, 0, this.W, this.H], { solid: true, color: col, alpha: f })
        } else if (elapsed < tr.outMs + tr.holdMs) {
          this._drawQuadBase(null, [0, 0, this.W, this.H], { solid: true, color: col, alpha: 1 })
        } else {
          const f = tr.inMs > 0 ? (elapsed - tr.outMs - tr.holdMs) / tr.inMs : 1
          this._drawQuadBase(this.curFbo.tex, [0, 0, this.W, this.H], { flipY: -1, alpha: 1 })
          this._drawQuadBase(null, [0, 0, this.W, this.H], { solid: true, color: col, alpha: Math.max(0, 1 - f) })
        }
      } else if (tr.kind === "imagedissolve" && tr.maskCoord) {
        const maskRec = this._ensureTex(tr.maskCoord, 0)
        if (maskRec.tex) {
          const u = this.idU
          gl.useProgram(this.idProg)
          gl.uniform4f(u.rect, 0, 0, this.W, this.H)
          gl.uniform2f(u.res, this.W, this.H)
          gl.uniform1f(u.rot, 0)
          gl.uniform2f(u.flip, 1, -1)
          gl.uniform1f(u.prog, progT)
          gl.uniform1f(u.reverse, tr.reverse ? 1 : 0)
          gl.activeTexture(gl.TEXTURE0)
          gl.bindTexture(gl.TEXTURE_2D, this.prevFbo.tex)
          gl.uniform1i(u.texPrev, 0)
          gl.activeTexture(gl.TEXTURE1)
          gl.bindTexture(gl.TEXTURE_2D, this.curFbo.tex)
          gl.uniform1i(u.texCur, 1)
          gl.activeTexture(gl.TEXTURE2)
          gl.bindTexture(gl.TEXTURE_2D, maskRec.tex)
          gl.uniform1i(u.texMask, 2)
          gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
        } else {
          this._drawQuadBase(this.prevFbo.tex, [0, 0, this.W, this.H], { flipY: -1, alpha: 1 })
          this._drawQuadBase(this.curFbo.tex, [0, 0, this.W, this.H], { flipY: -1, alpha: progT })
        }
      } else {
        const shakeX = tr.kind === "hpunch" ? Math.sin(progT * Math.PI * 6) * (1 - progT) * 20 : 0
        const shakeY = tr.kind === "vpunch" ? Math.sin(progT * Math.PI * 6) * (1 - progT) * 20 : 0
        this._drawQuadBase(this.curFbo.tex, [shakeX, shakeY, this.W, this.H], { flipY: -1 })
      }
    } else {
      this._drawQuadBase(this.curFbo.tex, [0, 0, this.W, this.H], { flipY: -1 })
    }

    // Hybrid Render IR Rasterization Barrier: composite shader-wrapped text/UI subtrees inside WebGL2!
    if (this.overlayRasterPasses.length) {
      const tSec = nowMs * 0.001
      for (let i = 0; i < this.overlayRasterPasses.length; i++) {
        const rp = this.overlayRasterPasses[i]
        if (!rp?.canvas) continue
        const rec = this._ensureCanvasTex(rp.key || `barrier_${i}`, rp.canvas)
        const sh = rp.shader
        const blur = sh?.kind === "blur" ? Number(sh.radius) || 0 : 0
        const shaderName = typeof sh === "string" ? sh : (sh?.kind === "custom" ? sh.name : null)
        if (shaderName && this.customShaders.has(shaderName) && blur <= 0.25) {
          this._drawQuadShader(shaderName, rec.tex, [rp.x, rp.y, rp.w, rp.h], {
            alpha: rp.alpha ?? 1,
            time: tSec,
            uniforms: rp.uniforms || {},
          })
        } else {
          this._drawQuadBase(rec.tex, [rp.x, rp.y, rp.w, rp.h], {
            alpha: rp.alpha ?? 1,
            blur,
            texW: rec.w,
            texH: rec.h,
          })
        }
        this.stats.rasterBarriers++
      }
    }
  }

  setOverlayRasterPasses(passes) {
    this.overlayRasterPasses = Array.isArray(passes) ? passes : []
  }

  _ensureCanvasTex(key, canvas) {
    const gl = this.gl
    const w = canvas.width || 1
    const h = canvas.height || 1
    let rec = this.canvasTexCache.get(key)
    if (!rec) {
      const tex = gl.createTexture()
      gl.bindTexture(gl.TEXTURE_2D, tex)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
      rec = { tex, w: 0, h: 0, canvas: null }
      this.canvasTexCache.set(key, rec)
    }
    if (rec.canvas !== canvas || rec.w !== w || rec.h !== h) {
      gl.bindTexture(gl.TEXTURE_2D, rec.tex)
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, canvas)
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false)
      rec.w = w
      rec.h = h
      rec.canvas = canvas
    }
    return rec
  }

  captureThumbnailDataUrl(w = 320, h = 180) {
    const c = document.createElement("canvas")
    c.width = w
    c.height = h
    const ctx = c.getContext("2d")
    ctx.drawImage(this.canvas, 0, 0, w, h)
    return c.toDataURL("image/webp", 0.72)
  }

  vramMB() {
    return +(this.vramBytes / 1048576).toFixed(1)
  }
}
