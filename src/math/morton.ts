/**
 * Morton Code (Z-Order Curve) Encoder
 *
 * Converts 3D ECI coordinates into a 30-bit integer key for spatial indexing.
 * Coordinates are quantized over [-50,000, +50,000] km into 10 bits (0..1023) per axis.
 */

export const WORLD_MIN = -50000;  // km (beyond GEO + margin)
export const WORLD_MAX = 50000;   // km
export const WORLD_RANGE = WORLD_MAX - WORLD_MIN;
export const RESOLUTION_BITS = 10;  // 2^10 = 1024 cells per axis
export const MAX_COORD = (1 << RESOLUTION_BITS) - 1;  // 1023
export const CELL_SIZE_KM = WORLD_RANGE / (MAX_COORD + 1); // 97.65625 km

/**
 * Expand a 10-bit integer into 30 bits by inserting 2 zeros after each bit.
 */
function expandBits(x: number): number {
    x = (x | (x << 16)) & 0x030000FF;
    x = (x | (x << 8)) & 0x0300F00F;
    x = (x | (x << 4)) & 0x030C30C3;
    x = (x | (x << 2)) & 0x09249249;
    return x;
}

/**
 * Compact every 3rd bit of a 30-bit Morton code back into a 10-bit grid coordinate [0, MAX_COORD].
 * Exact bit-level inverse of expandBits for all 10-bit integers.
 */
export function compactBits(x: number): number {
    x &= 0x09249249;
    x = (x | (x >>> 2)) & 0x030C30C3;
    x = (x | (x >>> 4)) & 0x0300F00F;
    x = (x | (x >>> 8)) & 0x030000FF;
    x = (x | (x >>> 16)) & 0x000003FF;
    return x;
}

/**
 * Decode a 30-bit Morton code into its exact 10-bit quantized grid coordinates [ix, iy, iz].
 * Exact 1:1 inverse of encodeQuantizedMorton(ix, iy, iz) for all coordinates in [0, MAX_COORD].
 */
export function decodeMorton3(code: number): [number, number, number] {
    return [
        compactBits(code),
        compactBits(code >>> 1),
        compactBits(code >>> 2)
    ];
}

/**
 * Quantize a single ECI coordinate axis (km) to [0, MAX_COORD] using exact dyadic CELL_SIZE_KM (97.65625 km)
 * with exact cell-edge verification so edge_k - 1 ULP maps strictly to k - 1 and edge_k maps to k.
 * Returns -1 for non-finite values (NaN / Infinity) and clamps +50000.0 -> 1023.
 */
export function quantizeAxis(val: number): number {
    if (!Number.isFinite(val)) {
        return -1;
    }
    if (val <= WORLD_MIN) return 0;
    if (val >= WORLD_MAX) return MAX_COORD;
    let q = Math.floor((val - WORLD_MIN) / CELL_SIZE_KM);
    if (q > 0 && WORLD_MIN + q * CELL_SIZE_KM > val) {
        q--;
    }
    return q > MAX_COORD ? MAX_COORD : q;
}

/**
 * Encode pre-quantized 10-bit integer grid coordinates into a 30-bit Morton code.
 */
export function encodeQuantizedMorton(ix: number, iy: number, iz: number): number {
    const cx = !Number.isFinite(ix) || ix < 0 ? 0 : ix > MAX_COORD ? MAX_COORD : ix | 0;
    const cy = !Number.isFinite(iy) || iy < 0 ? 0 : iy > MAX_COORD ? MAX_COORD : iy | 0;
    const cz = !Number.isFinite(iz) || iz < 0 ? 0 : iz > MAX_COORD ? MAX_COORD : iz | 0;
    return (expandBits(cz) << 2) | (expandBits(cy) << 1) | expandBits(cx);
}

/**
 * Encode a 3D ECI point (km) into a 30-bit Morton Code.
 */
export function encodeMorton3(x: number, y: number, z: number): number {
    const ix = quantizeAxis(x);
    const iy = quantizeAxis(y);
    const iz = quantizeAxis(z);
    return encodeQuantizedMorton(ix, iy, iz);
}

/**
 * Batch encode a flat array of positions [x0, y0, z0, ...] into Morton codes.
 */
export function encodeMortonBatch(positions: Float32Array | Float64Array, codes: Uint32Array): void {
    const count = codes.length;
    for (let i = 0; i < count; i++) {
        const base = i * 3;
        codes[i] = encodeMorton3(positions[base], positions[base + 1], positions[base + 2]);
    }
}

export const BOUNDS = {
    min: WORLD_MIN,
    max: WORLD_MAX,
    resolution: RESOLUTION_BITS
};
