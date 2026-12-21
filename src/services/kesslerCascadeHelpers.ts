import type { TLE } from '../types/aerospace';
import { timeService } from './TimeService';
import {
    EARTH_RADIUS_KM,
    MU_KM3_S2,
    SEC_PER_DAY,
    TWO_PI,
    buildTLELines,
    formatEpoch
} from './kesslerProjection';

export function mulberry32(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
        a |= 0;
        a = (a + 0x6D2B79F5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

export interface RtnBasis {
    rHatX: number;
    rHatY: number;
    rHatZ: number;
    tx: number;
    ty: number;
    tz: number;
    nx: number;
    ny: number;
    nz: number;
}

export function computeRtnBasis(
    px: number, py: number, pz: number,
    vx: number, vy: number, vz: number,
    rMag: number
): RtnBasis {
    const rHatX = px / rMag;
    const rHatY = py / rMag;
    const rHatZ = pz / rMag;

    let nx = py * vz - pz * vy;
    let ny = pz * vx - px * vz;
    let nz = px * vy - py * vx;
    let nMag = Math.hypot(nx, ny, nz);
    if (nMag <= 1e-9) {
        const bx = Math.abs(rHatZ) < 0.9 ? 0 : 1;
        const bz = Math.abs(rHatZ) < 0.9 ? 1 : 0;
        nx = rHatY * bz;
        ny = rHatZ * bx - rHatX * bz;
        nz = -rHatY * bx;
        nMag = Math.hypot(nx, ny, nz);
    }
    nx /= nMag;
    ny /= nMag;
    nz /= nMag;

    const tx = ny * rHatZ - nz * rHatY;
    const ty = nz * rHatX - nx * rHatZ;
    const tz = nx * rHatY - ny * rHatX;

    return { rHatX, rHatY, rHatZ, tx, ty, tz, nx, ny, nz };
}

/**
 * Generate N valid multi-shell LEO/SSO TLEs using Alpha-5 catalog encoding
 * and deterministic timeService.now() default epoch.
 */
export function generateMegaShellTLEs(
    count: number,
    epochMs: number = timeService.now(),
    baseNoradId: number = 100000
): TLE[] {
    const shells = [
        { altKm: 540, incDeg: 53.2, ecc: 0.0008, planes: 36 },
        { altKm: 575, incDeg: 97.6, ecc: 0.0011, planes: 28 },
        { altKm: 820, incDeg: 86.4, ecc: 0.0014, planes: 32 },
        { altKm: 1120, incDeg: 70.0, ecc: 0.0018, planes: 24 }
    ];

    const { epochYear, epochDay } = formatEpoch(epochMs);
    const result: TLE[] = new Array(count);

    for (let i = 0; i < count; i++) {
        const shell = shells[i % shells.length];
        const idxInShell = Math.floor(i / shells.length);
        const plane = idxInShell % shell.planes;
        const slot = Math.floor(idxInShell / shell.planes);
        const satsPerPlane = Math.max(1, Math.ceil(count / (shells.length * shell.planes)));

        const a = EARTH_RADIUS_KM + shell.altKm;
        const nRadPerSec = Math.sqrt(MU_KM3_S2 / (a * a * a));
        const meanMotionRevPerDay = (nRadPerSec * SEC_PER_DAY) / TWO_PI;
        const raanDeg = (plane * 360) / shell.planes;
        const meanAnomalyDeg = ((slot * 360) / satsPerPlane + plane * 7.5) % 360;
        const noradId = baseNoradId + i;

        const { line1, line2 } = buildTLELines({
            noradId,
            epochYear,
            epochDay,
            inclinationDeg: shell.incDeg,
            raanDeg,
            eccentricity: shell.ecc,
            argPerigeeDeg: (plane * 19 + slot * 3) % 360,
            meanAnomalyDeg,
            meanMotionRevPerDay
        });

        result[i] = {
            name: `SHELL-${String(i + 1).padStart(5, '0')}`,
            line1,
            line2,
            satId: noradId,
            catalogNo: String(noradId),
            constellationId: 'mega-shell',
            constellationIds: ['mega-shell'],
            orbitType: 'LEO'
        };
    }

    return result;
}

/**
 * Pure non-UI gate controlling secondary G2/G3 auto-cascade triggers.
 */
export function shouldTriggerSecondaryAutoCascade(params: {
    autoCascade: boolean;
    debrisCount: number;
    nowMonoMs: number;
    lastCascadeAtMonoMs: number;
    cooldownMs: number;
}): boolean {
    return (
        params.autoCascade &&
        params.debrisCount > 0 &&
        params.nowMonoMs - params.lastCascadeAtMonoMs >= params.cooldownMs
    );
}

export function elementsToEciState(
    aKm: number,
    ecc: number,
    incDeg: number,
    raanDeg: number,
    argpDeg: number,
    meanAnomalyDeg: number
): { pos: [number, number, number]; vel: [number, number, number] } {
    const degToRad = Math.PI / 180;
    const inc = incDeg * degToRad;
    const raan = raanDeg * degToRad;
    const argp = argpDeg * degToRad;
    const m = meanAnomalyDeg * degToRad;

    let eAnom = m;
    for (let iter = 0; iter < 6; iter++) {
        const f = eAnom - ecc * Math.sin(eAnom) - m;
        const fp = 1 - ecc * Math.cos(eAnom);
        eAnom -= f / fp;
    }

    const cosE = Math.cos(eAnom);
    const sinE = Math.sin(eAnom);
    const oneMinusE2 = Math.max(1e-12, 1 - ecc * ecc);
    const sqrtOneMinusE2 = Math.sqrt(oneMinusE2);
    const r = aKm * (1 - ecc * cosE);

    const xp = aKm * (cosE - ecc);
    const yp = aKm * sqrtOneMinusE2 * sinE;
    const vFactor = Math.sqrt(MU_KM3_S2 * aKm) / r;
    const vxp = -vFactor * sinE;
    const vyp = vFactor * sqrtOneMinusE2 * cosE;

    const cosO = Math.cos(raan);
    const sinO = Math.sin(raan);
    const cosW = Math.cos(argp);
    const sinW = Math.sin(argp);
    const cosI = Math.cos(inc);
    const sinI = Math.sin(inc);

    const px = cosO * cosW - sinO * sinW * cosI;
    const py = sinO * cosW + cosO * sinW * cosI;
    const pz = sinW * sinI;
    const qx = -cosO * sinW - sinO * cosW * cosI;
    const qy = -sinO * sinW + cosO * cosW * cosI;
    const qz = cosW * sinI;

    return {
        pos: [px * xp + qx * yp, py * xp + qy * yp, pz * xp + qz * yp],
        vel: [px * vxp + qx * vyp, py * vxp + qy * vyp, pz * vxp + qz * vyp]
    };
}

export function classifyOrbClassCode(aKm: number, ecc: number): 0 | 1 | 2 | 3 {
    if (ecc > 0.25) return 3;
    const nRadSec = Math.sqrt(MU_KM3_S2 / (aKm * aKm * aKm));
    const mm = (nRadSec * SEC_PER_DAY) / TWO_PI;
    if (mm >= 11.25) return 0;
    if (mm >= 0.9 && mm <= 1.1) return 2;
    return 1;
}
