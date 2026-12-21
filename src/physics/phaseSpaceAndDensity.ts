import type { Vec3Tuple } from '../types/aerospace';

const MU_KM3_S2 = 398600.8;
const EARTH_RADIUS_KM = 6378.135;
const TWO_PI = Math.PI * 2;
const FOUR_THIRDS_PI = (4 / 3) * Math.PI;

export interface PhaseSpaceProjection {
    classification: 'BOUND_ELLIPTICAL' | 'ESCAPE_PARABOLIC_HYPERBOLIC' | 'DEGENERATE_RECTILINEAR';
    semiMajorAxisKm: number | null;
    eccentricity: number | null;
    apogeeAltKm: number | null;
    perigeeAltKm: number | null;
    periodMin: number | null;
    specificEnergyKm2S2: number | null;
}

export interface SphericalShellDensityProfile {
    shellMinAltKm: Float64Array;
    shellMaxAltKm: Float64Array;
    counts: Uint32Array;
    volumesKm3: Float64Array;
    densityObjectsPerKm3: Float64Array;
}

/**
 * Project a 6-DOF ECI state vector (r [km], v [km/s]) onto osculating Gabbard
 * phase-space invariants with pre-division finite/rectilinear guards.
 */
export function projectOsculatingPhaseSpace(
    rEciKm: Vec3Tuple,
    vEciKmS: Vec3Tuple
): PhaseSpaceProjection {
    const [rx, ry, rz] = rEciKm;
    const [vx, vy, vz] = vEciKmS;

    if (
        !Number.isFinite(rx) || !Number.isFinite(ry) || !Number.isFinite(rz) ||
        !Number.isFinite(vx) || !Number.isFinite(vy) || !Number.isFinite(vz)
    ) {
        return {
            classification: 'DEGENERATE_RECTILINEAR',
            semiMajorAxisKm: null,
            eccentricity: null,
            apogeeAltKm: null,
            perigeeAltKm: null,
            periodMin: null,
            specificEnergyKm2S2: null
        };
    }

    const rMag = Math.hypot(rx, ry, rz);
    const hx = ry * vz - rz * vy;
    const hy = rz * vx - rx * vz;
    const hz = rx * vy - ry * vx;
    const hMag = Math.hypot(hx, hy, hz);

    if (rMag <= 1e-9 || hMag <= 1e-9) {
        return {
            classification: 'DEGENERATE_RECTILINEAR',
            semiMajorAxisKm: null,
            eccentricity: null,
            apogeeAltKm: null,
            perigeeAltKm: null,
            periodMin: null,
            specificEnergyKm2S2: null
        };
    }

    const vSq = vx * vx + vy * vy + vz * vz;
    const rDotV = rx * vx + ry * vy + rz * vz;
    const epsilon = 0.5 * vSq - MU_KM3_S2 / rMag;

    const coeffR = vSq - MU_KM3_S2 / rMag;
    const ex = (coeffR * rx - rDotV * vx) / MU_KM3_S2;
    const ey = (coeffR * ry - rDotV * vy) / MU_KM3_S2;
    const ez = (coeffR * rz - rDotV * vz) / MU_KM3_S2;
    const ecc = Math.hypot(ex, ey, ez);

    if (epsilon >= -1e-12 || ecc >= 1 - 1e-12) {
        return {
            classification: 'ESCAPE_PARABOLIC_HYPERBOLIC',
            semiMajorAxisKm: null,
            eccentricity: ecc,
            apogeeAltKm: null,
            perigeeAltKm: null,
            periodMin: null,
            specificEnergyKm2S2: epsilon
        };
    }

    const aKm = -MU_KM3_S2 / (2 * epsilon);
    const apogeeAltKm = aKm * (1 + ecc) - EARTH_RADIUS_KM;
    const perigeeAltKm = aKm * (1 - ecc) - EARTH_RADIUS_KM;
    const periodMin = (TWO_PI / 60) * Math.sqrt((aKm * aKm * aKm) / MU_KM3_S2);

    return {
        classification: 'BOUND_ELLIPTICAL',
        semiMajorAxisKm: aKm,
        eccentricity: ecc,
        apogeeAltKm,
        perigeeAltKm,
        periodMin,
        specificEnergyKm2S2: epsilon
    };
}

/**
 * Compute exact spherical-shell spatial density profile (objects / km^3) across
 * contiguous altitude shells [minAltKm, maxAltKm) of width shellWidthKm.
 */
export function computeSphericalShellDensity(
    radiiKm: ArrayLike<number>,
    minAltKm: number = 200,
    maxAltKm: number = 2000,
    shellWidthKm: number = 50
): SphericalShellDensityProfile {
    if (
        !Number.isFinite(minAltKm) ||
        !Number.isFinite(maxAltKm) ||
        !Number.isFinite(shellWidthKm) ||
        shellWidthKm <= 0 ||
        maxAltKm <= minAltKm
    ) {
        throw new RangeError('Invalid altitude shell parameters');
    }

    const shellCount = Math.ceil((maxAltKm - minAltKm) / shellWidthKm);
    const shellMinAltKm = new Float64Array(shellCount);
    const shellMaxAltKm = new Float64Array(shellCount);
    const counts = new Uint32Array(shellCount);
    const volumesKm3 = new Float64Array(shellCount);
    const densityObjectsPerKm3 = new Float64Array(shellCount);

    for (let m = 0; m < shellCount; m++) {
        const hLo = minAltKm + m * shellWidthKm;
        const hHi = Math.min(maxAltKm, hLo + shellWidthKm);
        shellMinAltKm[m] = hLo;
        shellMaxAltKm[m] = hHi;
        const rLo = EARTH_RADIUS_KM + hLo;
        const rHi = EARTH_RADIUS_KM + hHi;
        volumesKm3[m] = FOUR_THIRDS_PI * (rHi * rHi * rHi - rLo * rLo * rLo);
    }

    const n = radiiKm.length;
    for (let i = 0; i < n; i++) {
        const r = radiiKm[i];
        if (!Number.isFinite(r)) {
            continue;
        }
        const alt = r - EARTH_RADIUS_KM;
        if (alt < minAltKm || alt >= maxAltKm) {
            continue;
        }
        const idx = Math.floor((alt - minAltKm) / shellWidthKm);
        if (idx >= 0 && idx < shellCount) {
            counts[idx] += 1;
        }
    }

    for (let m = 0; m < shellCount; m++) {
        densityObjectsPerKm3[m] = volumesKm3[m] > 0 ? counts[m] / volumesKm3[m] : 0;
    }

    return {
        shellMinAltKm,
        shellMaxAltKm,
        counts,
        volumesKm3,
        densityObjectsPerKm3
    };
}
