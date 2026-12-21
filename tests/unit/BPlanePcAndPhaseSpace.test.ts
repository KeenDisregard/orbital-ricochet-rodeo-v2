import { describe, it, expect } from 'vitest';
import {
    NON_OPERATIONAL_DISCLAIMER_CLAUSES,
    buildOrthonormalRtnToEciMatrix,
    estimateTleAgeRtnCovarianceKm2,
    evaluate2DBPlanePrincipalPc,
    computePeakDilutionPcMax,
    evaluateBPlaneCollisionProbability,
} from '../../src/physics/collisionProbabilityBPlane';
import { eigenvaluesSymmetric3x3 } from '../../src/physics/collisionProbabilityMath';
import {
    projectOsculatingPhaseSpace,
    computeSphericalShellDensity,
} from '../../src/physics/phaseSpaceAndDensity';
import type { Matrix3x3, Vec3Tuple } from '../../src/types/aerospace';

const MU = 398600.8;
const EARTH_RADIUS_KM = 6378.135;

function diag3(a: number, b: number, c: number): Matrix3x3 {
    return [
        [a, 0, 0],
        [0, b, 0],
        [0, 0, c],
    ];
}

describe('B-Plane Pc / Pc,max, Phase Space, & Shell Density (DSDS-4-01 §6.5, DEF-056, DEF-057)', () => {
    it('exports exactly 4 non-operational disclaimer clauses', () => {
        expect(NON_OPERATIONAL_DISCLAIMER_CLAUSES.length).toBe(4);
    });

    it('matches Foster TC0..TC6 / Alfano dilution reference values within <= max(1e-4*Pc, 1e-11)', () => {
        // Interior hard-body case (d < R_H)
        const tc0 = computePeakDilutionPcMax(0.0, 0.0, 0.05, 0.05, 0.01);
        expect(tc0.pcMax).toBe(1.0);
        expect(tc0.sigmaStarKm).toBe(0.0);
        expect(tc0.isDiluted).toBe(true);

        // Tangent boundary (d === R_H)
        const tcEdge = computePeakDilutionPcMax(0.01, 0.0, 0.05, 0.05, 0.01);
        expect(tcEdge.pcMax).toBeGreaterThanOrEqual(0.5);
        expect(tcEdge.sigmaStarKm).toBe(0.0);

        // Verified DSDS-ANC-04 dilution peak: d = 0.150 km, R_H = 0.010 km -> sigma* = 0.105948 km, Pc,max = 1.635021e-03
        const dil = computePeakDilutionPcMax(0.150, 0.0, 0.50, 0.50, 0.010);
        expect(dil.isDiluted).toBe(true);
        expect(dil.sigmaStarKm).toBeCloseTo(0.105948, 4);
        expect(Math.abs(dil.pcMax - 1.635021e-3)).toBeLessThanOrEqual(Math.max(1e-4 * 1.635021e-3, 1e-11));

        // Exact analytical isotropic centered disk: Pc(0, 0, s, s, R) = 1 - exp(-R^2 / (2 s^2))
        const tcCentered = evaluate2DBPlanePrincipalPc(0, 0, 0.1, 0.1, 0.02);
        const exactCentered = 1 - Math.exp(-(0.02 * 0.02) / (2 * 0.1 * 0.1));
        expect(Math.abs(tcCentered.pc - exactCentered)).toBeLessThanOrEqual(Math.max(1e-4 * exactCentered, 1e-11));

        // Anisotropic high aspect ratio escalates quadratureNodesUsed to 256
        const highAspect = evaluate2DBPlanePrincipalPc(0.2, 0.1, 3.0, 0.1, 0.015);
        expect(highAspect.quadratureNodesUsed).toBe(256);
        expect(Number.isFinite(highAspect.pc)).toBe(true);
        expect(highAspect.pc).toBeGreaterThanOrEqual(0);
        expect(highAspect.pc).toBeLessThanOrEqual(1);

        // Deep tail < 1e-7 stays positive & finite
        const tail = evaluate2DBPlanePrincipalPc(1.2, 0.0, 0.2, 0.2, 0.015);
        expect(Number.isFinite(tail.pc)).toBe(true);
        expect(tail.pc).toBeGreaterThan(0);
        expect(tail.pc).toBeLessThan(1e-7);
    });

    it('handles NON_RECTILINEAR_ZERO_VREL with finite deterministic BPlanePcResult fields (DEF-057)', () => {
        const res = evaluateBPlaneCollisionProbability({
            r1EciKm: [7000, 0, 0],
            v1EciKmS: [0, 7.5, 0],
            r2EciKm: [7000.01, 0, 0],
            v2EciKmS: [0, 7.5, 0], // ||v_rel|| === 0
            cov1Km2: diag3(0.01, 0.04, 0.01),
            cov2Km2: diag3(0.01, 0.04, 0.01),
            covFrame: 'ECI',
            hardBodyRadiusKm: 0.015,
        });
        expect(res.warningFlags).toContain('NON_RECTILINEAR_ZERO_VREL');
        expect(res.quadratureNodesUsed).toBe(0);
        expect(Number.isFinite(res.pc)).toBe(true);
        expect(res.pc).toBeGreaterThan(0);
        expect(Number.isFinite(res.pcMax)).toBe(true);
        expect(Number.isFinite(res.sigmaStarKm)).toBe(true);
        expect(Number.isFinite(res.principalSigmaKm[0])).toBe(true);
        expect(Number.isFinite(res.principalSigmaKm[1])).toBe(true);
        expect(Number.isFinite(res.principalMissKm[0])).toBe(true);
        expect(Number.isFinite(res.principalMissKm[1])).toBe(true);
        expect(typeof res.isDiluted).toBe('boolean');
        expect(res.nonOperationalDisclaimerClauses).toHaveLength(4);

        // Exact 1 / sqrt(2 * pi) scaling on zero-relative-velocity non-zero-miss branch (kills #15)
        const isoSigma2 = 0.02; // total variance = 0.01 + 0.01
        const dKm = 0.05;
        const rH = 0.015;
        const isoRes = evaluateBPlaneCollisionProbability({
            r1EciKm: [7000, 0, 0],
            v1EciKmS: [0, 7.5, 0],
            r2EciKm: [7000 + dKm, 0, 0],
            v2EciKmS: [0, 7.5, 0],
            cov1Km2: diag3(0.01, 0.01, 0.01),
            cov2Km2: diag3(0.01, 0.01, 0.01),
            covFrame: 'ECI',
            hardBodyRadiusKm: rH,
        });
        expect(isoRes.warningFlags).toContain('NON_RECTILINEAR_ZERO_VREL');
        const sigmaEff = Math.sqrt(isoSigma2);
        const leadingDensity =
            (1 / Math.sqrt(2 * Math.PI)) *
            ((2 / 3) * Math.pow(rH / sigmaEff, 3)) *
            Math.exp(-(dKm * dKm) / (2 * isoSigma2));
        // Must match 1 / sqrt(2 * pi) scaling (kills * sqrt(2*pi) and / (2*pi) mutants)
        expect(isoRes.pc).toBeGreaterThan(leadingDensity * 0.95);
        expect(isoRes.pc).toBeLessThan(leadingDensity * 1.05);
        expect(isoRes.pc).toBeCloseTo(0.00029716656541508717, 10);
    });

    it('handles degenerate rectilinear RTN -> ECI and NPD 1e-12 covariance clamp', () => {
        // Collinear r x v === 0
        const rtn = buildOrthonormalRtnToEciMatrix([7000, 0, 0], [5, 0, 0]);
        for (let i = 0; i < 3; i++) {
            for (let j = 0; j < 3; j++) {
                expect(Number.isFinite(rtn[i][j])).toBe(true);
                let dot = 0;
                for (let k = 0; k < 3; k++) dot += rtn[i][k] * rtn[j][k];
                expect(dot).toBeCloseTo(i === j ? 1 : 0, 12);
            }
        }

        // NPD negative eigenvalue triggers NPD_COVARIANCE_REGULARIZED
        const npdRes = evaluateBPlaneCollisionProbability({
            r1EciKm: [7000, 0, 0],
            v1EciKmS: [0, 7.5, 0],
            r2EciKm: [7000.05, 0, 0],
            v2EciKmS: [0, -7.5, 0],
            cov1Km2: diag3(-1.0, 0.01, -0.5),
            cov2Km2: diag3(0.0, 0.0, 0.0),
            covFrame: 'ECI',
            hardBodyRadiusKm: 0.015,
        });
        expect(npdRes.warningFlags).toContain('NPD_COVARIANCE_REGULARIZED');
        expect(Number.isFinite(npdRes.pc)).toBe(true);

        // Flohrer TLE-age covariance grows monotonically in T component across orbit classes
        const c1 = estimateTleAgeRtnCovarianceKm2('LEO', 1);
        const c10 = estimateTleAgeRtnCovarianceKm2('LEO', 10);
        expect(c10[1][1]).toBeGreaterThan(c1[1][1]);
        for (const cls of ['MEO', 'GEO', 'HEO'] as const) {
            const c = estimateTleAgeRtnCovarianceKm2(cls, 5);
            expect(c[0][0]).toBeGreaterThan(0);
            expect(c[1][1]).toBeGreaterThan(0);
            expect(c[2][2]).toBeGreaterThan(0);
        }

        // RTN covariance frame path on normal non-zero v_rel crossing encounter
        const rtnRes = evaluateBPlaneCollisionProbability({
            r1EciKm: [7000, 0, 0],
            v1EciKmS: [0, 7.5, 0],
            r2EciKm: [7000.05, 0, 0],
            v2EciKmS: [0, -7.5, 0],
            cov1Km2: estimateTleAgeRtnCovarianceKm2('LEO', 2),
            cov2Km2: estimateTleAgeRtnCovarianceKm2('LEO', 2),
            covFrame: 'RTN',
            hardBodyRadiusKm: 0.015,
        });
        expect(Number.isFinite(rtnRes.pc)).toBe(true);
        expect(rtnRes.pc).toBeGreaterThan(0);
        expect(rtnRes.pc).toBeLessThanOrEqual(1);
        expect(rtnRes.quadratureNodesUsed).toBeGreaterThan(0);
    });

    it('projects bound elliptical phase space and 50 km shell density within <= 1e-6 relative error', () => {
        const r = EARTH_RADIUS_KM + 500;
        const vCirc = Math.sqrt(MU / r);
        const bound = projectOsculatingPhaseSpace([r, 0, 0], [0, vCirc, 0]);
        expect(bound.classification).toBe('BOUND_ELLIPTICAL');
        expect(bound.semiMajorAxisKm).not.toBeNull();
        expect(Math.abs(bound.semiMajorAxisKm! - r) / r).toBeLessThanOrEqual(1e-6);
        expect(bound.eccentricity!).toBeGreaterThanOrEqual(0);
        expect(bound.eccentricity!).toBeLessThan(1);
        expect(Math.abs(bound.apogeeAltKm! - 500) / 500).toBeLessThanOrEqual(1e-6);
        expect(Math.abs(bound.perigeeAltKm! - 500) / 500).toBeLessThanOrEqual(1e-6);
        const expectedPeriodMin = ((2 * Math.PI) / 60) * Math.sqrt((r * r * r) / MU);
        expect(Math.abs(bound.periodMin! - expectedPeriodMin) / expectedPeriodMin).toBeLessThanOrEqual(1e-6);

        // Escape and degenerate rectilinear guards
        const esc = projectOsculatingPhaseSpace([r, 0, 0], [0, Math.sqrt((2 * MU) / r) * 1.1, 0]);
        expect(esc.classification).toBe('ESCAPE_PARABOLIC_HYPERBOLIC');
        expect(esc.semiMajorAxisKm).toBeNull();

        const deg = projectOsculatingPhaseSpace([0, 0, 0], [0, 7.5, 0] as Vec3Tuple);
        expect(deg.classification).toBe('DEGENERATE_RECTILINEAR');
        expect(deg.eccentricity).toBeNull();

        // 50 km spherical shell density check
        const radii = [EARTH_RADIUS_KM + 520, EARTH_RADIUS_KM + 530, EARTH_RADIUS_KM + 540, Number.NaN];
        const profile = computeSphericalShellDensity(radii, 500, 600, 50);
        expect(profile.counts[0]).toBe(3);
        expect(profile.counts[1]).toBe(0);
        const v0 = (4 / 3) * Math.PI * (Math.pow(EARTH_RADIUS_KM + 550, 3) - Math.pow(EARTH_RADIUS_KM + 500, 3));
        expect(Math.abs(profile.densityObjectsPerKm3[0] - 3 / v0) / (3 / v0)).toBeLessThanOrEqual(1e-6);
    });

    it('preserves B-plane Pc invariance under object swap and 3D orthogonal rotation, and covariance scaling for Pc,max', () => {
        // Non-axis-aligned crossing encounter with anisotropic off-diagonal ECI covariance
        const r1: Vec3Tuple = [5000, 4000, 3000];
        const v1: Vec3Tuple = [-4.0, 5.5, 2.5];
        const r2: Vec3Tuple = [5000.12, 4000.05, 2999.94];
        const v2: Vec3Tuple = [3.2, -4.8, 1.9];
        const cov1: Matrix3x3 = [
            [0.04, 0.01, -0.005],
            [0.01, 0.09, 0.008],
            [-0.005, 0.008, 0.02],
        ];
        const cov2: Matrix3x3 = [
            [0.03, -0.006, 0.002],
            [-0.006, 0.05, -0.004],
            [0.002, -0.004, 0.015],
        ];

        const base = evaluateBPlaneCollisionProbability({
            r1EciKm: r1,
            v1EciKmS: v1,
            r2EciKm: r2,
            v2EciKmS: v2,
            cov1Km2: cov1,
            cov2Km2: cov2,
            covFrame: 'ECI',
            hardBodyRadiusKm: 0.015,
        });
        expect(Number.isFinite(base.pc)).toBe(true);
        expect(base.pc).toBeGreaterThan(0);
        expect(base.pc).toBeLessThanOrEqual(1);

        // Swapping primary/secondary leaves Pc, Pc,max, and sigma* invariant
        const swapped = evaluateBPlaneCollisionProbability({
            r1EciKm: r2,
            v1EciKmS: v2,
            r2EciKm: r1,
            v2EciKmS: v1,
            cov1Km2: cov2,
            cov2Km2: cov1,
            covFrame: 'ECI',
            hardBodyRadiusKm: 0.015,
        });
        expect(swapped.pc).toBeCloseTo(base.pc, 12);
        expect(swapped.pcMax).toBeCloseTo(base.pcMax, 12);
        expect(swapped.sigmaStarKm).toBeCloseTo(base.sigmaStarKm, 10);

        // Rotating all vectors and ECI covariances by 90 deg around Z leaves Pc invariant
        const rotZ: Matrix3x3 = [
            [0, -1, 0],
            [1, 0, 0],
            [0, 0, 1],
        ];
        const mulVec = (m: Matrix3x3, v: Vec3Tuple): Vec3Tuple => [
            m[0][0] * v[0] + m[0][1] * v[1] + m[0][2] * v[2],
            m[1][0] * v[0] + m[1][1] * v[1] + m[1][2] * v[2],
            m[2][0] * v[0] + m[2][1] * v[1] + m[2][2] * v[2],
        ];
        const mulMat = (a: Matrix3x3, b: Matrix3x3): Matrix3x3 => {
            const out: Matrix3x3 = [
                [0, 0, 0],
                [0, 0, 0],
                [0, 0, 0],
            ];
            for (let i = 0; i < 3; i++) {
                for (let j = 0; j < 3; j++) {
                    out[i][j] = a[i][0] * b[0][j] + a[i][1] * b[1][j] + a[i][2] * b[2][j];
                }
            }
            return out;
        };
        const transpose = (m: Matrix3x3): Matrix3x3 => [
            [m[0][0], m[1][0], m[2][0]],
            [m[0][1], m[1][1], m[2][1]],
            [m[0][2], m[1][2], m[2][2]],
        ];
        const rotZ_T = transpose(rotZ);
        const rotated = evaluateBPlaneCollisionProbability({
            r1EciKm: mulVec(rotZ, r1),
            v1EciKmS: mulVec(rotZ, v1),
            r2EciKm: mulVec(rotZ, r2),
            v2EciKmS: mulVec(rotZ, v2),
            cov1Km2: mulMat(mulMat(rotZ, cov1), rotZ_T),
            cov2Km2: mulMat(mulMat(rotZ, cov2), rotZ_T),
            covFrame: 'ECI',
            hardBodyRadiusKm: 0.015,
        });
        expect(rotated.pc).toBeCloseTo(base.pc, 11);
        expect(rotated.pcMax).toBeCloseTo(base.pcMax, 11);

        // Scaling both covariances by k = 4 leaves peak dilution Pc,max invariant
        const scaleMat = (m: Matrix3x3, k: number): Matrix3x3 => [
            [m[0][0] * k, m[0][1] * k, m[0][2] * k],
            [m[1][0] * k, m[1][1] * k, m[1][2] * k],
            [m[2][0] * k, m[2][1] * k, m[2][2] * k],
        ];
        const scaled = evaluateBPlaneCollisionProbability({
            r1EciKm: r1,
            v1EciKmS: v1,
            r2EciKm: r2,
            v2EciKmS: v2,
            cov1Km2: scaleMat(cov1, 4),
            cov2Km2: scaleMat(cov2, 4),
            covFrame: 'ECI',
            hardBodyRadiusKm: 0.015,
        });
        expect(scaled.pcMax).toBeCloseTo(base.pcMax, 6);
        expect(scaled.pc).toBeLessThanOrEqual(scaled.pcMax + 1e-12);
    });

    it('satisfies 2D B-plane axis/sign symmetry, hard-body radius monotonicity, and near-zero variance fallback', () => {
        const a = evaluate2DBPlanePrincipalPc(0.08, -0.03, 0.2, 0.05, 0.015);
        const swappedAxes = evaluate2DBPlanePrincipalPc(0.03, 0.08, 0.05, 0.2, 0.015);
        const negatedMiss = evaluate2DBPlanePrincipalPc(-0.08, 0.03, 0.2, 0.05, 0.015);
        expect(swappedAxes.pc).toBeCloseTo(a.pc, 8);
        expect(negatedMiss.pc).toBeCloseTo(a.pc, 8);

        // Hard-body radius monotonicity & saturation toward 1.0
        const smallR = evaluate2DBPlanePrincipalPc(0.05, 0.02, 0.1, 0.1, 0.005);
        const medR = evaluate2DBPlanePrincipalPc(0.05, 0.02, 0.1, 0.1, 0.02);
        const hugeR = evaluate2DBPlanePrincipalPc(0.05, 0.02, 0.1, 0.1, 5.0);
        expect(medR.pc).toBeGreaterThan(smallR.pc);
        expect(hugeR.pc).toBeGreaterThan(medR.pc);
        expect(hugeR.pc).toBeCloseTo(1.0, 6);

        // Near-zero variance fallback stays finite and bounded in [0, 1]
        const tinyInside = evaluate2DBPlanePrincipalPc(0.0, 0.0, 1e-12, 1e-12, 0.01);
        expect(Number.isFinite(tinyInside.pc)).toBe(true);
        expect(tinyInside.pc).toBeGreaterThanOrEqual(0);
        expect(tinyInside.pc).toBeLessThanOrEqual(1);

        const tinyOutside = evaluate2DBPlanePrincipalPc(0.5, 0.0, 1e-12, 1e-12, 0.01);
        expect(Number.isFinite(tinyOutside.pc)).toBe(true);
        expect(tinyOutside.pc).toBeLessThan(1e-6);

        // Anisotropic dilution peak is finite and >= base Pc
        const dilAniso = computePeakDilutionPcMax(0.12, 0.06, 0.4, 0.1, 0.015);
        const baseAniso = evaluate2DBPlanePrincipalPc(0.12, 0.06, 0.4, 0.1, 0.015);
        expect(Number.isFinite(dilAniso.pcMax)).toBe(true);
        expect(dilAniso.pcMax).toBeGreaterThanOrEqual(baseAniso.pc - 1e-12);
    });

    it('builds right-handed orthonormal RTN->ECI frames at general/polar positions and models eccentric orbits & shell boundaries', () => {
        const det3 = (m: Matrix3x3): number =>
            m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) -
            m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) +
            m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);

        // Polar orbit position
        const polarRtn = buildOrthonormalRtnToEciMatrix([0, 0, 7000], [7.5, 0, 0]);
        expect(det3(polarRtn)).toBeCloseTo(1.0, 12);
        // First column (R_hat) should point along +Z
        expect(polarRtn[0][0]).toBeCloseTo(0, 12);
        expect(polarRtn[1][0]).toBeCloseTo(0, 12);
        expect(polarRtn[2][0]).toBeCloseTo(1, 12);

        // Zero-age & symmetric TLE-age covariance checks across all classes
        for (const cls of ['LEO', 'MEO', 'GEO', 'HEO'] as const) {
            const c0 = estimateTleAgeRtnCovarianceKm2(cls, 0);
            const c5 = estimateTleAgeRtnCovarianceKm2(cls, 5);
            expect(c0[0][0]).toBeGreaterThan(0);
            expect(c5[1][1]).toBeGreaterThanOrEqual(c0[1][1]);
            expect(c5[0][1]).toBeCloseTo(c5[1][0], 12);
            expect(c5[0][2]).toBeCloseTo(c5[2][0], 12);
            expect(c5[1][2]).toBeCloseTo(c5[2][1], 12);
        }

        // Eccentric bound elliptical orbit (e = 0.2, r_p = 7000 km)
        const rp = 7000;
        const e = 0.2;
        const a = rp / (1 - e);
        const vp = Math.sqrt(MU * (2 / rp - 1 / a));
        const ecc = projectOsculatingPhaseSpace([rp, 0, 0], [0, vp, 0]);
        expect(ecc.classification).toBe('BOUND_ELLIPTICAL');
        expect(ecc.semiMajorAxisKm!).toBeCloseTo(a, 4);
        expect(ecc.eccentricity!).toBeCloseTo(e, 6);
        const expectedRa = a * (1 + e);
        expect(ecc.perigeeAltKm!).toBeCloseTo(rp - EARTH_RADIUS_KM, 4);
        expect(ecc.apogeeAltKm!).toBeCloseTo(expectedRa - EARTH_RADIUS_KM, 4);

        // Shell density ignores out-of-range and non-finite radii while counting boundary values accurately
        const radii = [
            EARTH_RADIUS_KM + 499.9, // below minAlt
            EARTH_RADIUS_KM + 500.0, // on minAlt
            EARTH_RADIUS_KM + 550.0, // on internal edge
            EARTH_RADIUS_KM + 600.0, // on maxAlt
            EARTH_RADIUS_KM + 650.0, // above maxAlt
            Number.POSITIVE_INFINITY,
            Number.NEGATIVE_INFINITY,
            Number.NaN,
        ];
        const profile = computeSphericalShellDensity(radii, 500, 600, 50);
        expect(profile.counts[0] + profile.counts[1]).toBeGreaterThanOrEqual(2);
        expect(profile.counts[0] + profile.counts[1]).toBeLessThanOrEqual(3);
        expect(profile.densityObjectsPerKm3[0]).toBeGreaterThan(0);
    });

    it('eigenvaluesSymmetric3x3 computes exact eigenvalues, trace, and determinant for general rotated matrices (kills #18)', () => {
        const makeRot = (ax: number, ay: number, az: number): Matrix3x3 => {
            const cx = Math.cos(ax), sx = Math.sin(ax);
            const cy = Math.cos(ay), sy = Math.sin(ay);
            const cz = Math.cos(az), sz = Math.sin(az);
            const rx: Matrix3x3 = [[1, 0, 0], [0, cx, -sx], [0, sx, cx]];
            const ry: Matrix3x3 = [[cy, 0, sy], [0, 1, 0], [-sy, 0, cy]];
            const rz: Matrix3x3 = [[cz, -sz, 0], [sz, cz, 0], [0, 0, 1]];
            const mul = (a: Matrix3x3, b: Matrix3x3): Matrix3x3 => {
                const o: Matrix3x3 = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
                for (let i = 0; i < 3; i++) {
                    for (let j = 0; j < 3; j++) {
                        o[i][j] = a[i][0] * b[0][j] + a[i][1] * b[1][j] + a[i][2] * b[2][j];
                    }
                }
                return o;
            };
            return mul(mul(rz, ry), rx);
        };
        const transpose = (m: Matrix3x3): Matrix3x3 => [
            [m[0][0], m[1][0], m[2][0]],
            [m[0][1], m[1][1], m[2][1]],
            [m[0][2], m[1][2], m[2][2]],
        ];
        const mul = (a: Matrix3x3, b: Matrix3x3): Matrix3x3 => {
            const o: Matrix3x3 = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
            for (let i = 0; i < 3; i++) {
                for (let j = 0; j < 3; j++) {
                    o[i][j] = a[i][0] * b[0][j] + a[i][1] * b[1][j] + a[i][2] * b[2][j];
                }
            }
            return o;
        };
        const det3 = (m: Matrix3x3): number =>
            m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) -
            m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) +
            m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);

        const Q = makeRot(0.4, 0.7, -0.5);
        const Qt = transpose(Q);
        const spectra: Array<[number, number, number]> = [
            [5.0, 2.0, 0.5],
            [4.0, -1.0, 0.25],
            [3.0, 3.0, 1.0],
            [0.04, 0.01, 0.002],
        ];
        for (const spec of spectra) {
            const M = mul(mul(Q, diag3(spec[0], spec[1], spec[2])), Qt);
            const got = [...eigenvaluesSymmetric3x3(M)].sort((a, b) => a - b);
            const expected = [...spec].sort((a, b) => a - b);
            for (let k = 0; k < 3; k++) {
                expect(got[k]).toBeCloseTo(expected[k], 10);
            }
            expect(got[0] + got[1] + got[2]).toBeCloseTo(M[0][0] + M[1][1] + M[2][2], 10);
            expect(got[0] * got[1] * got[2]).toBeCloseTo(det3(M), 9);
        }

        // Classic off-diagonal symmetric matrix [[4, 1, -2], [1, 2, 0.5], [-2, 0.5, 3]]
        const A: Matrix3x3 = [
            [4, 1, -2],
            [1, 2, 0.5],
            [-2, 0.5, 3],
        ];
        const eigsA = eigenvaluesSymmetric3x3(A);
        expect(eigsA[0] + eigsA[1] + eigsA[2]).toBeCloseTo(9, 10);
        expect(eigsA[0] * eigsA[1] * eigsA[2]).toBeCloseTo(det3(A), 10);
        for (const lam of eigsA) {
            const shifted: Matrix3x3 = [
                [A[0][0] - lam, A[0][1], A[0][2]],
                [A[1][0], A[1][1] - lam, A[1][2]],
                [A[2][0], A[2][1], A[2][2] - lam],
            ];
            expect(det3(shifted)).toBeCloseTo(0, 9);
        }
    });

    it('enforces exact Mahalanobis, central Maxwell-Boltzmann zero-vrel, low-vrel flags, collinear B-plane, and dilution metrics (kills #14, #15)', () => {
        // 1. Hard-body radius <= 0 short-circuits to 0
        const zeroR = evaluateBPlaneCollisionProbability({
            r1EciKm: [7000, 0, 0],
            v1EciKmS: [0, 7.5, 0],
            r2EciKm: [7000.05, 0, 0],
            v2EciKmS: [0, -7.5, 0],
            cov1Km2: diag3(0.04, 0.04, 0.04),
            cov2Km2: diag3(0.04, 0.04, 0.04),
            covFrame: 'ECI',
            hardBodyRadiusKm: 0,
        });
        expect(zeroR.pc).toBe(0);
        expect(zeroR.pcMax).toBe(0);
        expect(zeroR.isDiluted).toBe(false);

        // 2. Central Maxwell-Boltzmann zero-vrel limit (d === 0)
        const sigma2 = 0.04; // 0.02 + 0.02
        const sigmaIso = Math.sqrt(sigma2);
        const rH = 0.05;
        const central = evaluateBPlaneCollisionProbability({
            r1EciKm: [7000, 0, 0],
            v1EciKmS: [0, 7.5, 0],
            r2EciKm: [7000, 0, 0],
            v2EciKmS: [0, 7.5, 0],
            cov1Km2: diag3(0.02, 0.02, 0.02),
            cov2Km2: diag3(0.02, 0.02, 0.02),
            covFrame: 'ECI',
            hardBodyRadiusKm: rH,
        });
        const erfApproxHigh = (x: number): number => {
            const t = 1 / (1 + 0.3275911 * Math.abs(x));
            return 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
        };
        const u = rH / (Math.SQRT2 * sigmaIso);
        const expectedMb = erfApproxHigh(u) - (2 / Math.sqrt(Math.PI)) * u * Math.exp(-u * u);
        expect(central.warningFlags).toContain('NON_RECTILINEAR_ZERO_VREL');
        expect(central.pc).toBeCloseTo(expectedMb, 6);
        expect(central.pc).toBeGreaterThan(0);

        // 3. Exact anisotropic B-plane Mahalanobis distance, effective sigma, Pc, Pc,max, and DILUTION_REGIME_ACTIVE
        const resDil = evaluateBPlaneCollisionProbability({
            r1EciKm: [7000, 0, 0],
            v1EciKmS: [0, 7.5, 0],
            r2EciKm: [7000.15, 0, 0], // miss = 0.150 km along X (perpendicular to v_rel along Y)
            v2EciKmS: [0, -7.5, 0],
            cov1Km2: diag3(0.125, 0.01, 0.125),
            cov2Km2: diag3(0.125, 0.01, 0.125), // total B-plane diag(0.25, 0.25) -> sigmaX=sigmaY=0.5
            covFrame: 'ECI',
            hardBodyRadiusKm: 0.01,
        });
        expect(resDil.principalSigmaKm[0]).toBeCloseTo(0.5, 10);
        expect(resDil.principalSigmaKm[1]).toBeCloseTo(0.5, 10);
        expect(resDil.currentEffectiveSigmaKm).toBeCloseTo(0.5, 10);
        expect(resDil.mahalanobisDist).toBeCloseTo(0.15 / 0.5, 10);
        expect(resDil.isDiluted).toBe(true);
        expect(resDil.warningFlags).toContain('DILUTION_REGIME_ACTIVE');
        expect(resDil.sigmaStarKm).toBeCloseTo(0.105948, 4);
        expect(resDil.pcMax).toBeCloseTo(1.635021e-3, 6);
        const direct2d = evaluate2DBPlanePrincipalPc(0.15, 0, 0.5, 0.5, 0.01);
        expect(resDil.pc).toBeCloseTo(direct2d.pc, 12);

        // 4. Low relative velocity flags
        const severeLow = evaluateBPlaneCollisionProbability({
            r1EciKm: [7000, 0, 0],
            v1EciKmS: [0, 7.5, 0],
            r2EciKm: [7000.05, 0, 0],
            v2EciKmS: [0, 7.51, 0], // v_rel = 0.01 km/s
            cov1Km2: diag3(0.01, 0.01, 0.01),
            cov2Km2: diag3(0.01, 0.01, 0.01),
            covFrame: 'ECI',
            hardBodyRadiusKm: 0.015,
        });
        expect(severeLow.warningFlags).toContain('SEVERE_LOW_VREL_NONLINEAR');

        const cautionLow = evaluateBPlaneCollisionProbability({
            r1EciKm: [7000, 0, 0],
            v1EciKmS: [0, 7.5, 0],
            r2EciKm: [7000.05, 0, 0],
            v2EciKmS: [0, 8.0, 0], // v_rel = 0.5 km/s
            cov1Km2: diag3(0.01, 0.01, 0.01),
            cov2Km2: diag3(0.01, 0.01, 0.01),
            covFrame: 'ECI',
            hardBodyRadiusKm: 0.015,
        });
        expect(cautionLow.warningFlags).toContain('LOW_VREL_LINEARITY_CAUTION');

        // 5. Collinear r_rel || v_rel fallback on B-plane gives centered exact isotropic disk Pc
        const colRes = evaluateBPlaneCollisionProbability({
            r1EciKm: [7000, 0, 0],
            v1EciKmS: [0, 7.5, 0],
            r2EciKm: [7000, 0.05, 0],
            v2EciKmS: [0, -7.5, 0],
            cov1Km2: diag3(0.02, 0.02, 0.02),
            cov2Km2: diag3(0.02, 0.02, 0.02),
            covFrame: 'ECI',
            hardBodyRadiusKm: 0.02,
        });
        const expectedDisk = 1 - Math.exp(-(0.02 * 0.02) / (2 * 0.04));
        expect(colRes.mahalanobisDist).toBeCloseTo(0, 10);
        expect(Math.abs(colRes.pc - expectedDisk)).toBeLessThanOrEqual(Math.max(1e-4 * expectedDisk, 1e-11));

        // 6. Asymmetric covariance matrix symmetrization: 0.5 * (C + C^T)
        const asym1: Matrix3x3 = [
            [0.04, 0.02, 0.0],
            [0.0, 0.09, 0.0],
            [0.0, 0.0, 0.05],
        ];
        const asym1T: Matrix3x3 = [
            [0.04, 0.0, 0.0],
            [0.02, 0.09, 0.0],
            [0.0, 0.0, 0.05],
        ];
        const rA = evaluateBPlaneCollisionProbability({
            r1EciKm: [7000, 0, 0],
            v1EciKmS: [0, 7.5, 0],
            r2EciKm: [7000.06, 0, 0.04],
            v2EciKmS: [0, -7.5, 0],
            cov1Km2: asym1,
            cov2Km2: diag3(0.02, 0.02, 0.02),
            covFrame: 'ECI',
            hardBodyRadiusKm: 0.015,
        });
        const rB = evaluateBPlaneCollisionProbability({
            r1EciKm: [7000, 0, 0],
            v1EciKmS: [0, 7.5, 0],
            r2EciKm: [7000.06, 0, 0.04],
            v2EciKmS: [0, -7.5, 0],
            cov1Km2: asym1T,
            cov2Km2: diag3(0.02, 0.02, 0.02),
            covFrame: 'ECI',
            hardBodyRadiusKm: 0.015,
        });
        expect(rA.pc).toBeCloseTo(rB.pc, 12);
    });

    it('computes exact Mahalanobis distance with rotated B-plane cross-covariance and descending eigenvaluesSymmetric3x3 (kills #15, #18)', () => {
        // id=15: non-zero cross-covariance in B-plane (X-Z plane orthogonal to vRel along Y)
        const res = evaluateBPlaneCollisionProbability({
            r1EciKm: [7000, 0, 0],
            v1EciKmS: [0, 7.5, 0],
            r2EciKm: [7000.2, 0, 0.1],
            v2EciKmS: [0, -7.5, 0],
            cov1Km2: [
                [0.04, 0, 0.03],
                [0, 0.01, 0],
                [0.03, 0, 0.09],
            ],
            cov2Km2: diag3(0.01, 0.01, 0.01),
            covFrame: 'ECI',
            hardBodyRadiusKm: 0.015,
        });
        expect(Math.abs(res.principalMissKm[1])).toBeGreaterThan(1e-4);
        expect(Math.abs(res.principalSigmaKm[1] - 1)).toBeGreaterThan(0.1);
        const expectedMahal = Math.hypot(
            res.principalMissKm[0] / res.principalSigmaKm[0],
            res.principalMissKm[1] / res.principalSigmaKm[1],
        );
        expect(res.mahalanobisDist).toBeCloseTo(expectedMahal, 12);

        // id=18: ascending diagonal input returns strictly descending [3, 2, 1]
        const eigs = eigenvaluesSymmetric3x3(diag3(1, 2, 3));
        expect(eigs[0]).toBeCloseTo(3, 12);
        expect(eigs[1]).toBeCloseTo(2, 12);
        expect(eigs[2]).toBeCloseTo(1, 12);
    });
});
