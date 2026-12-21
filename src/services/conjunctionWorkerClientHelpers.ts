import type { TLE } from '../types/aerospace';
import {
    classifySeverity,
    safeCatalogKey,
    type ConjunctionEvent,
    type ScreeningResult
} from './conjunctionMath';
import {
    RESULT_SLAB_STRIDE_F64,
    type ConjunctionWorkerResponse
} from './conjunctionWorkerCore';

export type SlotState = 'MAIN_READY' | 'TRANSFERRED_TO_WORKER';

export interface PingPongSlot {
    state: SlotState;
    slab: ArrayBuffer;
    bitset: Uint8Array;
}

export interface ConjunctionWorkerPassOptions {
    simTimeMs: number;
    thresholdKm: number;
    lookaheadSec?: number;
    maxAlerts?: number;
    includeSiblingDebris?: boolean;
    visibilityBitset: Uint8Array;
}

export interface PendingPass {
    options: ConjunctionWorkerPassOptions;
    catalogSnapshot: readonly TLE[];
    requestId: number;
    catalogRevision: number;
    resolve: (res: (ScreeningResult & { knotPrepropMs: number; narrowPhaseMs: number }) | null) => void;
    reject: (err: Error) => void;
}

export interface ShardResultEntry {
    shardIdx: number;
    res: Extract<ConjunctionWorkerResponse, { type: 'SCREEN_RESULT' }>;
    copySlab: Float64Array;
}

function severityRankOf(ev: ConjunctionEvent): number {
    if (ev.severity === 'CRITICAL') return 0;
    if (ev.severity === 'WARNING') return 1;
    return 2;
}

export function compareEvents(a: ConjunctionEvent, b: ConjunctionEvent): number {
    const ra = severityRankOf(a);
    const rb = severityRankOf(b);
    if (ra !== rb) return ra - rb;
    if (a.missDistanceKm !== b.missDistanceKm) return a.missDistanceKm - b.missDistanceKm;
    if (a.timeToClosestSec !== b.timeToClosestSec) return a.timeToClosestSec - b.timeToClosestSec;
    if (a.primaryCatalogNo !== b.primaryCatalogNo) {
        return a.primaryCatalogNo < b.primaryCatalogNo ? -1 : 1;
    }
    if (a.secondaryCatalogNo !== b.secondaryCatalogNo) {
        return a.secondaryCatalogNo < b.secondaryCatalogNo ? -1 : 1;
    }
    return 0;
}

export function mergeShardResults(
    pending: PendingPass,
    shards: ShardResultEntry[]
): ScreeningResult & { knotPrepropMs: number; narrowPhaseMs: number } {
    const thresholdKm = pending.options.thresholdKm;
    const maxAlerts = pending.options.maxAlerts ?? 25;
    const catalog = pending.catalogSnapshot;

    let candidatePairs = 0;
    let indexedObjects = 0;
    let indexBuildMs = 0;
    let knotPrepropMs = 0;
    let narrowPhaseMs = 0;
    let screenMs = 0;
    let outOfDomainCount = 0;
    let broadPhaseCapped = false;
    let effectiveBroadPhaseKm = thresholdKm;

    // Build Shard-0 posNow lookup map for DEF-057 auxiliary shard backfill
    const posNowByIndex = new Map<number, [number, number, number]>();
    const shard0 = shards.find((s) => s.shardIdx === 0);
    if (shard0) {
        const count = Math.floor(shard0.copySlab.length / RESULT_SLAB_STRIDE_F64);
        for (let a = 0; a < count; a++) {
            const base = a * RESULT_SLAB_STRIDE_F64;
            const pIdx = shard0.copySlab[base];
            const sIdx = shard0.copySlab[base + 1];
            const pNowX = shard0.copySlab[base + 6];
            if (Number.isFinite(pNowX)) {
                posNowByIndex.set(pIdx, [pNowX, shard0.copySlab[base + 7], shard0.copySlab[base + 8]]);
            }
            const sNowX = shard0.copySlab[base + 9];
            if (Number.isFinite(sNowX)) {
                posNowByIndex.set(sIdx, [sNowX, shard0.copySlab[base + 10], shard0.copySlab[base + 11]]);
            }
        }
    }

    const bestByPair = new Map<string, ConjunctionEvent>();

    for (const { res, copySlab } of shards) {
        candidatePairs += res.candidatePairs;
        indexedObjects = Math.max(indexedObjects, res.indexedObjects);
        indexBuildMs = Math.max(indexBuildMs, res.indexBuildMs);
        knotPrepropMs = Math.max(knotPrepropMs, res.knotPrepropMs);
        narrowPhaseMs = Math.max(narrowPhaseMs, res.narrowPhaseMs);
        screenMs = Math.max(screenMs, res.totalWallMs);
        outOfDomainCount = Math.max(outOfDomainCount, res.outOfDomainCount);
        if (res.broadPhaseCapped) broadPhaseCapped = true;
        effectiveBroadPhaseKm = Math.max(effectiveBroadPhaseKm, res.effectiveBroadPhaseKm);

        const alertCount = Math.floor(copySlab.length / RESULT_SLAB_STRIDE_F64);
        for (let a = 0; a < alertCount; a++) {
            const base = a * RESULT_SLAB_STRIDE_F64;
            const pIdx = copySlab[base];
            const sIdx = copySlab[base + 1];
            const satA = catalog[pIdx];
            const satB = catalog[sIdx];
            if (!satA || !satB) continue;

            const low = pIdx < sIdx ? pIdx : sIdx;
            const high = pIdx < sIdx ? sIdx : pIdx;
            const pairId = `${low}:${high}`;

            const missDistanceKm = copySlab[base + 3];
            const existing = bestByPair.get(pairId);
            if (existing && existing.missDistanceKm <= missDistanceKm) continue;

            let pNow: [number, number, number] = [
                copySlab[base + 6],
                copySlab[base + 7],
                copySlab[base + 8]
            ];
            let sNow: [number, number, number] = [
                copySlab[base + 9],
                copySlab[base + 10],
                copySlab[base + 11]
            ];
            let currentDistanceKm = copySlab[base + 2];

            // Backfill non-finite posNow / currentDistanceKm from Shard 0 if available (DEF-057 LOW-01)
            if (!Number.isFinite(pNow[0]) && posNowByIndex.has(pIdx)) {
                pNow = posNowByIndex.get(pIdx)!;
            }
            if (!Number.isFinite(sNow[0]) && posNowByIndex.has(sIdx)) {
                sNow = posNowByIndex.get(sIdx)!;
            }
            if (!Number.isFinite(currentDistanceKm) && Number.isFinite(pNow[0]) && Number.isFinite(sNow[0])) {
                currentDistanceKm = Math.hypot(sNow[0] - pNow[0], sNow[1] - pNow[1], sNow[2] - pNow[2]);
            }

            const primaryPosTcaKm: [number, number, number] = [
                copySlab[base + 12],
                copySlab[base + 13],
                copySlab[base + 14]
            ];
            const primaryVelTcaKmS: [number, number, number] = [
                copySlab[base + 15],
                copySlab[base + 16],
                copySlab[base + 17]
            ];
            const secondaryPosTcaKm: [number, number, number] = [
                copySlab[base + 18],
                copySlab[base + 19],
                copySlab[base + 20]
            ];
            const secondaryVelTcaKmS: [number, number, number] = [
                copySlab[base + 21],
                copySlab[base + 22],
                copySlab[base + 23]
            ];

            const midpointEci: [number, number, number] = [
                (primaryPosTcaKm[0] + secondaryPosTcaKm[0]) * 0.5,
                (primaryPosTcaKm[1] + secondaryPosTcaKm[1]) * 0.5,
                (primaryPosTcaKm[2] + secondaryPosTcaKm[2]) * 0.5
            ];

            bestByPair.set(pairId, {
                id: pairId,
                primaryIndex: pIdx,
                secondaryIndex: sIdx,
                primaryName: satA.name,
                secondaryName: satB.name,
                primaryCatalogNo: safeCatalogKey(satA),
                secondaryCatalogNo: safeCatalogKey(satB),
                primaryConstellation: satA.constellationId,
                secondaryConstellation: satB.constellationId,
                currentDistanceKm,
                missDistanceKm,
                timeToClosestSec: copySlab[base + 4],
                relativeSpeedKmS: copySlab[base + 5],
                severity: classifySeverity(missDistanceKm, thresholdKm),
                isPrecisionState: true,
                midpointEci,
                primaryPosEci: pNow,
                secondaryPosEci: sNow,
                primaryPosTcaKm,
                primaryVelTcaKmS,
                secondaryPosTcaKm,
                secondaryVelTcaKmS
            });
        }
    }

    const events = Array.from(bestByPair.values());
    events.sort(compareEvents);

    return {
        events: events.slice(0, maxAlerts),
        candidatePairs,
        indexedObjects,
        indexBuildMs,
        screenMs,
        outOfDomainCount,
        broadPhaseCapped,
        effectiveBroadPhaseKm,
        cellCount: 0,
        pairCheckCount: candidatePairs,
        knotPrepropMs,
        narrowPhaseMs
    };
}
