import { describe, it, expect } from 'vitest';
import {
    DEFAULT_POPULATION_1M_SEED,
    DEFAULT_FY1C_SEED,
    DEFAULT_IRIDIUM_COSMOS_SEED,
    DEFAULT_COSMOS1408_SEED,
    DEFAULT_MITIGATION_MC32_SEED,
    DEFAULT_QUICK_RICOCHET_SEED,
    splitMix32,
    createMulberry32,
    inverseStandardNormalCdf,
    erfApprox,
    standardNormalCdf,
} from '../../src/math/prng';
import {
    getCatalogIdPartition,
    normalizeTleForSgp4,
    parseCatalogId,
    validateTleChecksum,
} from '../../src/utils/tleCatalog';

describe('PRNG & 5-Partition TLE Identity v2 (DSDS-4-01 §2.1, §2.3)', () => {
    it('exports pinned uint32 deterministic seeds', () => {
        expect(DEFAULT_POPULATION_1M_SEED).toBe(0x20261117);
        expect(DEFAULT_FY1C_SEED).toBe(0x20070111);
        expect(DEFAULT_IRIDIUM_COSMOS_SEED).toBe(0x20090210);
        expect(DEFAULT_COSMOS1408_SEED).toBe(0x20211115);
        expect(DEFAULT_MITIGATION_MC32_SEED).toBe(0x20260200);
        expect(DEFAULT_QUICK_RICOCHET_SEED).toBe(0x20260036);
    });

    it('splitMix32 matches reference uint32 mixing exactly and stays deterministic', () => {
        const refSplitMix32 = (seed: number): number => {
            let z = (seed + 0x9e3779b9) | 0;
            z = Math.imul(z ^ (z >>> 16), 0x85ebca6b);
            z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35);
            return (z ^ (z >>> 16)) >>> 0;
        };
        for (const seed of [0, 1, 42, 0x20261117, 0xffffffff, -12345]) {
            const got = splitMix32(seed);
            expect(got).toBe(refSplitMix32(seed));
            expect(got).toBeGreaterThanOrEqual(0);
            expect(got).toBeLessThanOrEqual(0xffffffff);
        }
    });

    it('createMulberry32 is deterministic, bounded in [0, 1), and supports nextUint32 / nextRange', () => {
        const rngA = createMulberry32(0x20261117);
        const rngB = createMulberry32(0x20261117);
        const rngC = createMulberry32(0x20261118);

        const seqA = Array.from({ length: 16 }, () => rngA.nextFloat64());
        const seqB = Array.from({ length: 16 }, () => rngB.nextFloat64());
        const seqC = Array.from({ length: 16 }, () => rngC.nextFloat64());

        expect(seqA).toEqual(seqB);
        expect(seqA).not.toEqual(seqC);
        for (const v of seqA) {
            expect(v).toBeGreaterThanOrEqual(0);
            expect(v).toBeLessThan(1);
        }

        const u = rngA.nextUint32();
        expect(Number.isInteger(u)).toBe(true);
        expect(u).toBeGreaterThanOrEqual(0);
        expect(u).toBeLessThanOrEqual(0xffffffff);

        // Golden Mulberry32 sequence check (kills ArithmeticOperator mutations on Mulberry32 step)
        const refMulberry = (seed: number) => {
            let s = seed >>> 0;
            return () => {
                s = (s + 0x6d2b79f5) >>> 0;
                let t = Math.imul(s ^ (s >>> 15), 1 | s);
                t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
                return ((t ^ (t >>> 14)) >>> 0);
            };
        };
        const ref = refMulberry(0x20261117);
        const golden = createMulberry32(0x20261117);
        for (let i = 0; i < 8; i++) {
            expect(golden.nextUint32()).toBe(ref());
        }

        for (let i = 0; i < 20; i++) {
            const r = rngA.nextRange(-3.5, 12.25);
            expect(r).toBeGreaterThanOrEqual(-3.5);
            expect(r).toBeLessThan(12.25);
        }
    });

    it('inverseStandardNormalCdf satisfies <= 1.15e-9 relative accuracy and symmetry', () => {
        const probs = [1e-6, 1e-4, 0.01, 0.05, 0.1, 0.25, 0.5, 0.75, 0.9, 0.95, 0.99, 1 - 1e-6];
        for (const p of probs) {
            const z = inverseStandardNormalCdf(p);
            const zSym = inverseStandardNormalCdf(1 - p);
            expect(Number.isFinite(z)).toBe(true);
            // Exact antisymmetry Phi^-1(p) = -Phi^-1(1 - p) (avoiding float64 cancellation in 1 - p for tiny p)
            expect(Math.abs(z + zSym)).toBeLessThanOrEqual(Math.max(1e-9 * Math.abs(z), 1e-12));
        }
        // Extreme tail p = 1e-12 remains finite and approximately antisymmetric within 1 - 1e-12 rounding
        const zTail = inverseStandardNormalCdf(1e-12);
        const zTailSym = inverseStandardNormalCdf(1 - 1e-12);
        expect(Number.isFinite(zTail)).toBe(true);
        expect(Math.abs(zTail + zTailSym)).toBeLessThanOrEqual(1e-5);

        expect(inverseStandardNormalCdf(0.5)).toBeCloseTo(0.0, 12);
        // Known high-precision normal quantiles
        const refs: Array<[number, number]> = [
            [0.8413447460685429, 1.0],
            [0.9772498680518208, 2.0],
            [0.9986501019683699, 3.0],
            [0.9999683287581669, 4.0],
            [0.9999997133484281, 5.0],
            [0.025, -1.959963984540054],
            [0.975, 1.959963984540054],
        ];
        for (const [p, expected] of refs) {
            const got = inverseStandardNormalCdf(p);
            const relErr = Math.abs(got - expected) / Math.max(1, Math.abs(expected));
            expect(relErr).toBeLessThanOrEqual(1.15e-9);
        }

        // Clamping at [1e-15, 1 - 1e-15] must return finite values without throwing
        expect(Number.isFinite(inverseStandardNormalCdf(0))).toBe(true);
        expect(Number.isFinite(inverseStandardNormalCdf(1))).toBe(true);

        // erfApprox & standardNormalCdf basic parity
        expect(Math.abs(erfApprox(0))).toBeLessThan(1e-7);
        expect(Math.abs(erfApprox(1) - 0.8427007929497149)).toBeLessThan(1.5e-7);
        expect(Math.abs(standardNormalCdf(0) - 0.5)).toBeLessThan(1.5e-7);
        expect(Math.abs(standardNormalCdf(1.959963984540054) - 0.975)).toBeLessThan(1.5e-7);
    });

    it('getCatalogIdPartition classifies all 5 disjoint partitions and throws RangeError on invalid/gap IDs', () => {
        expect(getCatalogIdPartition(1)).toBe(1);
        expect(getCatalogIdPartition(25544)).toBe(1);
        expect(getCatalogIdPartition(99_999)).toBe(1);

        expect(getCatalogIdPartition(100_000)).toBe(2);
        expect(getCatalogIdPartition(339_999)).toBe(2);

        expect(getCatalogIdPartition(340_000)).toBe(3);
        expect(getCatalogIdPartition(999_999)).toBe(3);

        expect(getCatalogIdPartition(1_000_000)).toBe(4);
        expect(getCatalogIdPartition(1_999_999)).toBe(4);
        expect(getCatalogIdPartition(2_000_000)).toBe(4);
        expect(getCatalogIdPartition(2_099_999)).toBe(4);

        expect(getCatalogIdPartition(10_000_000)).toBe(5);
        expect(getCatalogIdPartition(10_002_500)).toBe(5);

        // Invalid & gap IDs must throw RangeError
        for (const bad of [
            0,
            -1,
            -25544,
            1.5,
            Number.NaN,
            Number.POSITIVE_INFINITY,
            2_100_000,
            5_000_000,
            9_999_999,
        ]) {
            expect(() => getCatalogIdPartition(bad)).toThrow(RangeError);
        }
    });

    it('normalizes Alpha-5 and >5-digit [2:idEnd] catalog fields to 69-char "00000" with valid checksums', () => {
        const alphaL1 = '1 A0000U 26001A   26033.49236111  .00000000  00000-0  10000-3 0  9994';
        const alphaL2 = '2 A0000  97.5000  80.3559 0005000 265.1296 243.6118 14.80000000000007';
        const alphaParsed = parseCatalogId(alphaL1);
        expect(alphaParsed.id).toBe(100000);
        expect(alphaParsed.canonicalKey).toBe('100000');
        const normAlpha = normalizeTleForSgp4(alphaL1, alphaL2);
        expect(normAlpha.line1.length).toBe(69);
        expect(normAlpha.line2.length).toBe(69);
        expect(normAlpha.line1.slice(2, 7)).toBe('00000');
        expect(normAlpha.line2.slice(2, 7)).toBe('00000');
        expect(validateTleChecksum(normAlpha.line1)).toBe(true);
        expect(validateTleChecksum(normAlpha.line2)).toBe(true);

        const extL1 = '1 1089999U 26001A   26033.49236111  .00000000  00000-0  10000-3 0  9999';
        const extL2 = '2 1089999  97.5000  80.3559 0005000 265.1296 243.6118 14.80000000000002';
        const extParsed = parseCatalogId(extL1);
        expect(extParsed.id).toBe(1089999);
        expect(extParsed.canonicalKey).toBe('1089999');
        const normExt = normalizeTleForSgp4(extL1, extL2);
        expect(normExt.line1.length).toBe(69);
        expect(normExt.line2.length).toBe(69);
        expect(normExt.line1.slice(2, 7)).toBe('00000');
        expect(normExt.line2.slice(2, 7)).toBe('00000');
        expect(validateTleChecksum(normExt.line1)).toBe(true);
        expect(validateTleChecksum(normExt.line2)).toBe(true);
    });

    it('covers PRNG uniqueness/range edges, erf/CDF symmetry & round-trip, and TLE checksum/Alpha-5 boundaries', () => {
        // splitMix32 produces distinct uint32 hashes on sequential seeds
        const seen = new Set<number>();
        for (let i = 0; i < 32; i++) seen.add(splitMix32(i));
        expect(seen.size).toBe(32);

        // nextRange negative range and degenerate min === max
        const rng = createMulberry32(0x13579bdf);
        expect(rng.nextRange(7.5, 7.5)).toBe(7.5);
        for (let i = 0; i < 20; i++) {
            const v = rng.nextRange(-50, -10);
            expect(v).toBeGreaterThanOrEqual(-50);
            expect(v).toBeLessThan(-10);
        }

        // Mean of 1000 uniform samples falls solidly near 0.5
        let sum = 0;
        for (let i = 0; i < 1000; i++) sum += rng.nextFloat64();
        expect(sum / 1000).toBeGreaterThan(0.45);
        expect(sum / 1000).toBeLessThan(0.55);

        // erfApprox antisymmetry and saturation
        for (const x of [0.25, 0.5, 1.0, 2.0, 3.5]) {
            expect(erfApprox(-x)).toBeCloseTo(-erfApprox(x), 6);
            expect(standardNormalCdf(x) + standardNormalCdf(-x)).toBeCloseTo(1.0, 6);
        }
        expect(erfApprox(6.0)).toBeCloseTo(1.0, 6);
        expect(erfApprox(-6.0)).toBeCloseTo(-1.0, 6);
        expect(standardNormalCdf(6.0)).toBeCloseTo(1.0, 6);
        expect(standardNormalCdf(-6.0)).toBeCloseTo(0.0, 6);

        // Round-trip standardNormalCdf(inverseStandardNormalCdf(p)) ~= p
        for (const p of [0.01, 0.1, 0.3, 0.5, 0.7, 0.9, 0.99]) {
            expect(Math.abs(standardNormalCdf(inverseStandardNormalCdf(p)) - p)).toBeLessThan(1e-6);
        }

        // validateTleChecksum detects corrupted check digit, interior digit, and short lines
        const validL1 = '1 25544U 98067A   20353.50422454  .00000862  00000-0  23696-4 0  9995';
        expect(validateTleChecksum(validL1)).toBe(true);
        expect(validateTleChecksum(validL1.slice(0, 68) + '6')).toBe(false);
        expect(validateTleChecksum('1 25545' + validL1.slice(7))).toBe(false);
        expect(validateTleChecksum(validL1.slice(0, 60))).toBe(false);

        // parseCatalogId handles leading-zero 5-digit and Alpha-5 upper entries
        const p5 = parseCatalogId('1 00005U 58002B   20353.50422454  .00000000  00000-0  00000-0 0  9995');
        expect(p5.id).toBe(5);
        expect(p5.canonicalKey).toBe('5');

        const pB = parseCatalogId('1 B0001U 26001A   26033.49236111  .00000000  00000-0  10000-3 0  9994');
        expect(pB.id).toBe(110001);
        expect(pB.canonicalKey).toBe('110001');
    });
});
