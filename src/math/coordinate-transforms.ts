import * as satellite from 'satellite.js';
import type { Vector3D } from '../types/aerospace';

// WGS-72 equatorial Earth radius (km) aligned with SGP4
export const EARTH_RADIUS_KM = 6378.135;

export function degreesToRadians(degrees: number): number {
    if (!Number.isFinite(degrees)) {
        throw new RangeError('degreesToRadians requires a finite number');
    }
    const scale = Math.PI / 180;
    return degrees * scale;
}

export function radiansToDegrees(radians: number): number {
    if (!Number.isFinite(radians)) {
        throw new RangeError('radiansToDegrees requires a finite number');
    }
    const scale = 180 / Math.PI;
    return radians * scale;
}

/**
 * Calculate Greenwich Mean Sidereal Time (GMST) in radians (IAU 1982 formula).
 */
export function calculateGMST(date: Date): number {
    const year = date.getUTCFullYear();
    const month = date.getUTCMonth() + 1;
    const day = date.getUTCDate();
    const hour = date.getUTCHours();
    const minute = date.getUTCMinutes();
    const second = date.getUTCSeconds() + date.getUTCMilliseconds() / 1000;

    const a = Math.floor((14 - month) / 12);
    const y = year + 4800 - a;
    const m = month + 12 * a - 3;

    const jdn = day + Math.floor((153 * m + 2) / 5) + 365 * y +
        Math.floor(y / 4) - Math.floor(y / 100) + Math.floor(y / 400) - 32045;
    const jd = jdn + (hour - 12) / 24 + minute / 1440 + second / 86400;

    const T = (jd - 2451545.0) / 36525;

    let gmstDeg = 280.46061837 +
        360.98564736629 * (jd - 2451545.0) +
        0.000387933 * T * T -
        T * T * T / 38710000;

    gmstDeg = gmstDeg % 360;
    if (gmstDeg < 0) gmstDeg += 360;

    return degreesToRadians(gmstDeg);
}

/**
 * Convert ECI position to Geodetic (Lat/Lon/Alt).
 * Wraps satellite.js eciToGeodetic.
 */
export function eciToGeodetic(eci: Vector3D, date: Date) {
    const gmst = calculateGMST(date);
    const positionEci = { x: eci.x, y: eci.y, z: eci.z };
    const geodetic = satellite.eciToGeodetic(positionEci, gmst);

    return {
        latitude: geodetic.latitude,   // radians
        longitude: geodetic.longitude, // radians
        height: geodetic.height        // km
    };
}

/**
 * Convert Lat/Lon (radians) to Three.js Y-up ECEF Position (Vector3D).
 */
export function latLonToVector3(lat: number, lon: number, radius: number): Vector3D {
    const phi = degreesToRadians(90 - radiansToDegrees(lat));
    const theta = degreesToRadians(radiansToDegrees(lon) + 180);

    const x = -radius * Math.sin(phi) * Math.cos(theta);
    const y = radius * Math.cos(phi);
    const z = radius * Math.sin(phi) * Math.sin(theta);

    return { x, y, z };
}
