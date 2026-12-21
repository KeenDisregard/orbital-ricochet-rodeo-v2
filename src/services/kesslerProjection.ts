import { computeTleChecksum, formatCatalogId5 } from '../utils/tleCatalog';

export const MU_KM3_S2 = 398600.8;              // WGS-72 / SGP4 gravitational parameter (km^3/s^2)
export const EARTH_RADIUS_KM = 6378.135;        // WGS-72 equatorial radius (km)
export const MIN_PERIGEE_KM = 6518.135;         // EARTH_RADIUS_KM + 140 km minimum orbital perigee
export const MAX_ECCENTRICITY = 0.72;
export const MAX_MEAN_MOTION_REV_DAY = 16.49750; // WGS-72 circular limit at r_p = 6518.135 km (~16.49749217)
export const TWO_PI = Math.PI * 2;
export const RAD_TO_DEG = 180 / Math.PI;
export const SEC_PER_DAY = 86400;

export interface TleOrbitParams {
    noradId: number;
    epochYear: number;
    epochDay: number;
    inclinationDeg: number;
    raanDeg: number;
    eccentricity: number;
    argPerigeeDeg: number;
    meanAnomalyDeg: number;
    meanMotionRevPerDay: number;
    bstar?: number;
}

export interface ClassicalElements {
    inclinationDeg: number;
    raanDeg: number;
    eccentricity: number;
    argPerigeeDeg: number;
    meanAnomalyDeg: number;
    meanMotionRevPerDay: number;
}

export interface ProjectedVelocityResult {
    velocity: [number, number, number];
    elements: ClassicalElements;
    clamped: boolean;
}

function clamp(v: number, lo: number, hi: number): number {
    return v < lo ? lo : v > hi ? hi : v;
}

function normalizeDeg(deg: number): number {
    const m = deg % 360;
    return m < 0 ? m + 360 : m;
}

function normalizeRad(rad: number): number {
    const m = rad % TWO_PI;
    return m < 0 ? m + TWO_PI : m;
}

export function specificEnergy(
    rx: number, ry: number, rz: number,
    vx: number, vy: number, vz: number
): number {
    const r = Math.sqrt(rx * rx + ry * ry + rz * rz);
    const vSq = vx * vx + vy * vy + vz * vz;
    return 0.5 * vSq - MU_KM3_S2 / r;
}

export function formatEpoch(epochMs: number): { epochYear: number; epochDay: number } {
    const d = new Date(epochMs);
    const fullYear = d.getUTCFullYear();
    const startOfYear = Date.UTC(fullYear, 0, 1, 0, 0, 0, 0);
    const epochDay = 1 + (epochMs - startOfYear) / (SEC_PER_DAY * 1000);
    return {
        epochYear: ((fullYear % 100) + 100) % 100,
        epochDay: clamp(epochDay, 1, 366.99999999)
    };
}

/**
 * Format orbital elements into strict 69-character TLE lines with Alpha-5 catalog encoding
 * (100,000..339,999 -> A0000..Z9999; >339,999 -> 00000) and valid modulo-10 checksums.
 */
export function buildTLELines(params: TleOrbitParams): { line1: string; line2: string } {
    const id5 = formatCatalogId5(params.noradId);
    const yr2 = String(params.epochYear).padStart(2, '0');
    const dayStr = params.epochDay.toFixed(8).padStart(12, '0');

    const body1 =
        `1 ${id5}U 26001A   ${yr2}${dayStr}  .00000000  00000-0  00000-0 0  999`;
    const line1 = `${body1}${computeTleChecksum(body1)}`;

    const incStr = normalizeDeg(params.inclinationDeg).toFixed(4).padStart(8, ' ');
    const raanStr = normalizeDeg(params.raanDeg).toFixed(4).padStart(8, ' ');
    const eccVal = Math.min(9999999, Math.max(1, Math.round(params.eccentricity * 1e7)));
    const eccStr = String(eccVal).padStart(7, '0');
    const argpStr = normalizeDeg(params.argPerigeeDeg).toFixed(4).padStart(8, ' ');
    const maStr = normalizeDeg(params.meanAnomalyDeg).toFixed(4).padStart(8, ' ');
    const mmClamped = clamp(params.meanMotionRevPerDay, 0.2, MAX_MEAN_MOTION_REV_DAY);
    const mmStr = mmClamped.toFixed(8).padStart(11, ' ');

    const body2 =
        `2 ${id5} ${incStr} ${raanStr} ${eccStr} ${argpStr} ${maStr} ${mmStr}00001`;
    const line2 = `${body2}${computeTleChecksum(body2)}`;

    return { line1, line2 };
}

function evaluateOrbitalBounds(rKm: number, vRad: number, vTan: number): boolean {
    const vSq = vRad * vRad + vTan * vTan;
    const energy = 0.5 * vSq - MU_KM3_S2 / rKm;
    if (!Number.isFinite(energy) || energy >= -1e-9) {
        return false;
    }

    const a = -MU_KM3_S2 / (2 * energy);
    // Cancellation-free Laplace-Runge-Lenz eccentricity magnitude in (r_hat, t_hat) plane
    const er = (rKm * vTan * vTan) / MU_KM3_S2 - 1;
    const et = -(rKm * vRad * vTan) / MU_KM3_S2;
    const e = Math.hypot(er, et);
    const rpQuant = a * (1 - Math.max(e, 1e-7));
    const nRadSec = Math.sqrt(MU_KM3_S2 / (a * a * a));
    const mm = (nRadSec * SEC_PER_DAY) / TWO_PI;

    return (
        Number.isFinite(a) &&
        Number.isFinite(e) &&
        Number.isFinite(rpQuant) &&
        Number.isFinite(mm) &&
        e <= MAX_ECCENTRICITY &&
        rpQuant >= MIN_PERIGEE_KM &&
        mm <= MAX_MEAN_MOTION_REV_DAY
    );
}

export function classicalElementsFromBoundState(
    posEci: [number, number, number],
    velEci: [number, number, number]
): ClassicalElements {
    const [rx, ry, rz] = posEci;
    const [vx, vy, vz] = velEci;
    const rMag = Math.sqrt(rx * rx + ry * ry + rz * rz);
    const vSq = vx * vx + vy * vy + vz * vz;
    const rDotV = rx * vx + ry * vy + rz * vz;

    const hx = ry * vz - rz * vy;
    const hy = rz * vx - rx * vz;
    const hz = rx * vy - ry * vx;
    const hMag = Math.sqrt(hx * hx + hy * hy + hz * hz);

    const nx = -hy;
    const ny = hx;
    const nMag = Math.sqrt(nx * nx + ny * ny);

    const coeffR = vSq - MU_KM3_S2 / rMag;
    const ex = (coeffR * rx - rDotV * vx) / MU_KM3_S2;
    const ey = (coeffR * ry - rDotV * vy) / MU_KM3_S2;
    const ez = (coeffR * rz - rDotV * vz) / MU_KM3_S2;
    const rawEcc = Math.sqrt(ex * ex + ey * ey + ez * ez);
    const ecc = clamp(rawEcc, 1e-7, MAX_ECCENTRICITY);

    const energy = 0.5 * vSq - MU_KM3_S2 / rMag;
    const a = -MU_KM3_S2 / (2 * energy);

    const inclinationRad = hMag > 1e-9 ? Math.acos(clamp(hz / hMag, -1, 1)) : 0;

    let raanRad = 0;
    if (nMag > 1e-8) {
        raanRad = Math.acos(clamp(nx / nMag, -1, 1));
        if (ny < 0) raanRad = TWO_PI - raanRad;
    }

    let argpRad = 0;
    if (rawEcc > 1e-7 && nMag > 1e-8) {
        const dotNE = nx * ex + ny * ey;
        argpRad = Math.acos(clamp(dotNE / (nMag * rawEcc), -1, 1));
        if (ez < 0) argpRad = TWO_PI - argpRad;
    } else if (rawEcc > 1e-7) {
        argpRad = normalizeRad(Math.atan2(ey, ex));
    }

    let nuRad = 0;
    if (rawEcc > 1e-7) {
        const dotER = ex * rx + ey * ry + ez * rz;
        nuRad = Math.acos(clamp(dotER / (rawEcc * rMag), -1, 1));
        if (rDotV < 0) nuRad = TWO_PI - nuRad;
    } else if (nMag > 1e-8) {
        const dotNR = nx * rx + ny * ry;
        nuRad = Math.acos(clamp(dotNR / (nMag * rMag), -1, 1));
        if (rz < 0) nuRad = TWO_PI - nuRad;
    } else {
        nuRad = normalizeRad(Math.atan2(ry, rx));
    }

    const eccentricAnomaly = 2 * Math.atan2(
        Math.sqrt(Math.max(0, 1 - ecc)) * Math.sin(nuRad * 0.5),
        Math.sqrt(1 + ecc) * Math.cos(nuRad * 0.5)
    );
    const meanAnomalyRad = normalizeRad(eccentricAnomaly - ecc * Math.sin(eccentricAnomaly));
    const nRadPerSec = Math.sqrt(MU_KM3_S2 / (a * a * a));
    const meanMotionRevPerDay = (nRadPerSec * SEC_PER_DAY) / TWO_PI;

    return {
        inclinationDeg: inclinationRad * RAD_TO_DEG,
        raanDeg: raanRad * RAD_TO_DEG,
        eccentricity: ecc,
        argPerigeeDeg: argpRad * RAD_TO_DEG,
        meanAnomalyDeg: meanAnomalyRad * RAD_TO_DEG,
        meanMotionRevPerDay
    };
}

/**
 * Jointly project (posEci, velEci) onto a physically consistent bound elliptical orbit
 * satisfying v <= sqrt(1.72 * mu / r) < 0.94 * v_escape, e <= 0.72,
 * r_p(quantized) >= 6518.135 km, and mean motion <= 16.49750 rev/day.
 */
export function projectBoundEllipticalVelocity(
    posEci: [number, number, number],
    velEci: [number, number, number]
): ProjectedVelocityResult {
    const [rx, ry, rz] = posEci;
    const [vx, vy, vz] = velEci;

    const r = Math.sqrt(rx * rx + ry * ry + rz * rz);
    if (!Number.isFinite(r) || r < MIN_PERIGEE_KM) {
        throw new RangeError(`Sub-orbital position below minimum perigee ${MIN_PERIGEE_KM} km`);
    }
    if (!Number.isFinite(vx) || !Number.isFinite(vy) || !Number.isFinite(vz)) {
        throw new RangeError('Velocity vector components must be finite');
    }

    const rHatX = rx / r;
    const rHatY = ry / r;
    const rHatZ = rz / r;

    let hx = ry * vz - rz * vy;
    let hy = rz * vx - rx * vz;
    let hz = rx * vy - ry * vx;
    let hMag = Math.sqrt(hx * hx + hy * hy + hz * hz);

    let hHatX: number;
    let hHatY: number;
    let hHatZ: number;
    if (hMag <= 1e-9) {
        const bx = Math.abs(rHatZ) < 0.9 ? 0 : 1;
        const by = 0;
        const bz = Math.abs(rHatZ) < 0.9 ? 1 : 0;
        hx = rHatY * bz - rHatZ * by;
        hy = rHatZ * bx - rHatX * bz;
        hz = rHatX * by - rHatY * bx;
        hMag = Math.sqrt(hx * hx + hy * hy + hz * hz);
        hHatX = hx / hMag;
        hHatY = hy / hMag;
        hHatZ = hz / hMag;
    } else {
        hHatX = hx / hMag;
        hHatY = hy / hMag;
        hHatZ = hz / hMag;
    }

    const tHatX = hHatY * rHatZ - hHatZ * rHatY;
    const tHatY = hHatZ * rHatX - hHatX * rHatZ;
    const tHatZ = hHatX * rHatY - hHatY * rHatX;

    let vr = vx * rHatX + vy * rHatY + vz * rHatZ;
    let vt = vx * tHatX + vy * tHatY + vz * tHatZ;

    let clamped = false;
    const vMax = Math.sqrt((1.72 * MU_KM3_S2) / r);
    const vMag = Math.hypot(vr, vt);
    if (vMag > vMax && vMag > 0) {
        const scale = vMax / vMag;
        vr *= scale;
        vt *= scale;
        clamped = true;
    }

    if (evaluateOrbitalBounds(r, vr, vt)) {
        const vProj: [number, number, number] = [
            vr * rHatX + vt * tHatX,
            vr * rHatY + vt * tHatY,
            vr * rHatZ + vt * tHatZ
        ];
        return {
            velocity: vProj,
            elements: classicalElementsFromBoundState(posEci, vProj),
            clamped
        };
    }

    clamped = true;
    const vtCirc = r < MIN_PERIGEE_KM + 1e-3
        ? Math.sqrt(MU_KM3_S2 * (2 / r - 1 / (r + 1e-3)))
        : Math.sqrt(MU_KM3_S2 / r);

    let lo = 0;
    let hi = 1;
    for (let iter = 0; iter < 52; iter++) {
        const mid = 0.5 * (lo + hi);
        const candVr = (1 - mid) * vr;
        const candVt = (1 - mid) * vt + mid * vtCirc;
        if (evaluateOrbitalBounds(r, candVr, candVt)) {
            hi = mid;
        } else {
            lo = mid;
        }
    }

    const finalVr = (1 - hi) * vr;
    const finalVt = (1 - hi) * vt + hi * vtCirc;
    const vProj: [number, number, number] = [
        finalVr * rHatX + finalVt * tHatX,
        finalVr * rHatY + finalVt * tHatY,
        finalVr * rHatZ + finalVt * tHatZ
    ];

    return {
        velocity: vProj,
        elements: classicalElementsFromBoundState(posEci, vProj),
        clamped
    };
}
