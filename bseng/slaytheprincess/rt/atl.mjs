// General Ren'Py ATL (Animation and Transformation Language) timeline evaluator.
// Supports linear/ease/easein/easeout/quad/cubic/quint/circ warpers, repeat, parallel,
// choice, block, pause, time, shader uniforms, and all numeric transform properties.

export function evalWarper(name, t) {
  t = Math.max(0, Math.min(1, t))
  switch (name) {
    case "ease":
    case "easein_sine":
    case "easeout_sine":
      return 0.5 - Math.cos(t * Math.PI) * 0.5
    case "easein":
    case "easein_quad":
      return t * t
    case "easeout":
    case "easeout_quad":
      return 1 - (1 - t) * (1 - t)
    case "easein_cubic":
      return t * t * t
    case "easeout_cubic":
      return 1 - Math.pow(1 - t, 3)
    case "easein_quint":
      return Math.pow(t, 5)
    case "easeout_quint":
      return 1 - Math.pow(1 - t, 5)
    case "easein_circ":
      return 1 - Math.sqrt(Math.max(0, 1 - t * t))
    case "easeout_circ":
      return Math.sqrt(Math.max(0, 1 - (t - 1) * (t - 1)))
    default:
      return t
  }
}

function normalizeSteps(rawSteps) {
  const out = []
  let hasRepeat = false
  let repeatCount = null
  for (const st of rawSteps || []) {
    if (!st) continue
    if (st.op === "repeat") {
      hasRepeat = true
      if (typeof st.n === "number") repeatCount = st.n
      continue
    }
    if (st.op === "set" || st.op === "step") {
      const rawD = st.d ?? st.dur ?? 0
      const dur = typeof rawD === "number" ? rawD * 1000 : 0
      out.push({
        op: "step",
        dur,
        warper: st.w || st.warper || "linear",
        props: st.p || st.props || {},
      })
    } else if (st.op === "parallel" && Array.isArray(st.b)) {
      out.push({ op: "parallel", blocks: st.b })
    } else if (st.op === "block" && Array.isArray(st.b)) {
      out.push({ op: "block", block: st.b })
    } else if (st.op === "choice" && Array.isArray(st.c) && st.c.length) {
      out.push({ op: "choice", choices: st.c })
    } else if (st.op === "time" && typeof st.t === "number") {
      out.push({ op: "time", t: st.t * 1000 })
    }
  }
  return { steps: out, hasRepeat, repeatCount }
}

function blockDuration(rawSteps) {
  const { steps } = normalizeSteps(rawSteps)
  let total = 0
  for (const st of steps) {
    if (st.op === "step") total += st.dur
    else if (st.op === "block") total += blockDuration(st.block)
    else if (st.op === "parallel") {
      let mx = 0
      for (const b of st.blocks) mx = Math.max(mx, blockDuration(b))
      total += mx
    } else if (st.op === "choice" && st.choices.length) {
      total += blockDuration(st.choices[0][1])
    } else if (st.op === "time") {
      total = Math.max(total, st.t)
    }
  }
  return total
}

export function evalAtlBlock(rawSteps, elapsedMs, outProps, outUniforms, seed = 0) {
  let shader = null
  if (!rawSteps || !rawSteps.length) return shader
  const { steps, hasRepeat, repeatCount } = normalizeSteps(rawSteps)
  const totalDur = blockDuration(rawSteps)

  let t = Math.max(0, elapsedMs)
  if (hasRepeat && totalDur > 0) {
    if (repeatCount != null && t >= totalDur * repeatCount) {
      t = totalDur
    } else {
      t = t % totalDur
    }
  }

  for (const st of steps) {
    if (st.op === "step") {
      const p = st.props || {}
      if (typeof p.shader === "string") shader = p.shader
      if (st.dur <= 0) {
        for (const [k, v] of Object.entries(p)) {
          if (k === "shader") continue
          if (k.startsWith("u_") && typeof v === "number") outUniforms[k] = v
          else if (typeof v === "number") outProps[k] = v
        }
        continue
      }
      if (t <= 0) break
      const f = evalWarper(st.warper, Math.min(1, t / st.dur))
      for (const [k, v] of Object.entries(p)) {
        if (k === "shader" || typeof v !== "number") continue
        if (k.startsWith("u_")) {
          const prev = outUniforms[k] ?? 0
          outUniforms[k] = prev + (v - prev) * f
        } else {
          const prev = outProps[k] ?? (k === "alpha" || k.includes("zoom") ? 1 : 0)
          outProps[k] = prev + (v - prev) * f
        }
      }
      t -= st.dur
    } else if (st.op === "block") {
      const sh = evalAtlBlock(st.block, t, outProps, outUniforms, seed)
      if (sh) shader = sh
      t -= blockDuration(st.block)
    } else if (st.op === "parallel") {
      let mx = 0
      for (const b of st.blocks) {
        const sh = evalAtlBlock(b, t, outProps, outUniforms, seed)
        if (sh) shader = sh
        mx = Math.max(mx, blockDuration(b))
      }
      t -= mx
    } else if (st.op === "choice" && st.choices.length) {
      const idx = Math.abs(Math.floor(seed)) % st.choices.length
      const chosen = st.choices[idx][1]
      const sh = evalAtlBlock(chosen, t, outProps, outUniforms, seed + 1)
      if (sh) shader = sh
      t -= blockDuration(chosen)
    } else if (st.op === "time") {
      if (elapsedMs < st.t) break
    }
  }
  return shader
}
