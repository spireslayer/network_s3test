// WebGL2 GPU compositor for bs_engine (v3: compiles real Ren'Py `renpy.register_shader`
// GLSL shaders directly into WebGL2, exact Ren'Py default placement + Position/Transform math,
// exact logical pixel scaling for mobile-art, MouseParallax, bounded VRAM LRU, FBO transitions).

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
void main() {
  if (u_solid == 1) {
    outColor = vec4(u_color.rgb * (u_color.a * u_alpha), u_color.a * u_alpha);
    return;
  }
  outColor = texture(tex0, v_tex_coord) * u_alpha;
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
  constructor(canvas, { fetchAsset, maxVramMB, packScale } = {}) {
    this.canvas = canvas
    this.fetchAsset = fetchAsset // (coord) => Promise<Blob>
    this.packScale = packScale || (() => 1)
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
    }

    this.customShaders = new Map() // shaderName -> { prog, u: { rect,res,rot,flip,tex,alpha,time,viewport }, customUniforms: Map<name,[gltype,loc]> }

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

    this.texCache = new Map() // key -> { tex, w, h, scale, bytes, used, loading, failed }
    this.movies = new Map() // key -> { video, blobUrl, tex, w, h, bytes, used, lastT }
    this.vramBytes = this.W * this.H * 4 * 2
    this.stats = { imagesLoaded: 0, imagesFailed: 0, moviesLoaded: 0, evictions: 0, draws: 0, shadersCompiled: 0 }
    this.transition = null
    this.mouseX = 0 // -0.5..+0.5 for MouseParallax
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
    const scale = this.packScale(coord) || 1
    rec = { tex: null, w: 0, h: 0, scale, bytes: 0, used: performance.now(), loading: true, failed: false }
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

  _drawQuadBase(tex, rect, { solid = false, color = [0, 0, 0, 1], alpha = 1, rot = 0, flipX = 1, flipY = 1 } = {}) {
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
    if (u.viewport !== null) gl.uniform4f(u.viewport, 0, 0, rect[2], rect[3])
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

      if (item.kind === "solid") {
        this._drawQuadBase(null, [0, 0, this.W, this.H], { solid: true, color: parseHexColor(item.color), alpha })
        continue
      }

      let tex = null
      let baseW = 1920
      let baseH = 1080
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
          baseW = rec.w
          baseH = rec.h
        }
      } else if (item.kind === "image") {
        const rec = this._ensureTex(item.coord)
        if (rec.tex) {
          tex = rec.tex
          baseW = rec.w * rec.scale
          baseH = rec.h * rec.scale
        }
      }
      if (!tex) continue

      // Exact Ren'Py `default` placement (NO invented stretch!):
      // xalign defaults to 0.5, yalign defaults to 1.0 (bottom-aligned in 1920x1080).
      const dw = baseW * Math.abs(xzoom)
      const dh = baseH * Math.abs(yzoom)
      const xalign = p.xalign != null ? p.xalign : Array.isArray(p.align) ? p.align[0] : 0.5
      const yalign = p.yalign != null ? p.yalign : Array.isArray(p.align) ? p.align[1] : 1.0
      const xpos = p.xpos != null ? posPx(p.xpos, this.W) : xalign * this.W
      const ypos = p.ypos != null ? posPx(p.ypos, this.H) : yalign * this.H
      const xanchor = p.xanchor != null ? anchorPx(p.xanchor, dw) : xalign * dw
      const yanchor = p.yanchor != null ? anchorPx(p.yanchor, dh) : yalign * dh
      const x = xpos - xanchor + (p.xoffset || 0) + pxOff
      const y = ypos - yanchor + (p.yoffset || 0) + pyOff

      const shaderName = item.shader || (typeof p.shader === "string" ? p.shader : null)
      if (shaderName && this.customShaders.has(shaderName)) {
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
        })
      }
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
        this._drawQuadBase(this.curFbo.tex, [0, 0, this.W, this.H], { flipY: -1 })
      } else if (kind === "dissolve") {
        this._drawQuadBase(this.prevFbo.tex, [0, 0, this.W, this.H], { flipY: -1, alpha: 1 })
        this._drawQuadBase(this.curFbo.tex, [0, 0, this.W, this.H], { flipY: -1, alpha: progT })
      } else if (kind === "fade") {
        if (progT < 0.5) {
          this._drawQuadBase(this.prevFbo.tex, [0, 0, this.W, this.H], { flipY: -1, alpha: 1 - progT * 2 })
        } else {
          this._drawQuadBase(this.curFbo.tex, [0, 0, this.W, this.H], { flipY: -1, alpha: (progT - 0.5) * 2 })
        }
      } else {
        if (kind === "hpunch") shakeX = Math.sin(progT * Math.PI * 6) * (1 - progT) * 20
        if (kind === "vpunch") shakeY = Math.sin(progT * Math.PI * 6) * (1 - progT) * 20
        this._drawQuadBase(this.curFbo.tex, [shakeX, shakeY, this.W, this.H], { flipY: -1 })
      }
    } else {
      this._drawQuadBase(this.curFbo.tex, [0, 0, this.W, this.H], { flipY: -1 })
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
