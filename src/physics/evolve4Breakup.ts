import { createMulberry32, inverseStandardNormalCdf, standardNormalCdf } from '../math/prng';

const INV_SQRT_2PI = 1 / Math.sqrt(2 * Math.PI);
const TWO_PI = Math.PI * 2;
const MIN_LC_DEFAULT = 0.10;
const MAX_LC_DEFAULT = 1.00;
const DEFAULT_SAMPLE_COUNT = 1000;
const DEFAULT_SEED = 0x20090210;

export interface Evolve4BreakupInput {
    mode?: 'COLLISION' | 'EXPLOSION';
    targetMassKg: number;
    projectileMassKg: number;
    impactSpeedKmS: number;
    explosionScaleFactorS?: number;
    minLcMeters?: number;
    maxLcMeters?: number;
    sampleCount?: number;
    seed?: number;
}

export interface Evolve4SampleOutput {
    specificEnergyJg: number;
    catastrophic: boolean;
    effectiveMassKg: number;
    massBudgetKg: number;
    analyticalYieldGe10cm: number;
    sampleCount: number;
    yieldScaledSubMeterMassKg: number;
    remnantMassKg: number;
    remnantRecoilKmS: [number, number, number];
    residualMomentumNormKgKmS: number;
    fragments: {
        lcMeters: Float64Array;
        log10AreaToMass: Float64Array;
        areaCrossSectionM2: Float64Array;
        massKg: Float64Array;
        deltaVMagKmS: Float64Array;
        deltaVRtnKmS: Float64Array;
    };
}

function clamp(v: number, lo: number, hi: number): number {
    return v < lo ? lo : v > hi ? hi : v;
}

function normalPdf(z: number): number {
    return INV_SQRT_2PI * Math.exp(-0.5 * z * z);
}

/**
 * Specific impact energy E_p [J/g] for a collision between two bodies (symmetric in target/projectile).
 * E_p = 500 * (min(m1, m2) / max(m1, m2)) * v_imp^2 [J/g], where v_imp is in km/s.
 */
export function computeSpecificEnergyJg(
    targetMassKg: number,
    projectileMassKg: number,
    impactSpeedKmS: number
): number {
    if (!Number.isFinite(targetMassKg) || targetMassKg <= 0) {
        throw new RangeError(`targetMassKg must be finite and > 0, got ${String(targetMassKg)}`);
    }
    if (!Number.isFinite(projectileMassKg) || projectileMassKg < 0) {
        throw new RangeError(`projectileMassKg must be finite and >= 0, got ${String(projectileMassKg)}`);
    }
    if (!Number.isFinite(impactSpeedKmS) || impactSpeedKmS < 0) {
        throw new RangeError(`impactSpeedKmS must be finite and >= 0, got ${String(impactSpeedKmS)}`);
    }
    if (projectileMassKg === 0 || impactSpeedKmS === 0) {
        return 0;
    }
    const mt = Math.max(targetMassKg, projectileMassKg);
    const mp = Math.min(targetMassKg, projectileMassKg);
    return 500.0 * (mp / mt) * impactSpeedKmS * impactSpeedKmS;
}

/**
 * NASA EVOLVE 4.0 analytical cumulative collision fragment yield N(>= L_c).
 * N(>= L_c) = 0.1 * M_eff^0.75 * L_c^-1.71
 */
export function computeAnalyticalCollisionYield(
    effectiveMassKg: number,
    lcMinMeters: number = MIN_LC_DEFAULT
): number {
    if (!Number.isFinite(effectiveMassKg) || effectiveMassKg <= 0) {
        throw new RangeError(`effectiveMassKg must be finite and > 0, got ${String(effectiveMassKg)}`);
    }
    if (!Number.isFinite(lcMinMeters) || lcMinMeters <= 0) {
        throw new RangeError(`lcMinMeters must be finite and > 0, got ${String(lcMinMeters)}`);
    }
    return 0.1 * Math.pow(effectiveMassKg, 0.75) * Math.pow(lcMinMeters, -1.71);
}

/**
 * NASA EVOLVE 4.0 piecewise cross-sectional area A_x [m^2] from characteristic length L_c [m].
 */
export function computeCrossSectionAreaM2(lcMeters: number): number {
    if (!Number.isFinite(lcMeters) || lcMeters <= 0) {
        throw new RangeError(`lcMeters must be finite and > 0, got ${String(lcMeters)}`);
    }
    if (lcMeters < 0.00167) {
        return 0.540424 * lcMeters * lcMeters;
    }
    return 0.556945 * Math.pow(lcMeters, 2.0047077);
}

/**
 * Inlined EVOLVE 4.0 spacecraft (SC) bimodal + small-object-cloud (SOC) unimodal
 * distribution parameters for chi = log10(A/M [m^2/kg]) given lambda_c = log10(L_c / 1 m).
 *
 * Bridge discontinuity disclosures:
 * 1) +0.2220 bridge step at L_c = 0.11 m: clamp(4.3 * lambda_c + 4.9, 0, 1) jumps
 *    from 0.7780 to 1.0000 at L_c = 0.11 m (across the [0.10, 0.11] m bridge interval,
 *    affecting ~15.34% of the Pareto slice / ~4.81% SOC share / ~1.70% mean SOC-weight
 *    delta versus a continuous ramp to 1.0 at 0.11 m).
 * 2) +0.1833 bridge step at L_c = 0.08 m: clamp(4.3 * lambda_c + 4.9, 0, 1) jumps
 *    from 0.0000 to 0.1833 at L_c = 0.08 m (unreached on default minLcMeters = 0.10 m).
 * 3) Johnson et al. (2001) Eq. (7) unclamped sigma_SOC(lambda_c) = 0.2 + 0.1333 * (lambda_c + 3.5)
 *    for lambda_c > -3.5 (evaluates to 0.5333 at L_c = 0.10 m, lambda_c = -1.0).
 */
function getSpacecraftChiMixtureParams(lambdaC: number): {
    barZeta: number;
    alphaSc: number;
    mu1Sc: number;
    sigma1Sc: number;
    mu2Sc: number;
    sigma2Sc: number;
    muSoc: number;
    sigmaSoc: number;
} {
    const lc = Math.pow(10, lambdaC);

    const alphaSc =
        lambdaC <= -1.95 ? 0.0 :
        lambdaC < 0.55 ? 0.3 + 0.4 * (lambdaC + 1.2) :
        1.0;

    const mu1Sc =
        lambdaC <= -1.10 ? -0.6 :
        lambdaC < 0.0 ? -0.6 - (0.35 / 1.1) * (lambdaC + 1.10) :
        -0.95;

    const sigma1Sc =
        lambdaC <= -1.30 ? 0.1 :
        lambdaC < -0.30 ? 0.1 + 0.2 * (lambdaC + 1.30) :
        0.3;

    const mu2Sc =
        lambdaC <= -0.70 ? -1.2 :
        lambdaC < -0.10 ? -1.2 - (0.8 / 0.6) * (lambdaC + 0.70) :
        -2.0;

    const sigma2Sc =
        lambdaC <= -0.50 ? 0.5 :
        lambdaC < -0.30 ? 0.5 - 1.0 * (lambdaC + 0.50) :
        0.3;

    const muSoc =
        lambdaC <= -1.75 ? -0.3 :
        lambdaC < -1.25 ? -0.3 - 1.4 * (lambdaC + 1.75) :
        -1.0;

    // Unclamped Johnson et al. (2001) Eq. (7) SOC standard deviation (0.5333 at L_c = 0.10 m)
    const sigmaSoc =
        lambdaC <= -3.5 ? 0.2 :
        0.2 + 0.1333 * (lambdaC + 3.5);

    // Bridge weight: +0.1833 step at L_c = 0.08 m (unreached at default minLcMeters = 0.10 m)
    // and +0.2220 step at L_c = 0.11 m (0.7780 -> 1.0000 across [0.10, 0.11] m).
    const barZeta =
        lc > 0.11 ? 1.0 :
        lc < 0.08 ? 0.0 :
        clamp(4.3 * lambdaC + 4.9, 0.0, 1.0);

    return { barZeta, alphaSc, mu1Sc, sigma1Sc, mu2Sc, sigma2Sc, muSoc, sigmaSoc };
}

/**
 * Evaluate combined EVOLVE 4.0 spacecraft A/M log10 CDF F_{A/M}^{SC}(chi | lambda_c).
 */
export function evaluateSpacecraftChiCdf(lambdaC: number, chi: number): number {
    if (!Number.isFinite(lambdaC) || !Number.isFinite(chi)) {
        throw new RangeError('evaluateSpacecraftChiCdf requires finite lambdaC and chi');
    }
    const p = getSpacecraftChiMixtureParams(lambdaC);
    const cdf1 = standardNormalCdf((chi - p.mu1Sc) / p.sigma1Sc);
    const cdf2 = standardNormalCdf((chi - p.mu2Sc) / p.sigma2Sc);
    const cdfSoc = standardNormalCdf((chi - p.muSoc) / p.sigmaSoc);
    const scPart = p.alphaSc * cdf1 + (1 - p.alphaSc) * cdf2;
    return p.barZeta * scPart + (1 - p.barZeta) * cdfSoc;
}

function evaluateSpacecraftChiPdf(lambdaC: number, chi: number): number {
    const p = getSpacecraftChiMixtureParams(lambdaC);
    const pdf1 = normalPdf((chi - p.mu1Sc) / p.sigma1Sc) / p.sigma1Sc;
    const pdf2 = normalPdf((chi - p.mu2Sc) / p.sigma2Sc) / p.sigma2Sc;
    const pdfSoc = normalPdf((chi - p.muSoc) / p.sigmaSoc) / p.sigmaSoc;
    const scPart = p.alphaSc * pdf1 + (1 - p.alphaSc) * pdf2;
    return p.barZeta * scPart + (1 - p.barZeta) * pdfSoc;
}

/**
 * Invert the combined EVOLVE 4.0 spacecraft A/M log10 CDF via 40-step safeguarded
 * Newton-bisection initialized on [-6.5, +2.5] (expanding outward if needed).
 */
export function invertSpacecraftChiCdf(lambdaC: number, u: number): number {
    if (!Number.isFinite(lambdaC) || !Number.isFinite(u)) {
        throw new RangeError('invertSpacecraftChiCdf requires finite lambdaC and u');
    }
    const uClamped = Math.min(1 - 1e-12, Math.max(1e-12, u));

    let lo = -6.5;
    let hi = 2.5;
    let fLo = evaluateSpacecraftChiCdf(lambdaC, lo) - uClamped;
    while (fLo > 0 && lo > -30.0) {
        lo -= 1.0;
        fLo = evaluateSpacecraftChiCdf(lambdaC, lo) - uClamped;
    }
    let fHi = evaluateSpacecraftChiCdf(lambdaC, hi) - uClamped;
    while (fHi < 0 && hi < 30.0) {
        hi += 1.0;
        fHi = evaluateSpacecraftChiCdf(lambdaC, hi) - uClamped;
    }

    let x = 0.5 * (lo + hi);
    for (let iter = 0; iter < 40; iter++) {
        const fx = evaluateSpacecraftChiCdf(lambdaC, x) - uClamped;
        if (Math.abs(fx) < 1e-12) {
            return x;
        }
        if (fx < 0) {
            lo = x;
        } else {
            hi = x;
        }

        const dfx = evaluateSpacecraftChiPdf(lambdaC, x);
        let nextX = 0.5 * (lo + hi);
        if (dfx > 1e-15 && Number.isFinite(dfx)) {
            const newtonX = x - fx / dfx;
            if (newtonX > lo && newtonX < hi) {
                nextX = newtonX;
            }
        }
        x = nextX;
        if (hi - lo < 1e-13) {
            return x;
        }
    }
    return x;
}

function fillStratifiedShuffledUniforms(
    target: Float64Array,
    indices: readonly number[],
    rngNext: () => number
): void {
    const m = indices.length;
    if (m === 0) return;

    const perm = new Int32Array(m);
    for (let i = 0; i < m; i++) {
        perm[i] = i;
    }
    for (let i = m - 1; i > 0; i--) {
        const j = Math.floor(rngNext() * (i + 1));
        const tmp = perm[i];
        perm[i] = perm[j];
        perm[j] = tmp;
    }

    for (let i = 0; i < m; i++) {
        const u = (perm[i] + rngNext()) / m;
        target[indices[i]] = Math.min(1 - 1e-12, Math.max(1e-12, u));
    }
}

/**
 * Synthesize a deterministic NASA EVOLVE 4.0 breakup cloud with cutoff-aligned
 * conditional LHS ([510/354/136] at nominal N = 1,000 COLLISION on [0.10, 1.00] m),
 * yield-scaled mass closure (<= 0.95 M_budget), and odd-safe antithetic/remnant-recoil
 * momentum conservation.
 */
export function synthesizeEvolve4Breakup(input: Evolve4BreakupInput): Evolve4SampleOutput {
    const mode = input.mode ?? 'COLLISION';
    const minLcMeters = input.minLcMeters ?? MIN_LC_DEFAULT;
    const maxLcMeters = input.maxLcMeters ?? MAX_LC_DEFAULT;
    const sampleCount = input.sampleCount ?? DEFAULT_SAMPLE_COUNT;
    const seed = input.seed ?? DEFAULT_SEED;

    if (!Number.isFinite(input.targetMassKg) || input.targetMassKg <= 0) {
        throw new RangeError(`targetMassKg must be finite and > 0, got ${String(input.targetMassKg)}`);
    }
    if (!Number.isFinite(minLcMeters) || !Number.isFinite(maxLcMeters) || minLcMeters <= 0 || maxLcMeters <= minLcMeters) {
        throw new RangeError(`Invalid characteristic length bounds [${String(minLcMeters)}, ${String(maxLcMeters)}]`);
    }
    if (!Number.isInteger(sampleCount) || sampleCount < 1) {
        throw new RangeError(`sampleCount must be an integer >= 1, got ${String(sampleCount)}`);
    }

    let specificEnergyJg: number;
    let catastrophic: boolean;
    let effectiveMassKg: number;
    let massBudgetKg: number;
    let analyticalYieldGe10cm: number;
    let gamma: number;

    if (mode === 'EXPLOSION') {
        const scaleS = clamp(input.explosionScaleFactorS ?? 1.0, 0.1, 1.0);
        specificEnergyJg = 0;
        catastrophic = true;
        effectiveMassKg = input.targetMassKg;
        massBudgetKg = input.targetMassKg;
        gamma = 1.60;
        analyticalYieldGe10cm = 6.0 * scaleS * Math.pow(minLcMeters, -gamma);
    } else {
        if (!Number.isFinite(input.projectileMassKg) || input.projectileMassKg <= 0) {
            throw new RangeError(`COLLISION mode requires projectileMassKg > 0, got ${String(input.projectileMassKg)}`);
        }
        if (!Number.isFinite(input.impactSpeedKmS) || input.impactSpeedKmS <= 0) {
            throw new RangeError(`COLLISION mode requires impactSpeedKmS > 0, got ${String(input.impactSpeedKmS)}`);
        }
        const mt = Math.max(input.targetMassKg, input.projectileMassKg);
        const mp = Math.min(input.targetMassKg, input.projectileMassKg);
        specificEnergyJg = 500.0 * (mp / mt) * input.impactSpeedKmS * input.impactSpeedKmS;
        catastrophic = specificEnergyJg >= 40.0;
        // Krisko (2011) km/s convention for non-catastrophic ejecta mass M_e = M_p * v_imp^2
        effectiveMassKg = catastrophic ? (mt + mp) : (mp * input.impactSpeedKmS * input.impactSpeedKmS);
        massBudgetKg = effectiveMassKg;
        gamma = 1.71;
        analyticalYieldGe10cm = computeAnalyticalCollisionYield(effectiveMassKg, minLcMeters);
    }

    const lcMeters = new Float64Array(sampleCount);
    const log10AreaToMass = new Float64Array(sampleCount);
    const areaCrossSectionM2 = new Float64Array(sampleCount);
    const massKg = new Float64Array(sampleCount);
    const deltaVMagKmS = new Float64Array(sampleCount);
    const deltaVRtnKmS = new Float64Array(sampleCount * 3);

    const invLminPow = Math.pow(minLcMeters, -gamma);
    const invLmaxPow = Math.pow(maxLcMeters, -gamma);
    const negInvGamma = -1.0 / gamma;

    const part0: number[] = [];
    const part1: number[] = [];
    const part2: number[] = [];

    for (let k = 0; k < sampleCount; k++) {
        const u = (k + 0.5) / sampleCount;
        const lc = Math.pow((1.0 - u) * invLminPow + u * invLmaxPow, negInvGamma);
        lcMeters[k] = lc;
        if (lc <= 0.15) {
            part0.push(k);
        } else if (lc < 0.30) {
            part1.push(k);
        } else {
            part2.push(k);
        }
    }

    const rng = createMulberry32(seed);
    const nextRng = (): number => rng.nextFloat64();

    const vUniform = new Float64Array(sampleCount);
    const wUniform = new Float64Array(sampleCount);

    fillStratifiedShuffledUniforms(vUniform, part0, nextRng);
    fillStratifiedShuffledUniforms(wUniform, part0, nextRng);
    fillStratifiedShuffledUniforms(vUniform, part1, nextRng);
    fillStratifiedShuffledUniforms(wUniform, part1, nextRng);
    fillStratifiedShuffledUniforms(vUniform, part2, nextRng);
    fillStratifiedShuffledUniforms(wUniform, part2, nextRng);

    let rawMassSum = 0;
    for (let k = 0; k < sampleCount; k++) {
        const lc = lcMeters[k];
        const lambdaC = Math.log10(lc);
        const chi = invertSpacecraftChiCdf(lambdaC, vUniform[k]);
        const area = computeCrossSectionAreaM2(lc);
        const m0 = area / Math.pow(10, chi);

        const muNu = mode === 'EXPLOSION' ? (0.2 * chi + 1.85) : (0.9 * chi + 2.9);
        const nu = muNu + 0.4 * inverseStandardNormalCdf(wUniform[k]);
        const dvMag = Math.pow(10, nu) / 1000.0;

        log10AreaToMass[k] = chi;
        areaCrossSectionM2[k] = area;
        massKg[k] = m0;
        deltaVMagKmS[k] = dvMag;
        rawMassSum += m0;
    }

    const maxSubMeterMass = 0.95 * massBudgetKg;
    const yieldScale = rawMassSum > maxSubMeterMass && rawMassSum > 0
        ? maxSubMeterMass / rawMassSum
        : 1.0;

    let yieldScaledSubMeterMassKg = 0;
    for (let k = 0; k < sampleCount; k++) {
        massKg[k] *= yieldScale;
        yieldScaledSubMeterMassKg += massKg[k];
    }
    const remnantMassKg = Math.max(0.05 * massBudgetKg, massBudgetKg - yieldScaledSubMeterMassKg);

    // Mass-sorted odd-safe antithetic unit-vector pairing (0% scalar speed distortion)
    const sortedIndices = new Int32Array(sampleCount);
    for (let k = 0; k < sampleCount; k++) {
        sortedIndices[k] = k;
    }
    sortedIndices.sort((a, b) => massKg[b] - massKg[a]);

    let pTotX = 0;
    let pTotY = 0;
    let pTotZ = 0;

    for (let i = 0; i < sampleCount; i += 2) {
        const z = rng.nextFloat64() * 2 - 1;
        const phi = rng.nextFloat64() * TWO_PI;
        const sinTheta = Math.sqrt(Math.max(0, 1 - z * z));
        const ux = sinTheta * Math.cos(phi);
        const uy = sinTheta * Math.sin(phi);
        const uz = z;

        const idxA = sortedIndices[i];
        const magA = deltaVMagKmS[idxA];
        const dvAx = ux * magA;
        const dvAy = uy * magA;
        const dvAz = uz * magA;
        const baseA = idxA * 3;
        deltaVRtnKmS[baseA] = dvAx;
        deltaVRtnKmS[baseA + 1] = dvAy;
        deltaVRtnKmS[baseA + 2] = dvAz;
        pTotX += massKg[idxA] * dvAx;
        pTotY += massKg[idxA] * dvAy;
        pTotZ += massKg[idxA] * dvAz;

        if (i + 1 < sampleCount) {
            const idxB = sortedIndices[i + 1];
            const magB = deltaVMagKmS[idxB];
            const dvBx = -ux * magB;
            const dvBy = -uy * magB;
            const dvBz = -uz * magB;
            const baseB = idxB * 3;
            deltaVRtnKmS[baseB] = dvBx;
            deltaVRtnKmS[baseB + 1] = dvBy;
            deltaVRtnKmS[baseB + 2] = dvBz;
            pTotX += massKg[idxB] * dvBx;
            pTotY += massKg[idxB] * dvBy;
            pTotZ += massKg[idxB] * dvBz;
        }
    }

    const remnantRecoilKmS: [number, number, number] = [
        -pTotX / remnantMassKg,
        -pTotY / remnantMassKg,
        -pTotZ / remnantMassKg
    ];

    const resX = pTotX + remnantMassKg * remnantRecoilKmS[0];
    const resY = pTotY + remnantMassKg * remnantRecoilKmS[1];
    const resZ = pTotZ + remnantMassKg * remnantRecoilKmS[2];
    const residualMomentumNormKgKmS = Math.hypot(resX, resY, resZ);

    return {
        specificEnergyJg,
        catastrophic,
        effectiveMassKg,
        massBudgetKg,
        analyticalYieldGe10cm,
        sampleCount,
        yieldScaledSubMeterMassKg,
        remnantMassKg,
        remnantRecoilKmS,
        residualMomentumNormKgKmS,
        fragments: {
            lcMeters,
            log10AreaToMass,
            areaCrossSectionM2,
            massKg,
            deltaVMagKmS,
            deltaVRtnKmS
        }
    };
}
