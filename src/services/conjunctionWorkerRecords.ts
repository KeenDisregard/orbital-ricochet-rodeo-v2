import type { ExtendedSatRec, TLE } from '../types/aerospace';
import { normalizeCatalogKey, safeTwoline2satrec } from '../utils/tleCatalog';
import { classifySeverity } from './conjunctionMath';
import {
    type AlertRecord,
    type ParsedSatRecord,
    type WorkerCatalogEntry
} from './conjunctionWorkerTypes';
import { computePerigeeSpeedKmS, severityToRank } from './conjunctionWorkerHelpers';

export function parseCatalogRecords(entries: WorkerCatalogEntry[]): ParsedSatRecord[] {
    const n = entries.length;
    const records = new Array<ParsedSatRecord>(n);

    for (let i = 0; i < n; i++) {
        const entry = entries[i];
        const tle: TLE = {
            name: entry.name,
            line1: entry.line1,
            line2: entry.line2,
            catalogNo: entry.catalogNo,
            constellationId: entry.constellationId,
            constellationIds: entry.constellationIds,
            orbitType: entry.orbitType,
            breakupId: entry.breakupId,
            originParentId: entry.originParentId,
            breakupEpochMs: entry.breakupEpochMs,
            generation: entry.generation
        };
        let satrec: ExtendedSatRec | null = null;
        try {
            satrec = safeTwoline2satrec(tle);
        } catch {
            satrec = null;
        }
        let canonicalKey = entry.catalogNo;
        try {
            canonicalKey = normalizeCatalogKey(entry.catalogNo);
        } catch {
            canonicalKey = entry.catalogNo;
        }
        records[i] = {
            entry,
            tle,
            satrec,
            canonicalKey,
            vPerigeeKmS: computePerigeeSpeedKmS(satrec)
        };
    }

    return records;
}

export function buildAlertRecordFromTca(params: {
    idxA: number;
    idxB: number;
    recA: ParsedSatRecord;
    recB: ParsedSatRecord;
    currentDistanceKm: number;
    missDistKm: number;
    thresholdKm: number;
    timeToClosestSec: number;
    relativeSpeedKmS: number;
    posNowSlab: Float64Array;
    pTcaX: number; pTcaY: number; pTcaZ: number;
    pTcaVx: number; pTcaVy: number; pTcaVz: number;
    sTcaX: number; sTcaY: number; sTcaZ: number;
    sTcaVx: number; sTcaVy: number; sTcaVz: number;
}): AlertRecord {
    const {
        idxA, idxB, recA, recB, currentDistanceKm, missDistKm, thresholdKm,
        timeToClosestSec, relativeSpeedKmS, posNowSlab
    } = params;
    const a3 = idxA * 3;
    const b3 = idxB * 3;
    return {
        primaryIndex: idxA,
        secondaryIndex: idxB,
        primaryCatalogNo: recA.canonicalKey,
        secondaryCatalogNo: recB.canonicalKey,
        currentDistanceKm,
        missDistanceKm: missDistKm,
        timeToClosestSec,
        relativeSpeedKmS,
        severityRank: severityToRank(classifySeverity(missDistKm, thresholdKm)),
        pNowX: posNowSlab[a3],
        pNowY: posNowSlab[a3 + 1],
        pNowZ: posNowSlab[a3 + 2],
        sNowX: posNowSlab[b3],
        sNowY: posNowSlab[b3 + 1],
        sNowZ: posNowSlab[b3 + 2],
        pTcaX: params.pTcaX, pTcaY: params.pTcaY, pTcaZ: params.pTcaZ,
        pTcaVx: params.pTcaVx, pTcaVy: params.pTcaVy, pTcaVz: params.pTcaVz,
        sTcaX: params.sTcaX, sTcaY: params.sTcaY, sTcaZ: params.sTcaZ,
        sTcaVx: params.sTcaVx, sTcaVy: params.sTcaVy, sTcaVz: params.sTcaVz
    };
}

export function tightenPruneThreshold(
    bestByPair: Map<string, AlertRecord>,
    kLimit: number,
    thresholdKm: number,
    currentPruneKm: number
): number {
    if (kLimit <= 0 || bestByPair.size < kLimit) {
        return currentPruneKm;
    }
    const misses: number[] = [];
    for (const ev of bestByPair.values()) {
        misses.push(ev.missDistanceKm);
    }
    misses.sort((m1, m2) => m1 - m2);
    const tightened = Math.min(thresholdKm, misses[kLimit - 1] + 1e-6);
    return tightened < currentPruneKm ? tightened : currentPruneKm;
}
