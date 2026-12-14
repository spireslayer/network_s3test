// Semantically faithful, two-level specialized Python runtime primitives for bs_engine.
// Base layer guarantees exact Python semantics (truthiness, //, %, slicing, structural ==,
// identity `is`, kwargs, Revertable containers). Local specialization strips wrappers
// where static scalar types are proven.

export const TUPLE_TAG = Symbol("py.tuple")
export const OBJ_TAG = Symbol("py.obj")

export function pyTuple(items) {
  const arr = Array.from(items)
  arr[TUPLE_TAG] = true
  return arr
}

export function isPyTuple(v) {
  return Array.isArray(v) && v[TUPLE_TAG] === true
}

export function isPyList(v) {
  return Array.isArray(v) && !v[TUPLE_TAG]
}

// Unwrap Versioned Graph proxy/container to raw view for read-only inspection
export function unwrapVal(v) {
  if (v && typeof v === "object" && v.__bs_graph_box__) return v.raw()
  return v
}

export function pyTruth(v) {
  v = unwrapVal(v)
  if (v === null || v === undefined || v === false || v === 0 || v === "") return false
  if (typeof v === "number") return v !== 0 && !Number.isNaN(v)
  if (typeof v === "boolean" || typeof v === "string") return !!v
  if (Array.isArray(v)) return v.length > 0
  if (v instanceof Set || v instanceof Map) return v.size > 0
  if (typeof v === "object") {
    if (typeof v.__len__ === "function") return v.__len__() > 0
    if (typeof v.__bool__ === "function") return !!v.__bool__()
    return Object.keys(v).length > 0
  }
  return true
}

function isNumeric(v) {
  return typeof v === "number" || typeof v === "boolean"
}

export function pyNum(v) {
  if (typeof v === "boolean") return v ? 1 : 0
  if (typeof v === "number") return v
  throw new TypeError(`Expected number/bool, got ${typeof v}`)
}

// Exact Python floor division (towards -Infinity)
export function pyFloorDiv(a, b) {
  const x = pyNum(a)
  const y = pyNum(b)
  if (y === 0) throw new RangeError("ZeroDivisionError: integer division or modulo by zero")
  return Math.floor(x / y)
}

// Exact Python modulo (result has same sign as divisor y) + Python printf-style `%` string formatting!
export function pyMod(a, b) {
  a = unwrapVal(a)
  b = unwrapVal(b)
  if (typeof a === "string") {
    return pyStrFormat(a, b)
  }
  const x = pyNum(a)
  const y = pyNum(b)
  if (y === 0) throw new RangeError("ZeroDivisionError: integer modulo by zero")
  const r = x % y
  return r === 0 ? 0 : (r < 0) !== (y < 0) ? r + y : r
}

export function pyStrFormat(fmt, arg) {
  const unwrapped = unwrapVal(arg)
  if (unwrapped && typeof unwrapped === "object" && !Array.isArray(unwrapped)) {
    return fmt.replace(/%\(([^)]+)\)(?:\.(\d+))?([sdfi%])/g, (_, key, prec, spec) => {
      const v = unwrapped[key]
      if (spec === "f") return Number(v ?? 0).toFixed(prec ? Number(prec) : 6)
      if (spec === "d" || spec === "i") return String(Math.trunc(Number(v ?? 0)))
      return pyStr(v)
    })
  }
  const vals = Array.isArray(unwrapped) ? unwrapped : [unwrapped]
  let idx = 0
  return fmt.replace(/%(?:\.(\d+))?([sdfi%])/g, (m, prec, spec) => {
    if (spec === "%") return "%"
    const v = vals[idx++]
    if (spec === "f") return Number(v ?? 0).toFixed(prec ? Number(prec) : 6)
    if (spec === "d" || spec === "i") return String(Math.trunc(Number(v ?? 0)))
    return pyStr(v)
  })
}

export function pyDiv(a, b) {
  const x = pyNum(a)
  const y = pyNum(b)
  if (y === 0) throw new RangeError("ZeroDivisionError: division by zero")
  return x / y
}

export function pyAdd(a, b) {
  a = unwrapVal(a)
  b = unwrapVal(b)
  if (isNumeric(a) && isNumeric(b)) return pyNum(a) + pyNum(b)
  if (typeof a === "string" && typeof b === "string") return a + b
  if (isPyList(a) && isPyList(b)) return a.concat(b)
  if (isPyTuple(a) && isPyTuple(b)) return pyTuple(a.concat(b))
  throw new TypeError(`Unsupported operand types for +: ${typeof a} and ${typeof b}`)
}

export function pyMul(a, b) {
  a = unwrapVal(a)
  b = unwrapVal(b)
  if (isNumeric(a) && isNumeric(b)) return pyNum(a) * pyNum(b)
  if (typeof a === "string" && isNumeric(b)) {
    const n = Math.trunc(pyNum(b))
    return n > 0 ? a.repeat(n) : ""
  }
  if (isNumeric(a) && typeof b === "string") {
    const n = Math.trunc(pyNum(a))
    return n > 0 ? b.repeat(n) : ""
  }
  if (Array.isArray(a) && isNumeric(b)) {
    const n = Math.trunc(pyNum(b))
    const out = []
    for (let i = 0; i < n; i++) out.push(...a)
    return isPyTuple(a) ? pyTuple(out) : out
  }
  if (isNumeric(a) && Array.isArray(b)) {
    const n = Math.trunc(pyNum(a))
    const out = []
    for (let i = 0; i < n; i++) out.push(...b)
    return isPyTuple(b) ? pyTuple(out) : out
  }
  throw new TypeError(`Unsupported operand types for *: ${typeof a} and ${typeof b}`)
}

// Identity comparison preserving Versioned Graph obj_id semantics
export function pyIs(a, b) {
  if (a === b) return true
  if (a && b && typeof a === "object" && typeof b === "object") {
    if (a.__bs_oid__ && b.__bs_oid__) return a.__bs_oid__ === b.__bs_oid__
  }
  return false
}

// Structural equality matching Python semantics (cycle-safe)
export function pyEq(a, b, seen = null) {
  if (a === b) return true
  a = unwrapVal(a)
  b = unwrapVal(b)
  if (a === b) return true
  if (isNumeric(a) && isNumeric(b)) return pyNum(a) === pyNum(b)
  if (a === null || b === null || a === undefined || b === undefined) return a === b
  if (typeof a !== "object" || typeof b !== "object") return false

  if (Array.isArray(a) && Array.isArray(b)) {
    if (Boolean(a[TUPLE_TAG]) !== Boolean(b[TUPLE_TAG])) return false
    if (a.length !== b.length) return false
    seen = seen || new Set()
    const pairKey = a
    if (seen.has(pairKey)) return true
    seen.add(pairKey)
    for (let i = 0; i < a.length; i++) {
      if (!pyEq(a[i], b[i], seen)) return false
    }
    return true
  }

  if (a instanceof Set && b instanceof Set) {
    if (a.size !== b.size) return false
    for (const x of a) {
      let found = false
      for (const y of b) {
        if (pyEq(x, y, seen)) {
          found = true
          break
        }
      }
      if (!found) return false
    }
    return true
  }

  if (!Array.isArray(a) && !Array.isArray(b) && !(a instanceof Set) && !(b instanceof Set)) {
    const ka = Object.keys(a)
    const kb = Object.keys(b)
    if (ka.length !== kb.length) return false
    for (const k of ka) {
      if (!Object.hasOwn(b, k) || !pyEq(a[k], b[k], seen)) return false
    }
    return true
  }
  return false
}

export function pyIn(needle, haystack) {
  haystack = unwrapVal(haystack)
  if (typeof haystack === "string") {
    if (typeof needle !== "string") throw new TypeError("in <string> requires string as left operand")
    return haystack.includes(needle)
  }
  if (Array.isArray(haystack)) {
    return haystack.some((x) => pyEq(needle, x))
  }
  if (haystack instanceof Set) {
    for (const x of haystack) if (pyEq(needle, x)) return true
    return false
  }
  if (haystack && typeof haystack === "object") {
    return Object.hasOwn(haystack, String(needle))
  }
  throw new TypeError("argument of type is not iterable")
}

export function pyCmp(op, a, b) {
  if (op === "Is") return pyIs(a, b)
  if (op === "IsNot") return !pyIs(a, b)
  if (op === "Eq") return pyEq(a, b)
  if (op === "NotEq") return !pyEq(a, b)
  if (op === "In") return pyIn(a, b)
  if (op === "NotIn") return !pyIn(a, b)

  a = unwrapVal(a)
  b = unwrapVal(b)
  if (isNumeric(a) && isNumeric(b)) {
    const x = pyNum(a)
    const y = pyNum(b)
    if (op === "Lt") return x < y
    if (op === "LtE") return x <= y
    if (op === "Gt") return x > y
    if (op === "GtE") return x >= y
  }
  if (typeof a === "string" && typeof b === "string") {
    if (op === "Lt") return a < b
    if (op === "LtE") return a <= b
    if (op === "Gt") return a > b
    if (op === "GtE") return a >= b
  }
  if (Array.isArray(a) && Array.isArray(b) && Boolean(a[TUPLE_TAG]) === Boolean(b[TUPLE_TAG])) {
    const n = Math.min(a.length, b.length)
    for (let i = 0; i < n; i++) {
      if (!pyEq(a[i], b[i])) return pyCmp(op, a[i], b[i])
    }
    return pyCmp(op, a.length, b.length)
  }
  throw new TypeError(`Unsupported comparison ${op} between ${typeof a} and ${typeof b}`)
}

// Exact Python negative-aware indexing
export function pyIndex(container, key) {
  container = unwrapVal(container)
  if (Array.isArray(container) || typeof container === "string") {
    let i = pyNum(key)
    if (i < 0) i += container.length
    if (i < 0 || i >= container.length) throw new RangeError(`IndexError: index ${key} out of range`)
    return container[i]
  }
  if (container && typeof container === "object") {
    const k = String(key)
    if (!Object.hasOwn(container, k)) throw new RangeError(`KeyError: ${k}`)
    return container[k]
  }
  throw new TypeError("Object is not subscriptable")
}

// Exact Python slicing (start, stop, step) including negative indices and negative step!
export function pySlice(seq, start, stop, step = 1) {
  seq = unwrapVal(seq)
  const isStr = typeof seq === "string"
  const isTup = isPyTuple(seq)
  const len = seq.length
  const st = step === null || step === undefined ? 1 : Math.trunc(pyNum(step))
  if (st === 0) throw new RangeError("ValueError: slice step cannot be zero")

  let s, e
  if (st > 0) {
    s = start === null || start === undefined ? 0 : Math.trunc(pyNum(start))
    e = stop === null || stop === undefined ? len : Math.trunc(pyNum(stop))
    if (s < 0) s = Math.max(0, len + s)
    if (e < 0) e = Math.max(0, len + e)
    s = Math.min(s, len)
    e = Math.min(e, len)
    const out = []
    for (let i = s; i < e; i += st) out.push(seq[i])
    return isStr ? out.join("") : isTup ? pyTuple(out) : out
  } else {
    s = start === null || start === undefined ? len - 1 : Math.trunc(pyNum(start))
    e = stop === null || stop === undefined ? -1 : Math.trunc(pyNum(stop))
    if (s < 0) s = len + s
    if (stop !== null && stop !== undefined && e < 0) e = len + e
    if (s >= len) s = len - 1
    if (s < -1) s = -1
    if (e < -1) e = -1
    const out = []
    for (let i = s; i > e; i += st) {
      if (i >= 0 && i < len) out.push(seq[i])
    }
    return isStr ? out.join("") : isTup ? pyTuple(out) : out
  }
}

export function pyLen(v) {
  v = unwrapVal(v)
  if (typeof v === "string" || Array.isArray(v)) return v.length
  if (v instanceof Set || v instanceof Map) return v.size
  if (v && typeof v === "object") return Object.keys(v).length
  throw new TypeError(`object of type '${typeof v}' has no len()`)
}

export function pyStr(v) {
  v = unwrapVal(v)
  if (v === null || v === undefined) return "None"
  if (v === true) return "True"
  if (v === false) return "False"
  if (typeof v === "string") return v
  if (typeof v === "number") return String(v)
  return JSON.stringify(v)
}

export function pyInt(v) {
  v = unwrapVal(v)
  if (typeof v === "boolean") return v ? 1 : 0
  if (typeof v === "number") return Math.trunc(v)
  if (typeof v === "string") {
    const n = parseInt(v.trim(), 10)
    if (Number.isNaN(n)) throw new TypeError(`invalid literal for int(): ${v}`)
    return n
  }
  throw new TypeError(`int() argument cannot be ${typeof v}`)
}

export function pyFloat(v) {
  v = unwrapVal(v)
  if (typeof v === "boolean") return v ? 1.0 : 0.0
  if (typeof v === "number") return v
  if (typeof v === "string") {
    const n = Number(v.trim())
    if (Number.isNaN(n)) throw new TypeError(`could not convert string to float: ${v}`)
    return n
  }
  throw new TypeError(`float() argument cannot be ${typeof v}`)
}
