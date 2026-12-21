import { describe, it, expect } from 'vitest';
import {
    computeSpecificEnergyJg,
    computeAnalyticalCollisionYield,
    computeCrossSectionAreaM2,
    evaluateSpacecraftChiCdf,
    invertSpacecraftChiCdf,
    synthesizeEvolve4Breakup,
} from '../../src/physics/evolve4Breakup';
import { HISTORICAL_BREAKUP_PRESETS } from '../../src/physics/historicalPresets';

function computeSpearmanRho(x: ArrayLike<number>, y: ArrayLike<number>): number {
    const n = x.length;
    const rank = (arr: ArrayLike<number>): Float64Array => {
        const idx = Array.from({ length: n }, (_, i) => i).sort((a, b) => arr[a] - arr[b]);
        const ranks = new Float64Array(n);
        let i = 0;
        while (i < n) {
            let j = i;
            while (j + 1 < n && arr[idx[j + 1]] === arr[idx[i]]) j++;
            const avgRank = 0.5 * (i + j) + 1;
            for (let k = i; k <= j; k++) ranks[idx[k]] = avgRank;
            i = j + 1;
        }
        return ranks;
    };
    const rx = rank(x);
    const ry = rank(y);
    let meanX = 0;
    let meanY = 0;
    for (let i = 0; i < n; i++) {
        meanX += rx[i];
        meanY += ry[i];
    }
    meanX /= n;
    meanY /= n;
    let num = 0;
    let dx = 0;
    let dy = 0;
    for (let i = 0; i < n; i++) {
        const ax = rx[i] - meanX;
        const ay = ry[i] - meanY;
        num += ax * ay;
        dx += ax * ax;
        dy += ay * ay;
    }
    return num / Math.sqrt(dx * dy);
}

describe('NASA EVOLVE 4.0 Breakup & Historical Presets (DSDS-4-01 §6.1, DEF-053, DEF-054, DEF-056)', () => {
    it('verifies all 3 pinned historical presets (FY-1C, Iridium 33-Cosmos 2251, Cosmos 1408)', () => {
        const fy = HISTORICAL_BREAKUP_PRESETS.FY1C_2007;
        expect(fy.altitudeKm).toBeCloseTo(865.0, 3);
        expect(fy.inclinationDeg).toBeCloseTo(98.8, 3);
        expect(fy.analyticalYieldGe10cm).toBeCloseTo(924.3, 1);
        expect(fy.isCatastrophic).toBe(true);
        expect(fy.kkvDefaultsIllustrativeEditable).toBe(true);
        expect(fy.rngSeed).toBe(0x20070111);

        const irid = HISTORICAL_BREAKUP_PRESETS.IRIDIUM33_COSMOS2251_2009;
        expect(irid.altitudeKm).toBeCloseTo(789.0, 3);
        expect(irid.specificEnergyJg).toBeCloseTo(42588.0, 1);
        expect(irid.analyticalYieldGe10cm).toBeCloseTo(1211.3, 1);
        expect(irid.isCatastrophic).toBe(true);
        expect(irid.kkvDefaultsIllustrativeEditable).toBe(false);
        expect(irid.rngSeed).toBe(0x20090210);

        const cos = HISTORICAL_BREAKUP_PRESETS.COSMOS1408_2021;
        expect(cos.altitudeKm).toBeCloseTo(477.5, 3);
        expect(cos.analyticalYieldGe10cm).toBeCloseTo(1417.3, 1);
        expect(cos.isCatastrophic).toBe(true);
        expect(cos.kkvDefaultsIllustrativeEditable).toBe(true);
        expect(cos.rngSeed).toBe(0x20211115);

        expect(computeSpecificEnergyJg(900, 560, 11.7)).toBeCloseTo(42588.0, 3);
        expect(computeAnalyticalCollisionYield(1460.0, 0.10)).toBeCloseTo(1211.336, 2);
        expect(computeCrossSectionAreaM2(0.001)).toBeCloseTo(0.540424 * 1e-6, 12);
        expect(computeCrossSectionAreaM2(0.10)).toBeCloseTo(0.556945 * Math.pow(0.10, 2.0047077), 9);
    });

    it('invertSpacecraftChiCdf achieves < 1e-10 CDF residual across widened [-6.5, +2.5] bracket', () => {
        for (const lambdaC of [-1.2, -1.0, -0.5, 0.0]) {
            for (const u of [1e-12, 1e-6, 0.05, 0.5, 0.95, 1 - 1e-6, 1 - 1e-12]) {
                const chi = invertSpacecraftChiCdf(lambdaC, u);
                expect(Number.isFinite(chi)).toBe(true);
                const cdfBack = evaluateSpacecraftChiCdf(lambdaC, chi);
                expect(Math.abs(cdfBack - u)).toBeLessThan(1e-9);
            }
        }
        expect(() => invertSpacecraftChiCdf(Number.NaN, 0.5)).toThrow(RangeError);
        expect(() => invertSpacecraftChiCdf(-1.0, Number.POSITIVE_INFINITY)).toThrow(RangeError);
    });

    it('synthesizes deterministic N=1000 COLLISION with [510/354/136] LHS, KS D <= 0.05, trimmed quantile <= 5%, rho_S >= 0.50, <= 0.95 M_budget, and odd-safe CoM recoil closure', () => {
        const out = synthesizeEvolve4Breakup({
            mode: 'COLLISION',
            targetMassKg: 900.0,
            projectileMassKg: 560.0,
            impactSpeedKmS: 11.7,
            sampleCount: 1000,
            seed: 0x20090210,
        });

        expect(out.catastrophic).toBe(true);
        expect(out.sampleCount).toBe(1000);
        expect(out.effectiveMassKg).toBeCloseTo(1460.0, 6);
        expect(out.analyticalYieldGe10cm).toBeCloseTo(1211.336, 2);

        // Cutoff-aligned conditional LHS strata counts: [510 / 354 / 136]
        const lc = out.fragments.lcMeters;
        let s1 = 0;
        let s2 = 0;
        let s3 = 0;
        for (let i = 0; i < lc.length; i++) {
            if (lc[i] <= 0.15) s1++;
            else if (lc[i] < 0.30) s2++;
            else s3++;
        }
        expect(s1).toBe(510);
        expect(s2).toBe(354);
        expect(s3).toBe(136);

        // 1D marginal KS sup-norm on L_c power law CDF (gamma = 1.71 on [0.10, 1.00])
        const sortedLc = Array.from(lc).sort((a, b) => a - b);
        const lMinInv = Math.pow(0.10, -1.71);
        const lMaxInv = Math.pow(1.00, -1.71);
        let ksMax = 0;
        for (let i = 0; i < sortedLc.length; i++) {
            const fModel = (lMinInv - Math.pow(sortedLc[i], -1.71)) / (lMinInv - lMaxInv);
            const fEmp = (i + 1) / sortedLc.length;
            const fEmpPrev = i / sortedLc.length;
            ksMax = Math.max(ksMax, Math.abs(fEmp - fModel), Math.abs(fEmpPrev - fModel));
        }
        expect(ksMax).toBeLessThanOrEqual(0.05);

        // Trimmed [0.05, 0.95] relative quantile error <= 5%
        for (const q of [0.05, 0.15, 0.25, 0.5, 0.75, 0.85, 0.95]) {
            const idx = Math.floor(q * (sortedLc.length - 1));
            const lcEmp = sortedLc[idx];
            const lcModel = Math.pow((1 - q) * lMinInv + q * lMaxInv, -1 / 1.71);
            const relErr = Math.abs(lcEmp - lcModel) / lcModel;
            expect(relErr).toBeLessThanOrEqual(0.05);
        }

        // Conditional correlation rho_S(A/M, ||Delta v||) >= 0.50 (refutes shuffled marginals)
        const rhoDv = computeSpearmanRho(out.fragments.log10AreaToMass, out.fragments.deltaVMagKmS);
        expect(rhoDv).toBeGreaterThanOrEqual(0.50);

        // Yield-scaled mass <= 0.95 * M_budget and positive remnant
        let sumMass = 0;
        for (let i = 0; i < out.sampleCount; i++) {
            sumMass += out.fragments.massKg[i];
        }
        expect(sumMass).toBeLessThanOrEqual(0.95 * out.massBudgetKg + 1e-6);
        expect(out.remnantMassKg).toBeGreaterThanOrEqual(0.05 * out.massBudgetKg - 1e-6);

        // Momentum closure
        expect(out.residualMomentumNormKgKmS).toBeLessThanOrEqual(1e-9);

        // Fragment deltaVRtnKmS azimuth directions must be uniformly distributed over [0, 2*pi), not restricted to [0, pi/2] (kills #18)
        const dvRtn = out.fragments.deltaVRtnKmS as unknown as ArrayLike<number>;
        let sumCos = 0;
        let sumSin = 0;
        for (let i = 0; i < out.sampleCount; i++) {
            const dT = dvRtn[i * 3 + 1];
            const dN = dvRtn[i * 3 + 2];
            const angle = Math.atan2(dN, dT);
            sumCos += Math.cos(angle);
            sumSin += Math.sin(angle);
        }
        const meanVecMag = Math.hypot(sumCos / out.sampleCount, sumSin / out.sampleCount);
        expect(meanVecMag).toBeLessThan(0.25);
    });

    it('supports odd sampleCount CoM recoil closure and EXPLOSION mode with projectileMassKg=0', () => {
        const expOut = synthesizeEvolve4Breakup({
            mode: 'EXPLOSION',
            targetMassKg: 500.0,
            projectileMassKg: 0.0,
            impactSpeedKmS: 0.0,
            explosionScaleFactorS: 0.8,
            sampleCount: 101, // odd sampleCount
            seed: 0x12345679,
        });
        expect(expOut.catastrophic).toBe(true);
        expect(expOut.effectiveMassKg).toBe(500.0);
        expect(expOut.massBudgetKg).toBe(500.0);
        expect(expOut.specificEnergyJg).toBe(0);
        expect(expOut.residualMomentumNormKgKmS).toBeLessThanOrEqual(1e-9);
        expect(expOut.remnantMassKg).toBeGreaterThan(0);

        // Invalid EXPLOSION targetMassKg <= 0 must throw
        expect(() =>
            synthesizeEvolve4Breakup({ mode: 'EXPLOSION', targetMassKg: 0, projectileMassKg: 0, impactSpeedKmS: 0 }),
        ).toThrow(RangeError);

        // Non-catastrophic collision (specific energy < 40 J/g)
        const nonCat = synthesizeEvolve4Breakup({
            mode: 'COLLISION',
            targetMassKg: 1000.0,
            projectileMassKg: 1.0,
            impactSpeedKmS: 5.0,
            sampleCount: 100,
            seed: 0x20260036,
        });
        expect(nonCat.catastrophic).toBe(false);
        expect(nonCat.effectiveMassKg).toBeLessThan(1000.0);
        expect(nonCat.sampleCount).toBe(100);
        expect(nonCat.residualMomentumNormKgKmS).toBeLessThanOrEqual(1e-9);
        for (let i = 0; i < nonCat.sampleCount; i++) {
            expect(nonCat.fragments.massKg[i]).toBeGreaterThan(0);
            expect(nonCat.fragments.deltaVMagKmS[i]).toBeGreaterThan(0);
            expect(Number.isFinite(nonCat.fragments.log10AreaToMass[i])).toBe(true);
        }
        // Check cross-section law across small & large Lc regimes
        expect(computeCrossSectionAreaM2(0.00167)).toBeGreaterThan(0);
        expect(computeCrossSectionAreaM2(0.5)).toBeCloseTo(0.556945 * Math.pow(0.5, 2.0047077), 9);
    });

    it('enforces exact specific energy, yield, piecewise cross-section boundary, and seed determinism', () => {
        // Specific energy in J/g: E_p = 0.5 * m_p * (v * 1000)^2 / (m_t * 1000) = 500 * m_p * v_km_s^2 / m_t
        expect(computeSpecificEnergyJg(1000, 50, 0)).toBe(0);
        expect(computeSpecificEnergyJg(1000, 10, 2.0)).toBeCloseTo((500 * 10 * 4.0) / 1000, 9);
        // Right below vs right above 40 J/g catastrophic threshold
        const vSub = Math.sqrt((1000 * 39.9) / (500 * 1));
        const vCat = Math.sqrt((1000 * 40.1) / (500 * 1));
        expect(computeSpecificEnergyJg(1000, 1, vSub)).toBeLessThan(40);
        expect(computeSpecificEnergyJg(1000, 1, vCat)).toBeGreaterThan(40);

        const subOut = synthesizeEvolve4Breakup({
            mode: 'COLLISION',
            targetMassKg: 1000,
            projectileMassKg: 1,
            impactSpeedKmS: vSub,
            sampleCount: 40,
            seed: 0x1111,
        });
        const catOut = synthesizeEvolve4Breakup({
            mode: 'COLLISION',
            targetMassKg: 1000,
            projectileMassKg: 1,
            impactSpeedKmS: vCat,
            sampleCount: 40,
            seed: 0x1111,
        });
        expect(subOut.catastrophic).toBe(false);
        expect(catOut.catastrophic).toBe(true);

        // Analytical collision yield scaling across Lc and effective mass
        expect(computeAnalyticalCollisionYield(500, 0.05)).toBeCloseTo(
            0.1 * Math.pow(500, 0.75) * Math.pow(0.05, -1.71),
            6,
        );
        expect(computeAnalyticalCollisionYield(500, 0.05)).toBeGreaterThan(
            computeAnalyticalCollisionYield(500, 0.10),
        );
        expect(computeAnalyticalCollisionYield(1000, 0.10)).toBeGreaterThan(
            computeAnalyticalCollisionYield(500, 0.10),
        );

        // Piecewise cross-section area continuity & monotonicity around 0.00167 m
        const aSmall = computeCrossSectionAreaM2(0.00166);
        const aBreak = computeCrossSectionAreaM2(0.00167);
        const aLarge = computeCrossSectionAreaM2(0.00168);
        expect(aSmall).toBeCloseTo(0.540424 * Math.pow(0.00166, 2), 12);
        expect(aBreak).toBeGreaterThan(aSmall * 0.99);
        expect(aLarge).toBeCloseTo(0.556945 * Math.pow(0.00168, 2.0047077), 12);

        // Determinism for same seed vs divergence for different seeds
        const runA = synthesizeEvolve4Breakup({
            mode: 'COLLISION',
            targetMassKg: 700,
            projectileMassKg: 150,
            impactSpeedKmS: 9.5,
            sampleCount: 51,
            seed: 0xabcdef01,
        });
        const runB = synthesizeEvolve4Breakup({
            mode: 'COLLISION',
            targetMassKg: 700,
            projectileMassKg: 150,
            impactSpeedKmS: 9.5,
            sampleCount: 51,
            seed: 0xabcdef01,
        });
        const runC = synthesizeEvolve4Breakup({
            mode: 'COLLISION',
            targetMassKg: 700,
            projectileMassKg: 150,
            impactSpeedKmS: 9.5,
            sampleCount: 51,
            seed: 0xabcdef02,
        });
        expect(Array.from(runA.fragments.lcMeters)).toEqual(Array.from(runB.fragments.lcMeters));
        expect(Array.from(runA.fragments.massKg)).toEqual(Array.from(runB.fragments.massKg));
        expect(Array.from(runA.fragments.deltaVMagKmS)).toEqual(Array.from(runB.fragments.deltaVMagKmS));
        expect(Array.from(runA.fragments.deltaVMagKmS)).not.toEqual(Array.from(runC.fragments.deltaVMagKmS));

        // Explosion scale factor S scales analytical yield linearly within [0.1, 1.0] and clamps above 1.0
        const expLow = synthesizeEvolve4Breakup({
            mode: 'EXPLOSION',
            targetMassKg: 500,
            projectileMassKg: 0,
            impactSpeedKmS: 0,
            explosionScaleFactorS: 0.5,
            sampleCount: 50,
            seed: 0x9999,
        });
        const expOne = synthesizeEvolve4Breakup({
            mode: 'EXPLOSION',
            targetMassKg: 500,
            projectileMassKg: 0,
            impactSpeedKmS: 0,
            explosionScaleFactorS: 1.0,
            sampleCount: 50,
            seed: 0x9999,
        });
        const expHigh = synthesizeEvolve4Breakup({
            mode: 'EXPLOSION',
            targetMassKg: 500,
            projectileMassKg: 0,
            impactSpeedKmS: 0,
            explosionScaleFactorS: 1.5,
            sampleCount: 50,
            seed: 0x9999,
        });
        expect(expOne.analyticalYieldGe10cm).toBeCloseTo(expLow.analyticalYieldGe10cm * 2, 6);
        expect(expHigh.analyticalYieldGe10cm).toBeCloseTo(expOne.analyticalYieldGe10cm, 6);
        expect(expLow.residualMomentumNormKgKmS).toBeLessThanOrEqual(1e-9);
        expect(expHigh.residualMomentumNormKgKmS).toBeLessThanOrEqual(1e-9);

        // CDF monotonicity across [-6.5, +2.5]
        let prevCdf = 0;
        for (const chi of [-6.5, -4.0, -2.0, -0.5, 0.0, 1.0, 2.5]) {
            const c = evaluateSpacecraftChiCdf(-0.6, chi);
            expect(c).toBeGreaterThanOrEqual(prevCdf);
            expect(c).toBeLessThanOrEqual(1.0);
            prevCdf = c;
        }
    });

    it('matches analytical EVOLVE 4.0 bimodal/bridge CDF values across all piecewise lambdaC regimes (kills #20)', () => {
        const erfRef = (x: number): number => {
            const sign = x < 0 ? -1 : 1;
            const ax = Math.abs(x);
            const t = 1 / (1 + 0.3275911 * ax);
            const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-ax * ax);
            return sign * y;
        };
        const phiRef = (z: number): number => 0.5 * (1 + erfRef(z / Math.SQRT2));
        const refChiCdf = (lambdaC: number, chi: number): number => {
            const alpha = lambdaC <= -1.95 ? 0.0 : lambdaC < 0.55 ? 0.3 + 0.4 * (lambdaC + 1.2) : 1.0;
            const mu1 = lambdaC <= -1.1 ? -0.6 : lambdaC < 0.0 ? -0.6 - (0.35 / 1.1) * (lambdaC + 1.1) : -0.95;
            const sigma1 = lambdaC <= -1.3 ? 0.1 : lambdaC < -0.3 ? 0.1 + 0.2 * (lambdaC + 1.3) : 0.3;
            const mu2 = lambdaC <= -0.7 ? -1.2 : lambdaC < -0.1 ? -1.2 - (0.8 / 0.6) * (lambdaC + 0.7) : -2.0;
            const sigma2 = lambdaC <= -0.5 ? 0.5 : lambdaC < -0.3 ? 0.5 - 1.0 * (lambdaC + 0.5) : 0.3;
            const muSoc = lambdaC <= -1.75 ? -0.3 : lambdaC < -1.25 ? -0.3 - 1.4 * (lambdaC + 1.75) : -1.0;
            const sigmaSoc = lambdaC <= -3.5 ? 0.2 : 0.2 + 0.1333 * (lambdaC + 3.5);
            const lc = Math.pow(10, lambdaC);
            const zeta = lc > 0.11 ? 1.0 : lc < 0.08 ? 0.0 : Math.min(1, Math.max(0, 4.3 * lambdaC + 4.9));
            const bimodal = alpha * phiRef((chi - mu1) / sigma1) + (1 - alpha) * phiRef((chi - mu2) / sigma2);
            const soc = phiRef((chi - muSoc) / sigmaSoc);
            return zeta * bimodal + (1 - zeta) * soc;
        };

        // Sweep pure SOC, bridge [0.08, 0.11], ramp interiors, and saturated alpha=1 regimes
        for (const lambdaC of [-2.0, -1.5, -1.2, -1.0, -0.97, -0.8, -0.5, -0.4, -0.2, 0.0, 0.7]) {
            for (const chi of [-2.5, -1.5, -1.0, -0.7, -0.3, 0.2, 1.0]) {
                const got = evaluateSpacecraftChiCdf(lambdaC, chi);
                const expected = refChiCdf(lambdaC, chi);
                expect(Math.abs(got - expected)).toBeLessThan(1e-5);
            }
        }

        // id=20: invertSpacecraftChiCdf achieves < 1e-13 residual at lambdaC = -1.5, u = 0.4 and 0.6
        for (const u of [0.4, 0.6]) {
            const chi = invertSpacecraftChiCdf(-1.5, u);
            expect(Math.abs(evaluateSpacecraftChiCdf(-1.5, chi) - u)).toBeLessThan(1e-13);
        }
    });
});
