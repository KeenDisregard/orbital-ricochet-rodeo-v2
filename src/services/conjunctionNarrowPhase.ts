import type { TLE, Vector3D } from '../types/aerospace';
import {
    ALTITUDE_FLOOR_KM,
    A_REL_MAX_KM_S2,
    GOLDEN_INV,
    GRAV_FLOOR_KM_S2,
    classifySeverity,
    computeLinearTcaWindowFloat64,
    isBirthWindowGuarded,
    isSiblingDebrisPair,
    safeCatalogKey,
    type ConjunctionEvent,
    type ObjectStateEvaluator,
    type ScreeningOptions,
    type SliceWindow
} from './conjunctionMath';

interface PairEvalPoint {
    distKm: number;
    relSpeedKmS: number;
    rRelDotVRel: number;
    posA: Vector3D;
    posB: Vector3D;
}

export interface CurvedTcaResult {
    tcaSec: number;
    missDistanceKm: number;
    relativeSpeedKmS: number;
    rRelDotVRel: number;
    midpointEci: [number, number, number];
}

export interface CandidatePairContext {
    satellites: TLE[];
    slicePos: Float32Array | Float64Array;
    sliceVel: Float32Array | Float64Array | null;
    anchorPos: Float32Array | Float64Array | null;
    slice: SliceWindow;
    thresholdKm: number;
    maxAlerts?: number;
    pruneThresholdKm?: number;
    lookaheadSec: number;
    vRelMax: number;
    refineWithSgp4: boolean;
    includeSiblingDebris: boolean;
    anchorSimTimeMs: number | undefined;
    getPrecisionState: ScreeningOptions['getPrecisionState'];
    isInputPrecision: boolean;
    evaluateObjectState: ObjectStateEvaluator;
    bestByPair: Map<string, ConjunctionEvent>;
}

/**
 * Optimize curved separation d(t) = ||r_B(t) - r_A(t)|| over [winStartSec, winEndSec]
 * using cached SGP4 / .ca.eph Hermite states to < 0.01 s precision (Brent / golden-section).
 */
export function optimizeCurvedTca(
    satA: TLE,
    idxA: number,
    satB: TLE,
    idxB: number,
    anchorSimTimeMs: number,
    winStartSec: number,
    winEndSec: number,
    tLinearAbsSec: number,
    evaluateObjectState: ObjectStateEvaluator,
    getPrecisionState?: ScreeningOptions['getPrecisionState']
): CurvedTcaResult | null {
    const evalAt = (tSec: number): PairEvalPoint | null => {
        const epochMs = anchorSimTimeMs + tSec * 1000;
        const stA = evaluateObjectState(satA, idxA, epochMs, getPrecisionState);
        const stB = evaluateObjectState(satB, idxB, epochMs, getPrecisionState);
        if (!stA || !stB) return null;

        const dx = stB.position.x - stA.position.x;
        const dy = stB.position.y - stA.position.y;
        const dz = stB.position.z - stA.position.z;
        const distKm = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (!Number.isFinite(distKm)) return null;

        let relSpeedKmS = 0;
        let rRelDotVRel = 0;
        if (stA.velocity && stB.velocity) {
            const vx = stB.velocity.x - stA.velocity.x;
            const vy = stB.velocity.y - stA.velocity.y;
            const vz = stB.velocity.z - stA.velocity.z;
            relSpeedKmS = Math.sqrt(vx * vx + vy * vy + vz * vz);
            rRelDotVRel = dx * vx + dy * vy + dz * vz;
        }
        return { distKm, relSpeedKmS, rRelDotVRel, posA: stA.position, posB: stB.position };
    };

    if (winEndSec <= winStartSec + 1e-9) {
        const p = evalAt(winStartSec);
        if (!p) return null;
        return {
            tcaSec: winStartSec,
            missDistanceKm: p.distKm,
            relativeSpeedKmS: p.relSpeedKmS,
            rRelDotVRel: p.rRelDotVRel,
            midpointEci: [
                (p.posA.x + p.posB.x) * 0.5,
                (p.posA.y + p.posB.y) * 0.5,
                (p.posA.z + p.posB.z) * 0.5
            ]
        };
    }

    const span = winEndSec - winStartSec;
    const clampedLinear = Math.max(winStartSec, Math.min(winEndSec, tLinearAbsSec));
    const seedTimes: number[] = [];

    if (span <= 20) {
        seedTimes.push(winStartSec);
        if (clampedLinear > winStartSec + 1e-4 && clampedLinear < winEndSec - 1e-4) {
            seedTimes.push(clampedLinear);
        } else {
            seedTimes.push((winStartSec + winEndSec) * 0.5);
        }
        seedTimes.push(winEndSec);
    } else {
        const steps = Math.max(2, Math.ceil(span / 20));
        for (let s = 0; s <= steps; s++) {
            seedTimes.push(winStartSec + (span * s) / steps);
        }
        if (clampedLinear > winStartSec + 1e-4 && clampedLinear < winEndSec - 1e-4) {
            seedTimes.push(clampedLinear);
        }
        seedTimes.sort((a, b) => a - b);
    }

    const samples: { t: number; pt: PairEvalPoint }[] = [];
    for (let i = 0; i < seedTimes.length; i++) {
        const t = seedTimes[i];
        if (samples.length > 0 && Math.abs(t - samples[samples.length - 1].t) < 1e-5) {
            continue;
        }
        const pt = evalAt(t);
        if (!pt) return null;
        samples.push({ t, pt });
    }
    if (samples.length === 0) return null;

    let bestIdx = 0;
    for (let i = 1; i < samples.length; i++) {
        if (samples[i].pt.distKm < samples[bestIdx].pt.distKm) {
            bestIdx = i;
        }
    }

    let a = samples[Math.max(0, bestIdx - 1)].t;
    let b = samples[Math.min(samples.length - 1, bestIdx + 1)].t;
    let x = samples[bestIdx].t;
    let bestPt = samples[bestIdx].pt;
    let fx = bestPt.distKm;

    let w = x;
    let v = x;
    let fw = fx;
    let fv = fx;
    let d = 0;
    let e = 0;
    const tol = 0.004;

    for (let iter = 0; iter < 24; iter++) {
        const xm = 0.5 * (a + b);
        const tol1 = tol;
        const tol2 = 2 * tol1;
        if (Math.abs(x - xm) <= tol2 - 0.5 * (b - a)) {
            break;
        }

        let useGolden = true;
        let u = x;
        if (Math.abs(e) > tol1) {
            const r = (x - w) * (fx - fv);
            let q = (x - v) * (fx - fw);
            let p = (x - v) * q - (x - w) * r;
            q = 2 * (q - r);
            if (q > 0) p = -p;
            else q = -q;
            const etemp = e;
            e = d;
            if (
                Math.abs(p) < Math.abs(0.5 * q * etemp) &&
                p > q * (a - x) &&
                p < q * (b - x)
            ) {
                d = p / q;
                u = x + d;
                if (u - a < tol2 || b - u < tol2) {
                    d = x < xm ? tol1 : -tol1;
                }
                useGolden = false;
            }
        }

        if (useGolden) {
            e = x >= xm ? a - x : b - x;
            d = GOLDEN_INV * e;
        }

        u = Math.abs(d) >= tol1 ? x + d : x + (d >= 0 ? tol1 : -tol1);
        if (u < winStartSec) u = winStartSec;
        if (u > winEndSec) u = winEndSec;

        const uPt = evalAt(u);
        if (!uPt) break;
        const fu = uPt.distKm;

        if (fu <= fx) {
            if (u >= x) a = x;
            else b = x;
            v = w; fv = fw;
            w = x; fw = fx;
            x = u; fx = fu;
            bestPt = uPt;
        } else {
            if (u < x) a = u;
            else b = u;
            if (fu <= fw || w === x) {
                v = w; fv = fw;
                w = u; fw = fu;
            } else if (fu <= fv || v === x || v === w) {
                v = u; fv = fu;
            }
        }
    }

    return {
        tcaSec: x,
        missDistanceKm: bestPt.distKm,
        relativeSpeedKmS: bestPt.relSpeedKmS,
        rRelDotVRel: bestPt.rRelDotVRel,
        midpointEci: [
            (bestPt.posA.x + bestPt.posB.x) * 0.5,
            (bestPt.posA.y + bestPt.posB.y) * 0.5,
            (bestPt.posA.z + bestPt.posB.z) * 0.5
        ]
    };
}

/**
 * Compute an O(1) provable lower bound on the curved (or linear) separation over `slice`
 * using the exact same altitude-guarded Taylor margin as `evaluateCandidatePair`.
 * Returns `0` whenever `!altSafe` or positions are non-finite so unsafe pairs are never pruned.
 */
export function computeCandidateLowerBoundKm(
    idxA: number,
    idxB: number,
    slicePos: Float32Array | Float64Array,
    sliceVel: Float32Array | Float64Array | null,
    slice: SliceWindow,
    _lookaheadSec: number,
    vRelMax: number,
    refineWithSgp4: boolean
): number {
    const a3 = idxA * 3;
    const b3 = idxB * 3;
    const ax = slicePos[a3];
    const ay = slicePos[a3 + 1];
    const az = slicePos[a3 + 2];
    const bx = slicePos[b3];
    const by = slicePos[b3 + 1];
    const bz = slicePos[b3 + 2];

    if (
        !Number.isFinite(ax) || !Number.isFinite(ay) || !Number.isFinite(az) ||
        !Number.isFinite(bx) || !Number.isFinite(by) || !Number.isFinite(bz)
    ) {
        return 0;
    }

    const hasSliceVel = sliceVel !== null;
    const avx = hasSliceVel ? sliceVel[a3] : NaN;
    const avy = hasSliceVel ? sliceVel[a3 + 1] : NaN;
    const avz = hasSliceVel ? sliceVel[a3 + 2] : NaN;
    const bvx = hasSliceVel ? sliceVel[b3] : NaN;
    const bvy = hasSliceVel ? sliceVel[b3 + 1] : NaN;
    const bvz = hasSliceVel ? sliceVel[b3 + 2] : NaN;

    const hasFiniteVels =
        hasSliceVel &&
        Number.isFinite(avx) && Number.isFinite(avy) && Number.isFinite(avz) &&
        Number.isFinite(bvx) && Number.isFinite(bvy) && Number.isFinite(bvz);

    const linear = computeLinearTcaWindowFloat64(
        ax, ay, az,
        hasFiniteVels ? avx : 0, hasFiniteVels ? avy : 0, hasFiniteVels ? avz : 0,
        bx, by, bz,
        hasFiniteVels ? bvx : 0, hasFiniteVels ? bvy : 0, hasFiniteVels ? bvz : 0,
        slice.localStartSec,
        slice.localEndSec
    );

    if (!refineWithSgp4) {
        const lb = Math.min(linear.missDistanceKm, linear.currentDistanceKm);
        return Number.isFinite(lb) ? Math.max(0, lb) : 0;
    }

    const tauMax = Math.max(Math.abs(slice.localStartSec), Math.abs(slice.localEndSec));
    const rA = Math.sqrt(ax * ax + ay * ay + az * az);
    const rB = Math.sqrt(bx * bx + by * by + bz * bz);
    const gravDrop = 0.5 * GRAV_FLOOR_KM_S2 * tauMax * tauMax;
    const taylorMargin = 0.5 * A_REL_MAX_KM_S2 * tauMax * tauMax + 1e-6;

    if (hasFiniteVels) {
        const vA = Math.sqrt(avx * avx + avy * avy + avz * avz);
        const vB = Math.sqrt(bvx * bvx + bvy * bvy + bvz * bvz);
        const altSafe =
            rA - vA * tauMax - gravDrop >= ALTITUDE_FLOOR_KM &&
            rB - vB * tauMax - gravDrop >= ALTITUDE_FLOOR_KM;
        if (!altSafe) return 0;
        const lb = linear.missDistanceKm - taylorMargin;
        return Number.isFinite(lb) ? Math.max(0, lb) : 0;
    }

    const altSafe =
        rA - vRelMax * tauMax - gravDrop >= ALTITUDE_FLOOR_KM &&
        rB - vRelMax * tauMax - gravDrop >= ALTITUDE_FLOOR_KM;
    if (!altSafe) return 0;
    const lb = linear.currentDistanceKm - vRelMax * tauMax - taylorMargin;
    return Number.isFinite(lb) ? Math.max(0, lb) : 0;
}

/**
 * Evaluate a broad-phase candidate pair through Taylor fast-reject, optional curved
 * SGP4/Hermite minimization, birth-window & sibling guards, and anchor-epoch parity.
 */
export function evaluateCandidatePair(
    idxA: number,
    idxB: number,
    ctx: CandidatePairContext
): void {
    if (idxA === idxB) return;

    const {
        satellites, slicePos, sliceVel, anchorPos, slice, thresholdKm, lookaheadSec,
        vRelMax, refineWithSgp4, includeSiblingDebris, anchorSimTimeMs,
        getPrecisionState, isInputPrecision, evaluateObjectState, bestByPair
    } = ctx;

    const satA = satellites[idxA];
    const satB = satellites[idxB];
    if (!satA || !satB) return;

    const a3 = idxA * 3;
    const b3 = idxB * 3;
    const ax = slicePos[a3];
    const ay = slicePos[a3 + 1];
    const az = slicePos[a3 + 2];
    const bx = slicePos[b3];
    const by = slicePos[b3 + 1];
    const bz = slicePos[b3 + 2];

    const hasSliceVel = sliceVel !== null;
    const avx = hasSliceVel ? sliceVel[a3] : NaN;
    const avy = hasSliceVel ? sliceVel[a3 + 1] : NaN;
    const avz = hasSliceVel ? sliceVel[a3 + 2] : NaN;
    const bvx = hasSliceVel ? sliceVel[b3] : NaN;
    const bvy = hasSliceVel ? sliceVel[b3 + 1] : NaN;
    const bvz = hasSliceVel ? sliceVel[b3 + 2] : NaN;

    const hasFiniteVels =
        hasSliceVel &&
        Number.isFinite(avx) && Number.isFinite(avy) && Number.isFinite(avz) &&
        Number.isFinite(bvx) && Number.isFinite(bvy) && Number.isFinite(bvz);

    const linear = computeLinearTcaWindowFloat64(
        ax, ay, az,
        hasFiniteVels ? avx : 0, hasFiniteVels ? avy : 0, hasFiniteVels ? avz : 0,
        bx, by, bz,
        hasFiniteVels ? bvx : 0, hasFiniteVels ? bvy : 0, hasFiniteVels ? bvz : 0,
        slice.localStartSec,
        slice.localEndSec
    );

    const rawAbsTca = slice.centerOffsetSec + linear.timeToClosestSec;
    const absLinearTcaSec = Math.max(0, Math.min(lookaheadSec, rawAbsTca));
    const tauMax = Math.max(Math.abs(slice.localStartSec), Math.abs(slice.localEndSec));

    const effectivePruneKm =
        ctx.pruneThresholdKm !== undefined && Number.isFinite(ctx.pruneThresholdKm)
            ? Math.min(thresholdKm, ctx.pruneThresholdKm)
            : thresholdKm;

    // Velocity- & altitude-guarded Taylor fast-reject (includes gravity descent floor)
    if (refineWithSgp4) {
        const rA = Math.sqrt(ax * ax + ay * ay + az * az);
        const rB = Math.sqrt(bx * bx + by * by + bz * bz);
        const gravDrop = 0.5 * GRAV_FLOOR_KM_S2 * tauMax * tauMax;

        if (hasFiniteVels) {
            const vA = Math.sqrt(avx * avx + avy * avy + avz * avz);
            const vB = Math.sqrt(bvx * bvx + bvy * bvy + bvz * bvz);
            const altSafe =
                rA - vA * tauMax - gravDrop >= ALTITUDE_FLOOR_KM &&
                rB - vB * tauMax - gravDrop >= ALTITUDE_FLOOR_KM;
            if (altSafe) {
                const taylorMargin = 0.5 * A_REL_MAX_KM_S2 * tauMax * tauMax + 1e-6;
                if (linear.missDistanceKm > effectivePruneKm + taylorMargin) {
                    return;
                }
            }
        } else {
            const altSafe =
                rA - vRelMax * tauMax - gravDrop >= ALTITUDE_FLOOR_KM &&
                rB - vRelMax * tauMax - gravDrop >= ALTITUDE_FLOOR_KM;
            if (altSafe) {
                const taylorMargin = 0.5 * A_REL_MAX_KM_S2 * tauMax * tauMax + 1e-6;
                const distBound = effectivePruneKm + vRelMax * tauMax + taylorMargin;
                if (linear.currentDistanceKm > distBound) {
                    return;
                }
            }
        }
    } else if (linear.missDistanceKm > effectivePruneKm && linear.currentDistanceKm > effectivePruneKm) {
        return;
    }

    let missDistanceKm = linear.missDistanceKm;
    let timeToClosestSec = absLinearTcaSec;
    let relativeSpeedKmS = linear.relativeSpeedKmS;
    let rRelDotVRel = linear.rRelDotVRel;
    let isPrecisionState = isInputPrecision;

    let midpointEci: [number, number, number] = [
        ((ax + (hasFiniteVels ? avx : 0) * linear.timeToClosestSec) +
            (bx + (hasFiniteVels ? bvx : 0) * linear.timeToClosestSec)) * 0.5,
        ((ay + (hasFiniteVels ? avy : 0) * linear.timeToClosestSec) +
            (by + (hasFiniteVels ? bvy : 0) * linear.timeToClosestSec)) * 0.5,
        ((az + (hasFiniteVels ? avz : 0) * linear.timeToClosestSec) +
            (bz + (hasFiniteVels ? bvz : 0) * linear.timeToClosestSec)) * 0.5
    ];

    if (refineWithSgp4 && anchorSimTimeMs !== undefined && Number.isFinite(anchorSimTimeMs)) {
        const curved = optimizeCurvedTca(
            satA, idxA,
            satB, idxB,
            anchorSimTimeMs,
            slice.winStartSec,
            slice.winEndSec,
            absLinearTcaSec,
            evaluateObjectState,
            getPrecisionState
        );
        if (curved) {
            missDistanceKm = curved.missDistanceKm;
            timeToClosestSec = Math.max(0, Math.min(lookaheadSec, curved.tcaSec));
            relativeSpeedKmS = curved.relativeSpeedKmS;
            rRelDotVRel = curved.rRelDotVRel;
            midpointEci = curved.midpointEci;
            isPrecisionState = true;
        }
    }

    if (missDistanceKm > thresholdKm) return;

    const guardEpochMs = anchorSimTimeMs ?? NaN;
    if (isBirthWindowGuarded(satA, satB, guardEpochMs, timeToClosestSec, rRelDotVRel)) {
        return;
    }

    if (!includeSiblingDebris && isSiblingDebrisPair(satA, satB) && relativeSpeedKmS < 1.2) {
        return;
    }

    let primaryPosEci: [number, number, number] = [ax, ay, az];
    let secondaryPosEci: [number, number, number] = [bx, by, bz];
    let currentDistanceKm = linear.currentDistanceKm;

    if (slice.centerOffsetSec !== 0) {
        if (anchorSimTimeMs !== undefined && Number.isFinite(anchorSimTimeMs)) {
            const stA0 = evaluateObjectState(satA, idxA, anchorSimTimeMs, getPrecisionState);
            const stB0 = evaluateObjectState(satB, idxB, anchorSimTimeMs, getPrecisionState);
            if (stA0 && stB0) {
                primaryPosEci = [stA0.position.x, stA0.position.y, stA0.position.z];
                secondaryPosEci = [stB0.position.x, stB0.position.y, stB0.position.z];
                currentDistanceKm = Math.hypot(
                    stB0.position.x - stA0.position.x,
                    stB0.position.y - stA0.position.y,
                    stB0.position.z - stA0.position.z
                );
            } else if (anchorPos) {
                primaryPosEci = [anchorPos[a3], anchorPos[a3 + 1], anchorPos[a3 + 2]];
                secondaryPosEci = [anchorPos[b3], anchorPos[b3 + 1], anchorPos[b3 + 2]];
                currentDistanceKm = Math.hypot(
                    secondaryPosEci[0] - primaryPosEci[0],
                    secondaryPosEci[1] - primaryPosEci[1],
                    secondaryPosEci[2] - primaryPosEci[2]
                );
            }
        } else if (anchorPos) {
            primaryPosEci = [anchorPos[a3], anchorPos[a3 + 1], anchorPos[a3 + 2]];
            secondaryPosEci = [anchorPos[b3], anchorPos[b3 + 1], anchorPos[b3 + 2]];
            currentDistanceKm = Math.hypot(
                secondaryPosEci[0] - primaryPosEci[0],
                secondaryPosEci[1] - primaryPosEci[1],
                secondaryPosEci[2] - primaryPosEci[2]
            );
        }
    }

    const low = idxA < idxB ? idxA : idxB;
    const high = idxA < idxB ? idxB : idxA;
    const pairId = `${low}:${high}`;

    const existing = bestByPair.get(pairId);
    if (existing && existing.missDistanceKm <= missDistanceKm) {
        return;
    }

    bestByPair.set(pairId, {
        id: pairId,
        primaryIndex: idxA,
        secondaryIndex: idxB,
        primaryName: satA.name,
        secondaryName: satB.name,
        primaryCatalogNo: safeCatalogKey(satA),
        secondaryCatalogNo: safeCatalogKey(satB),
        primaryConstellation: satA.constellationId,
        secondaryConstellation: satB.constellationId,
        currentDistanceKm,
        missDistanceKm,
        timeToClosestSec,
        relativeSpeedKmS,
        severity: classifySeverity(missDistanceKm, thresholdKm),
        isPrecisionState,
        midpointEci,
        primaryPosEci,
        secondaryPosEci
    });

    const kLimit =
        ctx.maxAlerts !== undefined && Number.isFinite(ctx.maxAlerts)
            ? Math.floor(ctx.maxAlerts)
            : 0;
    if (
        kLimit > 0 &&
        bestByPair.size >= kLimit &&
        (bestByPair.size === kLimit ||
            ctx.pruneThresholdKm === undefined ||
            missDistanceKm < ctx.pruneThresholdKm)
    ) {
        const misses: number[] = [];
        for (const ev of bestByPair.values()) {
            misses.push(ev.missDistanceKm);
        }
        misses.sort((a, b) => a - b);
        const kthMiss = misses[kLimit - 1];
        const tightened = Math.min(thresholdKm, kthMiss + 1e-6);
        if (ctx.pruneThresholdKm === undefined || tightened < ctx.pruneThresholdKm) {
            ctx.pruneThresholdKm = tightened;
        }
    }
}
