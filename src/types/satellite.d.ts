declare module 'satellite.js' {
    export interface EciVec3 {
        x: number;
        y: number;
        z: number;
    }

    export interface Geodetic {
        longitude: number;
        latitude: number;
        height: number;
    }

    export interface SatRec {
        no: number;
        ecco: number;
        bstar?: number;
    }

    export interface PositionAndVelocity {
        position: EciVec3 | boolean;
        velocity: EciVec3 | boolean;
    }

    export function gstime(date: Date): number;
    export function eciToGeodetic(eci: EciVec3, gmst: number): Geodetic;
    export function degreesLat(radians: number): number;
    export function degreesLong(radians: number): number;
    export function twoline2satrec(line1: string, line2: string): SatRec;
    export function propagate(satrec: SatRec, date: Date): PositionAndVelocity;
}
