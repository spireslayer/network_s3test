// Universal lossless decoder for Branchstate SOTA native-grid pixel art (bs_nn_scale)
// and separable run-grid compressed UI/background art (bs_grid).
// Restores exact original RGBA pixels transparently on-the-fly in the browser so both
// WebGL2 GLStage and DOM ScreenUI receive crisp full-resolution images with ZERO extra HF bytes.

export function buildBsImageMetaMap(boot) {
  const nn = boot?.bsNnByCoord
  const grid = boot?.bsGridByCoord
  if ((!nn || !Object.keys(nn).length) && (!grid || !Object.keys(grid).length)) return null
  return { nn: nn || {}, grid: grid || {} }
}

function coordKey(coord) {
  if (!coord) return ""
  if (typeof coord === "string") return coord
  return `${coord[0]}:${coord[1]}:${coord[2]}`
}

async function decodeGridBlob(blob, meta) {
  const [W, H, nc, nr, tw] = meta
  const bmp = await createImageBitmap(blob)
  const srcC = document.createElement("canvas")
  srcC.width = bmp.width
  srcC.height = bmp.height
  const sctx = srcC.getContext("2d", { willReadFrequently: true })
  sctx.drawImage(bmp, 0, 0)
  bmp.close()
  const srcData = sctx.getImageData(0, 0, srcC.width, srcC.height).data
  const sw = srcC.width

  const xr = Math.ceil(W / tw)
  const mapXBase = nr * sw * 4
  const mapYBase = (nr + xr) * sw * 4

  const cx = new Uint16Array(W)
  for (let x = 0; x < W; x++) {
    const o = mapXBase + x * 4
    cx[x] = srcData[o] | (srcData[o + 1] << 8)
  }
  const ry = new Uint16Array(H)
  for (let y = 0; y < H; y++) {
    const o = mapYBase + y * 4
    ry[y] = srcData[o] | (srcData[o + 1] << 8)
  }

  const dstC = document.createElement("canvas")
  dstC.width = W
  dstC.height = H
  const dctx = dstC.getContext("2d")
  const outImg = dctx.createImageData(W, H)
  const dst32 = new Uint32Array(outImg.data.buffer)
  const src32 = new Uint32Array(srcData.buffer)

  for (let y = 0; y < H; y++) {
    const srcRow = ry[y] * sw
    const dstRow = y * W
    for (let x = 0; x < W; x++) {
      dst32[dstRow + x] = src32[srcRow + cx[x]]
    }
  }
  dctx.putImageData(outImg, 0, 0)
  return new Promise((resolve) => dstC.toBlob((b) => resolve(b || blob), "image/png"))
}

async function decodeNnBlob(blob, k) {
  const bmp = await createImageBitmap(blob)
  const dstC = document.createElement("canvas")
  dstC.width = bmp.width * k
  dstC.height = bmp.height * k
  const dctx = dstC.getContext("2d")
  dctx.imageSmoothingEnabled = false
  dctx.drawImage(bmp, 0, 0, dstC.width, dstC.height)
  bmp.close()
  return new Promise((resolve) => dstC.toBlob((b) => resolve(b || blob), "image/png"))
}

export function wrapFetchAssetWithBsDecoder(fetchAsset, boot) {
  const metaMap = buildBsImageMetaMap(boot)
  if (!metaMap) return fetchAsset
  const cache = new Map()
  return (coord) => {
    const k = coordKey(coord)
    const gMeta = metaMap.grid[k]
    const nnK = metaMap.nn[k]
    if (!gMeta && !(nnK > 1)) return fetchAsset(coord)
    if (cache.has(k)) return cache.get(k)
    const p = Promise.resolve(fetchAsset(coord)).then(async (blob) => {
      try {
        if (gMeta) return await decodeGridBlob(blob, gMeta)
        if (nnK > 1) return await decodeNnBlob(blob, nnK)
      } catch {}
      return blob
    })
    cache.set(k, p)
    return p
  }
}
