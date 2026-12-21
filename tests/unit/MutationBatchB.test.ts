import { describe, it, expect, vi, afterEach } from 'vitest';
import * as satellite from 'satellite.js';
import { classifySeverity } from '../../src/services/conjunctionMath';
import {
    RESULT_SLAB_BYTES_PER_ALERT,
    type ConjunctionWorkerResponse,
    type WorkerCatalogEntry,
} from '../../src/services/conjunction.worker';
import { tightenPruneThreshold } from '../../src/services/conjunctionWorkerRecords';
import { MemoryLedger, MAX_MEMORY_BUDGET_BYTES } from '../../src/services/memoryLedger';
import { extractTexSourceDims } from '../../src/services/memoryLedgerWebGL';
import { ConjunctionWorkerCore } from '../../src/services/conjunctionWorkerCore';
import {
    computeCandidateLowerBoundKm,
    evaluateCandidatePair,
} from '../../src/services/conjunctionNarrowPhase';
import {
    MillionStateManager,
    type MillionHydrationPayload,
} from '../../src/services/millionStateManager';
import {
    ORB_MAX_CAPACITY,
    ORB_TIER_B_RESERVE_OFFSET,
    propagateSecularJ2Float64Reference,
    writeOrbRecord,
    type OrbRecordInput,
} from '../../src/physics/secularJ2GpuMirror';
import { stateVectorToTLE } from '../../src/services/KesslerCascadeEngine';
import { safeTwoline2satrec } from '../../src/utils/tleCatalog';
import type { TLE } from '../../src/types/aerospace';

const MU = 398600.8;
const EARTH_RADIUS_KM = 6378.135;

function toWorkerEntry(tle: TLE, index: number): WorkerCatalogEntry {
    return {
        index,
        name: tle.name,
        catalogNo: tle.catalogNo ?? String(tle.satId ?? index),
        line1: tle.line1,
        line2: tle.line2,
        orbitType: 'LEO',
        breakupId: tle.breakupId,
        originParentId: tle.originParentId,
        breakupEpochMs: tle.breakupEpochMs,
        generation: tle.generation,
    };
}

function sgp4At(tle: TLE, epochMs: number) {
    const rec = safeTwoline2satrec(tle);
    const pv = satellite.propagate(rec, new Date(epochMs));
    if (!pv || typeof pv.position !== 'object' || typeof pv.velocity !== 'object') {
        throw new Error('SGP4 propagation failed in test fixture');
    }
    return { p: pv.position, v: pv.velocity };
}

describe('Batch B Mutation Tests (core helpers, records, memory ledger, million state manager)', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('classifySeverity enforces exact criticalLimit and warningLimit across thresholdKm regimes (kills #42)', () => {
        // thresholdKm = 20 -> criticalLimit = max(5, min(12, 5)) = 5, warningLimit = max(5, min(30, 12)) = 12
        expect(classifySeverity(4.99, 20)).toBe('CRITICAL');
        expect(classifySeverity(5.01, 20)).toBe('WARNING');
        expect(classifySeverity(11.99, 20)).toBe('WARNING');
        expect(classifySeverity(12.01, 20)).toBe('ADVISORY');

        // thresholdKm = 32 -> criticalLimit = 8, warningLimit = 19.2
        expect(classifySeverity(7.9, 32)).toBe('CRITICAL');
        expect(classifySeverity(8.1, 32)).toBe('WARNING');
        expect(classifySeverity(19.1, 32)).toBe('WARNING');
        expect(classifySeverity(19.3, 32)).toBe('ADVISORY');

        // thresholdKm = 60 -> criticalLimit = 12, warningLimit = 30
        expect(classifySeverity(11.9, 60)).toBe('CRITICAL');
        expect(classifySeverity(12.1, 60)).toBe('WARNING');
        expect(classifySeverity(29.9, 60)).toBe('WARNING');
        expect(classifySeverity(30.1, 60)).toBe('ADVISORY');
    });

    it('fresh conjunction worker enforces initial -1 revision/abort sentinels before first SYNC_CATALOG (kills #55)', async () => {
        vi.resetModules();
        const freshWorker = await import('../../src/services/conjunction.worker');
        const replies: ConjunctionWorkerResponse[] = [];
        const send = (r: ConjunctionWorkerResponse) => replies.push(r);

        // Before SYNC_CATALOG, SCREEN_PASS with catalogRevision = 1 MUST abort (fails if initial sentinel mutated -1 -> +1!)
        freshWorker.handleConjunctionWorkerMessage(
            {
                type: 'SCREEN_PASS',
                requestId: 1,
                catalogRevision: 1,
                simTimeMs: Date.UTC(2026, 5, 1),
                thresholdKm: 25,
                lookaheadSec: 60,
                maxAlerts: 10,
                includeSiblingDebris: true,
                visibilityBitset: new Uint8Array([1, 1]),
                returnSlab: new ArrayBuffer(10 * RESULT_SLAB_BYTES_PER_ALERT),
            },
            send,
        );
        expect(replies.length).toBe(1);
        expect(replies[0].type).toBe('SCREEN_RESULT');
        if (replies[0].type === 'SCREEN_RESULT') {
            expect(replies[0].alertCount).toBe(0);
        }

        // First SYNC_CATALOG with revision 0 MUST be accepted (fails if initial catalogRevision sentinel mutated -1 -> +1!)
        const T0 = Date.UTC(2026, 5, 1, 0, 0, 0);
        const r = EARTH_RADIUS_KM + 500;
        const vCirc = Math.sqrt(MU / r);
        const satA = stateVectorToTLE([r, 0, 0], [0, vCirc, 0], T0 + 10_000, 'CORE-A', 94101);
        const satB = stateVectorToTLE([r + 0.5, 0, 0], [1.0, vCirc * 0.9, 0.7], T0 + 10_000, 'CORE-B', 94102);

        replies.length = 0;
        freshWorker.handleConjunctionWorkerMessage(
            { type: 'SYNC_CATALOG', catalogRevision: 0, entries: [toWorkerEntry(satA, 0), toWorkerEntry(satB, 1)] },
            send,
        );
        freshWorker.handleConjunctionWorkerMessage(
            {
                type: 'SCREEN_PASS',
                requestId: 0,
                catalogRevision: 0,
                simTimeMs: T0,
                thresholdKm: 15,
                lookaheadSec: 40,
                maxAlerts: 10,
                includeSiblingDebris: true,
                visibilityBitset: new Uint8Array([1, 1]),
                returnSlab: new ArrayBuffer(10 * RESULT_SLAB_BYTES_PER_ALERT),
            },
            send,
        );
        expect(replies.length).toBe(1);
        expect(replies[0].type).toBe('SCREEN_RESULT');
        if (replies[0].type === 'SCREEN_RESULT') {
            expect(replies[0].aborted).toBe(false);
            expect(replies[0].alertCount).toBe(1);
        }

        // Revision 1 with requestId = 0 also succeeds (fails if abort watermark mutated -1 -> +1!)
        replies.length = 0;
        freshWorker.handleConjunctionWorkerMessage(
            { type: 'SYNC_CATALOG', catalogRevision: 1, entries: [toWorkerEntry(satA, 0), toWorkerEntry(satB, 1)] },
            send,
        );
        freshWorker.handleConjunctionWorkerMessage(
            {
                type: 'SCREEN_PASS',
                requestId: 0,
                catalogRevision: 1,
                simTimeMs: T0,
                thresholdKm: 15,
                lookaheadSec: 40,
                maxAlerts: 10,
                includeSiblingDebris: true,
                visibilityBitset: new Uint8Array([1, 1]),
                returnSlab: new ArrayBuffer(10 * RESULT_SLAB_BYTES_PER_ALERT),
            },
            send,
        );
        expect(replies.length).toBe(1);
        expect(replies[0].type).toBe('SCREEN_RESULT');
        if (replies[0].type === 'SCREEN_RESULT') {
            expect(replies[0].aborted).toBe(false);
            expect(replies[0].alertCount).toBe(1);
        }
    });

    it('conjunction worker verifies exact 24-f64 TCA ground truth, macro-window, tail slice, sliceRange, Hermite gate, and ABORT (kills #56, #57, #59, #61)', async () => {
        vi.resetModules();
        const { handleConjunctionWorkerMessage } = await import('../../src/services/conjunction.worker');
        const T0 = Date.UTC(2026, 5, 1, 0, 0, 0);
        const r = EARTH_RADIUS_KM + 550;
        const vCirc = Math.sqrt(MU / r);

        // 1. Asymmetric interior TCA = 7.3 s, circular crossing orbits (high v_rel -> endpoints > 50 km apart, exact low miss!)
        const tcaTarget = 7.3;
        const satA = stateVectorToTLE([r, 0, 0], [0, vCirc * Math.cos(0.4), vCirc * Math.sin(0.4)], T0 + tcaTarget * 1000, 'HM-A', 94201);
        const satB = stateVectorToTLE([r + 0.25, 0, 0], [0, vCirc * Math.cos(-0.4), vCirc * Math.sin(-0.4)], T0 + tcaTarget * 1000, 'HM-B', 94202);

        const replies: ConjunctionWorkerResponse[] = [];
        handleConjunctionWorkerMessage(
            { type: 'SYNC_CATALOG', catalogRevision: 10, entries: [toWorkerEntry(satA, 0), toWorkerEntry(satB, 1)] },
            (res) => replies.push(res),
        );

        let nowMs = 10_000;
        const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => {
            nowMs += 1;
            return nowMs;
        });
        handleConjunctionWorkerMessage(
            {
                type: 'SCREEN_PASS',
                requestId: 10,
                catalogRevision: 10,
                simTimeMs: T0,
                thresholdKm: 10.0,
                lookaheadSec: 20,
                maxAlerts: 10,
                includeSiblingDebris: true,
                visibilityBitset: new Uint8Array([1, 1]),
                returnSlab: new ArrayBuffer(10 * RESULT_SLAB_BYTES_PER_ALERT),
            },
            (res) => replies.push(res),
        );
        nowSpy.mockRestore();

        expect(replies.length).toBe(1);
        const res = replies[0];
        expect(res.type).toBe('SCREEN_RESULT');
        if (res.type === 'SCREEN_RESULT') {
            expect(res.aborted).toBe(false);
            expect(res.alertCount).toBe(1);
            expect(res.knotPrepropMs).toBeGreaterThanOrEqual(0);
            expect(res.knotPrepropMs).toBeLessThan(5000);
            expect(res.indexBuildMs).toBeGreaterThanOrEqual(0);
            expect(res.indexBuildMs).toBeLessThan(5000);
            expect(res.narrowPhaseMs).toBeGreaterThanOrEqual(0);
            expect(res.narrowPhaseMs).toBeLessThan(5000);
            expect(res.totalWallMs).toBeGreaterThanOrEqual(0);
            expect(res.totalWallMs).toBeLessThan(5000);

            const v = new Float64Array(res.resultSlab);
            const idxA = v[0];
            const idxB = v[1];
            const sA = idxA === 0 ? satA : satB;
            const sB = idxB === 0 ? satA : satB;
            const curA = sgp4At(sA, T0);
            const curB = sgp4At(sB, T0);
            const exactCurDist = Math.hypot(curA.p.x - curB.p.x, curA.p.y - curB.p.y, curA.p.z - curB.p.z);

            expect(exactCurDist).toBeGreaterThan(25);
            expect(Math.abs(v[4] - tcaTarget)).toBeLessThan(0.3);
            expect(v[2]).toBeCloseTo(exactCurDist, 3);

            // Ground truth 6-DOF at T0 and T0 + v[4] * 1000
            expect(v[6]).toBeCloseTo(curA.p.x, 3);
            expect(v[7]).toBeCloseTo(curA.p.y, 3);
            expect(v[8]).toBeCloseTo(curA.p.z, 3);
            expect(v[9]).toBeCloseTo(curB.p.x, 3);
            expect(v[10]).toBeCloseTo(curB.p.y, 3);
            expect(v[11]).toBeCloseTo(curB.p.z, 3);

            const tcaMs = T0 + v[4] * 1000;
            const tcaA = sgp4At(sA, tcaMs);
            const tcaB = sgp4At(sB, tcaMs);
            const exactDistAtTca = Math.hypot(tcaA.p.x - tcaB.p.x, tcaA.p.y - tcaB.p.y, tcaA.p.z - tcaB.p.z);
            expect(v[3]).toBeCloseTo(exactDistAtTca, 3);
            expect(Math.abs(v[12] - tcaA.p.x)).toBeLessThan(0.02);
            expect(Math.abs(v[13] - tcaA.p.y)).toBeLessThan(0.02);
            expect(Math.abs(v[14] - tcaA.p.z)).toBeLessThan(0.02);
            expect(Math.abs(v[15] - tcaA.v.x)).toBeLessThan(0.005);
            expect(Math.abs(v[16] - tcaA.v.y)).toBeLessThan(0.005);
            expect(Math.abs(v[17] - tcaA.v.z)).toBeLessThan(0.005);
            expect(Math.abs(v[18] - tcaB.p.x)).toBeLessThan(0.02);
            expect(Math.abs(v[19] - tcaB.p.y)).toBeLessThan(0.02);
            expect(Math.abs(v[20] - tcaB.p.z)).toBeLessThan(0.02);
            expect(Math.abs(v[21] - tcaB.v.x)).toBeLessThan(0.005);
            expect(Math.abs(v[22] - tcaB.v.y)).toBeLessThan(0.005);
            expect(Math.abs(v[23] - tcaB.v.z)).toBeLessThan(0.005);
            expect(v[5]).toBeCloseTo(
                Math.hypot(tcaA.v.x - tcaB.v.x, tcaA.v.y - tcaB.v.y, tcaA.v.z - tcaB.v.z),
                3,
            );
        }

        // 2. Grazing oracle around thresholdKm = 50 km (49.90 included, 50.15 excluded) at interior tca = 13.4 s
        const grazMs = T0 + 13_400;
        const gzA = stateVectorToTLE([r, 0, 0], [0, vCirc * Math.cos(0.4), vCirc * Math.sin(0.4)], grazMs, 'G-A', 94211);
        const gzIn = stateVectorToTLE([r + 49.90, 0, 0], [0, vCirc * Math.cos(-0.4), vCirc * Math.sin(-0.4)], grazMs, 'G-IN', 94212);
        const gzOut = stateVectorToTLE([r + 50.15, 0, 0], [0, vCirc * Math.cos(-0.4), vCirc * Math.sin(-0.4)], grazMs, 'G-OUT', 94213);
        replies.length = 0;
        handleConjunctionWorkerMessage(
            { type: 'SYNC_CATALOG', catalogRevision: 11, entries: [toWorkerEntry(gzA, 0), toWorkerEntry(gzIn, 1)] },
            (r2) => replies.push(r2),
        );
        handleConjunctionWorkerMessage(
            {
                type: 'SCREEN_PASS',
                requestId: 11,
                catalogRevision: 11,
                simTimeMs: T0,
                thresholdKm: 50,
                lookaheadSec: 20,
                maxAlerts: 10,
                includeSiblingDebris: true,
                visibilityBitset: new Uint8Array([1, 1]),
                returnSlab: new ArrayBuffer(10 * RESULT_SLAB_BYTES_PER_ALERT),
            },
            (r2) => replies.push(r2),
        );
        const gzRes = replies[0];
        expect(gzRes.type).toBe('SCREEN_RESULT');
        if (gzRes.type === 'SCREEN_RESULT') {
            expect(gzRes.alertCount).toBe(1);
            const gv = new Float64Array(gzRes.resultSlab);
            expect([gv[0], gv[1]].sort()).toEqual([0, 1]);
            expect(gv[3]).toBeCloseTo(49.90, 1);
            expect(Math.abs(gv[4] - 13.4)).toBeLessThan(0.1);
        }

        // Separate pass for 50.15 km (so gzIn & gzOut don't pair with each other at 0.25 km!)
        replies.length = 0;
        handleConjunctionWorkerMessage(
            { type: 'SYNC_CATALOG', catalogRevision: 111, entries: [toWorkerEntry(gzA, 0), toWorkerEntry(gzOut, 1)] },
            (r2) => replies.push(r2),
        );
        handleConjunctionWorkerMessage(
            {
                type: 'SCREEN_PASS',
                requestId: 111,
                catalogRevision: 111,
                simTimeMs: T0,
                thresholdKm: 50,
                lookaheadSec: 20,
                maxAlerts: 10,
                includeSiblingDebris: true,
                visibilityBitset: new Uint8Array([1, 1]),
                returnSlab: new ArrayBuffer(10 * RESULT_SLAB_BYTES_PER_ALERT),
            },
            (r2) => replies.push(r2),
        );
        expect(replies[0].type).toBe('SCREEN_RESULT');
        if (replies[0].type === 'SCREEN_RESULT') {
            expect(replies[0].alertCount).toBe(0);
        }

        // 3. sliceRange [1, 3) covers [20, 60] s; crossing at 45 s included, crossing at 95 s excluded
        const s45A = stateVectorToTLE([r, 0, 0], [0, vCirc, 0], T0 + 45_000, 'SR-45A', 94221);
        const s45B = stateVectorToTLE([r + 0.8, 0, 0], [1.2, vCirc * 0.9, 0.7], T0 + 45_000, 'SR-45B', 94222);
        const s95A = stateVectorToTLE([-r, 0, 0], [0, -vCirc, 0], T0 + 95_000, 'SR-95A', 94223);
        const s95B = stateVectorToTLE([-r - 0.8, 0, 0], [-1.2, -vCirc * 0.9, -0.7], T0 + 95_000, 'SR-95B', 94224);
        replies.length = 0;
        handleConjunctionWorkerMessage(
            {
                type: 'SYNC_CATALOG',
                catalogRevision: 12,
                entries: [toWorkerEntry(s45A, 0), toWorkerEntry(s45B, 1), toWorkerEntry(s95A, 2), toWorkerEntry(s95B, 3)],
            },
            (r2) => replies.push(r2),
        );
        handleConjunctionWorkerMessage(
            {
                type: 'SCREEN_PASS',
                requestId: 12,
                catalogRevision: 12,
                simTimeMs: T0,
                thresholdKm: 15,
                lookaheadSec: 120,
                maxAlerts: 10,
                includeSiblingDebris: true,
                visibilityBitset: new Uint8Array([1, 1, 1, 1]),
                returnSlab: new ArrayBuffer(10 * RESULT_SLAB_BYTES_PER_ALERT),
                sliceRange: [1, 3],
            },
            (r2) => replies.push(r2),
        );
        const srRes = replies[0];
        expect(srRes.type).toBe('SCREEN_RESULT');
        if (srRes.type === 'SCREEN_RESULT') {
            expect(srRes.alertCount).toBe(1);
            const sv = new Float64Array(srRes.resultSlab);
            expect([sv[0], sv[1]].sort()).toEqual([0, 1]);
            expect(sv[4]).toBeGreaterThan(20);
            expect(sv[4]).toBeLessThan(60);
            expect(Math.abs(sv[4] - 45)).toBeLessThan(1.5);
            const sTcaA = sgp4At(sv[0] === 0 ? s45A : s45B, T0 + sv[4] * 1000);
            const sTcaB = sgp4At(sv[1] === 0 ? s45A : s45B, T0 + sv[4] * 1000);
            expect(Math.abs(sv[3] - Math.hypot(sTcaA.p.x - sTcaB.p.x, sTcaA.p.y - sTcaB.p.y, sTcaA.p.z - sTcaB.p.z))).toBeLessThan(0.05);
            expect(sv[2]).toBeCloseTo(
                Math.hypot(sv[6] - sv[9], sv[7] - sv[10], sv[8] - sv[11]),
                3,
            );
        }

        // 4. Macro-window + non-multiple tail (lookaheadSec = 215 s, crossing at 208 s) + exact posNow latching
        const mA = stateVectorToTLE([r, 0, 0], [0, vCirc, 0], T0 + 208_000, 'MT-A', 94231);
        const mB = stateVectorToTLE([r + 0.5, 0, 0], [1.1, vCirc * 0.92, 0.7], T0 + 208_000, 'MT-B', 94232);
        replies.length = 0;
        handleConjunctionWorkerMessage(
            { type: 'SYNC_CATALOG', catalogRevision: 13, entries: [toWorkerEntry(mA, 0), toWorkerEntry(mB, 1)] },
            (r2) => replies.push(r2),
        );
        handleConjunctionWorkerMessage(
            {
                type: 'SCREEN_PASS',
                requestId: 13,
                catalogRevision: 13,
                simTimeMs: T0,
                thresholdKm: 15,
                lookaheadSec: 215,
                maxAlerts: 10,
                includeSiblingDebris: true,
                visibilityBitset: new Uint8Array([1, 1]),
                returnSlab: new ArrayBuffer(10 * RESULT_SLAB_BYTES_PER_ALERT),
            },
            (r2) => replies.push(r2),
        );
        const mtRes = replies[0];
        expect(mtRes.type).toBe('SCREEN_RESULT');
        if (mtRes.type === 'SCREEN_RESULT') {
            expect(mtRes.alertCount).toBe(1);
            const mv = new Float64Array(mtRes.resultSlab);
            expect(mv[4]).toBeGreaterThan(200);
            expect(mv[4]).toBeLessThanOrEqual(215);
            expect(Math.abs(mv[4] - 208)).toBeLessThan(2.0);
            const mS0 = mv[0] === 0 ? mA : mB;
            const mS1 = mv[1] === 0 ? mA : mB;
            const mTcaA = sgp4At(mS0, T0 + mv[4] * 1000);
            const mTcaB = sgp4At(mS1, T0 + mv[4] * 1000);
            expect(Math.abs(mv[3] - Math.hypot(mTcaA.p.x - mTcaB.p.x, mTcaA.p.y - mTcaB.p.y, mTcaA.p.z - mTcaB.p.z))).toBeLessThan(0.05);
            const p0 = sgp4At(mS0, T0).p;
            const p1 = sgp4At(mS1, T0).p;
            expect(mv[6]).toBeCloseTo(p0.x, 3);
            expect(mv[9]).toBeCloseTo(p1.x, 3);
            expect(mv[2]).toBeCloseTo(Math.hypot(p0.x - p1.x, p0.y - p1.y, p0.z - p1.z), 3);
        }

        // 5. ABORT watermark aborts matching requestId <= upToRequestId and allows higher requestId
        handleConjunctionWorkerMessage({ type: 'ABORT', upToRequestId: 20, catalogRevision: 13 }, (r2) => replies.push(r2));
        replies.length = 0;
        handleConjunctionWorkerMessage(
            {
                type: 'SCREEN_PASS',
                requestId: 20,
                catalogRevision: 13,
                simTimeMs: T0,
                thresholdKm: 15,
                lookaheadSec: 215,
                maxAlerts: 10,
                includeSiblingDebris: true,
                visibilityBitset: new Uint8Array([1, 1]),
                returnSlab: new ArrayBuffer(10 * RESULT_SLAB_BYTES_PER_ALERT),
            },
            (r2) => replies.push(r2),
        );
        expect(replies[0].type === 'SCREEN_RESULT' && replies[0].aborted).toBe(true);
    });

    it('tightenPruneThreshold handles partial-condition edges and both tightened < and >= currentPruneKm (kills #62, #63)', () => {
        const mkAlert = (missDistanceKm: number) => ({ missDistanceKm, severityRank: 0 });

        // maxAlerts <= 0 with alerts.length >= maxAlerts -> must NOT tighten (returns currentPruneKm)
        expect(tightenPruneThreshold([mkAlert(5)] as never, 0, 50, 50)).toBe(50);

        // maxAlerts > 0 with alerts.length < maxAlerts -> must NOT tighten (returns currentPruneKm)
        expect(tightenPruneThreshold([mkAlert(5)] as never, 2, 50, 50)).toBe(50);

        // Both conditions false (alerts.length >= maxAlerts && maxAlerts > 0) with tightened < currentPruneKm -> tightens!
        const tightenedVal = tightenPruneThreshold([mkAlert(4), mkAlert(12), mkAlert(30)] as never, 2, 50, 50);
        expect(tightenedVal).toBeLessThan(50);
        expect(tightenedVal).toBeGreaterThanOrEqual(12);

        // tightened >= currentPruneKm -> MUST keep currentPruneKm (never widen!)
        const keptVal = tightenPruneThreshold([mkAlert(4), mkAlert(25), mkAlert(30)] as never, 2, 10, 50);
        expect(keptVal).toBe(10);
    });

    it('MemoryLedger tracks worker heap, CDP baseline, renderbufferStorage presence/absence, extractTexSourceDims partials, and bufferData bytes (kills #79, #80, #83, #84)', () => {
        expect(MAX_MEMORY_BUDGET_BYTES).toBe(536_870_912);
        const ledger = new MemoryLedger();

        // Worker heap tracking & zero/negative cleanup
        ledger.reportWorkerHeapBytes('worker-a', 4096);
        ledger.reportWorkerHeapBytes('worker-b', 2048);
        expect(ledger.snapshot('CONCURRENT_STEADY_STATE').jsHeapDeltaBytes).toBeGreaterThanOrEqual(6144);
        ledger.reportWorkerHeapBytes('worker-a', 0);
        const afterZero = ledger.snapshot('CONCURRENT_STEADY_STATE').jsHeapDeltaBytes;
        ledger.reportWorkerHeapBytes('worker-b', 0);
        expect(ledger.snapshot('CONCURRENT_STEADY_STATE').jsHeapDeltaBytes).toBe(afterZero - 2048);
        ledger.reportWorkerHeapBytes('worker-neg', -512);
        expect(ledger.snapshot('CONCURRENT_STEADY_STATE').jsHeapDeltaBytes).toBe(afterZero - 2048);

        // CDP baseline tracking
        expect(ledger.snapshot('PEAK_HYDRATION').cdpBaselineSubtractedBytes).toBeNull();
        ledger.setCdpBaselineSubtractedBytes(12345);
        expect(ledger.snapshot('PEAK_HYDRATION').cdpBaselineSubtractedBytes).toBe(12345);
        ledger.setCdpBaselineSubtractedBytes(0);
        expect(ledger.snapshot('PEAK_HYDRATION').cdpBaselineSubtractedBytes).toBe(0);
        ledger.setCdpBaselineSubtractedBytes(null);
        expect(ledger.snapshot('PEAK_HYDRATION').cdpBaselineSubtractedBytes).toBeNull();

        const RGBA = 0x1908;
        const UNSIGNED_BYTE = 0x1401;
        const TEXTURE_2D = 0x0de1;
        const ARRAY_BUFFER = 0x8892;
        const RENDERBUFFER = 0x8d41;
        const RGBA8 = 0x8058;

        // 1. Mock WebGL WITH renderbufferStorage spy
        const rbSpy = vi.fn(() => 'rb-result');
        const glWithRb = {
            RGBA,
            UNSIGNED_BYTE,
            TEXTURE_2D,
            ARRAY_BUFFER,
            TEXTURE0: 0x84c0,
            drawingBufferWidth: 100,
            drawingBufferHeight: 100,
            getContextAttributes: () => ({ antialias: false, depth: true, stencil: false }),
            bindBuffer: () => {},
            bindVertexArray: () => {},
            deleteVertexArray: () => {},
            bufferData: () => {},
            deleteBuffer: () => {},
            activeTexture: () => {},
            bindTexture: () => {},
            texImage2D: () => {},
            texStorage2D: () => {},
            generateMipmap: () => {},
            deleteTexture: () => {},
            bindRenderbuffer: () => {},
            renderbufferStorage: rbSpy,
            renderbufferStorageMultisample: () => {},
            deleteRenderbuffer: () => {},
        };
        const detach1 = ledger.attachWebGL2Context(glWithRb as unknown as WebGL2RenderingContext);
        try {
            const rb = {};
            (glWithRb.bindRenderbuffer as unknown as (t: number, h: object) => void)(RENDERBUFFER, rb);
            const ret = (glWithRb.renderbufferStorage as unknown as (t: number, i: number, w: number, h: number) => unknown)(
                RENDERBUFFER, RGBA8, 64, 32,
            );
            expect(rbSpy).toHaveBeenCalledTimes(1);
            expect(rbSpy).toHaveBeenCalledWith(RENDERBUFFER, RGBA8, 64, 32);
            expect(ret).toBe('rb-result');
            expect(ledger.snapshot('CONCURRENT_STEADY_STATE').gpuFramebufferBytes).toBeGreaterThanOrEqual(64 * 32 * 4);
            (glWithRb.deleteRenderbuffer as unknown as (h: object) => void)(rb);

            // extractTexSourceDims partial-object tests via 6-arg texImage2D (kills #83)
            const tex = {};
            (glWithRb.bindTexture as unknown as (t: number, h: object) => void)(TEXTURE_2D, tex);
            const tex6 = glWithRb.texImage2D as unknown as (
                t: number, lvl: number, ifmt: number, fmt: number, ty: number, src: unknown,
            ) => void;
            const partialSources: unknown[] = [
                { width: 32 },
                { height: 16 },
                { width: 0, height: 16 },
                { width: 32, height: 0 },
                { videoWidth: 16 },
                { videoHeight: 8 },
                {},
                null,
            ];
            for (const src of partialSources) {
                tex6(TEXTURE_2D, 0, RGBA, RGBA, UNSIGNED_BYTE, src);
                expect(ledger.snapshot('CONCURRENT_STEADY_STATE').gpuTextureBytes).toBe(0);
            }
            tex6(TEXTURE_2D, 0, RGBA, RGBA, UNSIGNED_BYTE, { width: 32, height: 16 });
            expect(ledger.snapshot('CONCURRENT_STEADY_STATE').gpuTextureBytes).toBe(32 * 16 * 4);
            tex6(TEXTURE_2D, 0, RGBA, RGBA, UNSIGNED_BYTE, { videoWidth: 16, videoHeight: 8 });
            expect(ledger.snapshot('CONCURRENT_STEADY_STATE').gpuTextureBytes).toBe(16 * 8 * 4);
            (glWithRb.deleteTexture as unknown as (h: object) => void)(tex);

            // computeBufferDataBytes non-1 element byteLength/offset tests (kills #84)
            const buf = {};
            (glWithRb.bindBuffer as unknown as (t: number, h: object) => void)(ARRAY_BUFFER, buf);
            const bd = glWithRb.bufferData as unknown as (...args: unknown[]) => void;

            bd(ARRAY_BUFFER, new Float32Array(100), 0x88e4, 20); // (100 - 20) * 4 = 320
            expect(ledger.snapshot('CONCURRENT_STEADY_STATE').gpuVboBytes).toBe(320);

            bd(ARRAY_BUFFER, new Float32Array(100), 0x88e4, 10, 25); // 25 * 4 = 100
            expect(ledger.snapshot('CONCURRENT_STEADY_STATE').gpuVboBytes).toBe(100);

            bd(ARRAY_BUFFER, new Float64Array(50), 0x88e4, 5, 10); // 10 * 8 = 80
            expect(ledger.snapshot('CONCURRENT_STEADY_STATE').gpuVboBytes).toBe(80);

            bd(ARRAY_BUFFER, new Uint16Array(40), 0x88e4, 10); // (40 - 10) * 2 = 60
            expect(ledger.snapshot('CONCURRENT_STEADY_STATE').gpuVboBytes).toBe(60);

            bd(ARRAY_BUFFER, new Float32Array(10), 0x88e4, 2, 0); // length=0 -> (10 - 2) * 4 = 32
            expect(ledger.snapshot('CONCURRENT_STEADY_STATE').gpuVboBytes).toBe(32);

            bd(ARRAY_BUFFER, new Float32Array(10), 0x88e4, 20); // offset past end -> 0
            expect(ledger.snapshot('CONCURRENT_STEADY_STATE').gpuVboBytes).toBe(0);

            bd(ARRAY_BUFFER, new DataView(new ArrayBuffer(64)), 0x88e4);
            expect(ledger.snapshot('CONCURRENT_STEADY_STATE').gpuVboBytes).toBe(64);

            bd(ARRAY_BUFFER, null, 0x88e4);
            expect(ledger.snapshot('CONCURRENT_STEADY_STATE').gpuVboBytes).toBe(0);
            (glWithRb.deleteBuffer as unknown as (h: object) => void)(buf);
        } finally {
            detach1();
            detach1(); // idempotent detach
        }

        // 2. Mock WebGL WITHOUT renderbufferStorage (undefined)
        const glNoRb = {
            ...glWithRb,
            renderbufferStorage: undefined,
        };
        const detach2 = ledger.attachWebGL2Context(glNoRb as unknown as WebGL2RenderingContext);
        try {
            const rb = {};
            (glNoRb.bindRenderbuffer as unknown as (t: number, h: object) => void)(RENDERBUFFER, rb);
            if (typeof glNoRb.renderbufferStorage === 'function') {
                const ret = (glNoRb.renderbufferStorage as unknown as (t: number, i: number, w: number, h: number) => unknown)(
                    RENDERBUFFER, RGBA8, 16, 16,
                );
                expect(ret).toBeUndefined();
            }
            (glNoRb.deleteRenderbuffer as unknown as (h: object) => void)(rb);
        } finally {
            detach2();
        }
    });

    it('MillionStateManager handles hydrateFromTransfer, non-zero epoch deltas, scene XZY mapping, and mid-playback guard (kills #87)', () => {
        const mgr = new MillionStateManager();
        const t0 = Date.UTC(2026, 0, 1, 0, 0, 0);
        const recTierB: OrbRecordInput = {
            aKm: 7200.0, ecc: 0.002, incRad: 1.71, raan0Rad: 0.4, argp0Rad: 0.9, meanAnomaly0Rad: 0.5,
            orbitClass: 0, generation: 1, sourcePool: 1, altBin50km: 16, log10AreaToMass: -1.0,
        };
        const recBg: OrbRecordInput = {
            aKm: 7078.135, ecc: 0.001, incRad: 1.70, raan0Rad: 0.8, argp0Rad: 1.1, meanAnomaly0Rad: 1.2,
            orbitClass: 0, generation: 0, sourcePool: 0, altBin50km: 14, log10AreaToMass: -1.2,
        };

        // Pre-hydration Tier (b) injected at t0 - 1800 s (different from rebaseEpochMs = t0!)
        const tTierB = t0 - 1800 * 1000;
        mgr.injectTierBCloud([recTierB], tTierB);
        expect(mgr.activeTierBCloudCount).toBe(1);

        // Full zero-copy hydrateFromTransfer at rebaseEpochMs = t0
        const primaryBuf = new ArrayBuffer(ORB_MAX_CAPACITY * 32);
        const pF32 = new Float32Array(primaryBuf);
        const pU32 = new Uint32Array(primaryBuf);
        const loF32 = new Float32Array(ORB_MAX_CAPACITY * 2);
        const mCurr = new Float32Array(ORB_MAX_CAPACITY);
        const anchorF64 = new Float64Array(ORB_MAX_CAPACITY * 6);
        writeOrbRecord(pF32, pU32, loF32, 0, recBg, anchorF64);
        mCurr[0] = recBg.meanAnomaly0Rad;

        const payload: MillionHydrationPayload = {
            primaryOrbBuffer: primaryBuf,
            phaseLoBuffer: loF32,
            initialMCurr: mCurr,
            anchorPhaseF64: anchorF64,
            count: 1,
            rebaseEpochMs: t0,
        };
        mgr.hydrateFromTransfer(payload);
        expect(mgr.isBackgroundHydrated).toBe(true);
        expect(mgr.primaryOrbArrayBuffer).toBe(primaryBuf);
        expect(mgr.activeBackgroundCount).toBe(1);
        expect(mgr.activeTierBCloudCount).toBe(1);
        expect(mgr.anchorEpochMs).toBe(t0);
        expect(mgr.rebaseEpochMs).toBe(t0);

        // Forward non-zero dt (+3600 s from t0) during playback -> invalidates mCurr materialization
        const tPlus = t0 + 3600 * 1000;
        mgr.latchSimulationTick(tPlus);
        expect(mgr.latchedSimTimeMs).toBe(tPlus);
        expect(mgr.isMCurrMaterializedAtLatchedTime).toBe(false);
        expect(() => mgr.readLatchedMCurr(0)).toThrow();

        const bgPos = mgr.getCurrentSimPosition(0);
        const bgScene = mgr.getCurrentSimScenePosition(0);
        const bgRef = propagateSecularJ2Float64Reference(recBg, 3600);
        expect(Math.hypot(bgPos.x - bgRef.x, bgPos.y - bgRef.y, bgPos.z - bgRef.z)).toBeLessThanOrEqual(0.05);
        expect(bgScene.x).toBeCloseTo(bgPos.x, 4);
        expect(bgScene.y).toBeCloseTo(bgPos.z, 4);
        expect(bgScene.z).toBeCloseTo(-bgPos.y, 4);

        // Tier (b) cloud injected at tTierB = t0 - 1800 s evaluated at tPlus = t0 + 3600 s -> dt = +5400 s from cloud epoch!
        const tbPos = mgr.getCurrentSimPosition(ORB_TIER_B_RESERVE_OFFSET);
        const tbRef = propagateSecularJ2Float64Reference(recTierB, 5400);
        expect(Math.hypot(tbPos.x - tbRef.x, tbPos.y - tbRef.y, tbPos.z - tbRef.z)).toBeLessThanOrEqual(0.05);

        // Pause transition materializes mCurr and backward rebase + non-zero negative dt matches reference
        mgr.latchSimulationTick(tPlus, { isPauseTransition: true });
        expect(mgr.isMCurrMaterializedAtLatchedTime).toBe(true);
        expect(Number.isFinite(mgr.readLatchedMCurr(0))).toBe(true);

        const tRebase = t0 + 5 * 86_400 * 1000;
        mgr.rebaseEpochFloat64(tRebase);
        expect(mgr.rebaseEpochMs).toBe(tRebase);
        const tMinus = tRebase - 2400 * 1000;
        mgr.latchSimulationTick(tMinus, { isDiscreteScrub: true });
        const bgMinus = mgr.getCurrentSimPosition(0);
        const bgMinusRef = propagateSecularJ2Float64Reference(recBg, 5 * 86_400 - 2400);
        expect(Math.hypot(bgMinus.x - bgMinusRef.x, bgMinus.y - bgMinusRef.y, bgMinus.z - bgMinusRef.z)).toBeLessThanOrEqual(0.05);

        const tbMinus = mgr.getCurrentSimPosition(ORB_TIER_B_RESERVE_OFFSET);
        const tbMinusRef = propagateSecularJ2Float64Reference(recTierB, 5 * 86_400 - 2400 + 1800);
        expect(Math.hypot(tbMinus.x - tbMinusRef.x, tbMinus.y - tbMinusRef.y, tbMinus.z - tbMinusRef.z)).toBeLessThanOrEqual(0.05);

        mgr.clearTierBCloud();
        expect(mgr.activeTierBCloudCount).toBe(0);
    });

    it('Round 2: kills id=44, id=45, id=55, id=56, id=79, id=83, and id=87', () => {
        // id=83: extractTexSourceDims ignores naturalWidth: 0 when width/height are valid
        const dims = extractTexSourceDims({ naturalWidth: 0, width: 128, height: 64 } as unknown as Parameters<typeof extractTexSourceDims>[0]);
        expect(dims?.width).toBe(128);
        expect(dims?.height).toBe(64);

        // id=79: MemoryLedger tracks VAO-scoped GL_ELEMENT_ARRAY_BUFFER (0x8893) + GL_ARRAY_BUFFER (0x8892)
        const ledger = new MemoryLedger();
        const gl = {
            RGBA: 0x1908,
            UNSIGNED_BYTE: 0x1401,
            TEXTURE_2D: 0x0de1,
            ARRAY_BUFFER: 0x8892,
            ELEMENT_ARRAY_BUFFER: 0x8893,
            TEXTURE0: 0x84c0,
            drawingBufferWidth: 0,
            drawingBufferHeight: 0,
            getContextAttributes: () => ({ antialias: false, depth: false, stencil: false }),
            bindBuffer: () => {},
            bindVertexArray: () => {},
            deleteVertexArray: () => {},
            bufferData: () => {},
            deleteBuffer: () => {},
            activeTexture: () => {},
            bindTexture: () => {},
            texImage2D: () => {},
            texStorage2D: () => {},
            generateMipmap: () => {},
            deleteTexture: () => {},
            bindRenderbuffer: () => {},
            renderbufferStorage: () => {},
            renderbufferStorageMultisample: () => {},
            deleteRenderbuffer: () => {},
        };
        const detach = ledger.attachWebGL2Context(gl as unknown as WebGL2RenderingContext);
        try {
            const vao = {};
            const ebo = {};
            const vbo = {};
            (gl.bindVertexArray as unknown as (v: object) => void)(vao);
            (gl.bindBuffer as unknown as (t: number, b: object) => void)(0x8893, ebo);
            (gl.bindBuffer as unknown as (t: number, b: object) => void)(0x8892, vbo);
            (gl.bufferData as unknown as (t: number, s: number, u: number) => void)(0x8892, 64, 0x88e4);
            (gl.bufferData as unknown as (t: number, s: number, u: number) => void)(0x8893, 8, 0x88e4);
            expect(ledger.snapshot('CONCURRENT_STEADY_STATE').gpuVboBytes).toBe(72);
            (gl.deleteBuffer as unknown as (b: object) => void)(vbo);
            (gl.deleteBuffer as unknown as (b: object) => void)(ebo);
            (gl.deleteVertexArray as unknown as (v: object) => void)(vao);
        } finally {
            detach();
        }

        // id=87: MillionStateManager rebaseEpochFloat64(t) zeroes latchedDtSplit sum when latched at t
        const mgr = new MillionStateManager();
        mgr.latchSimulationTick(1_000_000, { isDiscreteScrub: true });
        mgr.rebaseEpochFloat64(1_000_000);
        const [dtA, dtB, dtC, dtD] = mgr.latchedDtSplit;
        expect(dtA + dtB + dtC + dtD).toBe(0);

        // id=55: Fresh ConjunctionWorkerCore handleScreenPass with catalogRevision: 0 before handleSyncCatalog -> aborted === false
        const freshCore = new ConjunctionWorkerCore();
        const unwrapRes = (ret: unknown): ConjunctionWorkerResponse => {
            if (ret && typeof ret === 'object') {
                const r = ret as { response?: ConjunctionWorkerResponse; type?: string };
                if (r.response) return r.response;
                if (r.type) return ret as ConjunctionWorkerResponse;
            }
            throw new Error(`Unexpected handleScreenPass return value: ${String(ret)}`);
        };
        const freshRes = unwrapRes(
            freshCore.handleScreenPass(
                {
                    type: 'SCREEN_PASS',
                    requestId: 1,
                    catalogRevision: 0,
                    simTimeMs: Date.UTC(2026, 5, 1),
                    thresholdKm: 25,
                    lookaheadSec: 60,
                    maxAlerts: 10,
                    includeSiblingDebris: true,
                    visibilityBitset: new Uint8Array([1, 1]),
                    returnSlab: new ArrayBuffer(10 * RESULT_SLAB_BYTES_PER_ALERT),
                },
            ),
        );
        expect(freshRes.type).toBe('SCREEN_RESULT');
        if (freshRes.type === 'SCREEN_RESULT') {
            expect(freshRes.aborted).toBe(false);
        }

        // id=56: ConjunctionWorkerCore.handleScreenPass radial-velocity dot product sign where |rz*vz| > |rx*vx + ry*vy|
        const T0 = Date.UTC(2026, 5, 1, 0, 0, 0);
        const baseMeta = {
            breakupId: 'BK-R2-56',
            originParentId: '25544',
            breakupEpochMs: T0 - 30_000,
            generation: 1,
        };
        const mkRel = (pos: [number, number, number], vel: [number, number, number], name: string, id: number): WorkerCatalogEntry => {
            const tle = stateVectorToTLE(pos, vel, T0, name, id);
            return { ...toWorkerEntry(tle, 0), ...baseMeta };
        };
        // Approaching: r_rel = [+1, 0, +3], v_rel = [+0.5, 0, -1.0] -> rxy*vxy = +0.5, rz*vz = -3.0, dot = -2.5 < 0 -> alertCount === 1
        const appA = mkRel([7000, 0, 0], [0, 7.5, 0], 'R56-AA', 96101);
        const appB = mkRel([7001, 0, 3], [0.5, 7.5, -1.0], 'R56-AB', 96102);
        appB.index = 1;
        const pAA = sgp4At({ ...appA }, T0);
        const pAB = sgp4At({ ...appB }, T0);
        const appRxyVxy = (pAB.p.x - pAA.p.x) * (pAB.v.x - pAA.v.x) + (pAB.p.y - pAA.p.y) * (pAB.v.y - pAA.v.y);
        const appRzVz = (pAB.p.z - pAA.p.z) * (pAB.v.z - pAA.v.z);
        expect(appRxyVxy * appRzVz).toBeLessThan(0);
        expect(Math.abs(appRzVz)).toBeGreaterThan(Math.abs(appRxyVxy));
        expect(appRxyVxy + appRzVz).toBeLessThan(0);

        const c56 = new ConjunctionWorkerCore();
        c56.handleSyncCatalog(1, [appA, appB]);
        const appRes = unwrapRes(
            c56.handleScreenPass(
                {
                    type: 'SCREEN_PASS',
                    requestId: 1,
                    catalogRevision: 1,
                    simTimeMs: T0,
                    thresholdKm: 15,
                    lookaheadSec: 0,
                    maxAlerts: 10,
                    includeSiblingDebris: true,
                    visibilityBitset: new Uint8Array([1, 1]),
                    returnSlab: new ArrayBuffer(10 * RESULT_SLAB_BYTES_PER_ALERT),
                },
            ),
        );
        expect(appRes.type === 'SCREEN_RESULT' && appRes.alertCount).toBe(1);

        // Receding: r_rel = [+1, 0, +3], v_rel = [-0.5, 0, +1.0] -> rxy*vxy = -0.5, rz*vz = +3.0, dot = +2.5 > 0 -> alertCount === 0 (post-birth guard)
        const recA = mkRel([7000, 0, 0], [0, 7.5, 0], 'R56-RA', 96103);
        const recB = mkRel([7001, 0, 3], [-0.5, 7.5, 1.0], 'R56-RB', 96104);
        recB.index = 1;
        const pRA = sgp4At({ ...recA }, T0);
        const pRB = sgp4At({ ...recB }, T0);
        const recRxyVxy = (pRB.p.x - pRA.p.x) * (pRB.v.x - pRA.v.x) + (pRB.p.y - pRA.p.y) * (pRB.v.y - pRA.v.y);
        const recRzVz = (pRB.p.z - pRA.p.z) * (pRB.v.z - pRA.v.z);
        expect(recRxyVxy * recRzVz).toBeLessThan(0);
        expect(Math.abs(recRzVz)).toBeGreaterThan(Math.abs(recRxyVxy));
        expect(recRxyVxy + recRzVz).toBeGreaterThan(0);

        c56.handleSyncCatalog(2, [recA, recB]);
        const recRes = unwrapRes(
            c56.handleScreenPass(
                {
                    type: 'SCREEN_PASS',
                    requestId: 2,
                    catalogRevision: 2,
                    simTimeMs: T0,
                    thresholdKm: 15,
                    lookaheadSec: 0,
                    maxAlerts: 10,
                    includeSiblingDebris: true,
                    visibilityBitset: new Uint8Array([1, 1]),
                    returnSlab: new ArrayBuffer(10 * RESULT_SLAB_BYTES_PER_ALERT),
                },
            ),
        );
        expect(recRes.type === 'SCREEN_RESULT' && recRes.alertCount).toBe(0);

        // id=45: evaluateCandidatePair tightens ctx.pruneThresholdKm when undefined and never loosens above 5
        const baseCtx = {
            satellites: [
                { ...appA, name: 'EP-A', catalogNo: '96201', satId: 96201 },
                { ...appB, name: 'EP-B', catalogNo: '96202', satId: 96202 },
            ],
            positions: new Float64Array([7000, 0, 0, 7010, 0, 0]),
            velocities: new Float64Array([0, 7.5, 0, 0, 7.5, 0]),
            slicePos: new Float64Array([7000, 0, 0, 7010, 0, 0]),
            sliceVel: new Float64Array([0, 7.5, 0, 0, 7.5, 0]),
            slice: { localStartSec: 0, localEndSec: 0, midpointSec: 0 },
            thresholdKm: 50,
            lookaheadSec: 0,
            tauMax: 0,
            refineWithSgp4: false,
            simTimeMs: T0,
            includeSiblingDebris: true,
            maxAlerts: 1,
            pruneThresholdKm: undefined as number | undefined,
            seenPairs: new Set<string>(),
            bestByPair: new Map(),
            events: [] as Array<unknown>,
        };
        evaluateCandidatePair(0, 1, baseCtx as never);
        expect(baseCtx.pruneThresholdKm).toBeCloseTo(10 + 1e-6, 9);

        const tightCtx = {
            ...baseCtx,
            positions: new Float64Array([7000, 0, 0, 7020, 0, 0]),
            slicePos: new Float64Array([7000, 0, 0, 7020, 0, 0]),
            pruneThresholdKm: 5 as number | undefined,
            seenPairs: new Set<string>(),
            bestByPair: new Map(),
            events: [] as Array<unknown>,
        };
        evaluateCandidatePair(0, 1, tightCtx as never);
        expect(tightCtx.pruneThresholdKm).toBe(5);

        // id=44: computeCandidateLowerBoundKm with bvz^2 > bvx^2 + bvy^2 above 5800 km floor
        const lbPos = new Float64Array([7000, 0, 0, 7200, 0, 0]);
        const lbVel = new Float64Array([0, 7.5, 0, 0, 0, 7.5]);
        const lbSlice = {
            localStartSec: 0,
            localEndSec: 10,
            midpointSec: 5,
            tauMin: -5,
            tauMax: 10,
            tauHalf: 5,
        };
        const lb = computeCandidateLowerBoundKm(
            0,
            1,
            lbPos,
            lbVel,
            lbSlice as never,
            20,
            15,
            true,
        );
        expect(Number.isFinite(lb)).toBe(true);
        expect(lb).toBeGreaterThan(0);
    });
});
