import type { Vector3D } from '../types/aerospace';

/**
 * CPU mirror of `src/shaders/secularJ2Points.vert.ts` (GLSL ES 3.00).
 *
 * Numerical precision notes (DEF-055, DEF-056, DEF-057):
 * - Incremental split-cycle folding via IEEE-754 ties-to-even `roundEvenF32` prevents
 *   2-bit fractional sum growth (DEF-056 LOW-01).
 * - Uses identical small sub-term summation order as the GLSL vertex shader.
 * - Sampled empirical max residual across the verification grid:
 *     <= 0.0216-0.0255 km (1-orbit) and <= 0.0381 km (multi-year),
 *   compared to theoretical 6-step binary32 adversarial ULP upper bounds of
 *     ~0.0675 km (GEO) / ~0.0857 km (Tundra apogee) (DEF-057 MED-01).
 * - Symmetric centered 4-iteration Halley solver with E_0 = (e > 0.5) ? ((M < 0) ? -PI : PI) : M
 *   (DEF-055 MED-02) and half-angle / Sterbenz perifocal projection (DEF-055 MED-01).
 */

export const ORB_MAX_CAPACITY = 1_100_000;
export const ORB_BACKGROUND_1M_COUNT = 1_000_000;
export const ORB_TIER_B_RESERVE_OFFSET = 1_000_000;
export const ORB_TIER_B_RESERVE_CAPACITY = 100_000;
export const UNSELECTED_ORB_INDEX = 0xFFFFFFFF; // 4294967295u sentinel for uSelectedIndex
export type OrbColorEncodingMode = 0 | 1 | 2;   // 0=ORBIT_CLASS_OKABE_ITO, 1=ALTITUDE_DENSITY_CIVIDIS, 2=GENERATION_LINEAGE

export const WGS72_MU_F32 = Math.fround(398600.8);
export const WGS72_RE_F32 = Math.fround(6378.135);
export const WGS72_J2_F32 = Math.fround(0.001082616);
export const TWO_PI_HI_F32 = Math.fround(6.2831854820251465);
export const TWO_PI_LO_F32 = Math.fround(-1.7484555315695208e-7);

const WGS72_MU_F64 = 398600.8;
const WGS72_RE_F64 = 6378.135;
const WGS72_J2_F64 = 0.001082616;
const TWO_PI_F64 = 2.0 * Math.PI;
const PI_F32 = Math.fround(3.141592653589793);

export interface OrbRecordInput {
    aKm: number;
    ecc: number;
    incRad: number;
    raan0Rad: number;
    argp0Rad: number;
    meanAnomaly0Rad: number;
    orbitClass: 0 | 1 | 2 | 3;
    generation: 0 | 1 | 2 | 3;
    sourcePool: 0 | 1;
    altBin50km: number;
    log10AreaToMass: number;
}

/**
 * Exact IEEE-754 ties-to-even rounding matching GLSL ES 3.00 §8.3 `roundEven(x)`.
 */
export function roundEvenF32(xF32: number): number {
    const x = Math.fround(xF32);
    const r = Math.round(x); // JS Math.round ties toward +Infinity
    if (Math.abs(x - r) === 0.5 && (r & 1) !== 0) {
        return Math.fround(r - 1);
    }
    return Math.fround(r);
}

/**
 * Exact 12-bit Veltkamp float32 splitter using multiplier 4097.0 (2^12 + 1).
 * Leaves 24 - 12 = 12 exact mantissa bits in `hiF32`, so `hiF32 * uDt_k`
 * (12 + 11 = 23 <= 24 bits) incurs zero float32 rounding error.
 */
export function veltkampSplit12F32(valF64: number): [hiF32: number, loF32: number] {
    const xf = Math.fround(valF64);
    const c = Math.fround(4097.0 * xf);
    const hi = Math.fround(c - Math.fround(c - xf));
    const lo = Math.fround(valF64 - hi);
    return [hi, lo];
}

/**
 * Pack orbital attributes into an unsigned 32-bit integer matching `aPackedFlags`.
 * Terminates with `>>> 0` so bit 31 never yields a negative signed JS integer.
 */
export function packOrbitalFlags(
    input: Pick<OrbRecordInput, 'orbitClass' | 'generation' | 'sourcePool' | 'altBin50km' | 'log10AreaToMass'>
): number {
    const qChi = Math.round(Math.min(1, Math.max(0, (input.log10AreaToMass + 3.5) / 5.5)) * 16383);
    const orbitClassBits = input.orbitClass & 0x3;
    const generationBits = (input.generation & 0x7) << 2;
    const sourcePoolBits = (input.sourcePool & 0x7) << 5;
    const altBinBits = (Math.max(0, Math.min(1023, Math.floor(input.altBin50km))) & 0x3FF) << 8;
    const qChiBits = ((qChi & 0x3FFF) << 18) >>> 0;
    return (orbitClassBits | generationBits | sourcePoolBits | altBinBits | qChiBits) >>> 0;
}

/**
 * Unpack an unsigned 32-bit `aPackedFlags` value using unsigned `>>> 18`.
 */
export function unpackOrbitalFlags(packedUint32: number): {
    orbitClass: 0 | 1 | 2 | 3;
    generation: 0 | 1 | 2 | 3;
    sourcePool: 0 | 1;
    altBin50km: number;
    log10AreaToMass: number;
} {
    const u = packedUint32 >>> 0;
    const orbitClass = (u & 0x3) as 0 | 1 | 2 | 3;
    const generation = ((u >>> 2) & 0x7) as 0 | 1 | 2 | 3;
    const sourcePool = ((u >>> 5) & 0x7) as 0 | 1;
    const altBin50km = (u >>> 8) & 0x3FF;
    const qChi = (u >>> 18) & 0x3FFF;
    const log10AreaToMass = (qChi / 16383) * 5.5 - 3.5;
    return {
        orbitClass,
        generation,
        sourcePool,
        altBin50km,
        log10AreaToMass
    };
}

/**
 * Precompute secular-J2 cycle rates in float64, split via Veltkamp 12-bit splitting,
 * and write the 40 B/obj VBO layout (plus optional 6-float64 `anchorPhaseF64` row).
 */
export function writeOrbRecord(
    primaryF32: Float32Array,
    primaryU32: Uint32Array,
    phaseLoF32: Float32Array,
    index: number,
    record: OrbRecordInput,
    anchorPhaseF64?: Float64Array
): void {
    const a = record.aKm;
    const e = record.ecc;
    const inc = record.incRad;

    const n0 = Math.sqrt(WGS72_MU_F64 / (a * a * a));
    const oneMinusE2 = 1.0 - e * e;
    const p = a * oneMinusE2;
    const reOverP = WGS72_RE_F64 / p;
    const cosI = Math.cos(inc);
    const kJ2 = WGS72_J2_F64 * (reOverP * reOverP) * n0;

    const raanDotF64 = -1.5 * kJ2 * cosI;
    const argpDotF64 = 0.75 * kJ2 * (5.0 * cosI * cosI - 1.0);
    const mDotF64 = n0 + 0.75 * kJ2 * Math.sqrt(oneMinusE2) * (3.0 * cosI * cosI - 1.0);
    const fMCycF64 = mDotF64 / TWO_PI_F64;

    const m0CycRaw = record.meanAnomaly0Rad / TWO_PI_F64;
    const m0Cyc = m0CycRaw - Math.round(m0CycRaw);

    const [m0CycHi, m0CycLo] = veltkampSplit12F32(m0Cyc);
    const [fMCycHi, fMCycLo] = veltkampSplit12F32(fMCycF64);

    const b8 = index * 8;
    primaryF32[b8] = Math.fround(a);
    primaryF32[b8 + 1] = Math.fround(e);
    primaryF32[b8 + 2] = Math.fround(inc);
    primaryF32[b8 + 3] = Math.fround(record.raan0Rad);
    primaryF32[b8 + 4] = Math.fround(record.argp0Rad);
    primaryF32[b8 + 5] = m0CycHi;
    primaryF32[b8 + 6] = fMCycHi;
    primaryU32[b8 + 7] = packOrbitalFlags(record);

    const b2 = index * 2;
    phaseLoF32[b2] = fMCycLo;
    phaseLoF32[b2 + 1] = m0CycLo;

    if (anchorPhaseF64) {
        const b6 = index * 6;
        anchorPhaseF64[b6] = record.raan0Rad;
        anchorPhaseF64[b6 + 1] = record.argp0Rad;
        anchorPhaseF64[b6 + 2] = m0Cyc;
        anchorPhaseF64[b6 + 3] = raanDotF64;
        anchorPhaseF64[b6 + 4] = argpDotF64;
        anchorPhaseF64[b6 + 5] = fMCycF64;
    }
}

/**
 * Exact `Math.fround` + `roundEvenF32` mirror of `src/shaders/secularJ2Points.vert.ts`.
 */
export function evaluateSecularJ2GpuMirror(
    primaryF32: Float32Array,
    phaseLoF32: Float32Array,
    index: number,
    dtSplit4: readonly [number, number, number, number],
    outTemeKm?: Vector3D
): { temeKm: Vector3D; sceneXzyKm: Vector3D; wrappedMeanAnomalyRad: number } {
    const f = Math.fround;
    const b8 = index * 8;
    const b2 = index * 2;

    const a = f(primaryF32[b8]);
    const e = f(primaryF32[b8 + 1]);
    const inc = f(primaryF32[b8 + 2]);
    const raan0 = f(primaryF32[b8 + 3]);
    const argp0 = f(primaryF32[b8 + 4]);
    const M0_hi = f(primaryF32[b8 + 5]);
    const fM_hi = f(primaryF32[b8 + 6]);
    const fM_lo = f(phaseLoF32[b2]);
    const M0_lo = f(phaseLoF32[b2 + 1]);

    const dtA = f(dtSplit4[0]);
    const dtB = f(dtSplit4[1]);
    const dtC = f(dtSplit4[2]);
    const dtD = f(dtSplit4[3]);

    // 1. Secular node & perigee drift (dt = ((dtA + dtB) + dtC) + dtD)
    const dt = f(f(f(dtA + dtB) + dtC) + dtD);
    const invA = f(1.0 / a);
    const n0 = f(Math.sqrt(f(f(f(WGS72_MU_F32 * invA) * invA) * invA)));
    const oneMinusE2 = f(f(1.0 - e) * f(1.0 + e));
    const p = f(a * oneMinusE2);
    const reOverP = f(WGS72_RE_F32 / p);
    const cosI = f(Math.cos(inc));
    const sinI = f(Math.sin(inc));
    const kJ2 = f(f(WGS72_J2_F32 * f(reOverP * reOverP)) * n0);
    const raan = f(raan0 - f(f(f(f(1.5) * kJ2) * cosI) * dt));
    const argp = f(argp0 + f(f(f(f(0.75) * kJ2) * f(f(f(5.0) * f(cosI * cosI)) - 1.0)) * dt));

    // 2. Incremental Veltkamp split-cycle folding via IEEE-754 ties-to-even roundEvenF32 (DEF-056 LOW-01)
    const pA = f(fM_hi * dtA); let c = f(pA - roundEvenF32(pA));
    const pB = f(fM_hi * dtB); c = f(c + f(pB - roundEvenF32(pB))); c = f(c - roundEvenF32(c));
    const pC = f(fM_hi * dtC); c = f(c + f(pC - roundEvenF32(pC))); c = f(c - roundEvenF32(c));
    const pD = f(fM_hi * dtD); c = f(c + f(pD - roundEvenF32(pD))); c = f(c - roundEvenF32(c));
    const pLo = f(fM_lo * dt); c = f(c + f(pLo - roundEvenF32(pLo))); c = f(c - roundEvenF32(c));
    c = f(c + M0_hi);          c = f(c - roundEvenF32(c));
    c = f(c + M0_lo);          c = f(c - roundEvenF32(c));
    const M = f(f(c * TWO_PI_HI_F32) + f(c * TWO_PI_LO_F32));

    // 3. Symmetric centered 4-iteration third-order Halley solver (DEF-055 MED-02)
    let E = e > 0.5 ? (M < 0.0 ? -PI_F32 : PI_F32) : M;
    for (let iter = 0; iter < 4; ++iter) {
        const sE = f(Math.sin(E));
        const cE = f(Math.cos(E));
        const fv = f(f(E - M) - f(e * sE));
        const fp = f(1.0 - f(e * cE));
        const fpp = f(e * sE);
        const num = f(f(2.0 * fv) * fp);
        const den = f(f(f(2.0 * fp) * fp) - f(fv * fpp));
        E = f(E - f(num / den));
    }

    // 4. Cancellation-free half-angle + Sterbenz perifocal projection (DEF-055 MED-01)
    const sh = f(Math.sin(f(0.5 * E)));
    const ce = Math.abs(E) < 1.0
        ? f(f(1.0 - e) - f(f(2.0 * sh) * sh))
        : f(f(Math.cos(E)) - e);
    const xp = f(a * ce);
    const yp = f(f(a * f(Math.sqrt(oneMinusE2))) * f(Math.sin(E)));

    // 5. Perifocal -> TEME ECI -> Three.js right-handed (x, z, -y)
    const cosO = f(Math.cos(raan));
    const sinO = f(Math.sin(raan));
    const cosW = f(Math.cos(argp));
    const sinW = f(Math.sin(argp));
    const px = f(f(cosO * cosW) - f(f(sinO * sinW) * cosI));
    const qx = f(f(-cosO * sinW) - f(f(sinO * cosW) * cosI));
    const py = f(f(sinO * cosW) + f(f(cosO * sinW) * cosI));
    const qy = f(f(-sinO * sinW) + f(f(cosO * cosW) * cosI));
    const pz = f(sinW * sinI);
    const qz = f(cosW * sinI);

    const tx = f(f(px * xp) + f(qx * yp));
    const ty = f(f(py * xp) + f(qy * yp));
    const tz = f(f(pz * xp) + f(qz * yp));

    const temeKm: Vector3D = outTemeKm ?? { x: 0, y: 0, z: 0 };
    temeKm.x = tx;
    temeKm.y = ty;
    temeKm.z = tz;

    return {
        temeKm,
        sceneXzyKm: { x: tx, y: tz, z: -ty },
        wrappedMeanAnomalyRad: M
    };
}

/**
 * Float64 reference secular-J2 oracle: returns TEME ECI position in km
 * ({ x, y, z } matching evaluateSecularJ2GpuMirror(...).temeKm within <= 0.05 km).
 */
export function propagateSecularJ2Float64Reference(
    record: Pick<OrbRecordInput, 'aKm' | 'ecc' | 'incRad' | 'raan0Rad' | 'argp0Rad' | 'meanAnomaly0Rad'>,
    dtSec: number
): Vector3D {
    const a = record.aKm;
    const e = record.ecc;
    const inc = record.incRad;

    const n0 = Math.sqrt(WGS72_MU_F64 / (a * a * a));
    const oneMinusE2 = 1.0 - e * e;
    const p = a * oneMinusE2;
    const reOverP = WGS72_RE_F64 / p;
    const cosI = Math.cos(inc);
    const sinI = Math.sin(inc);
    const kJ2 = WGS72_J2_F64 * (reOverP * reOverP) * n0;

    const raan = record.raan0Rad - 1.5 * kJ2 * cosI * dtSec;
    const argp = record.argp0Rad + 0.75 * kJ2 * (5.0 * cosI * cosI - 1.0) * dtSec;
    const mDot = n0 + 0.75 * kJ2 * Math.sqrt(oneMinusE2) * (3.0 * cosI * cosI - 1.0);

    const mCyc = (record.meanAnomaly0Rad + mDot * dtSec) / TWO_PI_F64;
    const mWrappedCyc = mCyc - Math.round(mCyc);
    const M = mWrappedCyc * TWO_PI_F64;

    let E = e > 0.5 ? (M < 0.0 ? -Math.PI : Math.PI) : M;
    for (let iter = 0; iter < 8; ++iter) {
        const sE = Math.sin(E);
        const cE = Math.cos(E);
        const fv = (E - M) - e * sE;
        const fp = 1.0 - e * cE;
        const fpp = e * sE;
        E -= (2.0 * fv * fp) / (2.0 * fp * fp - fv * fpp);
    }

    const sh = Math.sin(0.5 * E);
    const ce = Math.abs(E) < 1.0 ? (1.0 - e) - 2.0 * sh * sh : Math.cos(E) - e;
    const xp = a * ce;
    const yp = a * Math.sqrt(oneMinusE2) * Math.sin(E);

    const cosO = Math.cos(raan);
    const sinO = Math.sin(raan);
    const cosW = Math.cos(argp);
    const sinW = Math.sin(argp);

    const px = cosO * cosW - sinO * sinW * cosI;
    const qx = -cosO * sinW - sinO * cosW * cosI;
    const py = sinO * cosW + cosO * sinW * cosI;
    const qy = -sinO * sinW + cosO * cosW * cosI;
    const pz = sinW * sinI;
    const qz = cosW * sinI;

    return {
        x: px * xp + qx * yp,
        y: py * xp + qy * yp,
        z: pz * xp + qz * yp
    };
}
