import type { ExtendedSatRec, OrbitClass, TLE } from '../types/aerospace';

export const RESULT_SLAB_STRIDE_F64 = 24;
export const RESULT_SLAB_BYTES_PER_ALERT = 192;

export const MACRO_WINDOW_SEC = 180;
export const MACRO_CHUNK_THRESHOLD_SEC = 200;
export const MAX_INTERVAL_SEC = 20;
export const DEFAULT_K_MAX = 11;
export const DEFAULT_OBJECT_CAPACITY = 37_863;
export const HERMITE_GATE_MARGIN_KM = 0.10;
export const BRENT_TOL_SEC = 1e-4;
export const MS_PER_DAY = 86_400_000;
export const JD_UNIX_EPOCH = 2_440_587.5;
export const MIN_PER_DAY = 1440.0;
export const MIN_PERIGEE_KM = 6478.135;

export interface WorkerCatalogEntry {
    index: number;
    name: string;
    catalogNo: string;
    line1: string;
    line2: string;
    constellationId?: string;
    constellationIds?: string[];
    orbitType: OrbitClass;
    breakupId?: string;
    originParentId?: string;
    breakupEpochMs?: number;
    generation?: number;
}

export type ConjunctionWorkerRequest =
    | { type: 'SYNC_CATALOG'; catalogRevision: number; entries: WorkerCatalogEntry[] }
    | { type: 'SET_CA_PACK'; packId: string; packVersion: number; buffer: ArrayBuffer }
    | { type: 'EVICT_CA_PACK'; packId: string; packVersion: number }
    | { type: 'CLEAR_CA_PACKS'; packVersion: number }
    | {
          type: 'SCREEN_PASS';
          requestId: number;
          catalogRevision: number;
          simTimeMs: number;
          thresholdKm: number;
          lookaheadSec: number;
          maxAlerts: number;
          includeSiblingDebris: boolean;
          visibilityBitset: Uint8Array;
          returnSlab: ArrayBuffer;
          sliceRange?: [startIntervalIdx: number, endIntervalIdxExclusive: number];
      }
    | { type: 'ABORT'; upToRequestId: number; catalogRevision: number };

export type ConjunctionWorkerResponse =
    | {
          type: 'SCREEN_RESULT';
          requestId: number;
          catalogRevision: number;
          aborted: boolean;
          candidatePairs: number;
          indexedObjects: number;
          knotPrepropMs: number;
          indexBuildMs: number;
          narrowPhaseMs: number;
          totalWallMs: number;
          outOfDomainCount: number;
          broadPhaseCapped: boolean;
          effectiveBroadPhaseKm: number;
          workerHeapEstimateBytes?: number;
          alertCount: number;
          resultSlab: ArrayBuffer;
          returnedVisibilityBitset: ArrayBuffer;
      }
    | {
          type: 'SCREEN_ERROR';
          requestId: number;
          catalogRevision: number;
          message: string;
          resultSlab?: ArrayBuffer;
          returnedVisibilityBitset?: ArrayBuffer;
      };

export interface ParsedSatRecord {
    entry: WorkerCatalogEntry;
    tle: TLE;
    satrec: ExtendedSatRec | null;
    canonicalKey: string;
    vPerigeeKmS: number;
}

export interface ParsedCaPack {
    packId: string;
    packVersion: number;
    startTimeMs: number;
    endTimeMs: number;
    intervalMs: number;
    intervalSec: number;
    data: Float64Array;
    byteLength: number;
    entries: Map<string, { offset: number; count: number }>;
}

export interface CaPackLookup {
    pack: ParsedCaPack;
    offset: number;
    count: number;
}

export interface AlertRecord {
    primaryIndex: number;
    secondaryIndex: number;
    primaryCatalogNo: string;
    secondaryCatalogNo: string;
    currentDistanceKm: number;
    missDistanceKm: number;
    timeToClosestSec: number;
    relativeSpeedKmS: number;
    severityRank: 0 | 1 | 2;
    pNowX: number;
    pNowY: number;
    pNowZ: number;
    sNowX: number;
    sNowY: number;
    sNowZ: number;
    pTcaX: number;
    pTcaY: number;
    pTcaZ: number;
    pTcaVx: number;
    pTcaVy: number;
    pTcaVz: number;
    sTcaX: number;
    sTcaY: number;
    sTcaZ: number;
    sTcaVx: number;
    sTcaVy: number;
    sTcaVz: number;
}

export interface RawState6 {
    x: number;
    y: number;
    z: number;
    vx: number;
    vy: number;
    vz: number;
}

export interface BrentPairSample {
    distKm: number;
    relSpeedKmS: number;
    dot: number;
    ax: number; ay: number; az: number;
    avx: number; avy: number; avz: number;
    bx: number; by: number; bz: number;
    bvx: number; bvy: number; bvz: number;
}
