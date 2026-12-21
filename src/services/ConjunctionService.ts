import * as satellite from 'satellite.js';
import type { ExtendedSatRec, TLE, Vector3D } from '../types/aerospace';
import { safeTwoline2satrec } from '../utils/tleCatalog';
import { SpatialIndexer } from './SpatialIndexer';
import {
    EARTH_FILTER_MIN_SQ_KM,
    MU_WGS72,
    V_REL_MAX_FLOOR_KM_S,
    buildSlicePlan,
    classifySeverity,
    computeLinearTcaFloat64,
    getBreakupOriginTag,
    isBirthWindowGuarded,
    isSiblingDebrisPair,
    type AsyncScreeningOptions,
    type ConjunctionEvent,
    type ConjunctionSeverity,
    type EvaluatedObjectState,
    type LinearTcaResult,
    type ScreeningOptions,
    type ScreeningResult
} from './conjunctionMath';
import {
    computeCandidateLowerBoundKm,
    evaluateCandidatePair,
    type CandidatePairContext
} from './conjunctionNarrowPhase';
import { runScreenAsync } from './conjunctionAsync';

export type {
    ConjunctionSeverity,
    ConjunctionEvent,
    ScreeningOptions,
    AsyncScreeningOptions,
    ScreeningResult,
    LinearTcaResult
};
export {
    getBreakupOriginTag,
    isSiblingDebrisPair,
    isBirthWindowGuarded,
    classifySeverity,
    computeLinearTcaFloat64
};

export class ConjunctionService {
    private indexer: SpatialIndexer;
    private satrecCache = new WeakMap<TLE, ExtendedSatRec | null>();
    private scratchPos: Float64Array | null = null;
    private scratchVel: Float64Array | null = null;

    constructor(initialCapacity: number = 32768) {
        this.indexer = new SpatialIndexer(initialCapacity);
    }

    private ensureScratchBuffers(satCount: number): { pos: Float64Array; vel: Float64Array } {
        const needed = satCount * 3;
        if (!this.scratchPos || this.scratchPos.length < needed) {
            this.scratchPos = new Float64Array(needed);
            this.scratchVel = new Float64Array(needed);
        }
        return { pos: this.scratchPos, vel: this.scratchVel! };
    }

    private getSatrec(tle: TLE): ExtendedSatRec | null {
        if (this.satrecCache.has(tle)) {
            return this.satrecCache.get(tle) ?? null;
        }
        try {
            const rec = safeTwoline2satrec(tle);
            this.satrecCache.set(tle, rec);
            return rec;
        } catch {
            this.satrecCache.set(tle, null);
            return null;
        }
    }

    private evaluateObjectState = (
        sat: TLE,
        index: number,
        epochMs: number,
        getPrecisionState?: ScreeningOptions['getPrecisionState']
    ): EvaluatedObjectState | null => {
        if (getPrecisionState) {
            const st = getPrecisionState(sat, index, epochMs);
            if (
                st &&
                st.position &&
                Number.isFinite(st.position.x) &&
                Number.isFinite(st.position.y) &&
                Number.isFinite(st.position.z)
            ) {
                const vel =
                    st.velocity &&
                    Number.isFinite(st.velocity.x) &&
                    Number.isFinite(st.velocity.y) &&
                    Number.isFinite(st.velocity.z)
                        ? st.velocity
                        : null;
                return { position: st.position, velocity: vel, isPrecision: true };
            }
        }

        const rec = this.getSatrec(sat);
        if (!rec) return null;
        try {
            const pv = satellite.propagate(rec, new Date(epochMs));
            if (
                !pv.position ||
                typeof pv.position === 'boolean' ||
                !Number.isFinite(pv.position.x) ||
                !Number.isFinite(pv.position.y) ||
                !Number.isFinite(pv.position.z)
            ) {
                return null;
            }
            let velocity: Vector3D | null = null;
            if (
                pv.velocity &&
                typeof pv.velocity !== 'boolean' &&
                Number.isFinite(pv.velocity.x) &&
                Number.isFinite(pv.velocity.y) &&
                Number.isFinite(pv.velocity.z)
            ) {
                velocity = { x: pv.velocity.x, y: pv.velocity.y, z: pv.velocity.z };
            }
            return {
                position: { x: pv.position.x, y: pv.position.y, z: pv.position.z },
                velocity,
                isPrecision: true
            };
        } catch {
            return null;
        }
    };

    private computeDynamicVRelMax(
        satellites: TLE[],
        count: number,
        velocities: Float32Array | Float64Array | null,
        isVisible?: (sat: TLE, index: number) => boolean
    ): number {
        let maxObservedSpeedSq = 0;
        let maxTheoreticalSpeed = 0;

        for (let i = 0; i < count; i++) {
            const sat = satellites[i];
            if (!sat) continue;
            if (isVisible && !isVisible(sat, i)) continue;

            if (velocities) {
                const i3 = i * 3;
                const vx = velocities[i3];
                const vy = velocities[i3 + 1];
                const vz = velocities[i3 + 2];
                if (Number.isFinite(vx) && Number.isFinite(vy) && Number.isFinite(vz)) {
                    const sSq = vx * vx + vy * vy + vz * vz;
                    if (sSq > maxObservedSpeedSq) maxObservedSpeedSq = sSq;
                }
            }

            const rec = this.getSatrec(sat);
            if (rec && Number.isFinite(rec.no) && rec.no > 0 && Number.isFinite(rec.ecco)) {
                const nRadSec = rec.no / 60;
                const a = Math.pow(MU_WGS72 / (nRadSec * nRadSec), 1 / 3);
                const e = Math.min(0.9999, Math.max(0, rec.ecco));
                const rp = Math.max(a * (1 - e), 6478.135);
                const vPerigee = Math.sqrt((MU_WGS72 * (1 + e)) / rp);
                if (Number.isFinite(vPerigee) && vPerigee > maxTheoreticalSpeed) {
                    maxTheoreticalSpeed = vPerigee;
                }
            }
        }

        return Math.max(
            V_REL_MAX_FLOOR_KM_S,
            2 * Math.sqrt(maxObservedSpeedSq),
            1.01 * 2 * maxTheoreticalSpeed
        );
    }

    /**
     * Synchronous two-stage broad-phase + narrow-phase float64 conjunction screening
     * supporting zero-lookahead fast path, dynamic v_rel_max, multi-slice centered
     * windowing, and curved SGP4 / .ca.eph Hermite refinement.
     */
    screen(
        satellites: TLE[],
        positions: Float32Array | Float64Array,
        velocities: Float32Array | Float64Array | null,
        options: ScreeningOptions = {}
    ): ScreeningResult {
        const thresholdKm = options.thresholdKm ?? 50;
        const lookaheadSec = options.lookaheadSec ?? 20;
        if (!Number.isFinite(thresholdKm) || thresholdKm <= 0) {
            throw new RangeError(`thresholdKm must be a finite positive number, got ${String(thresholdKm)}`);
        }
        if (!Number.isFinite(lookaheadSec) || lookaheadSec < 0) {
            throw new RangeError(`lookaheadSec must be a finite non-negative number, got ${String(lookaheadSec)}`);
        }

        const callerBroadPhase =
            typeof options.broadPhaseKm === 'number' &&
            Number.isFinite(options.broadPhaseKm) &&
            options.broadPhaseKm > 0
                ? options.broadPhaseKm
                : 0;
        const maxAlerts = options.maxAlerts ?? 25;
        const refineWithSgp4 = options.refineWithSgp4 ?? false;
        const simTimeMs = options.simTimeMs;
        const hasFiniteSimTime = typeof simTimeMs === 'number' && Number.isFinite(simTimeMs);
        const includeSiblingDebris = options.includeSiblingDebris ?? false;
        const isVisible = options.isVisible;
        const getPrecisionState = options.getPrecisionState;

        if (refineWithSgp4 && !hasFiniteSimTime && !getPrecisionState) {
            throw new Error('refineWithSgp4 requires a finite simTimeMs epoch');
        }

        const maxAvailable = Math.min(satellites.length, Math.floor(positions.length / 3));
        if (maxAvailable < 2) {
            return {
                events: [],
                candidatePairs: 0,
                indexedObjects: maxAvailable,
                indexBuildMs: 0,
                screenMs: 0,
                outOfDomainCount: 0,
                broadPhaseCapped: false,
                effectiveBroadPhaseKm: Math.max(callerBroadPhase, thresholdKm),
                cellCount: 0,
                pairCheckCount: 0
            };
        }

        const vRelMax =
            lookaheadSec === 0
                ? 0
                : this.computeDynamicVRelMax(satellites, maxAvailable, velocities, isVisible);

        const { slices, effectiveBroadPhaseKm } = buildSlicePlan(
            thresholdKm,
            lookaheadSec,
            callerBroadPhase,
            vRelMax,
            false
        );

        const needsSlicePropagation = slices.length > 1 || slices[0].centerOffsetSec !== 0;
        if (needsSlicePropagation && !hasFiniteSimTime) {
            throw new Error('Multi-slice conjunction screening requires a finite simTimeMs epoch');
        }

        const isInputPrecision =
            positions instanceof Float64Array || Boolean(getPrecisionState);

        let totalBuildMs = 0;
        let totalScreenMs = 0;
        let candidatePairs = 0;
        let maxOutOfDomain = 0;
        let anyBroadPhaseCapped = false;
        let totalCells = 0;
        let totalPairChecks = 0;

        const bestByPair = new Map<string, ConjunctionEvent>();
        let pruneThresholdKm = thresholdKm;

        for (let s = 0; s < slices.length; s++) {
            const slice = slices[s];
            let slicePos: Float32Array | Float64Array = positions;
            let sliceVel: Float32Array | Float64Array | null = velocities;

            if (slice.centerOffsetSec !== 0) {
                const { pos: bufPos, vel: bufVel } = this.ensureScratchBuffers(maxAvailable);
                const centerEpochMs = simTimeMs! + slice.centerOffsetSec * 1000;
                for (let i = 0; i < maxAvailable; i++) {
                    const i3 = i * 3;
                    const sat = satellites[i];
                    if (!sat || (isVisible && !isVisible(sat, i))) {
                        bufPos[i3] = NaN;
                        bufPos[i3 + 1] = NaN;
                        bufPos[i3 + 2] = NaN;
                        bufVel[i3] = NaN;
                        bufVel[i3 + 1] = NaN;
                        bufVel[i3 + 2] = NaN;
                        continue;
                    }
                    const st = this.evaluateObjectState(sat, i, centerEpochMs, getPrecisionState);
                    if (!st) {
                        bufPos[i3] = NaN;
                        bufPos[i3 + 1] = NaN;
                        bufPos[i3 + 2] = NaN;
                        bufVel[i3] = NaN;
                        bufVel[i3 + 1] = NaN;
                        bufVel[i3 + 2] = NaN;
                    } else {
                        bufPos[i3] = st.position.x;
                        bufPos[i3 + 1] = st.position.y;
                        bufPos[i3 + 2] = st.position.z;
                        if (st.velocity) {
                            bufVel[i3] = st.velocity.x;
                            bufVel[i3 + 1] = st.velocity.y;
                            bufVel[i3 + 2] = st.velocity.z;
                        } else {
                            bufVel[i3] = NaN;
                            bufVel[i3 + 1] = NaN;
                            bufVel[i3 + 2] = NaN;
                        }
                    }
                }
                slicePos = bufPos;
                sliceVel = bufVel;
            }

            const tBuildStart = performance.now();
            this.indexer.rebuild(slicePos, maxAvailable, EARTH_FILTER_MIN_SQ_KM);
            totalBuildMs += performance.now() - tBuildStart;

            if (this.indexer.outOfDomainCount > maxOutOfDomain) {
                maxOutOfDomain = this.indexer.outOfDomainCount;
            }

            const pairCtx: CandidatePairContext = {
                satellites,
                slicePos,
                sliceVel,
                anchorPos: positions,
                slice,
                thresholdKm,
                maxAlerts,
                pruneThresholdKm,
                lookaheadSec,
                vRelMax,
                refineWithSgp4,
                includeSiblingDebris,
                anchorSimTimeMs: hasFiniteSimTime ? simTimeMs : undefined,
                getPrecisionState,
                isInputPrecision,
                evaluateObjectState: this.evaluateObjectState,
                bestByPair
            };

            const tScreenStart = performance.now();
            const filterBound = Math.min(thresholdKm, pruneThresholdKm);
            const survivors: { a: number; b: number; lb: number }[] = [];
            this.indexer.forEachNeighborPair(
                slicePos,
                effectiveBroadPhaseKm,
                (idxA, idxB) => {
                    if (idxA === idxB) return;
                    const satA = satellites[idxA];
                    const satB = satellites[idxB];
                    if (!satA || !satB) return;
                    if (isVisible && (!isVisible(satA, idxA) || !isVisible(satB, idxB))) {
                        return;
                    }
                    candidatePairs++;
                    const lb = computeCandidateLowerBoundKm(
                        idxA, idxB,
                        slicePos, sliceVel,
                        slice, lookaheadSec, vRelMax, refineWithSgp4
                    );
                    if (lb <= filterBound) {
                        survivors.push({ a: idxA, b: idxB, lb });
                    }
                },
                EARTH_FILTER_MIN_SQ_KM
            );

            survivors.sort((x, y) => x.lb - y.lb);

            for (let k = 0; k < survivors.length; k++) {
                const item = survivors[k];
                const currentPrune = pairCtx.pruneThresholdKm ?? thresholdKm;
                if (item.lb > currentPrune) {
                    break;
                }
                evaluateCandidatePair(item.a, item.b, pairCtx);
            }
            totalScreenMs += performance.now() - tScreenStart;
            pruneThresholdKm = pairCtx.pruneThresholdKm ?? pruneThresholdKm;

            if (this.indexer.broadPhaseCapped) anyBroadPhaseCapped = true;
            totalCells += this.indexer.lastCellCount;
            totalPairChecks += this.indexer.lastPairCheckCount;
        }

        const ranked = Array.from(bestByPair.values());
        ranked.sort((x, y) => {
            if (x.missDistanceKm !== y.missDistanceKm) {
                return x.missDistanceKm - y.missDistanceKm;
            }
            return x.currentDistanceKm - y.currentDistanceKm;
        });

        return {
            events: ranked.slice(0, maxAlerts),
            candidatePairs,
            indexedObjects: maxAvailable,
            indexBuildMs: totalBuildMs,
            screenMs: totalScreenMs,
            outOfDomainCount: maxOutOfDomain,
            broadPhaseCapped: anyBroadPhaseCapped,
            effectiveBroadPhaseKm,
            cellCount: totalCells,
            pairCheckCount: totalPairChecks
        };
    }

    /**
     * Chunked 4-stage cooperative async screening yielding every <= frameBudgetMs
     * (default 8 ms, clamped <= 10 ms) with abort fencing and float64 precision states.
     */
    async screenAsync(
        satellites: TLE[],
        options: AsyncScreeningOptions = {}
    ): Promise<ScreeningResult> {
        return runScreenAsync(satellites, options, {
            getSatrec: (tle) => this.getSatrec(tle),
            evaluateObjectState: this.evaluateObjectState
        });
    }
}

export const conjunctionService = new ConjunctionService();
