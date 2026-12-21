import type { ExtendedSatRec, TLE } from '../types/aerospace';
import {
    EARTH_FILTER_MIN_SQ_KM,
    MU_WGS72,
    V_REL_MAX_FLOOR_KM_S,
    buildSlicePlan,
    type AsyncScreeningOptions,
    type ConjunctionEvent,
    type ObjectStateEvaluator,
    type ScreeningResult
} from './conjunctionMath';
import {
    computeCandidateLowerBoundKm,
    evaluateCandidatePair,
    type CandidatePairContext
} from './conjunctionNarrowPhase';
import { SpatialIndexer } from './SpatialIndexer';

export interface AsyncRunnerDeps {
    getSatrec: (tle: TLE) => ExtendedSatRec | null;
    evaluateObjectState: ObjectStateEvaluator;
    /** @deprecated Ignored: runScreenAsync allocates an isolated SpatialIndexer per invocation. */
    indexer?: SpatialIndexer;
    /** @deprecated Ignored: runScreenAsync allocates isolated Float64Array buffers per invocation. */
    ensureScratchBuffers?: (satCount: number) => { pos: Float64Array; vel: Float64Array };
}

/**
 * Yield to the browser animation-frame paint pipeline (with a 50 ms fallback
 * timer if the tab transitions hidden mid-yield) so cooperative screening
 * never starves requestAnimationFrame under SwiftShader/headless Chromium.
 */
export function yieldToMainThread(): Promise<void> {
    if (
        typeof requestAnimationFrame === 'function' &&
        (typeof document === 'undefined' || document.visibilityState !== 'hidden')
    ) {
        return new Promise((resolve) => {
            let settled = false;
            let rafId = 0;
            const timeoutId = setTimeout(() => {
                if (settled) return;
                settled = true;
                if (typeof cancelAnimationFrame === 'function') {
                    cancelAnimationFrame(rafId);
                }
                resolve();
            }, 50);
            rafId = requestAnimationFrame(() => {
                if (settled) return;
                settled = true;
                clearTimeout(timeoutId);
                resolve();
            });
        });
    }
    return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Chunked 4-stage cooperative async screening yielding every <= frameBudgetMs
 * (default 8 ms, clamped <= 10 ms) with abort fencing and float64 precision states.
 */
export async function runScreenAsync(
    satellites: TLE[],
    options: AsyncScreeningOptions,
    deps: AsyncRunnerDeps
): Promise<ScreeningResult> {
    const wallStartMs = performance.now();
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
    const refineWithSgp4 = options.refineWithSgp4 ?? true;
    const simTimeMs = options.simTimeMs;
    if (typeof simTimeMs !== 'number' || !Number.isFinite(simTimeMs)) {
        throw new Error('screenAsync requires a finite simTimeMs epoch');
    }

    const includeSiblingDebris = options.includeSiblingDebris ?? false;
    const isVisible = options.isVisible;
    const getPrecisionState = options.getPrecisionState;
    const frameBudgetMs = Math.min(10, Math.max(1, options.frameBudgetMs ?? 8));
    const shouldAbort = options.shouldAbort;
    const { getSatrec, evaluateObjectState } = deps;
    const n = satellites.length;

    const makeAborted = (
        effBroadPhase: number,
        candPairs: number,
        buildMs: number,
        scrMs: number,
        oodCount: number,
        capped: boolean,
        cells: number,
        checks: number
    ): ScreeningResult => ({
        events: [],
        candidatePairs: candPairs,
        indexedObjects: n,
        indexBuildMs: buildMs,
        screenMs: scrMs,
        outOfDomainCount: oodCount,
        broadPhaseCapped: capped,
        effectiveBroadPhaseKm: effBroadPhase,
        cellCount: cells,
        pairCheckCount: checks,
        aborted: true,
        completedInMs: performance.now() - wallStartMs
    });

    if (n < 2) {
        return {
            events: [],
            candidatePairs: 0,
            indexedObjects: n,
            indexBuildMs: 0,
            screenMs: 0,
            outOfDomainCount: 0,
            broadPhaseCapped: false,
            effectiveBroadPhaseKm: Math.max(callerBroadPhase, thresholdKm),
            cellCount: 0,
            pairCheckCount: 0,
            aborted: false,
            completedInMs: performance.now() - wallStartMs
        };
    }

    // Stage 1a: chunked visibility + dynamic v_rel_max computation
    let vRelMax = 0;
    let sliceStart = performance.now();
    if (lookaheadSec > 0) {
        let maxTheoreticalSpeed = 0;
        for (let i = 0; i < n; i++) {
            const sat = satellites[i];
            if (sat && (!isVisible || isVisible(sat, i))) {
                const rec = getSatrec(sat);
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
            if ((i & 255) === 255 && performance.now() - sliceStart >= frameBudgetMs) {
                await yieldToMainThread();
                if (shouldAbort?.()) {
                    return makeAborted(Math.max(callerBroadPhase, thresholdKm), 0, 0, 0, 0, false, 0, 0);
                }
                sliceStart = performance.now();
            }
        }
        vRelMax = Math.max(V_REL_MAX_FLOOR_KM_S, 1.01 * 2 * maxTheoreticalSpeed);
    }

    const { slices, effectiveBroadPhaseKm } = buildSlicePlan(
        thresholdKm,
        lookaheadSec,
        callerBroadPhase,
        vRelMax,
        true
    );

    // Allocate isolated per-invocation spatial index and float64 state buffers so
    // reentrant screen() or concurrent screenAsync() calls never clobber shared state.
    const indexer = new SpatialIndexer(n);
    const bufPos = new Float64Array(n * 3);
    const bufVel = new Float64Array(n * 3);
    const bestByPair = new Map<string, ConjunctionEvent>();
    let pruneThresholdKm = thresholdKm;

    let totalBuildMs = 0;
    let totalScreenMs = 0;
    let candidatePairs = 0;
    let maxOutOfDomain = 0;
    let anyBroadPhaseCapped = false;
    let totalCells = 0;
    let totalPairChecks = 0;
    let maxEffectiveBroadPhaseKm = effectiveBroadPhaseKm;

    for (let s = 0; s < slices.length; s++) {
        if (shouldAbort?.()) {
            return makeAborted(
                maxEffectiveBroadPhaseKm, candidatePairs, totalBuildMs, totalScreenMs,
                maxOutOfDomain, anyBroadPhaseCapped, totalCells, totalPairChecks
            );
        }

        const slice = slices[s];
        const centerEpochMs = simTimeMs + slice.centerOffsetSec * 1000;
        let maxObservedSpeedSq = 0;

        // Stage 1b: chunked precision state evaluation (explicitly NaN-clearing invisible/null slots)
        sliceStart = performance.now();
        for (let i = 0; i < n; i++) {
            const i3 = i * 3;
            const sat = satellites[i];
            if (!sat || (isVisible && !isVisible(sat, i))) {
                bufPos[i3] = NaN;
                bufPos[i3 + 1] = NaN;
                bufPos[i3 + 2] = NaN;
                bufVel[i3] = NaN;
                bufVel[i3 + 1] = NaN;
                bufVel[i3 + 2] = NaN;
            } else {
                const st = evaluateObjectState(sat, i, centerEpochMs, getPrecisionState);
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
                        const sSq =
                            st.velocity.x * st.velocity.x +
                            st.velocity.y * st.velocity.y +
                            st.velocity.z * st.velocity.z;
                        if (sSq > maxObservedSpeedSq) maxObservedSpeedSq = sSq;
                    } else {
                        bufVel[i3] = NaN;
                        bufVel[i3 + 1] = NaN;
                        bufVel[i3 + 2] = NaN;
                    }
                }
            }

            if ((i & 255) === 255 && performance.now() - sliceStart >= frameBudgetMs) {
                await yieldToMainThread();
                if (shouldAbort?.()) {
                    return makeAborted(
                        maxEffectiveBroadPhaseKm, candidatePairs, totalBuildMs, totalScreenMs,
                        maxOutOfDomain, anyBroadPhaseCapped, totalCells, totalPairChecks
                    );
                }
                sliceStart = performance.now();
            }
        }

        const sliceVRelMax = lookaheadSec === 0
            ? 0
            : Math.max(vRelMax, 2 * Math.sqrt(maxObservedSpeedSq));
        const sliceTauMax = Math.max(Math.abs(slice.localStartSec), Math.abs(slice.localEndSec));
        const sliceBroadPhaseKm = lookaheadSec === 0
            ? effectiveBroadPhaseKm
            : Math.max(effectiveBroadPhaseKm, Math.ceil(sliceVRelMax * sliceTauMax + thresholdKm));
        if (sliceBroadPhaseKm > maxEffectiveBroadPhaseKm) {
            maxEffectiveBroadPhaseKm = sliceBroadPhaseKm;
        }

        // Stage 2: SpatialIndexer rebuild
        const tBuildStart = performance.now();
        indexer.rebuild(bufPos, n, EARTH_FILTER_MIN_SQ_KM);
        const buildElapsed = performance.now() - tBuildStart;
        totalBuildMs += buildElapsed;
        if (indexer.outOfDomainCount > maxOutOfDomain) {
            maxOutOfDomain = indexer.outOfDomainCount;
        }

        if (buildElapsed >= frameBudgetMs) {
            await yieldToMainThread();
            if (shouldAbort?.()) {
                return makeAborted(
                    maxEffectiveBroadPhaseKm, candidatePairs, totalBuildMs, totalScreenMs,
                    maxOutOfDomain, anyBroadPhaseCapped, totalCells, totalPairChecks
                );
            }
        }

        // Stage 3: Resumable SpatialIndexer neighbor enumeration yielding <= frameBudgetMs
        const candA: number[] = [];
        const candB: number[] = [];
        const cursor = indexer.createNeighborPairCursor(
            bufPos,
            sliceBroadPhaseKm,
            EARTH_FILTER_MIN_SQ_KM
        );

        let enumDone = false;
        while (!enumDone) {
            const tStepStart = performance.now();
            enumDone = indexer.stepNeighborPairs(cursor, frameBudgetMs, (idxA, idxB) => {
                if (idxA === idxB) return;
                candA.push(idxA);
                candB.push(idxB);
            });
            totalScreenMs += performance.now() - tStepStart;

            if (!enumDone) {
                await yieldToMainThread();
                if (shouldAbort?.()) {
                    return makeAborted(
                        maxEffectiveBroadPhaseKm, candidatePairs, totalBuildMs, totalScreenMs,
                        maxOutOfDomain, anyBroadPhaseCapped, totalCells, totalPairChecks
                    );
                }
            }
        }

        if (indexer.broadPhaseCapped) anyBroadPhaseCapped = true;
        totalCells += indexer.lastCellCount;
        totalPairChecks += indexer.lastPairCheckCount;

        // Stage 4: Best-first Taylor lower-bound filter + sort + chunked SGP4 refinement yielding <= frameBudgetMs
        const pairCtx: CandidatePairContext = {
            satellites,
            slicePos: bufPos,
            sliceVel: bufVel,
            anchorPos: null,
            slice,
            thresholdKm,
            maxAlerts,
            pruneThresholdKm,
            lookaheadSec,
            vRelMax: sliceVRelMax,
            refineWithSgp4,
            includeSiblingDebris,
            anchorSimTimeMs: simTimeMs,
            getPrecisionState,
            isInputPrecision: true,
            evaluateObjectState,
            bestByPair
        };

        const filterBound = Math.min(thresholdKm, pruneThresholdKm);
        const survivors: { a: number; b: number; lb: number }[] = [];

        sliceStart = performance.now();
        for (let k = 0; k < candA.length; k++) {
            candidatePairs++;
            const a = candA[k];
            const b = candB[k];
            const lb = computeCandidateLowerBoundKm(
                a, b,
                bufPos, bufVel,
                slice, lookaheadSec, sliceVRelMax, refineWithSgp4
            );
            if (lb <= filterBound) {
                survivors.push({ a, b, lb });
            }

            if ((k & 1023) === 1023 && performance.now() - sliceStart >= frameBudgetMs) {
                totalScreenMs += performance.now() - sliceStart;
                await yieldToMainThread();
                if (shouldAbort?.()) {
                    return makeAborted(
                        maxEffectiveBroadPhaseKm, candidatePairs, totalBuildMs, totalScreenMs,
                        maxOutOfDomain, anyBroadPhaseCapped, totalCells, totalPairChecks
                    );
                }
                sliceStart = performance.now();
            }
        }

        survivors.sort((x, y) => x.lb - y.lb);

        if (performance.now() - sliceStart >= frameBudgetMs) {
            totalScreenMs += performance.now() - sliceStart;
            await yieldToMainThread();
            if (shouldAbort?.()) {
                return makeAborted(
                    maxEffectiveBroadPhaseKm, candidatePairs, totalBuildMs, totalScreenMs,
                    maxOutOfDomain, anyBroadPhaseCapped, totalCells, totalPairChecks
                );
            }
            sliceStart = performance.now();
        }

        for (let k = 0; k < survivors.length; k++) {
            const item = survivors[k];
            const currentPrune = pairCtx.pruneThresholdKm ?? thresholdKm;
            if (item.lb > currentPrune) {
                break;
            }
            evaluateCandidatePair(item.a, item.b, pairCtx);

            if ((k & 63) === 63 && performance.now() - sliceStart >= frameBudgetMs) {
                totalScreenMs += performance.now() - sliceStart;
                await yieldToMainThread();
                if (shouldAbort?.()) {
                    return makeAborted(
                        maxEffectiveBroadPhaseKm, candidatePairs, totalBuildMs, totalScreenMs,
                        maxOutOfDomain, anyBroadPhaseCapped, totalCells, totalPairChecks
                    );
                }
                sliceStart = performance.now();
            }
        }
        totalScreenMs += performance.now() - sliceStart;
        pruneThresholdKm = pairCtx.pruneThresholdKm ?? pruneThresholdKm;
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
        indexedObjects: n,
        indexBuildMs: totalBuildMs,
        screenMs: totalScreenMs,
        outOfDomainCount: maxOutOfDomain,
        broadPhaseCapped: anyBroadPhaseCapped,
        effectiveBroadPhaseKm: maxEffectiveBroadPhaseKm,
        cellCount: totalCells,
        pairCheckCount: totalPairChecks,
        aborted: false,
        completedInMs: performance.now() - wallStartMs
    };
}
