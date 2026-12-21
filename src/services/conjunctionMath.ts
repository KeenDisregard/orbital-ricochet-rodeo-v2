import type { TLE, Vector3D } from '../types/aerospace';
import { getCanonicalSatKey } from '../utils/tleCatalog';

export const EARTH_FILTER_MIN_SQ_KM = 6000 * 6000;
export const MU_WGS72 = 398600.8;
/** 1.01x osculating margin floor at e=0.72, r_p=6518.135 km (DEF-056 MED-01 / ADR-002). */
export const V_REL_MAX_FLOOR_KM_S = 20.716816;
export const A_REL_MAX_KM_S2 = 0.024;       // > 2 * g(5800 km) = 0.02370 km/s^2
export const GRAV_FLOOR_KM_S2 = 0.01185;    // g(5800 km) altitude-floor descent term
export const ALTITUDE_FLOOR_KM = 5800;
export const GOLDEN_INV = 0.3819660112501051; // (3 - sqrt(5)) / 2

const BIRTH_GUARD_MS = 15000;
const MORTON_SINGLE_SLICE_LIMIT_KM = 781.25;

export type ConjunctionSeverity = 'CRITICAL' | 'WARNING' | 'ADVISORY';

export interface ConjunctionEvent {
    id: string;
    primaryIndex: number;
    secondaryIndex: number;
    primaryName: string;
    secondaryName: string;
    primaryCatalogNo: string;
    secondaryCatalogNo: string;
    primaryConstellation?: string;
    secondaryConstellation?: string;
    currentDistanceKm: number;
    missDistanceKm: number;
    timeToClosestSec: number;
    relativeSpeedKmS: number;
    severity: ConjunctionSeverity;
    isPrecisionState: boolean;
    midpointEci: [number, number, number];
    primaryPosEci: [number, number, number];
    secondaryPosEci: [number, number, number];
    primaryPosTcaKm?: [number, number, number];
    primaryVelTcaKmS?: [number, number, number];
    secondaryPosTcaKm?: [number, number, number];
    secondaryVelTcaKmS?: [number, number, number];
}

export interface ScreeningOptions {
    thresholdKm?: number;
    broadPhaseKm?: number;
    lookaheadSec?: number;
    maxAlerts?: number;
    refineWithSgp4?: boolean;
    simTimeMs?: number;
    includeSiblingDebris?: boolean;
    isVisible?: (sat: TLE, index: number) => boolean;
    getPrecisionState?: (
        sat: TLE,
        index: number,
        epochMs: number
    ) => { position: Vector3D; velocity: Vector3D | null } | null;
}

export interface AsyncScreeningOptions extends ScreeningOptions {
    frameBudgetMs?: number;
    shouldAbort?: () => boolean;
}

export interface ScreeningResult {
    events: ConjunctionEvent[];
    candidatePairs: number;
    indexedObjects: number;
    indexBuildMs: number;
    screenMs: number;
    outOfDomainCount: number;
    broadPhaseCapped: boolean;
    effectiveBroadPhaseKm: number;
    cellCount: number;
    pairCheckCount: number;
    aborted?: boolean;
    completedInMs?: number;
}

export interface LinearTcaResult {
    missDistanceKm: number;
    timeToClosestSec: number;
    relativeSpeedKmS: number;
    currentDistanceKm: number;
}

export interface SliceWindow {
    centerOffsetSec: number;
    winStartSec: number;
    winEndSec: number;
    localStartSec: number;
    localEndSec: number;
}

export interface EvaluatedObjectState {
    position: Vector3D;
    velocity: Vector3D | null;
    isPrecision: boolean;
}

export type ObjectStateEvaluator = (
    sat: TLE,
    index: number,
    epochMs: number,
    getPrecisionState?: ScreeningOptions['getPrecisionState']
) => EvaluatedObjectState | null;

export function safeCatalogKey(sat: TLE): string {
    try {
        return getCanonicalSatKey(sat);
    } catch {
        return sat.catalogNo ?? sat.name;
    }
}

/**
 * Extract breakup family root from legacy debris names like "DEB-2401-G1-03".
 */
export function getBreakupOriginTag(name: string): string | null {
    const match = /^(.*)-G\d+-\d+$/.exec(name);
    return match ? match[1] : null;
}

export function isSiblingDebrisPair(satA: TLE, satB: TLE): boolean {
    if (satA.breakupId && satB.breakupId && satA.breakupId === satB.breakupId) {
        return true;
    }
    if (satA.constellationId !== 'debris' || satB.constellationId !== 'debris') {
        return false;
    }
    const tagA = getBreakupOriginTag(satA.name);
    const tagB = getBreakupOriginTag(satB.name);
    return tagA !== null && tagA === tagB;
}

/**
 * Pre-birth and 15-second birth-window grace guard isolating newly spawned breakup
 * fragments from immediate false self-parent / sibling collisions.
 */
export function isBirthWindowGuarded(
    satA: TLE,
    satB: TLE,
    anchorSimTimeMs: number,
    tcaSec: number,
    rRelDotVRel: number
): boolean {
    const sameBreakup = Boolean(satA.breakupId && satB.breakupId && satA.breakupId === satB.breakupId);
    const keyA = safeCatalogKey(satA);
    const keyB = safeCatalogKey(satB);
    const isParentChild =
        (satA.originParentId !== undefined && satA.originParentId === keyB) ||
        (satB.originParentId !== undefined && satB.originParentId === keyA);

    if (!sameBreakup && !isParentChild) {
        return false;
    }

    const birthA =
        typeof satA.breakupEpochMs === 'number' && Number.isFinite(satA.breakupEpochMs)
            ? satA.breakupEpochMs
            : -Infinity;
    const birthB =
        typeof satB.breakupEpochMs === 'number' && Number.isFinite(satB.breakupEpochMs)
            ? satB.breakupEpochMs
            : -Infinity;
    const latestBirthMs = Math.max(birthA, birthB);

    if (Number.isFinite(latestBirthMs) && Number.isFinite(anchorSimTimeMs)) {
        if (anchorSimTimeMs < latestBirthMs || (anchorSimTimeMs - latestBirthMs) < BIRTH_GUARD_MS) {
            return true;
        }
    }

    if (tcaSec <= 1e-3 && rRelDotVRel >= 0) {
        return true;
    }

    return false;
}

export function classifySeverity(missDistanceKm: number, thresholdKm: number): ConjunctionSeverity {
    const criticalLimit = Math.max(5, Math.min(12, thresholdKm * 0.25));
    const warningLimit = Math.max(criticalLimit, Math.min(30, thresholdKm * 0.6));
    if (missDistanceKm <= criticalLimit) return 'CRITICAL';
    if (missDistanceKm <= warningLimit) return 'WARNING';
    return 'ADVISORY';
}

export function computeLinearTcaWindowFloat64(
    ax: number, ay: number, az: number,
    avx: number, avy: number, avz: number,
    bx: number, by: number, bz: number,
    bvx: number, bvy: number, bvz: number,
    winStartSec: number,
    winEndSec: number
): LinearTcaResult & { rRelDotVRel: number } {
    const rx = bx - ax;
    const ry = by - ay;
    const rz = bz - az;
    const currentDistanceKm = Math.sqrt(rx * rx + ry * ry + rz * rz);

    const vx = bvx - avx;
    const vy = bvy - avy;
    const vz = bvz - avz;
    const relSpeedSq = vx * vx + vy * vy + vz * vz;
    const relativeSpeedKmS = Math.sqrt(relSpeedSq);
    const dot = rx * vx + ry * vy + rz * vz;

    let timeToClosestSec = winStartSec <= 0 && winEndSec >= 0 ? 0 : winStartSec;
    if (relSpeedSq > 1e-9 && winEndSec > winStartSec) {
        const rawTca = -dot / relSpeedSq;
        timeToClosestSec = rawTca < winStartSec ? winStartSec : rawTca > winEndSec ? winEndSec : rawTca;
    }

    const mx = rx + vx * timeToClosestSec;
    const my = ry + vy * timeToClosestSec;
    const mz = rz + vz * timeToClosestSec;
    const missDistanceKm = Math.sqrt(mx * mx + my * my + mz * mz);

    return {
        missDistanceKm,
        timeToClosestSec,
        relativeSpeedKmS,
        currentDistanceKm,
        rRelDotVRel: dot
    };
}

/**
 * Narrow-phase IEEE-754 float64 linear Closest Approach (TCA) over [0, lookaheadSec].
 */
export function computeLinearTcaFloat64(
    ax: number, ay: number, az: number,
    avx: number, avy: number, avz: number,
    bx: number, by: number, bz: number,
    bvx: number, bvy: number, bvz: number,
    lookaheadSec: number
): LinearTcaResult {
    const res = computeLinearTcaWindowFloat64(
        ax, ay, az, avx, avy, avz,
        bx, by, bz, bvx, bvy, bvz,
        0,
        Math.max(0, lookaheadSec)
    );
    return {
        missDistanceKm: res.missDistanceKm,
        timeToClosestSec: res.timeToClosestSec,
        relativeSpeedKmS: res.relativeSpeedKmS,
        currentDistanceKm: res.currentDistanceKm
    };
}

/**
 * Construct single-slice or bidirectional centered multi-slice windows covering [0, lookaheadSec].
 */
export function buildSlicePlan(
    thresholdKm: number,
    lookaheadSec: number,
    callerBroadPhase: number,
    vRelMax: number,
    preferCenteredSingleSlice: boolean
): { slices: SliceWindow[]; effectiveBroadPhaseKm: number } {
    if (lookaheadSec === 0) {
        return {
            slices: [{
                centerOffsetSec: 0,
                winStartSec: 0,
                winEndSec: 0,
                localStartSec: 0,
                localEndSec: 0
            }],
            effectiveBroadPhaseKm: Math.max(callerBroadPhase, thresholdKm)
        };
    }

    if (thresholdKm <= 250 && vRelMax * lookaheadSec + thresholdKm > MORTON_SINGLE_SLICE_LIMIT_KM) {
        const dtSlice = Math.min(20, Math.max(0.25, (2 * (781.0 - thresholdKm)) / vRelMax));
        const halfWin = dtSlice * 0.5;
        const slices: SliceWindow[] = [];
        let covered = 0;
        while (covered < lookaheadSec - 1e-9) {
            const winStartSec = covered;
            const winEndSec = Math.min(lookaheadSec, covered + dtSlice);
            const centerOffsetSec = (winStartSec + winEndSec) * 0.5;
            slices.push({
                centerOffsetSec,
                winStartSec,
                winEndSec,
                localStartSec: winStartSec - centerOffsetSec,
                localEndSec: winEndSec - centerOffsetSec
            });
            covered = winEndSec;
        }
        const effectiveBroadPhaseKm = Math.max(
            callerBroadPhase,
            thresholdKm * 3,
            Math.ceil(vRelMax * halfWin + thresholdKm)
        );
        return { slices, effectiveBroadPhaseKm };
    }

    if (thresholdKm > 250) {
        return {
            slices: [{
                centerOffsetSec: 0,
                winStartSec: 0,
                winEndSec: lookaheadSec,
                localStartSec: 0,
                localEndSec: lookaheadSec
            }],
            effectiveBroadPhaseKm: Math.max(
                callerBroadPhase,
                Math.ceil(vRelMax * lookaheadSec + thresholdKm)
            )
        };
    }

    if (preferCenteredSingleSlice) {
        const half = lookaheadSec * 0.5;
        return {
            slices: [{
                centerOffsetSec: half,
                winStartSec: 0,
                winEndSec: lookaheadSec,
                localStartSec: -half,
                localEndSec: half
            }],
            effectiveBroadPhaseKm: Math.max(
                callerBroadPhase,
                thresholdKm * 3,
                Math.ceil(vRelMax * half + thresholdKm)
            )
        };
    }

    return {
        slices: [{
            centerOffsetSec: 0,
            winStartSec: 0,
            winEndSec: lookaheadSec,
            localStartSec: 0,
            localEndSec: lookaheadSec
        }],
        effectiveBroadPhaseKm: Math.max(
            callerBroadPhase,
            thresholdKm * 3,
            Math.ceil(vRelMax * lookaheadSec + thresholdKm)
        )
    };
}
