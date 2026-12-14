// Deterministic Ren'Py Box Layout Engine -> Universal Render IR (Zero CSS-flow!).
// Computes exact (x, y, w, h, clip, zOrder, alpha, transform, shader) for every Ren'Py
// SL2 / Displayable container (Fixed, VBox, HBox, Grid, Frame, Window, Viewport, Button,
// TextButton, Bar, Image, Solid, Null, Text) matching renpy.render() geometry.

export function resolvePos(val, total) {
  if (val === null || val === undefined) return 0
  if (typeof val === "object") {
    if (Array.isArray(val.__position__)) return val.__position__[0] + val.__position__[1] * total
    if (typeof val.__rel__ === "number") return val.__rel__ * total
    if (typeof val.__abs__ === "number") return val.__abs__
    if (typeof val.abs === "number") return val.abs + (val.rel || 0) * total
  }
  const n = Number(val)
  if (!Number.isFinite(n) || n === 0) return 0
  // Exact Ren'Py rule: non-integer floats in (-1, 1) are relative; integers (including 1) are absolute pixels!
  // Use { __rel__: 1.0 } or { __position__: [0, 1.0] } for relative 1.0 across JSON.
  return !Number.isInteger(n) && Math.abs(n) < 1.0 ? n * total : n
}

export function resolveAlign(val, total) {
  if (val === null || val === undefined) return 0
  if (typeof val === "object") return resolvePos(val, total)
  const n = Number(val)
  return Number.isFinite(n) ? n * total : 0
}

export function resolveSize(val, avail) {
  if (val === null || val === undefined) return null
  if (typeof val === "object") {
    if (Array.isArray(val.__position__)) return val.__position__[0] + val.__position__[1] * avail
    if (typeof val.__rel__ === "number") return val.__rel__ * avail
    if (typeof val.__abs__ === "number") return val.__abs__
  }
  const n = Number(val)
  if (!Number.isFinite(n)) return null
  if (n > 0 && n <= 1.0 && !Number.isInteger(n)) return n * avail
  return n
}

export function placeChild(childW, childH, areaW, areaH, props = {}) {
  const xalign = props.xalign ?? (Array.isArray(props.align) ? props.align[0] : undefined)
  const yalign = props.yalign ?? (Array.isArray(props.align) ? props.align[1] : undefined)

  const hasXpos = props.xpos !== undefined || (Array.isArray(props.pos) && props.pos[0] !== undefined)
  const hasYpos = props.ypos !== undefined || (Array.isArray(props.pos) && props.pos[1] !== undefined)
  const hasXanc = props.xanchor !== undefined || (Array.isArray(props.anchor) && props.anchor[0] !== undefined)
  const hasYanc = props.yanchor !== undefined || (Array.isArray(props.anchor) && props.anchor[1] !== undefined)

  const rawXpos = props.xpos ?? (Array.isArray(props.pos) ? props.pos[0] : undefined)
  const rawYpos = props.ypos ?? (Array.isArray(props.pos) ? props.pos[1] : undefined)
  const rawXanc = props.xanchor ?? (Array.isArray(props.anchor) ? props.anchor[0] : undefined)
  const rawYanc = props.yanchor ?? (Array.isArray(props.anchor) ? props.anchor[1] : undefined)

  const xoff = Number(props.xoffset) || 0
  const yoff = Number(props.yoffset) || 0

  const px = hasXpos ? resolvePos(rawXpos, areaW) : resolveAlign(xalign, areaW)
  const py = hasYpos ? resolvePos(rawYpos, areaH) : resolveAlign(yalign, areaH)
  const ax = hasXanc ? resolvePos(rawXanc, childW) : resolveAlign(xalign, childW)
  const ay = hasYanc ? resolvePos(rawYanc, childH) : resolveAlign(yalign, childH)

  return {
    x: Math.round((px - ax + xoff) * 100) / 100,
    y: Math.round((py - ay + yoff) * 100) / 100,
  }
}

export function getPadding(props = {}) {
  if (Array.isArray(props.padding)) {
    if (props.padding.length === 2) return [props.padding[0], props.padding[1], props.padding[0], props.padding[1]]
    if (props.padding.length >= 4) return props.padding.slice(0, 4).map(Number)
  }
  return [
    Number(props.left_padding) || 0,
    Number(props.top_padding) || 0,
    Number(props.right_padding) || 0,
    Number(props.bottom_padding) || 0,
  ]
}

export function defaultMeasureText(text, style = {}, maxW = 1920) {
  const size = Number(style.size) || 36
  const kerning = Number(style.kerning) || 0
  const lineSpacing = Number(style.line_spacing) || 0
  const str = String(text ?? "")
  if (!str) return { w: 0, h: Math.ceil(size * 1.2) }
  const avgCharW = size * 0.52 + kerning
  const lineH = Math.ceil(size * 1.22) + lineSpacing
  const lines = str.split("\n")
  let totalLines = 0
  let maxLineW = 0
  for (const raw of lines) {
    const words = raw.split(/\s+/)
    let curW = 0
    let count = 1
    for (const word of words) {
      const ww = word.length * avgCharW
      if (curW > 0 && curW + avgCharW + ww > maxW) {
        maxLineW = Math.max(maxLineW, curW)
        curW = ww
        count++
      } else {
        curW += (curW > 0 ? avgCharW : 0) + ww
      }
    }
    maxLineW = Math.max(maxLineW, curW)
    totalLines += count
  }
  return {
    w: Math.min(maxW, Math.ceil(maxLineW)),
    h: Math.ceil(totalLines * lineH),
  }
}

function clampSize(val, minV, maxV) {
  let out = val
  if (minV !== null && minV !== undefined) out = Math.max(out, Number(minV))
  if (maxV !== null && maxV !== undefined) out = Math.min(out, Number(maxV))
  return out
}

function makeTransform(props = {}) {
  const t = {}
  if (props.zoom !== undefined && props.zoom !== 1) t.zoom = Number(props.zoom)
  if (props.xzoom !== undefined && props.xzoom !== 1) t.xzoom = Number(props.xzoom)
  if (props.yzoom !== undefined && props.yzoom !== 1) t.yzoom = Number(props.yzoom)
  if (props.rotate !== undefined && props.rotate !== 0) t.rotate = Number(props.rotate)
  return Object.keys(t).length ? t : null
}

function makeShader(props = {}) {
  if (props.shader) return props.shader
  if (props.blur && Number(props.blur) > 0) return { kind: "blur", radius: Number(props.blur) }
  if (props.matrixcolor) return { kind: "matrixcolor", matrix: props.matrixcolor }
  if (props.transition) return { kind: "transition", spec: props.transition }
  return null
}

// Compute exact Render IR box tree for a layout tree inside (availW, availH)
export function layoutNode(node, availW, availH, opts = {}) {
  const measureText = opts.measureText || defaultMeasureText
  const imageDims = opts.imageDims || (() => [100, 100])
  const props = node.props || {}
  const kind = node.kind || "fixed"

  // Explicit size constraints
  const reqW = resolveSize(props.xsize ?? (Array.isArray(props.xysize) ? props.xysize[0] : null), availW)
  const reqH = resolveSize(props.ysize ?? (Array.isArray(props.xysize) ? props.xysize[1] : null), availH)
  const maxW = resolveSize(props.xmaximum, availW)
  const maxH = resolveSize(props.ymaximum, availH)
  const minW = resolveSize(props.xminimum, availW)
  const minH = resolveSize(props.yminimum, availH)

  let innerAvailW = reqW !== null ? reqW : (maxW !== null ? Math.min(availW, maxW) : availW)
  let innerAvailH = reqH !== null ? reqH : (maxH !== null ? Math.min(availH, maxH) : availH)

  const alpha = props.alpha !== undefined ? Number(props.alpha) : 1.0
  const zOrder = Number(props.zorder) || 0
  const transform = makeTransform(props)
  const shader = makeShader(props)

  // ---- Leaf: Null ----
  if (kind === "null") {
    const w = clampSize(Number(props.width ?? reqW ?? 0), minW, maxW)
    const h = clampSize(Number(props.height ?? reqH ?? 0), minH, maxH)
    return { id: node.id || null, kind: "null", x: 0, y: 0, w, h, clip: null, zOrder, alpha, transform, shader, children: [] }
  }

  // ---- Leaf: Solid ----
  if (kind === "solid") {
    const w = clampSize(reqW ?? innerAvailW, minW, maxW)
    const h = clampSize(reqH ?? innerAvailH, minH, maxH)
    return {
      id: node.id || null, kind: "solid", x: 0, y: 0, w, h,
      clip: null, zOrder, alpha, transform, shader,
      color: props.color || node.color || "#000000",
      children: [],
    }
  }

  // ---- Leaf: Image / Movie ----
  if (kind === "image" || kind === "movie") {
    const [natW, natH] = imageDims(node.src || props.src || "")
    const w = clampSize(reqW ?? natW, minW, maxW)
    const h = clampSize(reqH ?? natH, minH, maxH)
    return {
      id: node.id || null, kind, x: 0, y: 0, w, h,
      clip: null, zOrder, alpha, transform, shader,
      src: node.src || props.src || "",
      children: [],
    }
  }

  // ---- Leaf: Text ----
  if (kind === "text") {
    const m = measureText(node.text ?? "", props, innerAvailW)
    const w = clampSize(reqW ?? (props.xfill ? innerAvailW : m.w), minW, maxW)
    const h = clampSize(reqH ?? (props.yfill ? innerAvailH : m.h), minH, maxH)
    return {
      id: node.id || null, kind: "text", x: 0, y: 0, w, h,
      clip: null, zOrder, alpha, transform, shader,
      text: String(node.text ?? ""),
      style: {
        font: props.font || null,
        size: Number(props.size) || 36,
        color: props.color || "#ffffff",
        outlines: props.outlines || [],
        italic: !!props.italic,
        bold: !!props.bold,
        kerning: Number(props.kerning) || 0,
        text_align: Number(props.text_align) || 0,
      },
      children: [],
    }
  }

  // ---- Leaf: Bar / VBar ----
  if (kind === "bar" || kind === "vbar") {
    const vertical = kind === "vbar" || !!props.bar_vertical
    const w = clampSize(reqW ?? (vertical ? 38 : (props.xfill ? innerAvailW : 525)), minW, maxW)
    const h = clampSize(reqH ?? (vertical ? (props.yfill ? innerAvailH : 300) : 38), minH, maxH)
    return {
      id: node.id || null, kind: "bar", x: 0, y: 0, w, h,
      clip: null, zOrder, alpha, transform, shader,
      bar: {
        vertical,
        value: Number(props.value) || 0,
        range: Number(props.range) || 1,
        left_bar: props.left_bar || null,
        right_bar: props.right_bar || null,
        thumb: props.thumb || null,
        thumb_offset: Number(props.thumb_offset) || 0,
      },
      children: [],
    }
  }

  // ---- Container: Frame / Window / Button / TextButton ----
  if (kind === "frame" || kind === "window" || kind === "button" || kind === "textbutton") {
    const [pL, pT, pR, pB] = getPadding(props)
    const cAvailW = Math.max(0, innerAvailW - pL - pR)
    const cAvailH = Math.max(0, innerAvailH - pT - pB)

    let rawChildren = node.children || []
    if (kind === "textbutton" && !rawChildren.length && node.text !== undefined) {
      rawChildren = [{
        kind: "text",
        text: node.text,
        props: node.textProps || {},
      }]
    }

    const laid = rawChildren.map((ch) => layoutNode(ch, cAvailW, cAvailH, opts))
    const contentW = laid.reduce((m, c) => Math.max(m, c.w), 0)
    const contentH = laid.reduce((m, c) => Math.max(m, c.h), 0)

    const defaultXfill = kind === "window"
    const effMinH = minH !== null ? minH : (kind === "window" ? 150 : null)
    const w = clampSize(reqW ?? ((props.xfill ?? defaultXfill) ? innerAvailW : contentW + pL + pR), minW, maxW)
    const h = clampSize(reqH ?? (props.yfill ? innerAvailH : contentH + pT + pB), effMinH, maxH)
    const boxInnerW = Math.max(0, w - pL - pR)
    const boxInnerH = Math.max(0, h - pT - pB)

    for (let i = 0; i < laid.length; i++) {
      const p = placeChild(laid[i].w, laid[i].h, boxInnerW, boxInnerH, rawChildren[i].props || {})
      laid[i].x = pL + p.x
      laid[i].y = pT + p.y
    }

    return {
      id: node.id || null, kind, x: 0, y: 0, w, h,
      clip: null, zOrder, alpha, transform, shader,
      background: props.background || null,
      foreground: props.foreground || null,
      padding: [pL, pT, pR, pB],
      children: laid,
    }
  }

  // ---- Container: VBox ----
  if (kind === "vbox") {
    const spacing = Number(props.spacing) || 0
    const firstSpacing = props.first_spacing !== undefined ? Number(props.first_spacing) : spacing
    const rawChildren = node.children || []
    const laid = []
    let yCursor = 0
    let maxChildW = 0
    let remainH = innerAvailH

    for (let i = 0; i < rawChildren.length; i++) {
      const ch = rawChildren[i]
      const box = layoutNode(ch, innerAvailW, Math.max(0, remainH), opts)
      if (i > 0) {
        const sp = i === 1 ? firstSpacing : spacing
        yCursor += sp
        remainH -= sp
      }
      box.y = yCursor + (Number(ch.props?.yoffset) || 0)
      yCursor += box.h
      remainH -= box.h
      maxChildW = Math.max(maxChildW, box.w)
      laid.push(box)
    }

    const w = clampSize(reqW ?? (props.xfill ? innerAvailW : maxChildW), minW, maxW)
    const h = clampSize(reqH ?? (props.yfill ? innerAvailH : yCursor), minH, maxH)

    // Horizontal alignment of each child within VBox width `w`
    for (let i = 0; i < laid.length; i++) {
      const cp = rawChildren[i].props || {}
      const p = placeChild(laid[i].w, laid[i].h, w, laid[i].h, cp)
      laid[i].x = p.x
    }

    return { id: node.id || null, kind: "vbox", x: 0, y: 0, w, h, clip: null, zOrder, alpha, transform, shader, children: laid }
  }

  // ---- Container: HBox (with box_wrap support) ----
  if (kind === "hbox") {
    const spacing = Number(props.spacing) || 0
    const firstSpacing = props.first_spacing !== undefined ? Number(props.first_spacing) : spacing
    const wrap = !!props.box_wrap
    const wrapSpacing = props.box_wrap_spacing !== undefined ? Number(props.box_wrap_spacing) : spacing
    const rawChildren = node.children || []
    const laid = []

    if (!wrap) {
      let xCursor = 0
      let maxChildH = 0
      let remainW = innerAvailW
      for (let i = 0; i < rawChildren.length; i++) {
        const ch = rawChildren[i]
        const box = layoutNode(ch, Math.max(0, remainW), innerAvailH, opts)
        if (i > 0) {
          const sp = i === 1 ? firstSpacing : spacing
          xCursor += sp
          remainW -= sp
        }
        box.x = xCursor + (Number(ch.props?.xoffset) || 0)
        xCursor += box.w
        remainW -= box.w
        maxChildH = Math.max(maxChildH, box.h)
        laid.push(box)
      }
      const w = clampSize(reqW ?? (props.xfill ? innerAvailW : xCursor), minW, maxW)
      const h = clampSize(reqH ?? (props.yfill ? innerAvailH : maxChildH), minH, maxH)
      for (let i = 0; i < laid.length; i++) {
        const cp = rawChildren[i].props || {}
        const p = placeChild(laid[i].w, laid[i].h, laid[i].w, h, cp)
        laid[i].y = p.y
      }
      return { id: node.id || null, kind: "hbox", x: 0, y: 0, w, h, clip: null, zOrder, alpha, transform, shader, children: laid }
    } else {
      // Multi-line wrapped HBox
      let xCursor = 0
      let yCursor = 0
      let rowH = 0
      let maxRowW = 0
      for (let i = 0; i < rawChildren.length; i++) {
        const ch = rawChildren[i]
        const box = layoutNode(ch, innerAvailW, innerAvailH, opts)
        if (xCursor > 0 && xCursor + spacing + box.w > innerAvailW) {
          maxRowW = Math.max(maxRowW, xCursor)
          xCursor = 0
          yCursor += rowH + wrapSpacing
          rowH = 0
        }
        if (xCursor > 0) xCursor += spacing
        box.x = xCursor
        box.y = yCursor
        xCursor += box.w
        rowH = Math.max(rowH, box.h)
        laid.push(box)
      }
      maxRowW = Math.max(maxRowW, xCursor)
      const w = clampSize(reqW ?? (props.xfill ? innerAvailW : maxRowW), minW, maxW)
      const h = clampSize(reqH ?? (props.yfill ? innerAvailH : yCursor + rowH), minH, maxH)
      return { id: node.id || null, kind: "hbox", x: 0, y: 0, w, h, clip: null, zOrder, alpha, transform, shader, children: laid }
    }
  }

  // ---- Container: Grid (cols x rows, uniform cell size matching Ren'Py Grid) ----
  if (kind === "grid") {
    const cols = Math.max(1, Number(node.cols ?? props.cols ?? 1))
    const rows = Math.max(1, Number(node.rows ?? props.rows ?? Math.ceil((node.children?.length || 1) / cols)))
    const xsp = Number(props.xspacing ?? props.spacing ?? 0)
    const ysp = Number(props.yspacing ?? props.spacing ?? 0)
    const rawChildren = node.children || []

    const maxCellAvailW = Math.max(0, (innerAvailW - xsp * (cols - 1)) / cols)
    const maxCellAvailH = Math.max(0, (innerAvailH - ysp * (rows - 1)) / rows)

    const laid = rawChildren.map((ch) => layoutNode(ch, maxCellAvailW, maxCellAvailH, opts))
    let cellW = laid.reduce((m, c) => Math.max(m, c.w), 0)
    let cellH = laid.reduce((m, c) => Math.max(m, c.h), 0)
    if (props.xfill) cellW = maxCellAvailW
    if (props.yfill) cellH = maxCellAvailH

    for (let i = 0; i < laid.length; i++) {
      const c = i % cols
      const r = Math.floor(i / cols)
      const p = placeChild(laid[i].w, laid[i].h, cellW, cellH, rawChildren[i].props || {})
      laid[i].x = Math.round((c * (cellW + xsp) + p.x) * 100) / 100
      laid[i].y = Math.round((r * (cellH + ysp) + p.y) * 100) / 100
    }

    const totalW = cols * cellW + Math.max(0, cols - 1) * xsp
    const totalH = rows * cellH + Math.max(0, rows - 1) * ysp
    const w = clampSize(reqW ?? totalW, minW, maxW)
    const h = clampSize(reqH ?? totalH, minH, maxH)
    return { id: node.id || null, kind: "grid", x: 0, y: 0, w, h, clip: null, zOrder, alpha, transform, shader, children: laid }
  }

  // ---- Container: Viewport (with explicit clipping rectangle) ----
  if (kind === "viewport") {
    const w = clampSize(reqW ?? innerAvailW, minW, maxW)
    const h = clampSize(reqH ?? innerAvailH, minH, maxH)
    const scrollX = Number(props.scrollX) || 0
    const scrollY = Number(props.scrollY) || 0
    const rawChildren = node.children || []
    const laid = rawChildren.map((ch) => {
      const box = layoutNode(ch, w, 100000, opts)
      box.x = -scrollX
      box.y = -scrollY
      return box
    })
    return {
      id: node.id || null, kind: "viewport", x: 0, y: 0, w, h,
      clip: [0, 0, w, h], zOrder, alpha, transform, shader,
      children: laid,
    }
  }

  // ---- Container: Fixed / Screen (default Ren'Py overlay container) ----
  const rawChildren = node.children || []
  const laid = rawChildren.map((ch) => layoutNode(ch, innerAvailW, innerAvailH, opts))
  const fitW = props.xfit ? laid.reduce((m, c) => Math.max(m, c.w), 0) : innerAvailW
  const fitH = props.yfit ? laid.reduce((m, c) => Math.max(m, c.h), 0) : innerAvailH
  const w = clampSize(reqW ?? fitW, minW, maxW)
  const h = clampSize(reqH ?? fitH, minH, maxH)

  for (let i = 0; i < laid.length; i++) {
    const p = placeChild(laid[i].w, laid[i].h, w, h, rawChildren[i].props || {})
    laid[i].x = p.x
    laid[i].y = p.y
  }
  return { id: node.id || null, kind: "fixed", x: 0, y: 0, w, h, clip: null, zOrder, alpha, transform, shader, children: laid }
}

// Flatten a Render IR tree into world-space absolute boxes for Tier 2 Geometry Oracle comparison!
export function flattenBoxes(ir, ox = 0, oy = 0, parentClip = null, parentAlpha = 1, out = []) {
  const wx = Math.round((ox + ir.x) * 100) / 100
  const wy = Math.round((oy + ir.y) * 100) / 100
  const alpha = Math.round(parentAlpha * (ir.alpha ?? 1) * 1000) / 1000
  let clip = parentClip
  if (ir.clip) {
    const c = [wx + ir.clip[0], wy + ir.clip[1], ir.clip[2], ir.clip[3]]
    clip = parentClip
      ? [
          Math.max(parentClip[0], c[0]),
          Math.max(parentClip[1], c[1]),
          Math.max(0, Math.min(parentClip[0] + parentClip[2], c[0] + c[2]) - Math.max(parentClip[0], c[0])),
          Math.max(0, Math.min(parentClip[1] + parentClip[3], c[1] + c[3]) - Math.max(parentClip[1], c[1])),
        ]
      : c
  }
  out.push({
    id: ir.id,
    kind: ir.kind,
    x: wx,
    y: wy,
    w: Math.round(ir.w * 100) / 100,
    h: Math.round(ir.h * 100) / 100,
    clip,
    zOrder: ir.zOrder || 0,
    alpha,
    transform: ir.transform || null,
    shader: ir.shader || null,
  })
  const sorted = (ir.children || []).slice().sort((a, b) => (a.zOrder || 0) - (b.zOrder || 0))
  for (const ch of sorted) {
    flattenBoxes(ch, wx, wy, clip, alpha, out)
  }
  return out
}
