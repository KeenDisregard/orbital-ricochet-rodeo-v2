import type { Matrix3x3, OrbitClass, Vec3Tuple } from '../types/aerospace';
import {
    GL_64,
    GL_128,
    GL_256,
    GOLDEN_RATIO_INV,
    INV_SQRT_2PI,
    INV_SQRT_8PI,
    MIN_EIGENVALUE_KM2,
    SQRT_2,
    SQRT_PI,
    cross3,
    eigenvaluesSymmetric3x3,
    erf64,
    erfc64,
    symmetrize3x3,
    type GlRule
} from './collisionProbabilityMath';

export { erf64, erfc64 };

export const NON_OPERATIONAL_DISCLAIMER_CLAUSES = [
    '1. Public two-line element sets omit formal orbit-determination covariance matrices; displayed uncertainty ellipsoids use empirical TLE-age heuristics.',
    '2. Analytical SGP4/SDP4 general-perturbation states differ from special-perturbations (SP) operational Conjunction Data Messages (CDMs).',
    '3. Hard-body combined radius values use nominal category estimates unless physical spacecraft dimensions are explicitly entered.',
    '4. Computed Pc and Pc,max values are strictly for educational and trade-space analysis and SHALL NOT be used for operational collision-avoidance maneuver decisions.'
] as const;

export interface BPlanePcInput {
    r1EciKm: Vec3Tuple;
    v1EciKmS: Vec3Tuple;
    r2EciKm: Vec3Tuple;
    v2EciKmS: Vec3Tuple;
    cov1Km2: Matrix3x3;
    cov2Km2: Matrix3x3;
    covFrame: 'ECI' | 'RTN';
    hardBodyRadiusKm: number;
}

export type BPlaneWarningFlag =
    | 'NON_RECTILINEAR_ZERO_VREL'
    | 'LOW_VREL_LINEARITY_CAUTION'
    | 'SEVERE_LOW_VREL_NONLINEAR'
    | 'NPD_COVARIANCE_REGULARIZED'
    | 'DILUTION_REGIME_ACTIVE';

export interface BPlanePcResult {
    pc: number;
    pcMax: number;
    sigmaStarKm: number;
    currentEffectiveSigmaKm: number;
    isDiluted: boolean;
    mahalanobisDist: number;
    principalSigmaKm: [number, number];
    principalMissKm: [number, number];
    quadratureNodesUsed: 0 | 64 | 128 | 256;
    warningFlags: BPlaneWarningFlag[];
    nonOperationalDisclaimerClauses: typeof NON_OPERATIONAL_DISCLAIMER_CLAUSES;
}

/**
 * Construct orthonormal RTN -> ECI rotation matrix (columns = [uR, uT, uN])
 * with degenerate rectilinear fallback (r <= 1e-9 or ||r x v|| <= 1e-9).
 */
export function buildOrthonormalRtnToEciMatrix(rEciKm: Vec3Tuple, vEciKmS: Vec3Tuple): Matrix3x3 {
    const rMag = Math.hypot(rEciKm[0], rEciKm[1], rEciKm[2]);
    const uR: Vec3Tuple = rMag > 1e-9
        ? [rEciKm[0] / rMag, rEciKm[1] / rMag, rEciKm[2] / rMag]
        : [1, 0, 0];

    const h = cross3(rEciKm, vEciKmS);
    const hMag = Math.hypot(h[0], h[1], h[2]);

    let uN: Vec3Tuple;
    if (rMag > 1e-9 && hMag > 1e-9) {
        uN = [h[0] / hMag, h[1] / hMag, h[2] / hMag];
    } else {
        const b: Vec3Tuple = Math.abs(uR[2]) < 0.9 ? [0, 0, 1] : [0, 1, 0];
        const rawN = cross3(uR, b);
        const nMag = Math.hypot(rawN[0], rawN[1], rawN[2]);
        uN = [rawN[0] / nMag, rawN[1] / nMag, rawN[2] / nMag];
    }

    const uT = cross3(uN, uR);
    return [
        [uR[0], uT[0], uN[0]],
        [uR[1], uT[1], uN[1]],
        [uR[2], uT[2], uN[2]]
    ];
}

/**
 * Flohrer et al. (2008) empirical TLE-age diagonal RTN covariance estimate [km^2].
 */
export function estimateTleAgeRtnCovarianceKm2(
    orbitType: OrbitClass,
    ageDays: number,
    inTrackDriftKmPerDay: number = 1.5
): Matrix3x3 {
    let sR0: number;
    let sT0: number;
    let sN0: number;
    switch (orbitType) {
        case 'MEO':
            sR0 = 0.073;
            sT0 = 0.131;
            sN0 = 0.054;
            break;
        case 'GEO':
            sR0 = 0.359;
            sT0 = 0.432;
            sN0 = 0.086;
            break;
        case 'LEO':
        case 'HEO':
        default:
            sR0 = 0.102;
            sT0 = 0.471;
            sN0 = 0.126;
            break;
    }
    const dt = Math.max(0, Number.isFinite(ageDays) ? ageDays : 0);
    const kT = Number.isFinite(inTrackDriftKmPerDay) ? inTrackDriftKmPerDay : 1.5;
    const varT = sT0 * sT0 + (kT * dt) * (kT * dt);
    return [
        [sR0 * sR0, 0, 0],
        [0, varT, 0],
        [0, 0, sN0 * sN0]
    ];
}

function deltaErf(yAbs: number, hy: number, sigmaY: number): number {
    const denom = SQRT_2 * sigmaY;
    const a = (yAbs - hy) / denom;
    const b = (yAbs + hy) / denom;
    if (a > 1.0) {
        return erfc64(a) - erfc64(b);
    }
    return erf64(b) - erf64(a);
}

/**
 * 1D Gauss-Legendre + double-precision Cody erf64/erfc64 2D B-plane collision probability.
 */
export function evaluate2DBPlanePrincipalPc(
    xmKm: number,
    ymKm: number,
    sigmaXKm: number,
    sigmaYKm: number,
    hardBodyRadiusKm: number
): { pc: number; quadratureNodesUsed: 64 | 128 | 256 } {
    if (!Number.isFinite(hardBodyRadiusKm) || hardBodyRadiusKm <= 0) {
        return { pc: 0.0, quadratureNodesUsed: 64 };
    }
    const sx = Math.max(Math.sqrt(MIN_EIGENVALUE_KM2), sigmaXKm);
    const sy = Math.max(Math.sqrt(MIN_EIGENVALUE_KM2), sigmaYKm);
    const rh = hardBodyRadiusKm;
    const dm = Math.hypot(xmKm / sx, ymKm / sy);

    let rule: GlRule;
    let quadratureNodesUsed: 64 | 128 | 256;
    if (rh / sy > 2.0 || sx / sy >= 15.0) {
        rule = GL_256;
        quadratureNodesUsed = 256;
    } else if (rh / sy > 0.5 || dm > 5.0) {
        rule = GL_128;
        quadratureNodesUsed = 128;
    } else {
        rule = GL_64;
        quadratureNodesUsed = 64;
    }

    const yAbs = Math.abs(ymKm);
    const invTwoSx2 = 0.5 / (sx * sx);
    const rSq = rh * rh;
    let acc = 0.0;

    for (let i = 0; i < rule.nodes.length; i++) {
        const x = rh * rule.nodes[i];
        const hy = Math.sqrt(Math.max(0.0, rSq - x * x));
        const dx = x - xmKm;
        const gX = Math.exp(-dx * dx * invTwoSx2);
        acc += rule.weights[i] * gX * deltaErf(yAbs, hy, sy);
    }

    const pc = Math.min(1.0, Math.max(0.0, (rh / sx) * INV_SQRT_8PI * acc));
    return { pc, quadratureNodesUsed };
}

/**
 * Alfano-style anisotropic peak dilution probability Pc,max and critical sigma*.
 */
export function computePeakDilutionPcMax(
    xmKm: number,
    ymKm: number,
    sigmaXKm: number,
    sigmaYKm: number,
    hardBodyRadiusKm: number
): {
    pcMax: number;
    sigmaStarKm: number;
    currentEffectiveSigmaKm: number;
    isDiluted: boolean;
} {
    const sx = Math.max(Math.sqrt(MIN_EIGENVALUE_KM2), sigmaXKm);
    const sy = Math.max(Math.sqrt(MIN_EIGENVALUE_KM2), sigmaYKm);
    const currentEffectiveSigmaKm = Math.sqrt(sx * sy);

    if (!Number.isFinite(hardBodyRadiusKm) || hardBodyRadiusKm <= 0) {
        return {
            pcMax: 0.0,
            sigmaStarKm: 0.0,
            currentEffectiveSigmaKm,
            isDiluted: false
        };
    }

    const pcCurr = evaluate2DBPlanePrincipalPc(xmKm, ymKm, sx, sy, hardBodyRadiusKm).pc;
    const d = Math.hypot(xmKm, ymKm);
    const tol = 1e-15 * hardBodyRadiusKm;

    if (d < hardBodyRadiusKm - tol) {
        return {
            pcMax: 1.0,
            sigmaStarKm: 0.0,
            currentEffectiveSigmaKm,
            isDiluted: pcCurr < 1.0 - 1e-12
        };
    }
    if (Math.abs(d - hardBodyRadiusKm) <= tol) {
        return {
            pcMax: Math.max(pcCurr, 0.5),
            sigmaStarKm: 0.0,
            currentEffectiveSigmaKm,
            isDiluted: pcCurr < 0.5 - 1e-12
        };
    }

    const evalAtLogScale = (s: number): number => {
        const k = Math.exp(s);
        return evaluate2DBPlanePrincipalPc(xmKm, ymKm, k * sx, k * sy, hardBodyRadiusKm).pc;
    };

    const sCenter = Math.log(d / (SQRT_2 * currentEffectiveSigmaKm));
    let a = sCenter - 6.0;
    let b = sCenter + 6.0;
    let c = b - GOLDEN_RATIO_INV * (b - a);
    let e = a + GOLDEN_RATIO_INV * (b - a);
    let fc = evalAtLogScale(c);
    let fe = evalAtLogScale(e);

    for (let iter = 0; iter < 32; iter++) {
        if (fc < fe) {
            a = c;
            c = e;
            fc = fe;
            e = a + GOLDEN_RATIO_INV * (b - a);
            fe = evalAtLogScale(e);
        } else {
            b = e;
            e = c;
            fe = fc;
            c = b - GOLDEN_RATIO_INV * (b - a);
            fc = evalAtLogScale(c);
        }
    }

    const sOpt = fc >= fe ? c : e;
    const fOpt = Math.max(fc, fe);
    const pcMax = Math.max(pcCurr, fOpt);
    const sigmaStarKm = Math.exp(sOpt) * currentEffectiveSigmaKm;
    const isDiluted = sOpt < -1e-4 && pcMax > pcCurr * (1.0 + 1e-6);

    return {
        pcMax,
        sigmaStarKm,
        currentEffectiveSigmaKm,
        isDiluted
    };
}

function matMul3x3(a: Matrix3x3, b: Matrix3x3): Matrix3x3 {
    const out: Matrix3x3 = [
        [0, 0, 0],
        [0, 0, 0],
        [0, 0, 0]
    ];
    for (let i = 0; i < 3; i++) {
        for (let j = 0; j < 3; j++) {
            out[i][j] = a[i][0] * b[0][j] + a[i][1] * b[1][j] + a[i][2] * b[2][j];
        }
    }
    return out;
}

function rotateCovRtnToEci(rMat: Matrix3x3, covRtn: Matrix3x3): Matrix3x3 {
    const rT: Matrix3x3 = [
        [rMat[0][0], rMat[1][0], rMat[2][0]],
        [rMat[0][1], rMat[1][1], rMat[2][1]],
        [rMat[0][2], rMat[1][2], rMat[2][2]]
    ];
    return matMul3x3(matMul3x3(rMat, covRtn), rT);
}

/**
 * Evaluate full 2D B-plane collision probability (or 3D isotropic Rician / Maxwell-Boltzmann
 * overlap for degenerate zero-relative-velocity encounters).
 */
export function evaluateBPlaneCollisionProbability(input: BPlanePcInput): BPlanePcResult {
    const warningFlags: BPlaneWarningFlag[] = [];
    const rh = input.hardBodyRadiusKm;

    const rRel: Vec3Tuple = [
        input.r1EciKm[0] - input.r2EciKm[0],
        input.r1EciKm[1] - input.r2EciKm[1],
        input.r1EciKm[2] - input.r2EciKm[2]
    ];
    const vRel: Vec3Tuple = [
        input.v1EciKmS[0] - input.v2EciKmS[0],
        input.v1EciKmS[1] - input.v2EciKmS[1],
        input.v1EciKmS[2] - input.v2EciKmS[2]
    ];

    const c1Sym = symmetrize3x3(input.cov1Km2);
    const c2Sym = symmetrize3x3(input.cov2Km2);

    const c1Eci = input.covFrame === 'RTN'
        ? rotateCovRtnToEci(buildOrthonormalRtnToEciMatrix(input.r1EciKm, input.v1EciKmS), c1Sym)
        : c1Sym;
    const c2Eci = input.covFrame === 'RTN'
        ? rotateCovRtnToEci(buildOrthonormalRtnToEciMatrix(input.r2EciKm, input.v2EciKmS), c2Sym)
        : c2Sym;

    const c3d: Matrix3x3 = [
        [c1Eci[0][0] + c2Eci[0][0], c1Eci[0][1] + c2Eci[0][1], c1Eci[0][2] + c2Eci[0][2]],
        [c1Eci[1][0] + c2Eci[1][0], c1Eci[1][1] + c2Eci[1][1], c1Eci[1][2] + c2Eci[1][2]],
        [c1Eci[2][0] + c2Eci[2][0], c1Eci[2][1] + c2Eci[2][1], c1Eci[2][2] + c2Eci[2][2]]
    ];

    if (!Number.isFinite(rh) || rh <= 0) {
        return {
            pc: 0.0,
            pcMax: 0.0,
            sigmaStarKm: 0.0,
            currentEffectiveSigmaKm: 0.0,
            isDiluted: false,
            mahalanobisDist: 0.0,
            principalSigmaKm: [0.0, 0.0],
            principalMissKm: [0.0, 0.0],
            quadratureNodesUsed: 64,
            warningFlags,
            nonOperationalDisclaimerClauses: NON_OPERATIONAL_DISCLAIMER_CLAUSES
        };
    }

    const vRelMag = Math.hypot(vRel[0], vRel[1], vRel[2]);

    // Non-rectilinear zero relative-velocity branch: isotropic 3D Rician / Maxwell-Boltzmann overlap
    if (vRelMag <= 1e-9) {
        warningFlags.push('NON_RECTILINEAR_ZERO_VREL');
        const rawEigs = eigenvaluesSymmetric3x3(c3d);
        if (rawEigs[2] < MIN_EIGENVALUE_KM2) {
            warningFlags.push('NPD_COVARIANCE_REGULARIZED');
        }
        const l1 = Math.max(MIN_EIGENVALUE_KM2, rawEigs[0]);
        const l2 = Math.max(MIN_EIGENVALUE_KM2, rawEigs[1]);
        const l3 = Math.max(MIN_EIGENVALUE_KM2, rawEigs[2]);
        const sigmaIso = Math.pow(l1 * l2 * l3, 1.0 / 6.0);
        const d = Math.hypot(rRel[0], rRel[1], rRel[2]);

        let pc: number;
        if (d <= 1e-9) {
            const u = rh / (SQRT_2 * sigmaIso);
            pc = Math.min(1.0, Math.max(0.0, erf64(u) - (2.0 / SQRT_PI) * u * Math.exp(-u * u)));
        } else {
            const sig2 = sigmaIso * sigmaIso;
            const coeff = INV_SQRT_2PI / (sigmaIso * d);
            let sum = 0.0;
            for (let i = 0; i < GL_64.nodes.length; i++) {
                const r = 0.5 * rh * (GL_64.nodes[i] + 1.0);
                const dr = r - d;
                const pdf = r * coeff * Math.exp(-(dr * dr) / (2.0 * sig2)) * (-Math.expm1((-2.0 * r * d) / sig2));
                sum += GL_64.weights[i] * pdf;
            }
            pc = Math.min(1.0, Math.max(0.0, 0.5 * rh * sum));
        }

        const sigmaStarKm = d > rh ? d / Math.sqrt(3.0) : 0.0;
        const pcMax = d < rh ? 1.0 : Math.max(pc, 0.5 * Math.min(1.0, (rh * rh * rh) / (d * d * d)));
        const isDiluted = sigmaIso > sigmaStarKm && pcMax > pc * (1.0 + 1e-6);
        if (isDiluted) {
            warningFlags.push('DILUTION_REGIME_ACTIVE');
        }

        return {
            pc,
            pcMax,
            sigmaStarKm,
            currentEffectiveSigmaKm: sigmaIso,
            isDiluted,
            mahalanobisDist: sigmaIso > 0 ? d / sigmaIso : 0.0,
            principalSigmaKm: [sigmaIso, sigmaIso],
            principalMissKm: [d, 0.0],
            quadratureNodesUsed: 0,
            warningFlags,
            nonOperationalDisclaimerClauses: NON_OPERATIONAL_DISCLAIMER_CLAUSES
        };
    }

    if (vRelMag < 0.05) {
        warningFlags.push('SEVERE_LOW_VREL_NONLINEAR');
    } else if (vRelMag < 1.20) {
        warningFlags.push('LOW_VREL_LINEARITY_CAUTION');
    }

    const eV: Vec3Tuple = [vRel[0] / vRelMag, vRel[1] / vRelMag, vRel[2] / vRelMag];

    // Gram-Schmidt B-plane basis (eX, eY) perpendicular to eV with collinearity guard
    const rxv = cross3(rRel, eV);
    let eX: Vec3Tuple;
    if (Math.hypot(rxv[0], rxv[1], rxv[2]) <= 1e-9) {
        const refAxis: Vec3Tuple = Math.abs(eV[2]) < 0.9 ? [0, 0, 1] : [0, 1, 0];
        const raw = cross3(eV, refAxis);
        const m = Math.hypot(raw[0], raw[1], raw[2]);
        eX = [raw[0] / m, raw[1] / m, raw[2] / m];
    } else {
        const rDotV = rRel[0] * eV[0] + rRel[1] * eV[1] + rRel[2] * eV[2];
        const rPerp: Vec3Tuple = [
            rRel[0] - rDotV * eV[0],
            rRel[1] - rDotV * eV[1],
            rRel[2] - rDotV * eV[2]
        ];
        const m = Math.hypot(rPerp[0], rPerp[1], rPerp[2]);
        if (m <= 1e-12) {
            const refAxis: Vec3Tuple = Math.abs(eV[2]) < 0.9 ? [0, 0, 1] : [0, 1, 0];
            const raw = cross3(eV, refAxis);
            const nm = Math.hypot(raw[0], raw[1], raw[2]);
            eX = [raw[0] / nm, raw[1] / nm, raw[2] / nm];
        } else {
            eX = [rPerp[0] / m, rPerp[1] / m, rPerp[2] / m];
        }
    }
    const eY = cross3(eV, eX);

    // Project 3x3 covariance onto 2x2 B-plane
    const projC3 = (u: Vec3Tuple, v: Vec3Tuple): number => {
        let s = 0.0;
        for (let i = 0; i < 3; i++) {
            s += u[i] * (c3d[i][0] * v[0] + c3d[i][1] * v[1] + c3d[i][2] * v[2]);
        }
        return s;
    };

    const cXX = projC3(eX, eX);
    const cYY = projC3(eY, eY);
    const cXY = 0.5 * (projC3(eX, eY) + projC3(eY, eX));

    // Jacobi rotation to diagonalize 2x2 B-plane covariance
    const theta = Math.abs(cXY) < 1e-18 ? 0.0 : 0.5 * Math.atan2(2.0 * cXY, cXX - cYY);
    const cosT = Math.cos(theta);
    const sinT = Math.sin(theta);

    let eig1 = cosT * cosT * cXX + 2.0 * sinT * cosT * cXY + sinT * sinT * cYY;
    let eig2 = sinT * sinT * cXX - 2.0 * sinT * cosT * cXY + cosT * cosT * cYY;

    const missXRaw = rRel[0] * eX[0] + rRel[1] * eX[1] + rRel[2] * eX[2];
    const missYRaw = rRel[0] * eY[0] + rRel[1] * eY[1] + rRel[2] * eY[2];
    let xm = cosT * missXRaw + sinT * missYRaw;
    let ym = -sinT * missXRaw + cosT * missYRaw;

    if (eig2 > eig1) {
        const tmpE = eig1;
        eig1 = eig2;
        eig2 = tmpE;
        const tmpM = xm;
        xm = ym;
        ym = -tmpM;
    }

    if (eig2 < MIN_EIGENVALUE_KM2 || eig1 < MIN_EIGENVALUE_KM2) {
        warningFlags.push('NPD_COVARIANCE_REGULARIZED');
    }

    const sigmaXKm = Math.sqrt(Math.max(MIN_EIGENVALUE_KM2, eig1));
    const sigmaYKm = Math.sqrt(Math.max(MIN_EIGENVALUE_KM2, eig2));
    const mahalanobisDist = Math.hypot(xm / sigmaXKm, ym / sigmaYKm);

    const { pc, quadratureNodesUsed } = evaluate2DBPlanePrincipalPc(xm, ym, sigmaXKm, sigmaYKm, rh);
    const dilution = computePeakDilutionPcMax(xm, ym, sigmaXKm, sigmaYKm, rh);
    if (dilution.isDiluted) {
        warningFlags.push('DILUTION_REGIME_ACTIVE');
    }

    return {
        pc,
        pcMax: dilution.pcMax,
        sigmaStarKm: dilution.sigmaStarKm,
        currentEffectiveSigmaKm: dilution.currentEffectiveSigmaKm,
        isDiluted: dilution.isDiluted,
        mahalanobisDist,
        principalSigmaKm: [sigmaXKm, sigmaYKm],
        principalMissKm: [xm, ym],
        quadratureNodesUsed,
        warningFlags,
        nonOperationalDisclaimerClauses: NON_OPERATIONAL_DISCLAIMER_CLAUSES
    };
}
