/**
 * WGS-72 Brouwer Secular Keplerian Propagator
 *
 * Fast bulk visual orbital propagation incorporating first-order J2 secular drifts
 * (RAAN, Argument of Perigee, and Mean Anomaly) aligned with WGS-72 constants.
 * Low-perigee (< 350 km) or high-drag (|B*| >= 1e-4) orbits return null from
 * extractOrbitalElements() so the propagation worker routes them to full SGP4.
 */

import type { SatRec } from 'satellite.js';
import type { ExtendedSatRec } from '../types/aerospace';

// WGS-72 Physical Constants (aligned with SGP4)
const MU = 398600.8;           // Earth gravitational parameter (km^3/s^2)
const EARTH_RADIUS = 6378.135; // Earth equatorial radius (km)
const J2 = 1.082616e-3;        // WGS-72 J2 zonal harmonic
const TWO_PI = Math.PI * 2;
const VLEO_PERIGEE_MIN_ALT_KM = 350;
const HIGH_BSTAR_THRESHOLD = 1e-4;

export interface KeplerianElements {
    a: number;      // Semi-major axis (km)
    e: number;      // Eccentricity
    i: number;      // Inclination (rad)
    omega: number;  // Argument of Perigee (rad)
    Omega: number;  // RAAN (rad)
    M0: number;     // Mean Anomaly at epoch (rad)
    n: number;      // Brouwer Mean Motion (rad/s)
    epoch: number;  // Epoch (ms timestamp)
}

export interface Vector3D {
    x: number;
    y: number;
    z: number;
}

export interface PropagationResult {
    position: Vector3D;
    velocity: Vector3D;
}

/**
 * Convert raw TLE Kozai mean motion (rad/s) into Brouwer mean motion (rad/s)
 * and semi-major axis (km) using Vallado / SGP4 un-kozai transformation.
 * Intended strictly for callers parsing raw TLE line-2 columns 53-63;
 * satellite.js SGP4 parsing already stores Brouwer mean motion in satrec.no.
 */
export function kozaiToBrouwer(
    nKozaiRadSec: number,
    e: number,
    iRad: number
): { nBrouwer: number; aBrouwer: number } {
    const a1 = Math.pow(MU / (nKozaiRadSec * nKozaiRadSec), 1 / 3);
    const cosi = Math.cos(iRad);
    const x3thm1 = 3 * cosi * cosi - 1;
    const betao2 = 1 - e * e;
    const betao = Math.sqrt(betao2);
    const denomFactor = betao * betao2;

    const del1 = (0.75 * J2 * EARTH_RADIUS * EARTH_RADIUS * x3thm1) / (a1 * a1 * denomFactor);
    const a0 = a1 * (1 - del1 * (1 / 3 + del1 * (1 + (134 / 81) * del1)));
    const del0 = (0.75 * J2 * EARTH_RADIUS * EARTH_RADIUS * x3thm1) / (a0 * a0 * denomFactor);

    const nBrouwer = nKozaiRadSec / (1 + del0);
    const aBrouwer = Math.pow(MU / (nBrouwer * nBrouwer), 1 / 3);
    return { nBrouwer, aBrouwer };
}

/**
 * Extract WGS-72 Brouwer orbital elements from a satellite.js SatRec.
 * Returns null for invalid, VLEO (< 350 km perigee), or high-drag (|B*| >= 1e-4)
 * orbits so workers automatically route them through full SGP4.
 */
export function extractOrbitalElements(satrec: SatRec): KeplerianElements | null {
    const rec = satrec as ExtendedSatRec;
    if (
        !rec ||
        !Number.isFinite(rec.no) ||
        rec.no <= 0 ||
        !Number.isFinite(rec.ecco) ||
        !Number.isFinite(rec.inclo) ||
        !Number.isFinite(rec.nodeo) ||
        !Number.isFinite(rec.argpo) ||
        !Number.isFinite(rec.mo) ||
        !Number.isFinite(rec.epochyr) ||
        !Number.isFinite(rec.epochdays)
    ) {
        return null;
    }

    // satellite.js SGP4 parsing already applies un-kozai to rec.no (rad/min)
    const n = rec.no / 60;
    const a = Math.pow(MU / (n * n), 1 / 3);
    const e = rec.ecco;
    const perigeeAltKm = a * (1 - e) - EARTH_RADIUS;
    const bstar = Math.abs(rec.bstar ?? 0);

    if (
        !Number.isFinite(a) ||
        !Number.isFinite(perigeeAltKm) ||
        e < 0 ||
        e >= 1 ||
        perigeeAltKm < VLEO_PERIGEE_MIN_ALT_KM ||
        !Number.isFinite(bstar) ||
        bstar >= HIGH_BSTAR_THRESHOLD
    ) {
        return null;
    }

    const epochYear = rec.epochyr < 57 ? 2000 + rec.epochyr : 1900 + rec.epochyr;
    const epoch = Date.UTC(epochYear, 0, 1) + (rec.epochdays - 1) * 86400000;

    return {
        a,
        e,
        i: rec.inclo,
        omega: rec.argpo,
        Omega: rec.nodeo,
        M0: rec.mo,
        n,
        epoch
    };
}

/**
 * Solve Kepler's equation M = E - e*sin(E) via Newton-Raphson iteration.
 */
function solveKepler(M: number, e: number): number {
    M = M % TWO_PI;
    if (M < 0) M += TWO_PI;

    let E = e < 0.8 ? M : Math.PI;
    for (let iter = 0; iter < 10; iter++) {
        const sinE = Math.sin(E);
        const cosE = Math.cos(E);
        const f = E - e * sinE - M;
        const fPrime = 1 - e * cosE;
        const delta = f / fPrime;
        E -= delta;
        if (Math.abs(delta) < 1e-12) break;
    }

    return E;
}

/**
 * Propagate satellite ECI state using WGS-72 Brouwer secular J2 mechanics.
 */
export function propagateKeplerian(elements: KeplerianElements, date: Date | number): PropagationResult {
    const { a, e, i, omega, Omega, M0, n, epoch } = elements;
    const time = date instanceof Date ? date.getTime() : date;
    const dt = (time - epoch) / 1000;

    const oneMinusE2 = 1 - e * e;
    const p = a * oneMinusE2;
    const R_p = EARTH_RADIUS / p;
    const R_p_sq = R_p * R_p;
    const cosi = Math.cos(i);
    const sini = Math.sin(i);
    const sqrt1me2 = Math.sqrt(oneMinusE2);

    // First-order J2 secular drifts
    const Omega_dot = -1.5 * n * J2 * R_p_sq * cosi;
    const omega_dot = 0.75 * n * J2 * R_p_sq * (5 * cosi * cosi - 1);
    const deltaM_dot = 0.75 * n * J2 * R_p_sq * sqrt1me2 * (3 * cosi * cosi - 1);

    const current_Omega = Omega + Omega_dot * dt;
    const current_omega = omega + omega_dot * dt;
    const M = M0 + (n + deltaM_dot) * dt;

    const E = solveKepler(M, e);
    const sinE = Math.sin(E);
    const cosE = Math.cos(E);
    const nu = Math.atan2(sqrt1me2 * sinE, cosE - e);

    const r = a * (1 - e * cosE);
    const cosNu = Math.cos(nu);
    const sinNu = Math.sin(nu);
    const x_orb = r * cosNu;
    const y_orb = r * sinNu;

    const h = Math.sqrt(MU * p);
    const vx_orb = (-MU / h) * sinNu;
    const vy_orb = (MU / h) * (e + cosNu);

    const cosOmega = Math.cos(current_Omega);
    const sinOmega = Math.sin(current_Omega);
    const cosomega = Math.cos(current_omega);
    const sinomega = Math.sin(current_omega);

    const R11 = cosOmega * cosomega - sinOmega * sinomega * cosi;
    const R12 = -cosOmega * sinomega - sinOmega * cosomega * cosi;
    const R21 = sinOmega * cosomega + cosOmega * sinomega * cosi;
    const R22 = -sinOmega * sinomega + cosOmega * cosomega * cosi;
    const R31 = sinomega * sini;
    const R32 = cosomega * sini;

    return {
        position: {
            x: R11 * x_orb + R12 * y_orb,
            y: R21 * x_orb + R22 * y_orb,
            z: R31 * x_orb + R32 * y_orb
        },
        velocity: {
            x: R11 * vx_orb + R12 * vy_orb,
            y: R21 * vx_orb + R22 * vy_orb,
            z: R31 * vx_orb + R32 * vy_orb
        }
    };
}
