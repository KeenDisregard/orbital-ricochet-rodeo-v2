import { describe, it, expect } from 'vitest';
import {
    MASTER_ORDEM_ALT_BANDS_KM,
    MASTER_ORDEM_10_COMPONENT_WEIGHTS,
    MASTER_ORDEM_8X9_MATRIX,
    computeMasterOrdemReferenceMarginals,
    synthesizeMasterOrdem1M,
} from '../../src/physics/masterOrdemPopulation';
import {
    WGS72_POLAR_RADIUS_KM,
    WGS72_POLAR_OBLATENESS_OFFSET_KM,
    CIRA72_EXOSPHERIC_ANCHORS,
    resolveSolarParameters,
    evaluateThermosphericDensityKgM3,
    computeKingHeleLifetimeYears,
} from '../../src/physics/atmosphericDecay';
import {
    MITIGATION_18_SHELL_TABLE,
    MITIGATION_N_SBM_CAT,
    phi1Exponential,
    poissonInverseCdf,
    simulateMitigation200Yr,
    type MitigationPolicyId,
} from '../../src/physics/mitigationEvolution200yr';
import { unpackOrbitalFlags } from '../../src/physics/secularJ2GpuMirror';

describe('MASTER-8/ORDEM-3.2, King-Hele Decay, & 200-Yr Mitigation (DSDS-4-01 §6.2–6.4)', () => {
    it('MASTER-8/ORDEM-3.2 10-component weights and 72-cell matrix sum exactly to 1.000000', () => {
        const wSum = MASTER_ORDEM_10_COMPONENT_WEIGHTS.reduce((a, b) => a + b, 0);
        expect(wSum).toBeCloseTo(1.0, 9);

        let mSum = 0;
        for (const row of MASTER_ORDEM_8X9_MATRIX) {
            for (const v of row) mSum += v;
        }
        expect(mSum).toBeCloseTo(1.0, 9);

        // Component 10 folds 0.0040 B5/B6 >= 80 deg polar/retrograde tail
        const b5HighInc = MASTER_ORDEM_8X9_MATRIX[4][4] + MASTER_ORDEM_8X9_MATRIX[4][5];
        const b6HighInc = MASTER_ORDEM_8X9_MATRIX[5][4];
        expect(b5HighInc + b6HighInc).toBeCloseTo(0.0040, 9);

        const { refHistAlt50km, refHistInc5deg } = computeMasterOrdemReferenceMarginals();
        expect(refHistAlt50km.length).toBe(798);
        expect(refHistInc5deg.length).toBe(36);
        expect(refHistAlt50km[0]).toBe(0);
        expect(refHistAlt50km[797]).toBe(0);
        const altSum = refHistAlt50km.reduce((a, b) => a + b, 0);
        const incSum = refHistInc5deg.reduce((a, b) => a + b, 0);
        expect(altSum).toBeCloseTo(1.0, 9);
        expect(incSum).toBeCloseTo(1.0, 9);

        // Smooth Gaussian tails away from peak centers (not delta spikes) (kills #21)
        let peakIdx = 0;
        for (let i = 1; i < refHistAlt50km.length; i++) {
            if (refHistAlt50km[i] > refHistAlt50km[peakIdx]) peakIdx = i;
        }
        const peakVal = refHistAlt50km[peakIdx];
        const peakNeighborMax = Math.max(refHistAlt50km[peakIdx - 1], refHistAlt50km[peakIdx + 1]);
        expect(peakNeighborMax).toBeGreaterThan(peakVal * 0.2);
        const significantBins = Array.from(refHistAlt50km).filter((v) => v > 1e-5).length;
        expect(significantBins).toBeGreaterThan(20);

        // MITIGATION_N_SBM_CAT physical scaling constant (kills #24)
        expect(MITIGATION_N_SBM_CAT).toBeGreaterThan(1000);
        expect(MITIGATION_N_SBM_CAT).toBeCloseTo(0.1 * Math.pow(1460.0, 0.75) * Math.pow(0.10, -1.71), 2);
    });

    it('synthesizeMasterOrdem1M satisfies r_p >= 6528.135 km, <= 0.5 pp bin error, TVD <= 0.03, and KS <= 0.02', () => {
        const sampleCount = 100_000;
        const t0 = Date.UTC(2026, 0, 1, 0, 0, 0);
        const res = synthesizeMasterOrdem1M({
            count: sampleCount,
            seed: 0x20261117,
            rebaseEpochMs: t0,
        });

        expect(res.count).toBe(sampleCount);
        expect(res.rebaseEpochMs).toBe(t0);
        expect(res.primaryOrbBuffer.length).toBe(1_100_000 * 8);
        expect(res.phaseLoBuffer.length).toBe(1_100_000 * 2);
        expect(res.initialMCurr.length).toBe(1_100_000);
        expect(res.anchorPhaseF64.length).toBe(1_100_000 * 6);

        // Verify perigee floor r_p = a*(1-e) >= 6528.135 km and angle ranges across sampled orbits (avoid 600k expect calls)
        let minRp = Infinity;
        let minInc = Infinity;
        let maxInc = -Infinity;
        let maxRaan = -Infinity;
        let maxArgp = -Infinity;
        let maxM0 = -Infinity;
        for (let i = 0; i < sampleCount; i++) {
            const a = res.primaryOrbBuffer[i * 8 + 0];
            const e = res.primaryOrbBuffer[i * 8 + 1];
            const inc = res.primaryOrbBuffer[i * 8 + 2];
            const raan = res.primaryOrbBuffer[i * 8 + 3];
            const argp = res.primaryOrbBuffer[i * 8 + 4];
            const m0 = res.primaryOrbBuffer[i * 8 + 5];
            const rp = a * (1 - e);
            if (rp < minRp) minRp = rp;
            if (inc < minInc) minInc = inc;
            if (inc > maxInc) maxInc = inc;
            if (raan > maxRaan) maxRaan = raan;
            if (argp > maxArgp) maxArgp = argp;
            if (m0 > maxM0) maxM0 = m0;
        }
        expect(minRp).toBeGreaterThanOrEqual(6528.135 - 1e-2);
        expect(minInc).toBeGreaterThanOrEqual(0);
        expect(maxInc).toBeGreaterThan(1.5);
        expect(maxInc).toBeLessThanOrEqual(Math.PI + 1e-6);
        expect(maxRaan).toBeGreaterThan(5.0);
        expect(maxRaan).toBeLessThanOrEqual(2 * Math.PI + 1e-6);
        expect(maxArgp).toBeGreaterThan(5.0);
        expect(maxArgp).toBeLessThanOrEqual(2 * Math.PI + 1e-6);
        expect(Number.isFinite(maxM0)).toBe(true);
        expect(res.anchorPhaseF64[0]).toBeCloseTo(res.primaryOrbBuffer[3], 5);

        // Normalize histograms to shares and check <= 0.5 pp (0.005), TVD <= 0.03, KS <= 0.02
        const checkMarginal = (hist: Float64Array, ref: Float64Array) => {
            const total = hist.reduce((a, b) => a + b, 0);
            expect(total).toBeCloseTo(total > 2 ? sampleCount : 1.0, 5);
            const norm = total > 2 ? total : 1.0;
            let maxShareErr = 0;
            let tvd = 0;
            let cdfEmp = 0;
            let cdfRef = 0;
            let ks = 0;
            for (let i = 0; i < ref.length; i++) {
                const pEmp = hist[i] / norm;
                const pRef = ref[i];
                maxShareErr = Math.max(maxShareErr, Math.abs(pEmp - pRef));
                tvd += Math.abs(pEmp - pRef);
                cdfEmp += pEmp;
                cdfRef += pRef;
                ks = Math.max(ks, Math.abs(cdfEmp - cdfRef));
            }
            tvd *= 0.5;
            expect(maxShareErr).toBeLessThanOrEqual(0.005);
            expect(tvd).toBeLessThanOrEqual(0.03);
            expect(ks).toBeLessThanOrEqual(0.02);
        };

        checkMarginal(res.histAlt50km, res.refHistAlt50km);
        checkMarginal(res.histInc5deg, res.refHistInc5deg);
    });

    it('King-Hele/CIRA-72 atmospheric decay is monotone across 300..1200 km and Low/Mod/High solar flux', () => {
        expect(WGS72_POLAR_RADIUS_KM).toBeCloseTo(6356.7505, 4);
        expect(WGS72_POLAR_OBLATENESS_OFFSET_KM).toBeCloseTo(21.3845, 4);

        expect(resolveSolarParameters('LOW')).toEqual({ f107Sfu: 70, ap: 4 });
        expect(resolveSolarParameters('MODERATE')).toEqual({ f107Sfu: 140, ap: 15 });
        expect(resolveSolarParameters('HIGH')).toEqual({ f107Sfu: 220, ap: 45 });
        expect(() => resolveSolarParameters({ f107Sfu: 0, ap: 10 })).toThrow(RangeError);
        expect(() => resolveSolarParameters({ f107Sfu: 140, ap: -1 })).toThrow(RangeError);
        expect(() => evaluateThermosphericDensityKgM3(Number.NaN, 'MODERATE')).toThrow(RangeError);
        expect(() => computeKingHeleLifetimeYears(500, 0, 'MODERATE')).toThrow(RangeError);

        // Exospheric saturation prevents high-solar density inversion between 1200 and 1500 km
        expect(evaluateThermosphericDensityKgM3(1500, 'HIGH')).toBeLessThanOrEqual(
            evaluateThermosphericDensityKgM3(1200, 'HIGH'),
        );

        let prevMod = 0;
        for (const hKm of [300, 400, 500, 600, 800, 1000, 1200]) {
            const lHigh = computeKingHeleLifetimeYears(hKm, 50, 'HIGH');
            const lMod = computeKingHeleLifetimeYears(hKm, 50, 'MODERATE');
            const lLow = computeKingHeleLifetimeYears(hKm, 50, 'LOW');
            expect(lHigh).toBeGreaterThan(0);
            expect(lMod).toBeGreaterThan(lHigh);
            expect(lLow).toBeGreaterThan(lMod);
            expect(lMod).toBeGreaterThan(prevMod);
            prevMod = lMod;
        }
    });

    it('200-year mitigation satisfies non-negativity at 300 km High-Solar and peak <= / t=200 yr strict < monotonicity', () => {
        // Verify 100% of adrWeightShare strictly inside [750, 1000) km and sums to 1.00
        let adrTotal = 0;
        for (const shell of MITIGATION_18_SHELL_TABLE) {
            if (shell.hMinKm < 750 || shell.hMinKm >= 1000) {
                expect(shell.adrWeightShare).toBe(0);
            }
            adrTotal += shell.adrWeightShare;
        }
        expect(adrTotal).toBeCloseTo(1.0, 9);

        expect(phi1Exponential(0)).toBeCloseTo(1.0, 12);
        expect(phi1Exponential(1e-10)).toBeCloseTo(1.0 - 0.5e-10, 12);
        expect(poissonInverseCdf(0.5, 0)).toBe(0);
        expect(poissonInverseCdf(0.5, 100)).toBeGreaterThanOrEqual(80);
        expect(poissonInverseCdf(0.5, 100)).toBeLessThanOrEqual(120);

        const tiers: MitigationPolicyId[] = [
            'TIER0_BAU',
            'TIER1_PMD25_90',
            'TIER2_PMD5_90',
            'TIER3_PMD5_90_ADR5',
            'TIER4_PMD5_90_ADR15',
        ];

        // MEAN_FIELD under MODERATE & HIGH solar flux
        for (const solarRegime of ['MODERATE', 'HIGH'] as const) {
            const runs = tiers.map((t) => simulateMitigation200Yr(t, { mode: 'MEAN_FIELD', solarRegime }));
            for (const r of runs) {
                expect(r.years.length).toBe(801);
                expect(r.years[0]).toBe(0);
                expect(r.years[800]).toBe(200);
                for (let s = 0; s < r.totalLeoObjectsSeries.length; s++) {
                    expect(r.totalLeoObjectsSeries[s]).toBeGreaterThanOrEqual(0);
                    expect(r.critical750To1000DensitySeries[s]).toBeGreaterThanOrEqual(0);
                }
            }
            for (let i = 1; i < runs.length; i++) {
                expect(runs[i].peakShellDensityPerKm3).toBeLessThanOrEqual(runs[i - 1].peakShellDensityPerKm3 + 1e-18);
                expect(runs[i].endHorizonDensityPerKm3).toBeLessThan(runs[i - 1].endHorizonDensityPerKm3);
                expect(runs[i].critical750To1000DensitySeries[800]).toBeLessThan(
                    runs[i - 1].critical750To1000DensitySeries[800],
                );
            }
        }

        // MONTE_CARLO_32 produces sigmaBandObjectsSeries and remains strictly non-negative
        const mcBau = simulateMitigation200Yr('TIER0_BAU', {
            mode: 'MONTE_CARLO_32',
            solarRegime: 'HIGH',
            seed: 0x20260200,
        });
        const mcAdr15 = simulateMitigation200Yr('TIER4_PMD5_90_ADR15', {
            mode: 'MONTE_CARLO_32',
            solarRegime: 'HIGH',
            seed: 0x20260200,
        });
        expect(mcBau.sigmaBandObjectsSeries?.length).toBe(801);
        expect(mcAdr15.endHorizonDensityPerKm3).toBeLessThan(mcBau.endHorizonDensityPerKm3);

        // Verify exact physical shell-volume magnitude of initial density in [750, 1000) km
        const critVolKm3 = (4 / 3) * Math.PI * (Math.pow(6378.135 + 1000, 3) - Math.pow(6378.135 + 750, 3));
        const initCritDensity = mcBau.critical750To1000DensitySeries[0];
        const impliedInitCritObjects = initCritDensity * critVolKm3;
        expect(impliedInitCritObjects).toBeCloseTo(11_000, 1);
        expect(mcBau.totalLeoObjectsSeries[0]).toBeGreaterThan(10_000);
        expect(mcBau.totalLeoObjectsSeries[0]).toBeLessThan(300_000);
        expect(poissonInverseCdf(0.5, 5)).toBeGreaterThanOrEqual(3);
        expect(poissonInverseCdf(0.5, 5)).toBeLessThanOrEqual(7);
    });

    it('verifies atmospheric density solar ordering, King-Hele ballistic coefficient sensitivity, phi1 negative/large args, and MC32 determinism', () => {
        // Custom solar parameters passthrough
        expect(resolveSolarParameters({ f107Sfu: 110, ap: 12 })).toEqual({ f107Sfu: 110, ap: 12 });

        // Density increases with solar flux at fixed LEO altitude and decreases with altitude
        for (const hKm of [300, 500, 800]) {
            const rhoLow = evaluateThermosphericDensityKgM3(hKm, 'LOW');
            const rhoMod = evaluateThermosphericDensityKgM3(hKm, 'MODERATE');
            const rhoHigh = evaluateThermosphericDensityKgM3(hKm, 'HIGH');
            expect(rhoLow).toBeGreaterThan(0);
            expect(rhoMod).toBeGreaterThan(rhoLow);
            expect(rhoHigh).toBeGreaterThan(rhoMod);
        }
        expect(evaluateThermosphericDensityKgM3(800, 'MODERATE')).toBeLessThan(
            evaluateThermosphericDensityKgM3(300, 'MODERATE'),
        );

        // Doubling second parameter (mass-to-area / ballistic parameter) changes lifetime proportionally (2x)
        const life50 = computeKingHeleLifetimeYears(500, 50, 'MODERATE');
        const life100 = computeKingHeleLifetimeYears(500, 100, 'MODERATE');
        expect(life100 / life50).toBeCloseTo(2.0, 5);

        // phi1Exponential(x) = (1 - exp(-x)) / x across negative, small, and large values
        expect(phi1Exponential(-1e-10)).toBeCloseTo(1.0 + 0.5e-10, 12);
        expect(phi1Exponential(1.0)).toBeCloseTo(1 - Math.exp(-1), 12);
        expect(phi1Exponential(5.0)).toBeCloseTo((1 - Math.exp(-5)) / 5, 12);
        expect(phi1Exponential(-1.0)).toBeCloseTo(Math.exp(1) - 1, 12);

        // poissonInverseCdf monotonicity in u and lambda
        expect(poissonInverseCdf(0, 10)).toBe(0);
        expect(poissonInverseCdf(0.1, 10)).toBeLessThanOrEqual(poissonInverseCdf(0.5, 10));
        expect(poissonInverseCdf(0.5, 10)).toBeLessThanOrEqual(poissonInverseCdf(0.9, 10));
        expect(poissonInverseCdf(0.5, 1)).toBeLessThanOrEqual(poissonInverseCdf(0.5, 25));

        // LOW solar regime mitigation ordering
        const lowBau = simulateMitigation200Yr('TIER0_BAU', { mode: 'MEAN_FIELD', solarRegime: 'LOW' });
        const lowPmd = simulateMitigation200Yr('TIER2_PMD5_90', { mode: 'MEAN_FIELD', solarRegime: 'LOW' });
        const lowAdr = simulateMitigation200Yr('TIER4_PMD5_90_ADR15', { mode: 'MEAN_FIELD', solarRegime: 'LOW' });
        expect(lowPmd.endHorizonDensityPerKm3).toBeLessThan(lowBau.endHorizonDensityPerKm3);
        expect(lowAdr.endHorizonDensityPerKm3).toBeLessThan(lowPmd.endHorizonDensityPerKm3);

        // MONTE_CARLO_32 deterministic replay with identical seed
        const mcA = simulateMitigation200Yr('TIER3_PMD5_90_ADR5', {
            mode: 'MONTE_CARLO_32',
            solarRegime: 'MODERATE',
            seed: 0x12345678,
        });
        const mcB = simulateMitigation200Yr('TIER3_PMD5_90_ADR5', {
            mode: 'MONTE_CARLO_32',
            solarRegime: 'MODERATE',
            seed: 0x12345678,
        });
        expect(mcA.endHorizonDensityPerKm3).toBe(mcB.endHorizonDensityPerKm3);
        expect(Array.from(mcA.totalLeoObjectsSeries)).toEqual(Array.from(mcB.totalLeoObjectsSeries));
        expect(Array.from(mcA.sigmaBandObjectsSeries!)).toEqual(Array.from(mcB.sigmaBandObjectsSeries!));

        // All 18 shells have strictly increasing hMinKm and non-negative ADR weight share
        expect(MITIGATION_18_SHELL_TABLE.length).toBe(18);
        for (let i = 0; i < MITIGATION_18_SHELL_TABLE.length; i++) {
            const shell = MITIGATION_18_SHELL_TABLE[i];
            expect(shell.hMinKm).toBeGreaterThanOrEqual(0);
            if (i > 0) {
                expect(shell.hMinKm).toBeGreaterThan(MITIGATION_18_SHELL_TABLE[i - 1].hMinKm);
            }
            expect(shell.adrWeightShare).toBeGreaterThanOrEqual(0);
        }
    });

    it('matches exact analytical King-Hele Simpson lifetime, MASTER-8 reference bins, small-N orbital synthesis, and 200-yr mitigation calibration (kills #12, #23, #24, #27)', () => {
        // 1. Exact analytical composite Simpson quadrature for King-Hele lifetime (kills #12)
        const refDensity = (altKm: number, f107: number, ap: number): number => {
            const h = Math.min(1500, Math.max(120, altKm));
            let base = CIRA72_EXOSPHERIC_ANCHORS[CIRA72_EXOSPHERIC_ANCHORS.length - 1][1];
            for (let i = 0; i < CIRA72_EXOSPHERIC_ANCHORS.length - 1; i++) {
                const [h0, r0] = CIRA72_EXOSPHERIC_ANCHORS[i];
                const [h1, r1] = CIRA72_EXOSPHERIC_ANCHORS[i + 1];
                if (h >= h0 && h <= h1) {
                    const t = (h - h0) / (h1 - h0);
                    base = Math.exp(Math.log(r0) + t * (Math.log(r1) - Math.log(r0)));
                    break;
                }
            }
            const z = Math.min(1.8, Math.max(0, (h - 120) / 500));
            const expShift = z * (0.45 * (f107 - 140) / 75 + 0.12 * (ap - 15) / 30);
            return base * Math.pow(10, expShift);
        };
        const refLifetimeYr = (altKm: number, beta: number, f107: number, ap: number): number => {
            const h0 = Math.min(1500, Math.max(121, altKm));
            const nSub = Math.max(40, 2 * Math.ceil((h0 - 120) / 4));
            const dh = (h0 - 120) / nSub;
            const f = (h: number) => 1 / (Math.sqrt(398600.8 * (6378.135 + h)) * refDensity(h, f107, ap));
            let acc = f(120) + f(h0);
            for (let j = 1; j < nSub; j++) {
                acc += (j % 2 === 1 ? 4 : 2) * f(120 + j * dh);
            }
            return (beta / 3.15576e10) * (dh / 3) * acc;
        };
        for (const [h, beta, regime, f107, ap] of [
            [300, 50, 'MODERATE', 140, 15],
            [500, 50, 'MODERATE', 140, 15],
            [500, 75, 'HIGH', 220, 45],
            [800, 12, 'LOW', 70, 4],
        ] as const) {
            const got = computeKingHeleLifetimeYears(h, beta, regime);
            const expected = refLifetimeYr(h, beta, f107, ap);
            expect(Math.abs(got - expected) / expected).toBeLessThan(1e-6);
        }

        // 2. Exact analytical MASTER-8/ORDEM-3.2 reference marginals at every bin including band boundaries (kills #23)
        const { refHistAlt50km, refHistInc5deg } = computeMasterOrdemReferenceMarginals();
        const incSubWeights = [
            [0.55, 0.25, 0.12, 0.08],
            [0.20, 0.45, 0.20, 0.15],
            [0.18, 0.17, 0.40, 0.25],
            [0.32, 0.14, 0.34, 0.20],
            [0.22, 0.24, 0.09, 0.45],
            [0.45, 0.25, 0.18, 0.12],
            [0.45, 0.25, 0.18, 0.12],
            [0.45, 0.25, 0.18, 0.12],
            [0.45, 0.25, 0.18, 0.12],
        ];
        for (let s = 0; s < 9; s++) {
            const colSum = MASTER_ORDEM_8X9_MATRIX.reduce((acc, row) => acc + row[s], 0);
            for (let k = 0; k < 4; k++) {
                expect(refHistInc5deg[s * 4 + k]).toBeCloseTo(colSum * incSubWeights[s][k], 10);
            }
        }
        expect(refHistAlt50km[1]).toBeGreaterThan(0);
        expect(refHistAlt50km[9]).toBeGreaterThan(0);
        expect(refHistAlt50km[10]).toBeGreaterThan(0);
        expect(refHistAlt50km[796]).toBeGreaterThan(0);
        const altScore = (r: number, h: number): number => {
            if (r === 0) return 0.15 + 0.35 * Math.exp(-((h - 360) ** 2) / (2 * 45 ** 2)) + 0.85 * Math.exp(-((h - 540) ** 2) / (2 * 40 ** 2));
            if (r === 1) return 0.10 + Math.exp(-((h - 815) ** 2) / (2 * 65 ** 2)) + 0.55 * Math.exp(-((h - 965) ** 2) / (2 * 55 ** 2));
            if (r === 2) return 0.12 + 0.80 * Math.exp(-((h - 1185) ** 2) / (2 * 45 ** 2)) + 0.70 * Math.exp(-((h - 1425) ** 2) / (2 * 55 ** 2));
            if (r === 3 || r === 6) return 1.0;
            if (r === 4) return 0.35 + 0.65 * Math.exp(-((h - 16800) ** 2) / (2 * 1200 ** 2));
            if (r === 5) return 0.10 + 0.90 * Math.exp(-((h - 20200) ** 2) / (2 * 850 ** 2)) + 0.45 * Math.exp(-((h - 23200) ** 2) / (2 * 700 ** 2));
            return 0.02 + Math.exp(-((h - 35850) ** 2) / (2 * 220 ** 2));
        };
        for (let r = 0; r < MASTER_ORDEM_ALT_BANDS_KM.length; r++) {
            const [lo, hi] = MASTER_ORDEM_ALT_BANDS_KM[r];
            const mLo = Math.floor((lo - 200) / 50) + 1;
            const mHi = Math.floor((hi - 200) / 50);
            const rowSum = MASTER_ORDEM_8X9_MATRIX[r].reduce((a, b) => a + b, 0);
            let scoreSum = 0;
            for (let m = mLo; m <= mHi; m++) scoreSum += altScore(r, 200 + (m - 0.5) * 50);
            expect(refHistAlt50km[mLo]).toBeCloseTo(rowSum * (altScore(r, 200 + (mLo - 0.5) * 50) / scoreSum), 10);
            expect(refHistAlt50km[mHi]).toBeCloseTo(rowSum * (altScore(r, 200 + (mHi - 0.5) * 50) / scoreSum), 10);
        }

        // 3. Small-N synthesizeMasterOrdem1M checks matrix72Cell, eccentricity, packed flags, and anchorPhaseF64 secular J2 (kills #24)
        const nSmall = 500;
        const small = synthesizeMasterOrdem1M({ count: nSmall, seed: 0x20261117, rebaseEpochMs: Date.UTC(2026, 0, 1) });
        const matTotal = small.matrix72Cell.reduce((a, b) => a + b, 0);
        expect(matTotal).toBeCloseTo(matTotal > 2 ? nSmall : 1.0, 6);
        const u32 = new Uint32Array(small.primaryOrbBuffer.buffer);
        const RE = 6378.135;
        const MU = 398600.8;
        const J2 = 0.001082616;
        for (let i = 0; i < nSmall; i++) {
            const a = small.primaryOrbBuffer[i * 8 + 0];
            const e = small.primaryOrbBuffer[i * 8 + 1];
            const inc = small.primaryOrbBuffer[i * 8 + 2];
            const h = a - RE;
            expect(h).toBeGreaterThanOrEqual(200 - 1e-2);
            expect(h).toBeLessThanOrEqual(40000 + 1e-2);
            expect(e).toBeGreaterThanOrEqual(0);
            expect(e).toBeLessThanOrEqual(0.75 + 1e-6);
            if (h < 1999) {
                expect(e).toBeLessThanOrEqual(0.05 + 1e-6);
            }
            const flags = unpackOrbitalFlags(u32[i * 8 + 7]);
            expect(flags.generation).toBe(0);
            expect(flags.sourcePool).toBe(0);
            const expectedBin = h >= 40000 ? 796 : Math.floor((h - 200) / 50) + 1;
            expect(Math.abs(flags.altBin50km - expectedBin)).toBeLessThanOrEqual(1);
            expect(flags.log10AreaToMass).toBeGreaterThanOrEqual(-3.5 - 1e-3);
            expect(flags.log10AreaToMass).toBeLessThanOrEqual(2.0 + 1e-3);

            // Verify anchorPhaseF64 exact secular J2 consistency
            const raanDot = small.anchorPhaseF64[i * 6 + 3];
            const argpDot = small.anchorPhaseF64[i * 6 + 4];
            const fMCyc = small.anchorPhaseF64[i * 6 + 5];
            const n0 = Math.sqrt(MU / (a * a * a));
            const p = a * (1 - e * e);
            const kJ2 = J2 * (RE / p) ** 2 * n0;
            const cosI = Math.cos(inc);
            expect(raanDot).toBeCloseTo(-1.5 * kJ2 * cosI, 8);
            expect(argpDot).toBeCloseTo(0.75 * kJ2 * (5 * cosI * cosI - 1), 8);
            expect(fMCyc).toBeCloseTo((n0 + 0.75 * kJ2 * Math.sqrt(1 - e * e) * (3 * cosI * cosI - 1)) / (2 * Math.PI), 8);
        }

        // 4. Exact quantitative 200-yr mitigation calibration (kills #27)
        const bauMod = simulateMitigation200Yr('TIER0_BAU', { mode: 'MEAN_FIELD', solarRegime: 'MODERATE' });
        const nflMod = simulateMitigation200Yr('NFL_DIAGNOSTIC', { mode: 'MEAN_FIELD', solarRegime: 'MODERATE' });
        expect(bauMod.totalLeoObjectsSeries[0]).toBeCloseTo(15_145, 3);
        expect(nflMod.totalLeoObjectsSeries[0]).toBeCloseTo(15_145, 3);
        expect(bauMod.totalLeoObjectsSeries[800]).toBeGreaterThan(nflMod.totalLeoObjectsSeries[800]);

        // Independent 18-shell reference integration per DSDS-4-01 §6.4
        const runRefMitigation = (pPmd: number, tauPmd: number, rAdr: number, launchMult: number) => {
            const dt = 0.25;
            const n = MITIGATION_18_SHELL_TABLE.length;
            const ip = MITIGATION_18_SHELL_TABLE.map((s) => s.iPmd0);
            const dd = MITIGATION_18_SHELL_TABLE.map((s) => s.derelicts0);
            const ff = MITIGATION_18_SHELL_TABLE.map((s) => s.fragments0);
            const vol = MITIGATION_18_SHELL_TABLE.map(
                (s) => (4 / 3) * Math.PI * ((6378.135 + s.hMinKm + 50) ** 3 - (6378.135 + s.hMinKm) ** 3),
            );
            const lInt = MITIGATION_18_SHELL_TABLE.map((s) => computeKingHeleLifetimeYears(s.hMinKm + 25, 50, 'MODERATE'));
            const lFrag = MITIGATION_18_SHELL_TABLE.map((s) => computeKingHeleLifetimeYears(s.hMinKm + 25, 12, 'MODERATE'));
            const kappa = MITIGATION_18_SHELL_TABLE.map(
                (s, k) => (0.5 * 1.32 * Math.sqrt(398600.8 / (6378.135 + s.hMinKm + 25)) * 31557600 * 1e-5) / vol[k],
            );
            let cumCol = 0;
            for (let step = 0; step < 800; step++) {
                for (let k = 0; k < n; k++) {
                    const s = MITIGATION_18_SHELL_TABLE[k];
                    const lEff = launchMult * s.launchRatePerYr;
                    const adrK = rAdr * s.adrWeightShare;
                    const iTot = ip[k] + dd[k];
                    const muPmd = Math.max(1 / tauPmd, 1 / lInt[k]);
                    const cRaw = kappa[k] * iTot * (iTot + 0.015 * ff[k]);
                    const alpha = cRaw * dt > 0.5 * iTot && cRaw > 0 ? (0.5 * iTot) / (cRaw * dt) : 1.0;
                    const c = alpha * cRaw;
                    const gCol = iTot > 0 ? alpha * kappa[k] * (2 * iTot + 0.015 * ff[k]) : 0;
                    cumCol += c * dt;
                    const lamI = muPmd + gCol;
                    const lamD = 1 / lInt[k] + adrK / (dd[k] + 10) + gCol;
                    const lamF = 1 / lFrag[k];
                    ip[k] = ip[k] * Math.exp(-lamI * dt) + pPmd * lEff * dt * phi1Exponential(lamI * dt);
                    dd[k] = dd[k] * Math.exp(-lamD * dt) + (1 - pPmd) * lEff * dt * phi1Exponential(lamD * dt);
                    ff[k] = ff[k] * Math.exp(-lamF * dt) + MITIGATION_N_SBM_CAT * c * dt * phi1Exponential(lamF * dt);
                }
            }
            const totalEnd = ip.reduce((a, b, k) => a + b + dd[k] + ff[k], 0);
            const endDensity = Math.max(...ip.map((v, k) => (v + dd[k] + ff[k]) / vol[k]));
            return { totalEnd, endDensity, cumCol };
        };

        const refBau = runRefMitigation(0, 1e9, 0, 1);
        expect(Math.abs(bauMod.totalLeoObjectsSeries[800] - refBau.totalEnd) / refBau.totalEnd).toBeLessThan(1e-4);
        expect(Math.abs(bauMod.endHorizonDensityPerKm3 - refBau.endDensity) / refBau.endDensity).toBeLessThan(1e-4);
        expect(Math.abs(bauMod.cumulativeCatastrophicCollisions - refBau.cumCol) / refBau.cumCol).toBeLessThan(1e-4);

        const adr15 = simulateMitigation200Yr('TIER4_PMD5_90_ADR15', { mode: 'MEAN_FIELD', solarRegime: 'MODERATE' });
        const refAdr15 = runRefMitigation(0.9, 5, 15, 1);
        expect(Math.abs(adr15.totalLeoObjectsSeries[800] - refAdr15.totalEnd) / refAdr15.totalEnd).toBeLessThan(1e-4);
        expect(Math.abs(adr15.cumulativeCatastrophicCollisions - refAdr15.cumCol) / Math.max(1, refAdr15.cumCol)).toBeLessThan(1e-4);

        const refNfl = runRefMitigation(0, 1e9, 0, 0);
        expect(Math.abs(nflMod.totalLeoObjectsSeries[800] - refNfl.totalEnd) / refNfl.totalEnd).toBeLessThan(1e-4);

        // id=23: altitude row 3 (altBin50km in 29..36, ecc <= 0.25) classifies as LEO (orbitClass === 0)
        let foundRow3 = 0;
        for (let i = 0; i < nSmall; i++) {
            const e = small.primaryOrbBuffer[i * 8 + 1];
            const flags = unpackOrbitalFlags(u32[i * 8 + 7]);
            if (flags.altBin50km >= 29 && flags.altBin50km <= 36 && e <= 0.25) {
                foundRow3++;
                expect(flags.orbitClass).toBe(0);
            }
        }
        expect(foundRow3).toBeGreaterThan(0);

        // id=24: initialMCurr stays within [-0.5, 0.5] cycles for count = 32
        const tiny = synthesizeMasterOrdem1M({ count: 32, seed: 0x20261117, rebaseEpochMs: Date.UTC(2026, 0, 1) });
        for (let i = 0; i < 32; i++) {
            expect(tiny.initialMCurr[i]).toBeGreaterThanOrEqual(-0.5);
            expect(tiny.initialMCurr[i]).toBeLessThanOrEqual(0.5);
        }

        // id=27: MONTE_CARLO_32 cumulativeCatastrophicCollisions is the 32-run mean (same magnitude as MEAN_FIELD, not ~1024x)
        const mcBau = simulateMitigation200Yr('TIER0_BAU', {
            mode: 'MONTE_CARLO_32',
            solarRegime: 'MODERATE',
            seed: 0x20260200,
        });
        expect(mcBau.cumulativeCatastrophicCollisions).toBeGreaterThan(bauMod.cumulativeCatastrophicCollisions * 0.5);
        expect(mcBau.cumulativeCatastrophicCollisions).toBeLessThan(bauMod.cumulativeCatastrophicCollisions * 2.0);
    });
});
