/**
 * Off-main-thread transferable conjunction screening worker kernel.
 *
 * Implements:
 * - Exact 24 x float64 = 192 B/alert resultSlab wire contract (DSDS-4-01 §5.1)
 * - Pre-parsed satellite.sgp4(satrec, tsinceMin) knot propagation (zero Date allocs)
 * - Contiguous 180 s macro-window chunking for lookaheadSec > 200 s reusing fixed knotSlab
 * - Explicit NaN emission on SGP4 failure ({ position: false } / non-finite)
 * - 1.01x osculating + 2*v_obs_max dynamic v_rel_max bound (DEF-056 MED-01)
 * - Interval-midpoint Morton SpatialIndexer (cellStep = 3 @ 50 km, 4 @ 150 km)
 * - 6-DOF cubic Hermite [0, 1] minimum (endpoints + interior stationary roots) -> float64 Brent
 * - Global t = simTimeMs posNowSlab latch & severityRank sorting parity with ConjunctionService
 */

import type { Vector3D } from '../types/aerospace';
import { SpatialIndexer } from './SpatialIndexer';
import {
    EARTH_FILTER_MIN_SQ_KM,
    V_REL_MAX_FLOOR_KM_S,
    isBirthWindowGuarded,
    isSiblingDebrisPair
} from './conjunctionMath';
import {
    DEFAULT_K_MAX,
    DEFAULT_OBJECT_CAPACITY,
    HERMITE_GATE_MARGIN_KM,
    MAX_INTERVAL_SEC,
    RESULT_SLAB_BYTES_PER_ALERT,
    RESULT_SLAB_STRIDE_F64,
    type AlertRecord,
    type BrentPairSample,
    type CaPackLookup,
    type ConjunctionWorkerRequest,
    type ConjunctionWorkerResponse,
    type ParsedCaPack,
    type ParsedSatRecord,
    type RawState6,
    type WorkerCatalogEntry
} from './conjunctionWorkerTypes';
import {
    computeHermiteMidpoints,
    evalCaPackState,
    evalSgp4State,
    hermiteMinDistanceAndT,
    packAlertsToSlab,
    parseCaPackBuffer,
    resolveMacroWindows,
    runBrentPairRefinement
} from './conjunctionWorkerHelpers';
import {
    buildAlertRecordFromTca,
    parseCatalogRecords,
    tightenPruneThreshold
} from './conjunctionWorkerRecords';

export {
    RESULT_SLAB_STRIDE_F64,
    RESULT_SLAB_BYTES_PER_ALERT,
    type WorkerCatalogEntry,
    type ConjunctionWorkerRequest,
    type ConjunctionWorkerResponse,
    type Vector3D
};

export class ConjunctionWorkerCore {
    private catalogRevision = -1;
    private records: ParsedSatRecord[] = [];
    private caPacks = new Map<string, ParsedCaPack>();
    private caPackIndex = new Map<string, CaPackLookup>();
    private caPackBytesTotal = 0;
    private abortUpToRequestId = -1;
    private abortCatalogRevision = -1;

    private objectCapacity = 0;
    private knotCapacity = 0;
    private knotSlab = new Float64Array(0);
    private posNowSlab = new Float64Array(0);
    private midPosBuf = new Float64Array(0);
    private indexer = new SpatialIndexer(1024);

    private tmpA: RawState6 = { x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0 };
    private tmpB: RawState6 = { x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0 };
    private tmpU = new Float64Array(1);

    private ensureSlabs(objectCount: number, knotCount: number): void {
        const targetObj = Math.max(this.objectCapacity, objectCount, DEFAULT_OBJECT_CAPACITY);
        const targetKnot = Math.max(this.knotCapacity, knotCount);

        if (targetObj !== this.objectCapacity || targetKnot !== this.knotCapacity) {
            this.objectCapacity = targetObj;
            this.knotCapacity = targetKnot;
            this.knotSlab = new Float64Array(targetObj * targetKnot * 6);
            this.posNowSlab = new Float64Array(targetObj * 3);
            this.midPosBuf = new Float64Array(targetObj * 3);
            this.indexer.ensureCapacity(targetObj);
        }
    }

    private rebuildCaPackIndex(): void {
        this.caPackIndex.clear();
        let totalBytes = 0;
        for (const pack of this.caPacks.values()) {
            totalBytes += pack.byteLength;
            for (const [key, range] of pack.entries) {
                this.caPackIndex.set(key, { pack, offset: range.offset, count: range.count });
            }
        }
        this.caPackBytesTotal = totalBytes;
    }

    private evaluateAtEpoch(record: ParsedSatRecord, epochMs: number, out: RawState6): boolean {
        const caLookup = this.caPackIndex.get(record.canonicalKey);
        if (caLookup && evalCaPackState(caLookup, epochMs, out)) {
            return true;
        }
        return evalSgp4State(record.satrec, epochMs, out);
    }

    private estimateHeapBytes(): number {
        return (
            this.knotSlab.byteLength +
            this.posNowSlab.byteLength +
            this.midPosBuf.byteLength +
            this.indexer.codes.byteLength * 4 +
            this.caPackBytesTotal
        );
    }

    handleSyncCatalog(catalogRevision: number, entries: WorkerCatalogEntry[]): void {
        this.catalogRevision = catalogRevision;
        this.records = parseCatalogRecords(entries);
    }

    handleSetCaPack(packId: string, packVersion: number, buffer: ArrayBuffer): void {
        const pack = parseCaPackBuffer(packId, packVersion, buffer);
        this.caPacks.set(packId, pack);
        this.rebuildCaPackIndex();
    }

    handleEvictCaPack(packId: string, _packVersion: number): void {
        if (this.caPacks.delete(packId)) {
            this.rebuildCaPackIndex();
        }
    }

    handleClearCaPacks(_packVersion: number): void {
        if (this.caPacks.size > 0) {
            this.caPacks.clear();
            this.caPackIndex.clear();
            this.caPackBytesTotal = 0;
        }
    }

    handleAbort(upToRequestId: number, catalogRevision: number): void {
        if (catalogRevision >= this.abortCatalogRevision) {
            if (catalogRevision > this.abortCatalogRevision) {
                this.abortCatalogRevision = catalogRevision;
                this.abortUpToRequestId = upToRequestId;
            } else if (upToRequestId > this.abortUpToRequestId) {
                this.abortUpToRequestId = upToRequestId;
            }
        }
    }

    private isAborted(requestId: number, catalogRevision: number): boolean {
        return (
            catalogRevision < this.catalogRevision ||
            (catalogRevision === this.abortCatalogRevision && requestId <= this.abortUpToRequestId)
        );
    }

    handleScreenPass(
        msg: Extract<ConjunctionWorkerRequest, { type: 'SCREEN_PASS' }>
    ): ConjunctionWorkerResponse {
        const wallStart = performance.now();
        const {
            requestId,
            catalogRevision,
            simTimeMs,
            thresholdKm,
            lookaheadSec,
            maxAlerts,
            includeSiblingDebris,
            visibilityBitset,
            returnSlab,
            sliceRange
        } = msg;

        const returnedVisibilityBitset = visibilityBitset.buffer as ArrayBuffer;

        if (!Number.isFinite(simTimeMs)) {
            throw new Error(`Invalid simTimeMs: ${String(simTimeMs)}`);
        }
        if (!Number.isFinite(thresholdKm) || thresholdKm <= 0) {
            throw new RangeError(`Invalid thresholdKm: ${String(thresholdKm)}`);
        }
        if (!Number.isFinite(lookaheadSec) || lookaheadSec < 0) {
            throw new RangeError(`Invalid lookaheadSec: ${String(lookaheadSec)}`);
        }

        const n = this.records.length;
        const makeEmpty = (aborted: boolean): ConjunctionWorkerResponse => ({
            type: 'SCREEN_RESULT',
            requestId,
            catalogRevision,
            aborted,
            candidatePairs: 0,
            indexedObjects: n,
            knotPrepropMs: 0,
            indexBuildMs: 0,
            narrowPhaseMs: 0,
            totalWallMs: performance.now() - wallStart,
            outOfDomainCount: 0,
            broadPhaseCapped: false,
            effectiveBroadPhaseKm: thresholdKm,
            workerHeapEstimateBytes: this.estimateHeapBytes(),
            alertCount: 0,
            resultSlab: returnSlab,
            returnedVisibilityBitset
        });

        if (this.isAborted(requestId, catalogRevision)) {
            return makeEmpty(true);
        }
        if (n < 2) {
            return makeEmpty(false);
        }

        const hasBitset = visibilityBitset.length > 0;
        const isVisibleIdx = (i: number): boolean => !hasBitset || (i < visibilityBitset.length && visibilityBitset[i] !== 0);

        const macroWindows = resolveMacroWindows(lookaheadSec);
        const maxWinSpan = macroWindows.reduce((acc, [a, b]) => Math.max(acc, b - a), 0);
        const maxIntervalsInWin = maxWinSpan <= 0 ? 0 : Math.ceil(maxWinSpan / MAX_INTERVAL_SEC);
        const neededKnots = sliceRange
            ? Math.max(1, sliceRange[1] - sliceRange[0] + 1)
            : Math.min(DEFAULT_K_MAX, Math.max(1, maxIntervalsInWin + 1));

        this.ensureSlabs(n, neededKnots);

        const knotSlab = this.knotSlab;
        const posNowSlab = this.posNowSlab;
        const midPosBuf = this.midPosBuf;
        const objCap = this.objectCapacity;
        const records = this.records;
        const tmpA = this.tmpA;
        const tmpB = this.tmpB;

        let maxTheoreticalSpeed = 0;
        for (let i = 0; i < n; i++) {
            if (!isVisibleIdx(i)) continue;
            const vp = records[i].vPerigeeKmS;
            if (vp > maxTheoreticalSpeed) maxTheoreticalSpeed = vp;
        }

        let knotPrepropMs = 0;
        let indexBuildMs = 0;
        let narrowPhaseMs = 0;
        let candidatePairs = 0;
        let maxOutOfDomain = 0;
        let anyBroadPhaseCapped = false;
        let maxEffectiveBroadPhaseKm = thresholdKm;

        const bestByPair = new Map<string, AlertRecord>();
        let pruneThresholdKm = thresholdKm;
        const kLimit = maxAlerts > 0 && Number.isFinite(maxAlerts) ? Math.floor(maxAlerts) : 0;

        let posNowLatched = false;
        const latchGlobalPosNow = (): void => {
            if (posNowLatched) return;
            for (let i = 0; i < n; i++) {
                const p3 = i * 3;
                if (!isVisibleIdx(i) || !this.evaluateAtEpoch(records[i], simTimeMs, tmpA)) {
                    posNowSlab[p3] = NaN;
                    posNowSlab[p3 + 1] = NaN;
                    posNowSlab[p3 + 2] = NaN;
                } else {
                    posNowSlab[p3] = tmpA.x;
                    posNowSlab[p3 + 1] = tmpA.y;
                    posNowSlab[p3 + 2] = tmpA.z;
                }
            }
            posNowLatched = true;
        };

        for (let wIdx = 0; wIdx < macroWindows.length; wIdx++) {
            if (this.isAborted(requestId, catalogRevision)) {
                return makeEmpty(true);
            }

            const [wStartSec, wEndSec] = macroWindows[wIdx];
            const wSpan = wEndSec - wStartSec;
            const numIntervals = wSpan <= 0 ? 0 : Math.ceil(wSpan / MAX_INTERVAL_SEC);
            const h = numIntervals > 0 ? wSpan / numIntervals : 0;

            const s0 = sliceRange && wSpan > 0 ? Math.max(0, Math.min(numIntervals, sliceRange[0])) : 0;
            const s1 =
                sliceRange && wSpan > 0
                    ? Math.max(s0, Math.min(numIntervals, sliceRange[1]))
                    : numIntervals;
            if (sliceRange && wSpan > 0 && s0 >= s1) {
                continue;
            }

            const localKnotCount = numIntervals === 0 ? 1 : s1 - s0 + 1;
            const tPre0 = performance.now();
            let maxObservedSpeedSq = 0;

            for (let lk = 0; lk < localKnotCount; lk++) {
                const absK = s0 + lk;
                const tOffsetSec = wStartSec + absK * h;
                const epochMs = simTimeMs + tOffsetSec * 1000;
                const knotBase = lk * objCap * 6;
                const isGlobalT0 = wIdx === 0 && absK === 0;

                for (let i = 0; i < n; i++) {
                    const dst = knotBase + i * 6;
                    if (!isVisibleIdx(i) || !this.evaluateAtEpoch(records[i], epochMs, tmpA)) {
                        knotSlab[dst] = NaN;
                        knotSlab[dst + 1] = NaN;
                        knotSlab[dst + 2] = NaN;
                        knotSlab[dst + 3] = NaN;
                        knotSlab[dst + 4] = NaN;
                        knotSlab[dst + 5] = NaN;
                        if (isGlobalT0) {
                            const p3 = i * 3;
                            posNowSlab[p3] = NaN;
                            posNowSlab[p3 + 1] = NaN;
                            posNowSlab[p3 + 2] = NaN;
                        }
                    } else {
                        knotSlab[dst] = tmpA.x;
                        knotSlab[dst + 1] = tmpA.y;
                        knotSlab[dst + 2] = tmpA.z;
                        knotSlab[dst + 3] = tmpA.vx;
                        knotSlab[dst + 4] = tmpA.vy;
                        knotSlab[dst + 5] = tmpA.vz;
                        const sSq = tmpA.vx * tmpA.vx + tmpA.vy * tmpA.vy + tmpA.vz * tmpA.vz;
                        if (sSq > maxObservedSpeedSq) maxObservedSpeedSq = sSq;
                        if (isGlobalT0) {
                            const p3 = i * 3;
                            posNowSlab[p3] = tmpA.x;
                            posNowSlab[p3 + 1] = tmpA.y;
                            posNowSlab[p3 + 2] = tmpA.z;
                        }
                    }
                }
                if (isGlobalT0) {
                    posNowLatched = true;
                }
            }

            if (!posNowLatched) {
                latchGlobalPosNow();
            }
            knotPrepropMs += performance.now() - tPre0;

            const vRelMax = Math.max(
                V_REL_MAX_FLOOR_KM_S,
                2.0 * Math.sqrt(maxObservedSpeedSq),
                1.01 * 2.0 * maxTheoreticalSpeed
            );

            if (numIntervals === 0) {
                const effBroadPhase = thresholdKm;
                if (effBroadPhase > maxEffectiveBroadPhaseKm) {
                    maxEffectiveBroadPhaseKm = effBroadPhase;
                }
                const tB0 = performance.now();
                this.indexer.rebuild(posNowSlab, n, EARTH_FILTER_MIN_SQ_KM);
                indexBuildMs += performance.now() - tB0;
                if (this.indexer.outOfDomainCount > maxOutOfDomain) {
                    maxOutOfDomain = this.indexer.outOfDomainCount;
                }

                const tN0 = performance.now();
                this.indexer.forEachNeighborPair(
                    posNowSlab,
                    effBroadPhase,
                    (idxA, idxB, distSq) => {
                        if (idxA === idxB) return;
                        candidatePairs++;
                        const missDist = Math.sqrt(distSq);
                        if (missDist > thresholdKm) return;
                        const recA = records[idxA];
                        const recB = records[idxB];
                        const a6 = idxA * 6;
                        const b6 = idxB * 6;
                        const vx = knotSlab[b6 + 3] - knotSlab[a6 + 3];
                        const vy = knotSlab[b6 + 4] - knotSlab[a6 + 4];
                        const vz = knotSlab[b6 + 5] - knotSlab[a6 + 5];
                        const rx = knotSlab[b6] - knotSlab[a6];
                        const ry = knotSlab[b6 + 1] - knotSlab[a6 + 1];
                        const rz = knotSlab[b6 + 2] - knotSlab[a6 + 2];
                        const relSpeed = Math.sqrt(vx * vx + vy * vy + vz * vz);
                        const dot = rx * vx + ry * vy + rz * vz;

                        if (isBirthWindowGuarded(recA.tle, recB.tle, simTimeMs, 0, dot)) return;
                        if (!includeSiblingDebris && isSiblingDebrisPair(recA.tle, recB.tle) && relSpeed < 1.2) {
                            return;
                        }

                        const low = idxA < idxB ? idxA : idxB;
                        const high = idxA < idxB ? idxB : idxA;
                        const pairId = `${low}:${high}`;
                        const existing = bestByPair.get(pairId);
                        if (existing && existing.missDistanceKm <= missDist) return;

                        bestByPair.set(pairId, buildAlertRecordFromTca({
                            idxA, idxB, recA, recB,
                            currentDistanceKm: missDist,
                            missDistKm: missDist,
                            thresholdKm,
                            timeToClosestSec: 0,
                            relativeSpeedKmS: relSpeed,
                            posNowSlab,
                            pTcaX: knotSlab[a6], pTcaY: knotSlab[a6 + 1], pTcaZ: knotSlab[a6 + 2],
                            pTcaVx: knotSlab[a6 + 3], pTcaVy: knotSlab[a6 + 4], pTcaVz: knotSlab[a6 + 5],
                            sTcaX: knotSlab[b6], sTcaY: knotSlab[b6 + 1], sTcaZ: knotSlab[b6 + 2],
                            sTcaVx: knotSlab[b6 + 3], sTcaVy: knotSlab[b6 + 4], sTcaVz: knotSlab[b6 + 5]
                        }));
                    },
                    EARTH_FILTER_MIN_SQ_KM
                );
                if (this.indexer.broadPhaseCapped) anyBroadPhaseCapped = true;
                narrowPhaseMs += performance.now() - tN0;
                continue;
            }

            const halfH = h * 0.5;
            const effBroadPhase = vRelMax * halfH + thresholdKm + 1.0;
            if (effBroadPhase > maxEffectiveBroadPhaseKm) {
                maxEffectiveBroadPhaseKm = effBroadPhase;
            }

            const numLocalIntervals = s1 - s0;
            for (let li = 0; li < numLocalIntervals; li++) {
                if (this.isAborted(requestId, catalogRevision)) {
                    return makeEmpty(true);
                }

                const absInterval = s0 + li;
                const tStartAbsSec = wStartSec + absInterval * h;
                const tEndAbsSec = tStartAbsSec + h;
                const k0Base = li * objCap * 6;
                const k1Base = (li + 1) * objCap * 6;

                const tB0 = performance.now();
                computeHermiteMidpoints(knotSlab, midPosBuf, n, k0Base, k1Base, h);
                this.indexer.rebuild(midPosBuf, n, EARTH_FILTER_MIN_SQ_KM);
                indexBuildMs += performance.now() - tB0;
                if (this.indexer.outOfDomainCount > maxOutOfDomain) {
                    maxOutOfDomain = this.indexer.outOfDomainCount;
                }

                const tN0 = performance.now();
                this.indexer.forEachNeighborPair(
                    midPosBuf,
                    effBroadPhase,
                    (idxA, idxB) => {
                        if (idxA === idxB) return;
                        candidatePairs++;

                        const a0 = k0Base + idxA * 6;
                        const a1 = k1Base + idxA * 6;
                        const b0 = k0Base + idxB * 6;
                        const b1 = k1Base + idxB * 6;

                        const p0x = knotSlab[b0] - knotSlab[a0];
                        const p0y = knotSlab[b0 + 1] - knotSlab[a0 + 1];
                        const p0z = knotSlab[b0 + 2] - knotSlab[a0 + 2];
                        const v0x = knotSlab[b0 + 3] - knotSlab[a0 + 3];
                        const v0y = knotSlab[b0 + 4] - knotSlab[a0 + 4];
                        const v0z = knotSlab[b0 + 5] - knotSlab[a0 + 5];

                        const p1x = knotSlab[b1] - knotSlab[a1];
                        const p1y = knotSlab[b1 + 1] - knotSlab[a1 + 1];
                        const p1z = knotSlab[b1 + 2] - knotSlab[a1 + 2];
                        const v1x = knotSlab[b1 + 3] - knotSlab[a1 + 3];
                        const v1y = knotSlab[b1 + 4] - knotSlab[a1 + 4];
                        const v1z = knotSlab[b1 + 5] - knotSlab[a1 + 5];

                        if (
                            !Number.isFinite(p0x) || !Number.isFinite(p1x) ||
                            !Number.isFinite(v0x) || !Number.isFinite(v1x)
                        ) {
                            return;
                        }

                        const gate = Math.min(thresholdKm, pruneThresholdKm) + HERMITE_GATE_MARGIN_KM;
                        const minDistKm = hermiteMinDistanceAndT(
                            p0x, p0y, p0z, v0x, v0y, v0z,
                            p1x, p1y, p1z, v1x, v1y, v1z,
                            h, gate * gate, this.tmpU
                        );
                        if (minDistKm > gate) return;

                        const recA = records[idxA];
                        const recB = records[idxB];
                        const evalPair = (tAbsSec: number): BrentPairSample | null => {
                            const epochMs = simTimeMs + tAbsSec * 1000;
                            if (!this.evaluateAtEpoch(recA, epochMs, tmpA)) return null;
                            if (!this.evaluateAtEpoch(recB, epochMs, tmpB)) return null;
                            const rx = tmpB.x - tmpA.x;
                            const ry = tmpB.y - tmpA.y;
                            const rz = tmpB.z - tmpA.z;
                            const distKm = Math.sqrt(rx * rx + ry * ry + rz * rz);
                            if (!Number.isFinite(distKm)) return null;
                            const vx = tmpB.vx - tmpA.vx;
                            const vy = tmpB.vy - tmpA.vy;
                            const vz = tmpB.vz - tmpA.vz;
                            return {
                                distKm,
                                relSpeedKmS: Math.sqrt(vx * vx + vy * vy + vz * vz),
                                dot: rx * vx + ry * vy + rz * vz,
                                ax: tmpA.x, ay: tmpA.y, az: tmpA.z,
                                avx: tmpA.vx, avy: tmpA.vy, avz: tmpA.vz,
                                bx: tmpB.x, by: tmpB.y, bz: tmpB.z,
                                bvx: tmpB.vx, bvy: tmpB.vy, bvz: tmpB.vz
                            };
                        };

                        const refined = runBrentPairRefinement(
                            tStartAbsSec,
                            tEndAbsSec,
                            tStartAbsSec + this.tmpU[0] * h,
                            evalPair
                        );
                        if (!refined) return;

                        const { tBestSec: x, bestPt } = refined;
                        const missDist = bestPt.distKm;
                        if (missDist > thresholdKm) return;
                        if (isBirthWindowGuarded(recA.tle, recB.tle, simTimeMs, x, bestPt.dot)) return;
                        if (!includeSiblingDebris && isSiblingDebrisPair(recA.tle, recB.tle) && bestPt.relSpeedKmS < 1.2) {
                            return;
                        }

                        const low = idxA < idxB ? idxA : idxB;
                        const high = idxA < idxB ? idxB : idxA;
                        const pairId = `${low}:${high}`;
                        const existing = bestByPair.get(pairId);
                        if (existing && existing.missDistanceKm <= missDist) return;

                        const a3 = idxA * 3;
                        const b3 = idxB * 3;
                        const currentDistanceKm = Math.hypot(
                            posNowSlab[b3] - posNowSlab[a3],
                            posNowSlab[b3 + 1] - posNowSlab[a3 + 1],
                            posNowSlab[b3 + 2] - posNowSlab[a3 + 2]
                        );

                        bestByPair.set(pairId, buildAlertRecordFromTca({
                            idxA, idxB, recA, recB,
                            currentDistanceKm,
                            missDistKm: missDist,
                            thresholdKm,
                            timeToClosestSec: Math.max(0, Math.min(lookaheadSec, x)),
                            relativeSpeedKmS: bestPt.relSpeedKmS,
                            posNowSlab,
                            pTcaX: bestPt.ax, pTcaY: bestPt.ay, pTcaZ: bestPt.az,
                            pTcaVx: bestPt.avx, pTcaVy: bestPt.avy, pTcaVz: bestPt.avz,
                            sTcaX: bestPt.bx, sTcaY: bestPt.by, sTcaZ: bestPt.bz,
                            sTcaVx: bestPt.bvx, sTcaVy: bestPt.bvy, sTcaVz: bestPt.bvz
                        }));

                        pruneThresholdKm = tightenPruneThreshold(
                            bestByPair, kLimit, thresholdKm, pruneThresholdKm
                        );
                    },
                    EARTH_FILTER_MIN_SQ_KM
                );
                if (this.indexer.broadPhaseCapped) anyBroadPhaseCapped = true;
                narrowPhaseMs += performance.now() - tN0;
            }
        }

        const emitLimit = packAlertsToSlab(bestByPair, kLimit, returnSlab);
        return {
            type: 'SCREEN_RESULT',
            requestId,
            catalogRevision,
            aborted: false,
            candidatePairs,
            indexedObjects: n,
            knotPrepropMs,
            indexBuildMs,
            narrowPhaseMs,
            totalWallMs: performance.now() - wallStart,
            outOfDomainCount: maxOutOfDomain,
            broadPhaseCapped: anyBroadPhaseCapped,
            effectiveBroadPhaseKm: maxEffectiveBroadPhaseKm,
            workerHeapEstimateBytes: this.estimateHeapBytes(),
            alertCount: emitLimit,
            resultSlab: returnSlab,
            returnedVisibilityBitset
        };
    }
}
