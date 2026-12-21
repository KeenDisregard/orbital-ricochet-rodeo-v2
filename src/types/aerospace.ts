import type { SatRec } from 'satellite.js';

export interface Vector3D {
    x: number;
    y: number;
    z: number;
}

export type Vec3Tuple = [number, number, number];

export type Matrix3x3 = [
    [number, number, number],
    [number, number, number],
    [number, number, number]
];

/**
 * Epoch representing time in milliseconds since Unix Epoch (UTC).
 */
export type Epoch = number;

export type OrbitClass = 'LEO' | 'MEO' | 'GEO' | 'HEO';

export interface TLE {
    name: string;
    line1: string;
    line2: string;
    satId?: number;
    catalogNo?: string;          // Canonical unpadded decimal string (e.g. "5", "25544", "100001", "10000000")
    constellationId?: string;    // Primary constellation/group ID (e.g. 'iss', 'gps', 'debris', 'mega-shell')
    constellationIds?: string[]; // Multi-preset membership (e.g. ['iss', 'stations', 'brightest'])
    orbitType?: OrbitClass;      // Precomputed orbital class for filter parity across renderers/screening
    breakupId?: string;          // Unique breakup event token for sibling & birth-window isolation
    originParentId?: string;     // Canonical catalogNo of parent target
    breakupEpochMs?: number;     // Exact simulation epoch (ms) when fragment was created
    generation?: number;         // Breakup cascade generation (0 = intact, 1..3 = G1..G3)
    characteristicLengthM?: number; // EVOLVE 4.0 characteristic length L_c [m]
    areaToMassM2Kg?: number;        // Cross-sectional area-to-mass ratio A/m [m^2/kg]
    massKg?: number;                // Object mass [kg]
}

export interface ExtendedSatRec extends SatRec {
    no: number;      // Brouwer mean motion (rad/min) — un-kozai'd by satellite.js
    ecco: number;    // Eccentricity
    inclo: number;   // Inclination (rad)
    nodeo: number;   // RAAN (rad)
    argpo: number;   // Arg of Perigee (rad)
    mo: number;      // Mean Anomaly (rad)
    bstar?: number;  // Drag term (1/earth-radii) for VLEO/high-|B*| SGP4 routing
    epochyr: number;
    epochdays: number;
}

export interface SatelliteRecord {
    satrec: ExtendedSatRec | null;
    name: string;
    valid: boolean;
    constellationId?: string;
    constellationIds?: string[];
    catalogNo?: string;
    type?: OrbitClass;
}
