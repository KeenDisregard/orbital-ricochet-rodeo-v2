export const DEFAULT_POPULATION_1M_SEED = 0x20261117;
export const DEFAULT_FY1C_SEED = 0x20070111;
export const DEFAULT_IRIDIUM_COSMOS_SEED = 0x20090210;
export const DEFAULT_COSMOS1408_SEED = 0x20211115;
export const DEFAULT_MITIGATION_MC32_SEED = 0x20260200;
export const DEFAULT_QUICK_RICOCHET_SEED = 0x20260036;

export interface DeterministicRng {
    nextFloat64(): number; // Uniform in [0, 1) via Mulberry32: ((t ^ (t >>> 14)) >>> 0) / 4294967296
    nextUint32(): number;  // Unsigned 32-bit integer
    nextRange(min: number, max: number): number;
}

export function splitMix32(seed: number): number {
    let z = (seed + 0x9E3779B9) | 0;
    z = Math.imul(z ^ (z >>> 16), 0x85EBCA6B);
    z = Math.imul(z ^ (z >>> 13), 0xC2B2AE35);
    return (z ^ (z >>> 16)) >>> 0;
}

export function createMulberry32(seed: number): DeterministicRng {
    let a = seed >>> 0;

    const nextUint32 = (): number => {
        a = (a + 0x6D2B79F5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return (t ^ (t >>> 14)) >>> 0;
    };

    const nextFloat64 = (): number => {
        return nextUint32() / 4294967296;
    };

    const nextRange = (min: number, max: number): number => {
        return min + (max - min) * nextFloat64();
    };

    return {
        nextFloat64,
        nextUint32,
        nextRange
    };
}

/**
 * Rational Acklam inverse standard normal CDF Phi^-1(p) for p in (0, 1),
 * clamped at [1e-15, 1 - 1e-15], relative error <= 1.15e-9.
 */
export function inverseStandardNormalCdf(p: number): number {
    const a1 = -3.969683028665376e+01;
    const a2 =  2.209460984245205e+02;
    const a3 = -2.759285104469687e+02;
    const a4 =  1.383577518672690e+02;
    const a5 = -3.066479806614716e+01;
    const a6 =  2.506628277459239e+00;

    const b1 = -5.447609879822406e+01;
    const b2 =  1.615858368580409e+02;
    const b3 = -1.556989798598866e+02;
    const b4 =  6.680131188771972e+01;
    const b5 = -1.328068155288572e+01;

    const c1 = -7.784894002430293e-03;
    const c2 = -3.223964580411365e-01;
    const c3 = -2.400758277161838e+00;
    const c4 = -2.549732539343734e+00;
    const c5 =  4.374664141464968e+00;
    const c6 =  2.938163982698783e+00;

    const d1 =  7.784695709041462e-03;
    const d2 =  3.224671290700398e-01;
    const d3 =  2.445134137142996e+00;
    const d4 =  3.754408661907416e+00;

    const pLow = 0.02425;
    const pHigh = 1 - pLow;

    const clamped = Math.min(1 - 1e-15, Math.max(1e-15, p));

    if (clamped < pLow) {
        const q = Math.sqrt(-2 * Math.log(clamped));
        return (((((c1 * q + c2) * q + c3) * q + c4) * q + c5) * q + c6) /
               ((((d1 * q + d2) * q + d3) * q + d4) * q + 1);
    }

    if (clamped <= pHigh) {
        const q = clamped - 0.5;
        const r = q * q;
        return (((((a1 * r + a2) * r + a3) * r + a4) * r + a5) * r + a6) * q /
               (((((b1 * r + b2) * r + b3) * r + b4) * r + b5) * r + 1);
    }

    const q = Math.sqrt(-2 * Math.log(1 - clamped));
    return -(((((c1 * q + c2) * q + c3) * q + c4) * q + c5) * q + c6) /
            ((((d1 * q + d2) * q + d3) * q + d4) * q + 1);
}

/**
 * Fast polynomial erf (abs error <= 1.5e-7, Abramowitz & Stegun 7.1.26) strictly
 * for normal CDF sampling; MUST NEVER be imported by collisionProbabilityBPlane.ts
 * (which uses dedicated double-precision Cody erf64/erfc64 <= 1e-15 rel error).
 */
export function erfApprox(x: number): number {
    const sign = x < 0 ? -1 : 1;
    const ax = Math.abs(x);

    const a1 = 0.254829592;
    const a2 = -0.284496736;
    const a3 = 1.421413741;
    const a4 = -1.453152027;
    const a5 = 1.061405429;
    const p = 0.3275911;

    const t = 1 / (1 + p * ax);
    const y = 1 - (((((a5 * t + a4) * t) + a3) * t + a2) * t + a1) * t * Math.exp(-ax * ax);
    return sign * y;
}

export function standardNormalCdf(x: number): number {
    if (Number.isNaN(x)) {
        return Number.NaN;
    }
    if (!Number.isFinite(x)) {
        return x < 0 ? 0.0 : 1.0;
    }
    const z = x * Math.SQRT1_2;
    const sign = z < 0 ? -1 : 1;
    const az = Math.abs(z);

    const a1 = 0.254829592;
    const a2 = -0.284496736;
    const a3 = 1.421413741;
    const a4 = -1.453152027;
    const a5 = 1.061405429;
    const p = 0.3275911;

    const t = 1 / (1 + p * az);
    const poly = ((((a5 * t + a4) * t) + a3) * t + a2) * t + a1;
    const erfVal = sign * (1 - poly * t * Math.exp(-az * az));
    const cdf = 0.5 * (1 + erfVal);
    return Math.min(1.0, Math.max(0.0, cdf));
}
