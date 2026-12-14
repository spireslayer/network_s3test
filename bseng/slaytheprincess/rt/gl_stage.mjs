// WebGL2 GPU compositor for bs_engine (zero WASM, bounded VRAM LRU, FBO transitions,
// authentic 4 Hz pencil-boil shader, MouseParallax, and native <video> movie textures).

const VS = `#version 300 es
precision highp float;
in vec2 a_pos;
out vec2 v_uv;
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
  v_uv = uv;
}`

const FS = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 fragColor;
uniform sampler2D u_tex;
uniform int u_solid;
uniform vec4 u_color;
uniform float u_alpha;
uniform float u_boil;    // >0 enables 4 Hz stepped organic hand-drawn boil (STP distortion_perlin)
uniform float u_time;
void main() {
  if (u_solid == 1) {
    fragColor = vec4(u_color.rgb * (u_color.a * u_alpha), u_color.a * u_alpha);
    return;
  }
  vec2 uv = v_uv;
  if (u_boil > 0.0) {
    float stepT = floor(u_time * 4.0);
    float dx = sin(uv.y * 26.0 + stepT * 1.9) * 0.0011 * u_boil;
    float dy = cos(uv.x * 22.0 + stepT * 2.7) * 0.0011 * u_boil;
    uv = clamp(uv + vec2(dx, dy), 0.001, 0.999);
  }
  vec4 c = texture(u_tex, uv);
  fragColor = c * u_alpha;
}`

function compile(gl, type, src) {
  const s = gl.createShader(type)
  gl.shaderSource(s, src)
  gl.compileShader(s)
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s))
  return s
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

export class GLStage {
  constructor(canvas, { fetchAsset, maxVramMB } = {}) {
    this.canvas = canvas
    this.fetchAsset = fetchAsset // (coord) => Promise<Blob>
    this.W = 1920
    this.H = 1080
    const touch = typeof navigator !== "undefined" && navigator.maxTouchPoints > 0
    this.vramBudget = (maxVramMB || (touch ? 48 : 96)) << 20

    const gl = canvas.getContext("webgl2", {
      alpha: false,
      antialias: false,
      preserveDrawingBuffer: true,
      powerPreference: "high-performance",
    })
    if (!gl) throw new Error("WebGL2 unavailable")
    this.gl = gl

    const prog = gl.createProgram()
    gl.attachShader(prog, compile(gl, gl.VERTEX_SHADER, VS))
    gl.attachShader(prog, compile(gl, gl.FRAGMENT_SHADER, FS))
    gl.linkProgram(prog)
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog))
    this.prog = prog
    this.u = {
      rect: gl.getUniformLocation(prog, "u_rect"),
      res: gl.getUniformLocation(prog, "u_res"),
      rot: gl.getUniformLocation(prog, "u_rot"),
      flip: gl.getUniformLocation(prog, "u_flip"),
      tex: gl.getUniformLocation(prog, "u_tex"),
      solid: gl.getUniformLocation(prog, "u_solid"),
      color: gl.getUniformLocation(prog, "u_color"),
      alpha: gl.getUniformLocation(prog, "u_alpha"),
      boil: gl.getUniformLocation(prog, "u_boil"),
      time: gl.getUniformLocation(prog, "u_time"),
    }

    const vao = gl.createVertexArray()
    gl.bindVertexArray(vao)
    const vbo = gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo)
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW)
    const loc = gl.getAttribLocation(prog, "a_pos")
    gl.enableVertexAttribArray(loc)
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0)
    this.vao = vao

    this.curFbo = this._makeFbo(this.W, this.H)
    this.prevFbo = this._makeFbo(this.W, this.H)

    this.texCache = new Map() // key -> { tex, w, h, bytes, used, loading, failed }
    this.movies = new Map() // key -> { video, blobUrl, tex, w, h, bytes, used, lastT }
    this.vramBytes = this.W * this.H * 4 * 2
    this.stats = { imagesLoaded: 0, imagesFailed: 0, moviesLoaded: 0, evictions: 0, draws: 0 }
    this.transition = null
    this.mouseX = 0 // -0.5..+0.5 for MouseParallax
    this.mouseY = 0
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

  preload(coord) {
    if (!coord) return
    this._ensureTex(coord)
  }

  _ensureTex(coord) {
    const key = this._coordKey(coord)
    let rec = this.texCache.get(key)
    if (rec) {
      rec.used = performance.now()
      return rec
    }
    rec = { tex: null, w: 0, h: 0, bytes: 0, used: performance.now(), loading: true, failed: false }
    this.texCache.set(key, rec)
    Promise.resolve(this.fetchAsset(coord))
      .then((blob) => createImageBitmap(blob, { premultiplyAlpha: "premultiply", colorSpaceConversion: "none" }))
      .then((bmp) => {
        if (this.texCache.get(key) !== rec) {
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
        rec.tex = tex
        rec.w = bmp.width
        rec.h = bmp.height
        rec.bytes = bmp.width * bmp.height * 4
        rec.loading = false
        this.vramBytes += rec.bytes
        this.stats.imagesLoaded++
        bmp.close?.()
        this.gc(false)
      })
      .catch(() => {
        rec.loading = false
        rec.failed = true
        this.stats.imagesFailed++
      })
    return rec
  }

  _ensureMovie(coord, loop = true) {
    const key = this._coordKey(coord)
    let rec = this.movies.get(key)
    if (rec) {
      rec.used = performance.now()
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
    rec = { video, blobUrl: null, tex, w: 1920, h: 1080, bytes: 0, used: performance.now(), lastT: -1 }
    this.movies.set(key, rec)
    this.stats.moviesLoaded++
    Promise.resolve(this.fetchAsset(coord))
      .then((blob) => {
        if (this.movies.get(key) !== rec) return
        rec.blobUrl = URL.createObjectURL(blob)
        video.src = rec.blobUrl
        video.play().catch(() => {})
      })
      .catch(() => {})
    return rec
  }

  capturePrevForTransition() {
    const gl = this.gl
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.curFbo.fbo)
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, this.prevFbo.fbo)
    gl.blitFramebuffer(0, 0, this.W, this.H, 0, 0, this.W, this.H, gl.COLOR_BUFFER_BIT, gl.NEAREST)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
  }

  startTransition(tr) {
    if (!tr || tr.kind === "none") return
    if (tr.kind === "dissolve" || tr.kind === "fade" || tr.kind === "hpunch" || tr.kind === "vpunch") {
      this.transition = {
        kind: tr.kind,
        startMs: performance.now(),
        dur: Math.max(0.12, tr.dur || (tr.out || 0.35) + (tr.in || 0.35)) * 1000,
      }
    }
  }

  gc(aggressive = false, pinnedKeys = null) {
    const now = performance.now()
    if (!aggressive && this.vramBytes <= this.vramBudget) return
    const candidates = []
    for (const [k, rec] of this.texCache) {
      if (!rec.tex || (pinnedKeys && pinnedKeys.has(k))) continue
      if (aggressive || now - rec.used > 5000) candidates.push([k, rec])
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

  _drawQuad(tex, rect, { solid = false, color = [0, 0, 0, 1], alpha = 1, rot = 0, flipX = 1, flipY = 1, boil = 0, time = 0 } = {}) {
    const gl = this.gl
    const u = this.u
    gl.uniform4f(u.rect, rect[0], rect[1], rect[2], rect[3])
    gl.uniform2f(u.res, this.W, this.H)
    gl.uniform1f(u.rot, rot)
    gl.uniform2f(u.flip, flipX, flipY)
    gl.uniform1i(u.solid, solid ? 1 : 0)
    gl.uniform4f(u.color, color[0], color[1], color[2], color[3])
    gl.uniform1f(u.alpha, alpha)
    gl.uniform1f(u.boil, boil)
    gl.uniform1f(u.time, time)
    if (!solid && tex) {
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, tex)
      gl.uniform1i(u.tex, 0)
    }
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
    this.stats.draws++
  }

  render(drawList, nowMs) {
    const gl = this.gl
    const tSec = nowMs * 0.001
    this.stats.draws = 0

    gl.bindFramebuffer(gl.FRAMEBUFFER, this.curFbo.fbo)
    gl.viewport(0, 0, this.W, this.H)
    gl.enable(gl.BLEND)
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
    gl.clearColor(0.03, 0.03, 0.04, 1)
    gl.clear(gl.COLOR_BUFFER_BIT)
    gl.useProgram(this.prog)
    gl.bindVertexArray(this.vao)

    for (const item of drawList) {
      const p = item.props || {}
      const alpha = p.alpha != null ? Math.max(0, Math.min(1, p.alpha)) : 1
      if (alpha <= 0.001) continue
      const boil = item.boil ? 1.0 : 0.0
      const rot = ((p.rotate || 0) * Math.PI) / 180
      const zoom = p.zoom != null ? p.zoom : 1
      const xzoom = (p.xzoom != null ? p.xzoom : 1) * zoom
      const yzoom = (p.yzoom != null ? p.yzoom : 1) * zoom
      const pxOff = (item.parallax || 0) * this.mouseX
      const pyOff = (item.parallax || 0) * this.mouseY

      if (item.kind === "solid") {
        this._drawQuad(null, [0, 0, this.W, this.H], { solid: true, color: parseHexColor(item.color), alpha })
        continue
      }

      let tex = null
      let bw = 1920
      let bh = 1080
      if (item.kind === "movie") {
        const rec = this._ensureMovie(item.coord, item.loop !== false)
        if (rec.video.readyState >= 2) {
          if (rec.video.currentTime !== rec.lastT) {
            gl.bindTexture(gl.TEXTURE_2D, rec.tex)
            gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true)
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
          bw = rec.w
          bh = rec.h
        }
      } else if (item.kind === "image") {
        const rec = this._ensureTex(item.coord)
        if (rec.tex) {
          tex = rec.tex
          bw = rec.w
          bh = rec.h
        }
      }
      if (!tex) continue

      // Mobile-art textures are pre-scaled (e.g. 960x540 or 1280x720) full-frame 16:9 plates:
      // stretch any 16:9 background/plate cleanly to 1920x1080.
      const aspect = bw / Math.max(1, bh)
      const isFullPlate = (bw >= 1800 && bh >= 1000) || (Math.abs(aspect - 16 / 9) < 0.04 && bw >= 800)
      const baseW = isFullPlate ? this.W : bw
      const baseH = isFullPlate ? this.H : bh
      // Overscan slightly when parallax is active so edges never expose black bars
      const pScale = item.parallax && isFullPlate ? 1.045 : 1.0
      const dw = baseW * Math.abs(xzoom) * pScale
      const dh = baseH * Math.abs(yzoom) * pScale
      const xalign = p.xalign != null ? p.xalign : p.align != null ? p.align : 0.5
      const yalign = p.yalign != null ? p.yalign : isFullPlate ? 0.5 : 1.0
      const xpos = p.xpos != null ? (Math.abs(p.xpos) <= 2 ? p.xpos * this.W : p.xpos) : xalign * this.W
      const ypos = p.ypos != null ? (Math.abs(p.ypos) <= 2 ? p.ypos * this.H : p.ypos) : yalign * this.H
      const xanchor = p.xanchor != null ? (Math.abs(p.xanchor) <= 2 ? p.xanchor * dw : p.xanchor) : xalign * dw
      const yanchor = p.yanchor != null ? (Math.abs(p.yanchor) <= 2 ? p.yanchor * dh : p.yanchor) : yalign * dh
      const x = xpos - xanchor + (p.xoffset || 0) + pxOff
      const y = ypos - yanchor + (p.yoffset || 0) + pyOff

      this._drawQuad(tex, [x, y, dw, dh], {
        alpha,
        rot,
        flipX: xzoom < 0 ? -1 : 1,
        flipY: yzoom < 0 ? -1 : 1,
        boil,
        time: tSec,
      })
    }

    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.viewport(0, 0, this.canvas.width, this.canvas.height)
    gl.clearColor(0, 0, 0, 1)
    gl.clear(gl.COLOR_BUFFER_BIT)

    let shakeX = 0
    let shakeY = 0
    if (this.transition) {
      const progT = Math.min(1, (nowMs - this.transition.startMs) / this.transition.dur)
      const kind = this.transition.kind
      if (progT >= 1) {
        this.transition = null
        this._drawQuad(this.curFbo.tex, [0, 0, this.W, this.H], { flipY: -1 })
      } else if (kind === "dissolve") {
        this._drawQuad(this.prevFbo.tex, [0, 0, this.W, this.H], { flipY: -1, alpha: 1 })
        this._drawQuad(this.curFbo.tex, [0, 0, this.W, this.H], { flipY: -1, alpha: progT })
      } else if (kind === "fade") {
        if (progT < 0.5) {
          this._drawQuad(this.prevFbo.tex, [0, 0, this.W, this.H], { flipY: -1, alpha: 1 - progT * 2 })
        } else {
          this._drawQuad(this.curFbo.tex, [0, 0, this.W, this.H], { flipY: -1, alpha: (progT - 0.5) * 2 })
        }
      } else {
        if (kind === "hpunch") shakeX = Math.sin(progT * Math.PI * 6) * (1 - progT) * 20
        if (kind === "vpunch") shakeY = Math.sin(progT * Math.PI * 6) * (1 - progT) * 20
        this._drawQuad(this.curFbo.tex, [shakeX, shakeY, this.W, this.H], { flipY: -1 })
      }
    } else {
      this._drawQuad(this.curFbo.tex, [0, 0, this.W, this.H], { flipY: -1 })
    }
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
