# Binary Ephemeris & WebGL2 `.orb` Format Specification (v2.0)

## 1. Hybrid Ephemeris Packs (`.eph` and `.ca.eph`)

Hybrid packs pair a padded JSON header with a tightly aligned raw IEEE-754 binary body:

1. **Header Length:** 4 bytes (`uint32`, little-endian) indicating the byte length of the JSON header.
2. **JSON Header:** Metadata, schema, and point-indexed satellite LUT, padded with trailing spaces so `4 + len(json_bytes)` is divisible by:
   - **`4`** for `float32` visual packs (`.eph`, `stride = 3`, `["x", "y", "z"]`), or
   - **`8`** for `float64` precision conjunction packs (`.ca.eph`, `stride = 6`, `["x", "y", "z", "vx", "vy", "vz"]`).
3. **Binary Body:**
   - `.eph` (`Float32Array`, `stride = 3`): `[x0, y0, z0, x1, y1, z1, ...]` (strictly visual).
   - `.ca.eph` (`Float64Array`, `stride = 6`): `[x0, y0, z0, vx0, vy0, vz0, ...]` (precision conjunction screening via $C^1$ cubic Hermite interpolation).

```json
{
  "version": 1,
  "precision": "float32",
  "startTime": "2026-01-19T12:00:00Z",
  "endTime": "2026-01-19T13:59:00Z",
  "stepSize": 60,
  "stride": 3,
  "fields": ["x", "y", "z"],
  "satellites": {
    "25544": { "offset": 0, "count": 120 },
    "40001": { "offset": 120, "count": 120 }
  }
}
```

- `endTime` is inclusive (`startTime + (count - 1) * stepSize`).
- Offsets are strictly point-indexed (`start_index = satellites[id].offset * stride`).
- `backend/go-precompute` emits `.eph` and `.ca.eph` directly via pre-truncated `os.File.WriteAt` shard buffers (`DefaultShardSats = 128`, or prefix-summed compacted offsets when `-allow-partial=true`). Pass `-precision both` to generate both packs sequentially.

---

## 2. WebGL2 `40 B/obj` Split-Cycle Secular-$J_2$ `.orb` VBO Layout

For `1,000,000`-object background visualization plus a `100,000`-slot Tier `(b)` breakup cloud reserve (`ORB_MAX_CAPACITY = 1_100_000`, `44,000,000 B` = `41.9617 MiB` VRAM):

### 2.1 Primary Buffer (`32 B/obj`, `35,200,000 B`)
- `location = 0` (`vec4 aOrb0`, `gl.FLOAT`, stride `32`, offset `0`): `[a_km, e, inc_rad, raan0_rad]`
- `location = 1` (`vec3 aOrb1`, `gl.FLOAT`, stride `32`, offset `16`): `[argp0_rad, M0_cyc_hi, fM_cyc_hi]`
- `location = 3` (`uint aPackedFlags`, `gl.vertexAttribIPointer`, `gl.UNSIGNED_INT`, stride `32`, offset `28`):
  - Bits `[0..1]`: `orbitClass` (`0=LEO, 1=MEO, 2=GEO, 3=HEO`)
  - Bits `[2..4]`: `generation` (`0..3`)
  - Bits `[5..7]`: `sourcePool` (`0=MASTER_ORDEM_1M, 1=TIER_B_BREAKUP_CLOUD`)
  - Bits `[8..17]`: `altBin50km` (`0..797`)
  - Bits `[18..31]`: `qChi` (quantized `log10(A/m)` in `[0..16383]`, packed with `>>> 0` and unpacked with `>>> 18`)

### 2.2 Phase-Lo Buffer (`8 B/obj`, `8,800,000 B`)
- `location = 2` (`vec2 aPhaseLo`, `gl.FLOAT`, stride `8`, offset `0`): `[fM_cyc_lo, M0_cyc_lo]`

### 2.3 Host-Only `anchorPhaseF64` Buffer (`48 B/obj`, `52,800,000 B`)
- `[raan0_anchor_rad, argp0_anchor_rad, M0_cyc_anchor, raanDot_f64_rad_s, argpDot_f64_rad_s, fM_cyc_f64_s]`
- Enables single-rounding multi-year epoch re-basing with zero `float32` element quantization drift.

### 2.4 `std140` `64 B` Uniform Blocks
- Binding `0` (`CameraUBO`, `64 B`): `mat4 uViewProj`
- Binding `1` (`SecularJ2Uniforms`, `64 B`):
  - Bytes `[0..15]`: `vec4 uDtSplit` (`uDtA, uDtB, uDtC, uDtD`, Veltkamp 11-bit split elapsed seconds)
  - Bytes `[16..31]`: `vec4 uRenderParams` (`uPixelScale, uPointSizeMin, uPointSizeMax, uBaseAlpha`)
  - Bytes `[32..47]`: `uvec4 uFilterAndStride` (`uFilterMask, uBackgroundStride, uSelectedIndex, uColorEncodingMode`, with `UNSELECTED_ORB_INDEX = 0xFFFFFFFF`)
  - Bytes `[48..63]`: `vec4 uViewportAndTime` (`viewportWidthPx, viewportHeightPx, devicePixelRatio, rebaseGeneration`)

---

## 3. Five-Partition Canonical Catalog IDs (`KG-1-06`)

| Partition | Canonical ID Range | Purpose |
| :--- | :--- | :--- |
| 1 | `1 .. 99,999` | Standard 5-digit NORAD catalog numbers |
| 2 | `100,000 .. 339,999` | Space-Track Alpha-5 (`A0000`–`Z9999` excl. `I`, `O`) |
| 3 | `340,000 .. 999,999` | Extended 6-digit OMM / mega-shell synthetic IDs |
| 4 | `1,000,000 .. 2,099,999` | WebGL2 `.orb` field (`1,000,000..1,999,999` background + `2,000,000..2,099,999` Tier `(b)` cloud reserve) |
| 5 | `>= 10,000,000` | Foreground Tier `(a)` SGP4-screened live `G1..G3` breakup fragments |
