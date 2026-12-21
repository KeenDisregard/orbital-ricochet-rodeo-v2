import {
    DEFAULT_MITIGATION_MC32_SEED,
    createMulberry32,
    inverseStandardNormalCdf
} from '../math/prng';
import {
    computeKingHeleLifetimeYears,
    type SolarFluxRegime
} from './atmosphericDecay';

const MU_KM3_S2 = 398600.8;
const EARTH_RADIUS_KM = 6378.135;
const SEC_PER_JULIAN_YEAR = 31557600.0;
const FOUR_THIRDS_PI = (4 / 3) * Math.PI;
const DT_YR = 0.25;
const STEPS = 800; // 0.00, 0.25, ..., 200.00 (801 points)

export type MitigationPolicyId =
    | 'TIER0_BAU'
    | 'NFL_DIAGNOSTIC'
    | 'TIER1_PMD25_90'
    | 'TIER2_PMD5_90'
    | 'TIER3_PMD5_90_ADR5'
    | 'TIER4_PMD5_90_ADR15';

export interface MitigationShellCalibration {
    readonly hMinKm: number;
    readonly iPmd0: number;
    readonly derelicts0: number;
    readonly fragments0: number;
    readonly launchRatePerYr: number;
    readonly adrWeightShare: number;
}

// Stylized 3-compartment LEO >= 10 cm inventory calibrated to Liou (2011, Adv. Space Res. 47:1865-1876)
// baseline scale (15,145 initial >= 10 cm objects = 1,878 I_PMD + 2,480 D + 10,787 F; 95.0 intact launches/yr;
// 100% of adrWeightShare in [750, 1,000) km).
export const MITIGATION_18_SHELL_TABLE: ReadonlyArray<MitigationShellCalibration> = [
    { hMinKm: 300,  iPmd0: 35,  derelicts0: 5,   fragments0: 15,   launchRatePerYr: 3.5,  adrWeightShare: 0.00 },
    { hMinKm: 350,  iPmd0: 50,  derelicts0: 8,   fragments0: 22,   launchRatePerYr: 4.5,  adrWeightShare: 0.00 },
    { hMinKm: 400,  iPmd0: 95,  derelicts0: 15,  fragments0: 40,   launchRatePerYr: 7.0,  adrWeightShare: 0.00 },
    { hMinKm: 450,  iPmd0: 130, derelicts0: 22,  fragments0: 65,   launchRatePerYr: 8.5,  adrWeightShare: 0.00 },
    { hMinKm: 500,  iPmd0: 210, derelicts0: 45,  fragments0: 120,  launchRatePerYr: 11.0, adrWeightShare: 0.00 },
    { hMinKm: 550,  iPmd0: 230, derelicts0: 55,  fragments0: 160,  launchRatePerYr: 12.5, adrWeightShare: 0.00 },
    { hMinKm: 600,  iPmd0: 130, derelicts0: 85,  fragments0: 260,  launchRatePerYr: 6.0,  adrWeightShare: 0.00 },
    { hMinKm: 650,  iPmd0: 110, derelicts0: 120, fragments0: 410,  launchRatePerYr: 5.0,  adrWeightShare: 0.00 },
    { hMinKm: 700,  iPmd0: 105, derelicts0: 175, fragments0: 720,  launchRatePerYr: 5.0,  adrWeightShare: 0.00 },
    { hMinKm: 750,  iPmd0: 155, derelicts0: 380, fragments0: 1750, launchRatePerYr: 7.5,  adrWeightShare: 0.20 },
    { hMinKm: 800,  iPmd0: 190, derelicts0: 490, fragments0: 2450, launchRatePerYr: 9.0,  adrWeightShare: 0.28 },
    { hMinKm: 850,  iPmd0: 160, derelicts0: 410, fragments0: 2050, launchRatePerYr: 7.5,  adrWeightShare: 0.24 },
    { hMinKm: 900,  iPmd0: 105, derelicts0: 290, fragments0: 1250, launchRatePerYr: 4.0,  adrWeightShare: 0.15 },
    { hMinKm: 950,  iPmd0: 90,  derelicts0: 250, fragments0: 980,  launchRatePerYr: 3.2,  adrWeightShare: 0.13 },
    { hMinKm: 1000, iPmd0: 25,  derelicts0: 40,  fragments0: 160,  launchRatePerYr: 0.2,  adrWeightShare: 0.00 },
    { hMinKm: 1050, iPmd0: 20,  derelicts0: 32,  fragments0: 120,  launchRatePerYr: 0.2,  adrWeightShare: 0.00 },
    { hMinKm: 1100, iPmd0: 18,  derelicts0: 28,  fragments0: 105,  launchRatePerYr: 0.2,  adrWeightShare: 0.00 },
    { hMinKm: 1150, iPmd0: 20,  derelicts0: 30,  fragments0: 110,  launchRatePerYr: 0.2,  adrWeightShare: 0.00 }
];

export const MITIGATION_N_SBM_CAT = 0.1 * Math.pow(1460.0, 0.75) * Math.pow(0.10, -1.71);
export const MITIGATION_SIGMA_CAT_KM2 = 1.0e-5;
export const MITIGATION_ETA_FRAG = 0.015;
export const MITIGATION_BETA_INTACT_KG_M2 = 50.0;
export const MITIGATION_BETA_FRAG_KG_M2 = 12.0;

function resolvePolicyTuple(policy: MitigationPolicyId): {
    pPmd: number;
    tauPmdYr: number;
    rAdrTotYr: number;
    launchMult: number;
} {
    switch (policy) {
        case 'NFL_DIAGNOSTIC':
            return { pPmd: 0.0, tauPmdYr: 1e9, rAdrTotYr: 0.0, launchMult: 0.0 };
        case 'TIER0_BAU':
            return { pPmd: 0.0, tauPmdYr: 1e9, rAdrTotYr: 0.0, launchMult: 1.0 };
        case 'TIER1_PMD25_90':
            return { pPmd: 0.90, tauPmdYr: 25.0, rAdrTotYr: 0.0, launchMult: 1.0 };
        case 'TIER2_PMD5_90':
            return { pPmd: 0.90, tauPmdYr: 5.0, rAdrTotYr: 0.0, launchMult: 1.0 };
        case 'TIER3_PMD5_90_ADR5':
            return { pPmd: 0.90, tauPmdYr: 5.0, rAdrTotYr: 5.0, launchMult: 1.0 };
        case 'TIER4_PMD5_90_ADR15':
            return { pPmd: 0.90, tauPmdYr: 5.0, rAdrTotYr: 15.0, launchMult: 1.0 };
    }
}

/**
 * Exponential integrator phi_1(z) = (1 - exp(-z)) / z with Taylor guard near 0.
 * Ensures exact positivity-preserving exponential decay on stiff 300 km High-Solar shells.
 */
export function phi1Exponential(z: number): number {
    if (Math.abs(z) < 1e-8) {
        return 1.0 - 0.5 * z + (z * z) / 6.0;
    }
    return -Math.expm1(-z) / z;
}

/**
 * Inverse CDF sampling for Poisson(lambda), using exact Knuth recurrence for lambda < 25
 * and normal approximation for lambda >= 25 to prevent exp(-lambda) underflow.
 */
export function poissonInverseCdf(u: number, lambda: number): number {
    if (!Number.isFinite(u)) {
        throw new RangeError(`poissonInverseCdf requires finite u, got ${String(u)}`);
    }
    if (!Number.isFinite(lambda) || lambda <= 0) {
        return 0;
    }
    const uClamped = Math.min(1 - 1e-15, Math.max(1e-15, u));
    if (lambda < 25.0) {
        let p = Math.exp(-lambda);
        let cdf = p;
        let k = 0;
        while (uClamped > cdf && k < 250) {
            k += 1;
            p *= lambda / k;
            cdf += p;
        }
        return k;
    }
    const z = inverseStandardNormalCdf(uClamped);
    return Math.max(0, Math.round(lambda + Math.sqrt(lambda) * z));
}

interface ShellConstants {
    volumeKm3: Float64Array;
    lIntYr: Float64Array;
    lFragYr: Float64Array;
    kappaCol: Float64Array;
    critVolKm3: number;
}

function buildShellConstants(solarRegime: SolarFluxRegime): ShellConstants {
    const n = MITIGATION_18_SHELL_TABLE.length;
    const volumeKm3 = new Float64Array(n);
    const lIntYr = new Float64Array(n);
    const lFragYr = new Float64Array(n);
    const kappaCol = new Float64Array(n);
    let critVolKm3 = 0;

    for (let k = 0; k < n; k++) {
        const s = MITIGATION_18_SHELL_TABLE[k];
        const rLo = EARTH_RADIUS_KM + s.hMinKm;
        const rHi = rLo + 50.0;
        const vol = FOUR_THIRDS_PI * (rHi * rHi * rHi - rLo * rLo * rLo);
        volumeKm3[k] = vol;
        if (k >= 9 && k <= 13) {
            critVolKm3 += vol;
        }
        const hMid = s.hMinKm + 25.0;
        lIntYr[k] = computeKingHeleLifetimeYears(hMid, MITIGATION_BETA_INTACT_KG_M2, solarRegime);
        lFragYr[k] = computeKingHeleLifetimeYears(hMid, MITIGATION_BETA_FRAG_KG_M2, solarRegime);
        const vCircKmS = Math.sqrt(MU_KM3_S2 / (EARTH_RADIUS_KM + hMid));
        kappaCol[k] =
            (0.5 * 1.32 * vCircKmS * SEC_PER_JULIAN_YEAR * MITIGATION_SIGMA_CAT_KM2) / vol;
    }

    return { volumeKm3, lIntYr, lFragYr, kappaCol, critVolKm3 };
}

function runSingleTrajectory(
    policy: MitigationPolicyId,
    constants: ShellConstants,
    rngNext: (() => number) | null
): {
    totalLeoObjectsSeries: Float64Array;
    critical750To1000DensitySeries: Float64Array;
    peakShellDensityPerKm3: number;
    endHorizonDensityPerKm3: number;
    cumulativeCatastrophicCollisions: number;
} {
    const nShells = MITIGATION_18_SHELL_TABLE.length;
    const { pPmd, tauPmdYr, rAdrTotYr, launchMult } = resolvePolicyTuple(policy);

    const iPmd = new Float64Array(nShells);
    const derelicts = new Float64Array(nShells);
    const fragments = new Float64Array(nShells);

    for (let k = 0; k < nShells; k++) {
        const s = MITIGATION_18_SHELL_TABLE[k];
        iPmd[k] = s.iPmd0;
        derelicts[k] = s.derelicts0;
        fragments[k] = s.fragments0;
    }

    const totalLeoObjectsSeries = new Float64Array(STEPS + 1);
    const critical750To1000DensitySeries = new Float64Array(STEPS + 1);

    const recordStep = (stepIdx: number): { maxShellDensity: number } => {
        let total = 0;
        let critTotal = 0;
        let maxShellDensity = 0;
        for (let k = 0; k < nShells; k++) {
            const nk = iPmd[k] + derelicts[k] + fragments[k];
            total += nk;
            if (k >= 9 && k <= 13) {
                critTotal += nk;
            }
            const rho = nk / constants.volumeKm3[k];
            if (rho > maxShellDensity) {
                maxShellDensity = rho;
            }
        }
        totalLeoObjectsSeries[stepIdx] = total;
        critical750To1000DensitySeries[stepIdx] = critTotal / constants.critVolKm3;
        return { maxShellDensity };
    };

    let peakShellDensityPerKm3 = recordStep(0).maxShellDensity;
    let cumulativeCatastrophicCollisions = 0;
    let endHorizonDensityPerKm3 = peakShellDensityPerKm3;

    for (let s = 0; s < STEPS; s++) {
        for (let k = 0; k < nShells; k++) {
            const shell = MITIGATION_18_SHELL_TABLE[k];
            const lEff = launchMult * shell.launchRatePerYr;
            const rAdr = rAdrTotYr * shell.adrWeightShare;
            const iTot = iPmd[k] + derelicts[k];
            const invLInt = 1.0 / constants.lIntYr[k];
            const invLFrag = 1.0 / constants.lFragYr[k];
            const muPmd = Math.max(1.0 / tauPmdYr, invLInt);
            const kappa = constants.kappaCol[k];
            const fCurr = fragments[k];

            const cDotRaw = kappa * iTot * (iTot + MITIGATION_ETA_FRAG * fCurr);
            const alphaClamp =
                cDotRaw * DT_YR > 0.5 * iTot && cDotRaw > 0
                    ? (0.5 * iTot) / (cDotRaw * DT_YR)
                    : 1.0;

            let cRate: number;
            let gammaCol: number;
            let deltaC: number;

            if (rngNext === null) {
                cRate = alphaClamp * cDotRaw;
                gammaCol = iTot > 0 ? alphaClamp * kappa * (2.0 * iTot + MITIGATION_ETA_FRAG * fCurr) : 0.0;
                deltaC = cRate * DT_YR;
            } else {
                const u = rngNext();
                const lambda = alphaClamp * cDotRaw * DT_YR;
                const nCol = Math.min(Math.floor(0.5 * iTot), poissonInverseCdf(u, lambda));
                cRate = nCol / DT_YR;
                const denom = iTot + MITIGATION_ETA_FRAG * fCurr;
                gammaCol =
                    iTot > 0 && denom > 0
                        ? (cRate / iTot) * ((2.0 * iTot + MITIGATION_ETA_FRAG * fCurr) / denom)
                        : 0.0;
                deltaC = nCol;
            }

            cumulativeCatastrophicCollisions += deltaC;

            const lamI = muPmd + gammaCol;
            const lamD = invLInt + rAdr / (derelicts[k] + 10.0) + gammaCol;
            const lamF = invLFrag;

            const zI = lamI * DT_YR;
            const zD = lamD * DT_YR;
            const zF = lamF * DT_YR;

            // Exact positivity-preserving exponential decay (varphi_1 integrator)
            const nextI = Math.max(
                0,
                iPmd[k] * Math.exp(-zI) + pPmd * lEff * DT_YR * phi1Exponential(zI)
            );
            const nextD = Math.max(
                0,
                derelicts[k] * Math.exp(-zD) + (1.0 - pPmd) * lEff * DT_YR * phi1Exponential(zD)
            );
            const nextF = Math.max(
                0,
                fCurr * Math.exp(-zF) + MITIGATION_N_SBM_CAT * cRate * DT_YR * phi1Exponential(zF)
            );

            iPmd[k] = nextI;
            derelicts[k] = nextD;
            fragments[k] = nextF;
        }

        const { maxShellDensity } = recordStep(s + 1);
        if (maxShellDensity > peakShellDensityPerKm3) {
            peakShellDensityPerKm3 = maxShellDensity;
        }
        if (s === STEPS - 1) {
            endHorizonDensityPerKm3 = maxShellDensity;
        }
    }

    return {
        totalLeoObjectsSeries,
        critical750To1000DensitySeries,
        peakShellDensityPerKm3,
        endHorizonDensityPerKm3,
        cumulativeCatastrophicCollisions
    };
}

/**
 * Simulate 200-year 18-shell 3-compartment LEO debris evolution under the selected
 * mitigation policy in either MEAN_FIELD or MONTE_CARLO_32 mode.
 */
export function simulateMitigation200Yr(
    policy: MitigationPolicyId,
    options?: {
        mode?: 'MEAN_FIELD' | 'MONTE_CARLO_32';
        solarRegime?: SolarFluxRegime;
        seed?: number;
    }
): {
    years: Float64Array;
    peakShellDensityPerKm3: number;
    endHorizonDensityPerKm3: number;
    cumulativeCatastrophicCollisions: number;
    totalLeoObjectsSeries: Float64Array;
    critical750To1000DensitySeries: Float64Array;
    sigmaBandObjectsSeries?: Float64Array;
} {
    const mode = options?.mode ?? 'MEAN_FIELD';
    const solarRegime = options?.solarRegime ?? 'MODERATE';
    const seed = options?.seed ?? DEFAULT_MITIGATION_MC32_SEED;

    const years = new Float64Array(STEPS + 1);
    for (let s = 0; s <= STEPS; s++) {
        years[s] = s * DT_YR;
    }

    const constants = buildShellConstants(solarRegime);

    if (mode === 'MEAN_FIELD') {
        const res = runSingleTrajectory(policy, constants, null);
        return {
            years,
            peakShellDensityPerKm3: res.peakShellDensityPerKm3,
            endHorizonDensityPerKm3: res.endHorizonDensityPerKm3,
            cumulativeCatastrophicCollisions: res.cumulativeCatastrophicCollisions,
            totalLeoObjectsSeries: res.totalLeoObjectsSeries,
            critical750To1000DensitySeries: res.critical750To1000DensitySeries
        };
    }

    const runs = 32;
    const meanTotal = new Float64Array(STEPS + 1);
    const m2Total = new Float64Array(STEPS + 1);
    const meanCrit = new Float64Array(STEPS + 1);
    let sumPeak = 0;
    let sumEnd = 0;
    let sumCol = 0;

    for (let m = 0; m < runs; m++) {
        const runSeed = (seed + Math.imul(m, 0x9e3779b9)) >>> 0;
        const rng = createMulberry32(runSeed);
        const res = runSingleTrajectory(policy, constants, () => rng.nextFloat64());
        sumPeak += res.peakShellDensityPerKm3;
        sumEnd += res.endHorizonDensityPerKm3;
        sumCol += res.cumulativeCatastrophicCollisions;

        const invM = 1.0 / (m + 1);
        for (let s = 0; s <= STEPS; s++) {
            const x = res.totalLeoObjectsSeries[s];
            const delta = x - meanTotal[s];
            meanTotal[s] += delta * invM;
            const delta2 = x - meanTotal[s];
            m2Total[s] += delta * delta2;
            meanCrit[s] += res.critical750To1000DensitySeries[s];
        }
    }

    const sigmaBandObjectsSeries = new Float64Array(STEPS + 1);
    const invRuns = 1.0 / runs;
    for (let s = 0; s <= STEPS; s++) {
        meanCrit[s] *= invRuns;
        sigmaBandObjectsSeries[s] = Math.sqrt(Math.max(0, m2Total[s] / (runs - 1)));
    }

    return {
        years,
        peakShellDensityPerKm3: sumPeak * invRuns,
        endHorizonDensityPerKm3: sumEnd * invRuns,
        cumulativeCatastrophicCollisions: sumCol * invRuns,
        totalLeoObjectsSeries: meanTotal,
        critical750To1000DensitySeries: meanCrit,
        sigmaBandObjectsSeries
    };
}
