// Universal Render IR Planner + Hybrid DOM/WebGL Rasterization Barrier.
// Render IR itself is backend-agnostic (pure geometry + effects + text runs).
// Default fast path: WebGL2 for graphics/shaders, exact absolute-positioned DOM (zero CSS-flow)
// for crisp HarfBuzz/CoreText/Skia text.
// Barrier path: whenever any ancestor of a text subtree applies a WebGL shader (blur, matrixcolor,
// custom GLSL, ImageDissolve, etc.), the planner marks that subtree for OffscreenCanvas 2D
// rasterization using identical Render IR coordinates and composites it inside WebGL2 in exact z-order!

function subtreeHasText(node) {
  if (node.kind === "text") return true
  for (const ch of node.children || []) {
    if (subtreeHasText(ch)) return true
  }
  return false
}

// Plan hybrid compositing passes while preserving strict z-order and shader barriers
export function planRenderPasses(ir, ox = 0, oy = 0, underShader = false, passes = []) {
  const wx = ox + ir.x
  const wy = oy + ir.y
  const hasShader = !!ir.shader

  // Hybrid Rasterization Barrier!
  // If this node introduces a WebGL shader/effect AND contains text descendants,
  // rasterize the entire subtree to a 2D texture and composite via WebGL2 shader!
  if (hasShader && !underShader && subtreeHasText(ir)) {
    passes.push({
      backend: "webgl_rasterized_subtree",
      x: wx,
      y: wy,
      w: ir.w,
      h: ir.h,
      zOrder: ir.zOrder || 0,
      alpha: ir.alpha ?? 1,
      shader: ir.shader,
      transform: ir.transform || null,
      subtree: ir,
    })
    return passes
  }

  // Fast path emission
  if (ir.kind === "solid" || ir.kind === "image" || ir.kind === "movie" || (ir.background && !underShader)) {
    passes.push({
      backend: "webgl",
      kind: ir.kind,
      x: wx,
      y: wy,
      w: ir.w,
      h: ir.h,
      zOrder: ir.zOrder || 0,
      alpha: ir.alpha ?? 1,
      shader: ir.shader || null,
      transform: ir.transform || null,
      color: ir.color || null,
      src: ir.src || null,
      background: ir.background || null,
    })
  } else if (ir.kind === "text" && !underShader) {
    passes.push({
      backend: "dom_absolute",
      kind: "text",
      x: wx,
      y: wy,
      w: ir.w,
      h: ir.h,
      zOrder: ir.zOrder || 0,
      alpha: ir.alpha ?? 1,
      text: ir.text,
      style: ir.style,
    })
  } else if (ir.kind === "bar" && !underShader) {
    passes.push({
      backend: "webgl",
      kind: "bar",
      x: wx,
      y: wy,
      w: ir.w,
      h: ir.h,
      zOrder: ir.zOrder || 0,
      alpha: ir.alpha ?? 1,
      bar: ir.bar,
    })
  }

  const sorted = (ir.children || []).slice().sort((a, b) => (a.zOrder || 0) - (b.zOrder || 0))
  for (const ch of sorted) {
    planRenderPasses(ch, wx, wy, underShader || hasShader, passes)
  }
  return passes
}

// Rasterize a Render IR subtree onto an OffscreenCanvas (or HTMLCanvasElement) using the exact
// same (x, y, w, h) coordinates and font/outline metrics for upload into WebGL2!
export function rasterizeSubtreeToCanvas(subtree, { dpr = 1, resolveFont = null, resolveImage = null } = {}) {
  const cw = Math.max(1, Math.ceil(subtree.w * dpr))
  const ch = Math.max(1, Math.ceil(subtree.h * dpr))
  const canvas = typeof OffscreenCanvas !== "undefined"
    ? new OffscreenCanvas(cw, ch)
    : Object.assign(document.createElement("canvas"), { width: cw, height: ch })
  const ctx = canvas.getContext("2d")
  ctx.scale(dpr, dpr)

  const drawNode = (node, ox, oy, pAlpha) => {
    const x = ox + node.x
    const y = oy + node.y
    const alpha = pAlpha * (node.alpha ?? 1)
    ctx.save()
    ctx.globalAlpha = alpha
    if (node.clip) {
      ctx.beginPath()
      ctx.rect(x + node.clip[0], y + node.clip[1], node.clip[2], node.clip[3])
      ctx.clip()
    }
    if (node.kind === "solid" && node.color) {
      ctx.fillStyle = node.color
      ctx.fillRect(x, y, node.w, node.h)
    } else if (node.background && typeof node.background === "object" && node.background.__solid__) {
      ctx.fillStyle = node.background.__solid__
      ctx.fillRect(x, y, node.w, node.h)
    } else if (node.kind === "image" && resolveImage) {
      const img = resolveImage(node.src)
      if (img) ctx.drawImage(img, x, y, node.w, node.h)
    } else if (node.kind === "text") {
      const st = node.style || {}
      const fam = (resolveFont && resolveFont(st.font)) || "serif"
      const weight = st.bold ? "700 " : "400 "
      const italic = st.italic ? "italic " : ""
      ctx.font = `${italic}${weight}${st.size || 36}px ${fam}`
      ctx.textBaseline = "top"
      // FreeType-style stroke outlines first
      for (const out of st.outlines || []) {
        if (!Array.isArray(out) || out.length < 2) continue
        ctx.lineWidth = Number(out[0]) * 2
        ctx.lineJoin = "round"
        ctx.strokeStyle = out[1]
        ctx.strokeText(node.text, x + (Number(out[2]) || 0), y + (Number(out[3]) || 0))
      }
      ctx.fillStyle = st.color || "#ffffff"
      ctx.fillText(node.text, x, y)
    }
    for (const child of node.children || []) {
      drawNode(child, x, y, alpha)
    }
    ctx.restore()
  }

  // Draw subtree rooted at local (0, 0)
  drawNode({ ...subtree, x: 0, y: 0 }, 0, 0, 1)
  return canvas
}
