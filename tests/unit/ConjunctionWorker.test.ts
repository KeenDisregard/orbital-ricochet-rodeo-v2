import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
    RESULT_SLAB_STRIDE_F64,
    RESULT_SLAB_BYTES_PER_ALERT,
    handleConjunctionWorkerMessage,
    type ConjunctionWorkerResponse,
    type WorkerCatalogEntry,
} from '../../src/services/conjunction.worker';
import { yieldToMainThread } from '../../src/services/conjunctionAsync';
import { ConjunctionWorkerClient } from '../../src/services/ConjunctionWorkerClient';
import { mergeShardResults } from '../../src/services/conjunctionWorkerClientHelpers';
import { stateVectorToTLE } from '../../src/services/KesslerCascadeEngine';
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
    };
}

describe('ConjunctionWorker Core, Ping-Pong Slab, Chunking, & Fencing (DSDS-4-01 §5, DEF-056, DEF-057)', () => {
    it('exports 192-byte / 24-float64 resultSlab constants and executes SYNC_CATALOG + SCREEN_PASS safely in Node', () => {
        expect(RESULT_SLAB_STRIDE_F64).toBe(24);
        expect(RESULT_SLAB_BYTES_PER_ALERT).toBe(192);

        const T0 = Date.UTC(2026, 5, 1, 0, 0, 0);
        const r = EARTH_RADIUS_KM + 500;
        const vCirc = Math.sqrt(MU / r);
        const satA = stateVectorToTLE([r, 0, 0], [0, vCirc, 0], T0 + 60_000, 'CW-A', 91501);
        const satB = stateVectorToTLE([r, 0, 0], [1.2, vCirc * 0.9, 0.8], T0 + 60_000, 'CW-B', 91502);

        const entries = [toWorkerEntry(satA, 0), toWorkerEntry(satB, 1)];
        const replies: ConjunctionWorkerResponse[] = [];
        const postReply = (res: ConjunctionWorkerResponse) => replies.push(res);

        handleConjunctionWorkerMessage({ type: 'SYNC_CATALOG', catalogRevision: 1, entries }, postReply);

        const vis = new Uint8Array([1, 1]);
        const slab = new ArrayBuffer(10 * RESULT_SLAB_BYTES_PER_ALERT);
        handleConjunctionWorkerMessage(
            {
                type: 'SCREEN_PASS',
                requestId: 1,
                catalogRevision: 1,
                simTimeMs: T0,
                thresholdKm: 25,
                lookaheadSec: 120,
                maxAlerts: 10,
                includeSiblingDebris: true,
                visibilityBitset: vis,
                returnSlab: slab,
            },
            postReply,
        );

        expect(replies.length).toBe(1);
        const res = replies[0];
        expect(res.type).toBe('SCREEN_RESULT');
        if (res.type === 'SCREEN_RESULT') {
            expect(res.aborted).toBe(false);
            expect(res.catalogRevision).toBe(1);
            expect(res.requestId).toBe(1);
            expect(res.alertCount).toBeGreaterThanOrEqual(1);
            expect(res.resultSlab.byteLength).toBe(10 * RESULT_SLAB_BYTES_PER_ALERT);

            const view = new Float64Array(res.resultSlab);
            const idxA = view[0];
            const idxB = view[1];
            expect(idxA).not.toBe(idxB); // idxA === idxB exclusion
            expect(view[3]).toBeLessThanOrEqual(25); // missDistanceKm
            expect(view[4]).toBeGreaterThanOrEqual(0); // timeToClosestSec
            expect(view[5]).toBeGreaterThan(0); // relativeSpeedKmS
            // 6-DOF TCA vectors at [12..23] must be finite
            for (let k = 12; k < 24; k++) {
                expect(Number.isFinite(view[k])).toBe(true);
            }
        }
    });

    it('supports lookaheadSec > 200 s macro-window chunking and skips decayed/invalid TLEs (NaN emission)', () => {
        const T0 = Date.UTC(2026, 5, 1, 0, 0, 0);
        const r = EARTH_RADIUS_KM + 500;
        const vCirc = Math.sqrt(MU / r);
        const satA = stateVectorToTLE([r, 0, 0], [0, vCirc, 0], T0 + 250_000, 'CHUNK-A', 91601);
        const satB = stateVectorToTLE([r, 0, 0], [1.0, vCirc * 0.92, 0.7], T0 + 250_000, 'CHUNK-B', 91602);
        const decayed: TLE = {
            name: 'DECAYED-X',
            catalogNo: '88888',
            satId: 88888,
            line1: '1 88888U          80275.98708465  .00073094  13844-3  66816-4 0     9',
            line2: '2 88888  72.8435 115.9689 0086731  52.6988 110.5714 16.05824518   103',
        };

        const entries = [toWorkerEntry(satA, 0), toWorkerEntry(satB, 1), toWorkerEntry(decayed, 2)];
        const replies: ConjunctionWorkerResponse[] = [];
        const postReply = (res: ConjunctionWorkerResponse) => replies.push(res);

        handleConjunctionWorkerMessage({ type: 'SYNC_CATALOG', catalogRevision: 2, entries }, postReply);
        handleConjunctionWorkerMessage(
            {
                type: 'SCREEN_PASS',
                requestId: 2,
                catalogRevision: 2,
                simTimeMs: T0,
                thresholdKm: 25,
                lookaheadSec: 360, // > 200 s triggers contiguous 180 s macro-window chunking
                maxAlerts: 10,
                includeSiblingDebris: true,
                visibilityBitset: new Uint8Array([1, 1, 1]),
                returnSlab: new ArrayBuffer(10 * RESULT_SLAB_BYTES_PER_ALERT),
            },
            postReply,
        );

        expect(replies.length).toBe(1);
        const res = replies[0];
        expect(res.type).toBe('SCREEN_RESULT');
        if (res.type === 'SCREEN_RESULT') {
            expect(res.alertCount).toBeGreaterThanOrEqual(1);
            const view = new Float64Array(res.resultSlab);
            expect(view[4]).toBeGreaterThan(200);
            expect(view[4]).toBeLessThanOrEqual(360);
            // Decayed sat index 2 must never appear in alerts
            for (let a = 0; a < res.alertCount; a++) {
                expect(view[a * 24 + 0]).not.toBe(2);
                expect(view[a * 24 + 1]).not.toBe(2);
            }
        }
    });

    it('uses 1.01x dynamic v_rel_max margin producing cellStep >= 3 at 50 km threshold', () => {
        const T0 = Date.UTC(2026, 5, 1, 0, 0, 0);
        const r = EARTH_RADIUS_KM + 500;
        const vCirc = Math.sqrt(MU / r);
        const satA = stateVectorToTLE([r, 0, 0], [0, vCirc, 0], T0, 'VR-A', 91701);
        const satB = stateVectorToTLE([r + 100, 0, 0], [0, vCirc, 0], T0, 'VR-B', 91702);

        const replies: ConjunctionWorkerResponse[] = [];
        handleConjunctionWorkerMessage(
            { type: 'SYNC_CATALOG', catalogRevision: 3, entries: [toWorkerEntry(satA, 0), toWorkerEntry(satB, 1)] },
            (r) => replies.push(r),
        );
        handleConjunctionWorkerMessage(
            {
                type: 'SCREEN_PASS',
                requestId: 3,
                catalogRevision: 3,
                simTimeMs: T0,
                thresholdKm: 50,
                lookaheadSec: 10,
                maxAlerts: 10,
                includeSiblingDebris: true,
                visibilityBitset: new Uint8Array([1, 1]),
                returnSlab: new ArrayBuffer(10 * RESULT_SLAB_BYTES_PER_ALERT),
            },
            (r) => replies.push(r),
        );
        const res = replies[0];
        expect(res.type).toBe('SCREEN_RESULT');
        if (res.type === 'SCREEN_RESULT') {
            // Midpoint knot indexing over 10 s interval (±5 s): 20.716816 * 5 + 50 = 153.584 km minimum reach
            expect(res.effectiveBroadPhaseKm).toBeGreaterThanOrEqual(153.5);
        }
    });

    it('emits SCREEN_ERROR with -1 fallback IDs and err.message on thrown errors, and honors visibilityBitset === 0', () => {
        const T0 = Date.UTC(2026, 5, 1, 0, 0, 0);
        const r = EARTH_RADIUS_KM + 500;
        const vCirc = Math.sqrt(MU / r);
        const satA = stateVectorToTLE([r, 0, 0], [0, vCirc, 0], T0 + 60_000, 'VIS-A', 91751);
        const satB = stateVectorToTLE([r, 0, 0], [1.2, vCirc * 0.9, 0.8], T0 + 60_000, 'VIS-B', 91752);

        const replies: ConjunctionWorkerResponse[] = [];
        handleConjunctionWorkerMessage(
            { type: 'SYNC_CATALOG', catalogRevision: 10, entries: [toWorkerEntry(satA, 0), toWorkerEntry(satB, 1)] },
            (rep) => replies.push(rep),
        );

        // Visibility bitset hides sat 1 -> 0 alerts
        handleConjunctionWorkerMessage(
            {
                type: 'SCREEN_PASS',
                requestId: 101,
                catalogRevision: 10,
                simTimeMs: T0,
                thresholdKm: 25,
                lookaheadSec: 120,
                maxAlerts: 10,
                includeSiblingDebris: false,
                visibilityBitset: new Uint8Array([1, 0]),
                returnSlab: new ArrayBuffer(10 * RESULT_SLAB_BYTES_PER_ALERT),
            },
            (rep) => replies.push(rep),
        );
        expect(replies[0].type).toBe('SCREEN_RESULT');
        if (replies[0].type === 'SCREEN_RESULT') {
            expect(replies[0].alertCount).toBe(0);
        }

        // Stale catalogRevision -> aborted
        replies.length = 0;
        handleConjunctionWorkerMessage(
            {
                type: 'SCREEN_PASS',
                requestId: 102,
                catalogRevision: 9,
                simTimeMs: T0,
                thresholdKm: 25,
                lookaheadSec: 60,
                maxAlerts: 10,
                includeSiblingDebris: false,
                visibilityBitset: new Uint8Array([1, 1]),
                returnSlab: new ArrayBuffer(10 * RESULT_SLAB_BYTES_PER_ALERT),
            },
            (rep) => replies.push(rep),
        );
        expect(replies[0].type).toBe('SCREEN_RESULT');
        if (replies[0].type === 'SCREEN_RESULT') {
            expect(replies[0].aborted).toBe(true);
            expect(replies[0].alertCount).toBe(0);
        }

        // Error path with missing requestId/catalogRevision on SCREEN_PASS
        replies.length = 0;
        handleConjunctionWorkerMessage(
            {
                type: 'SCREEN_PASS',
                thresholdKm: -5,
                lookaheadSec: 60,
                maxAlerts: 10,
                includeSiblingDebris: true,
                visibilityBitset: new Uint8Array([1, 1]),
                returnSlab: new ArrayBuffer(10 * RESULT_SLAB_BYTES_PER_ALERT),
            } as unknown as Parameters<typeof handleConjunctionWorkerMessage>[0],
            (rep) => replies.push(rep),
        );
        expect(replies[0].type).toBe('SCREEN_ERROR');
        if (replies[0].type === 'SCREEN_ERROR') {
            expect(replies[0].message.length).toBeGreaterThan(0);
            expect(replies[0].message.startsWith('RangeError:')).toBe(false);
            expect(replies[0].message.startsWith('Error:')).toBe(false);
        }
    });

    describe('ConjunctionWorkerClient fencing & SCREEN_ERROR slab recovery', () => {
        const origWorker = globalThis.Worker;
        let mockWorkers: Array<{
            onmessage: ((ev: MessageEvent) => void) | null;
            onerror: ((ev: ErrorEvent) => void) | null;
            messages: Array<Record<string, unknown>>;
            postMessage: (msg: Record<string, unknown>) => void;
            terminate: () => void;
        }> = [];

        beforeEach(() => {
            mockWorkers = [];
            class MockConjunctionWorker {
                onmessage: ((ev: MessageEvent) => void) | null = null;
                onerror: ((ev: ErrorEvent) => void) | null = null;
                messages: Array<Record<string, unknown>> = [];
                constructor() {
                    mockWorkers.push(this);
                }
                postMessage(msg: Record<string, unknown>) {
                    this.messages.push(msg);
                }
                terminate() {}
            }
            globalThis.Worker = MockConjunctionWorker as unknown as typeof Worker;
        });

        afterEach(() => {
            globalThis.Worker = origWorker;
        });

        it('recovers ping-pong slab on SCREEN_ERROR without deadlocking on subsequent passes', async () => {
            const client = new ConjunctionWorkerClient({ maxShardWorkers: 1 });
            const T0 = Date.UTC(2026, 5, 1, 0, 0, 0);
            const r = EARTH_RADIUS_KM + 500;
            const vCirc = Math.sqrt(MU / r);
            const satA = stateVectorToTLE([r, 0, 0], [0, vCirc, 0], T0, 'CLI-A', 91801);
            const satB = stateVectorToTLE([r + 2, 0, 0], [0, vCirc, 0.1], T0, 'CLI-B', 91802);
            const satC = stateVectorToTLE([r + 4, 0, 0], [0, vCirc, 0.2], T0, 'CLI-C', 91803);
            const satD = stateVectorToTLE([r + 6, 0, 0], [0, vCirc, 0.3], T0, 'CLI-D', 91804);

            const rev = client.syncCatalog([satA, satB, satC, satD], () => 'LEO');
            expect(rev).toBe(1);
            expect(client.catalogRevision).toBe(1);
            expect(mockWorkers.length).toBeGreaterThanOrEqual(1);

            const w = mockWorkers[0];
            const catalogSnapshot = [satA, satB, satC, satD];
            const passOpts = {
                simTimeMs: T0,
                thresholdKm: 25,
                lookaheadSec: 60,
                maxAlerts: 10,
                includeSiblingDebris: true,
                visibilityBitset: new Uint8Array([1, 1, 1, 1]),
            };

            // Trigger first screen pass and reply with SCREEN_ERROR -> recovers slab without deadlock
            const p1 = client.requestScreenPass(passOpts, catalogSnapshot);
            const pass1 = w.messages.find((m) => m.type === 'SCREEN_PASS')!;
            expect(pass1).toBeDefined();
            const slab1 = pass1.returnSlab as ArrayBuffer;
            expect(slab1.byteLength).toBeGreaterThan(0);

            w.onmessage?.({
                data: {
                    type: 'SCREEN_ERROR',
                    requestId: pass1.requestId,
                    catalogRevision: pass1.catalogRevision,
                    message: 'simulated worker error',
                    resultSlab: slab1,
                },
            } as MessageEvent);

            await expect(p1).rejects.toThrow('simulated worker error');

            // Second screen pass must NOT deadlock and must receive a valid slab
            const p2 = client.requestScreenPass(passOpts, catalogSnapshot);
            const pass2 = w.messages.filter((m) => m.type === 'SCREEN_PASS')[1];
            expect(pass2).toBeDefined();
            const slab2 = pass2.returnSlab as ArrayBuffer;
            expect(slab2.byteLength).toBeGreaterThan(0);

            // Matching reply with 3 populated alerts (severityRank 0/1/2) resolves pass2 cleanly
            const f64 = new Float64Array(slab2);
            const writeAlert = (slot: number, a: number, b: number, miss: number, tca: number, rank: number) => {
                const base = slot * RESULT_SLAB_STRIDE_F64;
                f64[base + 0] = a;
                f64[base + 1] = b;
                f64[base + 2] = rank;
                f64[base + 3] = miss;
                f64[base + 4] = tca;
                f64[base + 5] = 7.5;
            };
            writeAlert(0, 0, 1, 2.0, 10.0, 0);
            writeAlert(1, 1, 2, 10.0, 20.0, 1);
            writeAlert(2, 2, 3, 22.0, 30.0, 2);

            w.onmessage?.({
                data: {
                    type: 'SCREEN_RESULT',
                    requestId: pass2.requestId,
                    catalogRevision: pass2.catalogRevision,
                    alertCount: 3,
                    aborted: false,
                    candidatePairs: 3,
                    effectiveBroadPhaseKm: 25,
                    elapsedMs: 1,
                    resultSlab: slab2,
                },
            } as MessageEvent);

            const res2 = await p2;
            expect(res2).not.toBeNull();
            expect(res2!.aborted).not.toBe(true);
            expect(res2!.events.length).toBe(3);
            expect(res2!.events[0].severity).toBe('CRITICAL');
            expect(res2!.events[1].severity).toBe('WARNING');
            expect(res2!.events[2].severity).toBe('ADVISORY');
            expect(res2!.effectiveBroadPhaseKm).toBe(25);

            // abortInFlight() safely fences pending pass
            expect(() => client.abortInFlight()).not.toThrow();
            client.terminate();
        });

        it('merges multi-shard results ordered strictly by severity first, then missDistanceKm (kills #48)', async () => {
            const client = new ConjunctionWorkerClient({ maxShardWorkers: 2 });
            const T0 = Date.UTC(2026, 5, 1, 0, 0, 0);
            const r = EARTH_RADIUS_KM + 500;
            const vCirc = Math.sqrt(MU / r);
            const satA = stateVectorToTLE([r, 0, 0], [0, vCirc, 0], T0, 'MRG-A', 92101);
            const satB = stateVectorToTLE([r + 1, 0, 0], [0, vCirc, 0.05], T0, 'MRG-B', 92102);
            const satC = stateVectorToTLE([r + 2, 0, 0], [0, vCirc, 0.1], T0, 'MRG-C', 92103);
            const satD = stateVectorToTLE([r + 3, 0, 0], [0, vCirc, 0.15], T0, 'MRG-D', 92104);
            const catalogSnapshot = [satA, satB, satC, satD];

            client.syncCatalog(catalogSnapshot, () => 'LEO');
            expect(mockWorkers.length).toBeGreaterThanOrEqual(1);

            const passPromise = client.requestScreenPass(
                {
                    simTimeMs: T0,
                    thresholdKm: 30,
                    lookaheadSec: 60,
                    maxAlerts: 10,
                    includeSiblingDebris: true,
                    visibilityBitset: new Uint8Array([1, 1, 1, 1]),
                },
                catalogSnapshot,
            );

            const writeAlert = (slab: ArrayBuffer, slot: number, a: number, b: number, miss: number, tca: number, rank: number) => {
                const f64 = new Float64Array(slab);
                const base = slot * RESULT_SLAB_STRIDE_F64;
                f64[base + 0] = a;
                f64[base + 1] = b;
                f64[base + 2] = rank;
                f64[base + 3] = miss;
                f64[base + 4] = tca;
                f64[base + 5] = 7.5;
            };

            const dispatched = mockWorkers
                .map((w) => ({ w, msg: w.messages.find((m) => m.type === 'SCREEN_PASS') }))
                .filter((x): x is { w: (typeof mockWorkers)[number]; msg: Record<string, unknown> } => Boolean(x.msg));
            expect(dispatched.length).toBeGreaterThanOrEqual(1);

            dispatched.forEach(({ w, msg }, idx) => {
                const slab = msg.returnSlab as ArrayBuffer;
                let count = 0;
                if (dispatched.length === 1) {
                    writeAlert(slab, 0, 0, 1, 5.0, 10.0, 1); // WARNING, smaller miss
                    writeAlert(slab, 1, 1, 2, 2.0, 15.0, 1); // WARNING, smallest miss
                    writeAlert(slab, 2, 2, 3, 20.0, 20.0, 0); // CRITICAL, larger miss
                    count = 3;
                } else if (idx === 0) {
                    writeAlert(slab, 0, 0, 1, 5.0, 10.0, 1); // WARNING, 5.0 km
                    writeAlert(slab, 1, 1, 2, 2.0, 15.0, 1); // WARNING, 2.0 km
                    count = 2;
                } else if (idx === 1) {
                    writeAlert(slab, 0, 2, 3, 20.0, 20.0, 0); // CRITICAL, 20.0 km (larger than WARNINGs)
                    count = 1;
                }
                w.onmessage?.({
                    data: {
                        type: 'SCREEN_RESULT',
                        requestId: msg.requestId,
                        catalogRevision: msg.catalogRevision,
                        alertCount: count,
                        aborted: false,
                        candidatePairs: count,
                        effectiveBroadPhaseKm: 30,
                        elapsedMs: 1,
                        resultSlab: slab,
                    },
                } as MessageEvent);
            });

            const res = await passPromise;
            expect(res).not.toBeNull();
            expect(res!.events.length).toBe(3);
            // Severity order derived by client (CRITICAL < WARNING < ADVISORY), ties broken by missDistanceKm
            const sevOrder: Record<string, number> = { CRITICAL: 0, WARNING: 1, ADVISORY: 2, NOMINAL: 2 };
            for (let i = 1; i < res!.events.length; i++) {
                const prevRank = sevOrder[res!.events[i - 1].severity];
                const currRank = sevOrder[res!.events[i].severity];
                expect(currRank).toBeGreaterThanOrEqual(prevRank);
                if (currRank === prevRank) {
                    expect(res!.events[i].missDistanceKm).toBeGreaterThanOrEqual(res!.events[i - 1].missDistanceKm);
                }
            }
            expect(res!.events[0].severity).toBe('CRITICAL');
            expect(res!.events[0].missDistanceKm).toBeCloseTo(2.0, 6);
            expect(res!.events[1].missDistanceKm).toBeCloseTo(5.0, 6);
            expect(res!.events[2].missDistanceKm).toBeCloseTo(20.0, 6);

            client.terminate();
        });
    });

    it('SET_CA_PACK error posts SCREEN_ERROR with requestId -1, catalogRevision -1, and raw err.message (kills #31, #32, #33)', () => {
        const replies: ConjunctionWorkerResponse[] = [];
        handleConjunctionWorkerMessage(
            {
                type: 'SET_CA_PACK',
                caPackBuffer: new ArrayBuffer(4),
                buffer: new ArrayBuffer(4),
            } as unknown as Parameters<typeof handleConjunctionWorkerMessage>[0],
            (res) => replies.push(res),
        );
        expect(replies.length).toBe(1);
        const err = replies[0];
        expect(err.type).toBe('SCREEN_ERROR');
        if (err.type === 'SCREEN_ERROR') {
            expect(err.requestId).toBe(-1);
            expect(err.catalogRevision).toBe(-1);
            const msg = err.message ?? '';
            expect(msg.length).toBeGreaterThan(0);
            expect(msg.startsWith('Error: ')).toBe(false);
            expect(msg.startsWith('RangeError: ')).toBe(false);
        }
    });

    it('conjunctionWorkerCore orders alerts strictly CRITICAL < WARNING < ADVISORY and clamps negative mean motion (kills #49, #50, #51)', () => {
        const T0 = Date.UTC(2026, 5, 1, 0, 0, 0);
        const r = EARTH_RADIUS_KM + 500;
        const vCirc = Math.sqrt(MU / r);
        const satA = stateVectorToTLE([r, 0, 0], [0, vCirc, 0], T0 + 30_000, 'ORD-A', 92201);
        const satB = stateVectorToTLE([r + 0.5, 0, 0], [0, vCirc, 0], T0 + 30_000, 'ORD-B', 92202); // ~0.5 km (CRITICAL)
        const satC = stateVectorToTLE([r + 8, 0, 0], [0, vCirc, 0], T0 + 30_000, 'ORD-C', 92203);   // ~8 km (WARNING)
        const satD = stateVectorToTLE([r + 22, 0, 0], [0, vCirc, 0], T0 + 30_000, 'ORD-D', 92204);  // ~22 km (ADVISORY)

        const entries = [toWorkerEntry(satD, 0), toWorkerEntry(satC, 1), toWorkerEntry(satB, 2), toWorkerEntry(satA, 3)];
        const replies: ConjunctionWorkerResponse[] = [];
        handleConjunctionWorkerMessage({ type: 'SYNC_CATALOG', catalogRevision: 55, entries }, (res) => replies.push(res));
        handleConjunctionWorkerMessage(
            {
                type: 'SCREEN_PASS',
                requestId: 55,
                catalogRevision: 55,
                simTimeMs: T0,
                thresholdKm: 30,
                lookaheadSec: 60,
                maxAlerts: 10,
                includeSiblingDebris: true,
                visibilityBitset: new Uint8Array([1, 1, 1, 1]),
                returnSlab: new ArrayBuffer(10 * RESULT_SLAB_BYTES_PER_ALERT),
            },
            (res) => replies.push(res),
        );
        expect(replies.length).toBe(1);
        const res = replies[0];
        expect(res.type).toBe('SCREEN_RESULT');
        if (res.type === 'SCREEN_RESULT') {
            expect(res.alertCount).toBeGreaterThanOrEqual(3);
            const f64 = new Float64Array(res.resultSlab);
            const misses: number[] = [];
            const field2: number[] = [];
            for (let i = 0; i < res.alertCount; i++) {
                field2.push(f64[i * RESULT_SLAB_STRIDE_F64 + 2]);
                misses.push(f64[i * RESULT_SLAB_STRIDE_F64 + 3]);
            }
            for (let i = 1; i < res.alertCount; i++) {
                expect(field2[i]).toBeGreaterThanOrEqual(field2[i - 1]);
            }
            // Verify CRITICAL (< 5 km), WARNING (5..15 km), and ADVISORY/NOMINAL (>= 15 km) are all present and ordered
            expect(misses.some((m) => m < 5)).toBe(true);
            expect(misses.some((m) => m >= 5 && m < 15)).toBe(true);
            expect(misses.some((m) => m >= 15)).toBe(true);
            const bucketOf = (m: number) => (m < 5 ? 0 : m < 15 ? 1 : 2);
            for (let i = 1; i < misses.length; i++) {
                expect(bucketOf(misses[i])).toBeGreaterThanOrEqual(bucketOf(misses[i - 1]));
            }
            // Negative mean motion entry isolated in its own catalog must yield 0 perigee speed
            // so lookaheadSec=60 produces the exact same effectiveBroadPhaseKm as lookaheadSec=0 (kills #51)
            const negNoEntry: WorkerCatalogEntry = {
                index: 0,
                name: 'NEG-NO',
                catalogNo: '92299',
                line1: '1 92299U 26001A   26152.00000000  .00000000  00000-0  00000-0 0  9999',
                line2: '2 92299  51.6442 207.2808 0002769 310.2227 154.5126 -1.00000000    10',
                orbitType: 'LEO',
            };
            const negReplies: ConjunctionWorkerResponse[] = [];
            handleConjunctionWorkerMessage(
                { type: 'SYNC_CATALOG', catalogRevision: 56, entries: [negNoEntry] },
                (x) => negReplies.push(x),
            );
            handleConjunctionWorkerMessage(
                {
                    type: 'SCREEN_PASS',
                    requestId: 56,
                    catalogRevision: 56,
                    simTimeMs: T0,
                    thresholdKm: 30,
                    lookaheadSec: 0,
                    maxAlerts: 10,
                    includeSiblingDebris: true,
                    visibilityBitset: new Uint8Array([1]),
                    returnSlab: new ArrayBuffer(10 * RESULT_SLAB_BYTES_PER_ALERT),
                },
                (x) => negReplies.push(x),
            );
            handleConjunctionWorkerMessage(
                {
                    type: 'SCREEN_PASS',
                    requestId: 57,
                    catalogRevision: 56,
                    simTimeMs: T0,
                    thresholdKm: 30,
                    lookaheadSec: 60,
                    maxAlerts: 10,
                    includeSiblingDebris: true,
                    visibilityBitset: new Uint8Array([1]),
                    returnSlab: new ArrayBuffer(10 * RESULT_SLAB_BYTES_PER_ALERT),
                },
                (x) => negReplies.push(x),
            );
            expect(negReplies.length).toBe(2);
            const negRes0 = negReplies[0];
            const negRes60 = negReplies[1];
            expect(negRes0.type).toBe('SCREEN_RESULT');
            expect(negRes60.type).toBe('SCREEN_RESULT');
            if (negRes0.type === 'SCREEN_RESULT' && negRes60.type === 'SCREEN_RESULT') {
                expect(negRes60.effectiveBroadPhaseKm).toBeCloseTo(negRes0.effectiveBroadPhaseKm, 6);
            }
        }
    });

    it('yieldToMainThread calls requestAnimationFrame when visible (kills #36)', async () => {
        const origRaf = globalThis.requestAnimationFrame;
        const origDoc = globalThis.document;
        let rafCalls = 0;
        globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
            rafCalls++;
            cb(0);
            return 1;
        }) as typeof requestAnimationFrame;
        Object.defineProperty(globalThis, 'document', {
            value: { visibilityState: 'visible' },
            configurable: true,
        });
        try {
            await yieldToMainThread();
            expect(rafCalls).toBeGreaterThanOrEqual(1);
        } finally {
            globalThis.requestAnimationFrame = origRaf;
            Object.defineProperty(globalThis, 'document', {
                value: origDoc,
                configurable: true,
            });
        }
    });

    it('packs exact 6-DOF TCA vectors matching missDistanceKm and relativeSpeedKmS, and handles empty catalog / zero visibility / maxAlerts truncation', () => {
        const T0 = Date.UTC(2026, 5, 1, 0, 0, 0);
        const r = EARTH_RADIUS_KM + 500;
        const vCirc = Math.sqrt(MU / r);
        const satA = stateVectorToTLE([r, 0, 0], [0, vCirc, 0], T0 + 40_000, 'VEC-A', 93101);
        const satB = stateVectorToTLE([r + 1.5, 0, 0], [0.8, vCirc * 0.92, 0.6], T0 + 40_000, 'VEC-B', 93102);

        const replies: ConjunctionWorkerResponse[] = [];
        handleConjunctionWorkerMessage(
            { type: 'SYNC_CATALOG', catalogRevision: 70, entries: [toWorkerEntry(satA, 0), toWorkerEntry(satB, 1)] },
            (res) => replies.push(res),
        );
        handleConjunctionWorkerMessage(
            {
                type: 'SCREEN_PASS',
                requestId: 70,
                catalogRevision: 70,
                simTimeMs: T0,
                thresholdKm: 15,
                lookaheadSec: 80,
                maxAlerts: 1,
                includeSiblingDebris: true,
                visibilityBitset: new Uint8Array([1, 1]),
                returnSlab: new ArrayBuffer(4 * RESULT_SLAB_BYTES_PER_ALERT),
            },
            (res) => replies.push(res),
        );

        expect(replies.length).toBe(1);
        const res = replies[0];
        expect(res.type).toBe('SCREEN_RESULT');
        if (res.type === 'SCREEN_RESULT') {
            expect(res.aborted).toBe(false);
            expect(res.alertCount).toBe(1);
            const v = new Float64Array(res.resultSlab);
            const miss = v[3];
            const tca = v[4];
            const relSpd = v[5];
            expect(miss).toBeLessThanOrEqual(15);
            expect(tca).toBeGreaterThanOrEqual(0);
            expect(tca).toBeLessThanOrEqual(80);
            // 6-DOF TCA primary [12..17] and secondary [18..23] must agree with missDistanceKm & relativeSpeedKmS
            const distFromVectors = Math.hypot(v[12] - v[18], v[13] - v[19], v[14] - v[20]);
            const spdFromVectors = Math.hypot(v[15] - v[21], v[16] - v[22], v[17] - v[23]);
            expect(distFromVectors).toBeCloseTo(miss, 4);
            expect(spdFromVectors).toBeCloseTo(relSpd, 4);
        }

        // Empty catalog resets state cleanly and returns 0 alerts
        replies.length = 0;
        handleConjunctionWorkerMessage({ type: 'SYNC_CATALOG', catalogRevision: 71, entries: [] }, (r2) => replies.push(r2));
        handleConjunctionWorkerMessage(
            {
                type: 'SCREEN_PASS',
                requestId: 71,
                catalogRevision: 71,
                simTimeMs: T0,
                thresholdKm: 15,
                lookaheadSec: 80,
                maxAlerts: 10,
                includeSiblingDebris: true,
                visibilityBitset: new Uint8Array(0),
                returnSlab: new ArrayBuffer(4 * RESULT_SLAB_BYTES_PER_ALERT),
            },
            (r2) => replies.push(r2),
        );
        expect(replies.length).toBe(1);
        expect(replies[0].type).toBe('SCREEN_RESULT');
        if (replies[0].type === 'SCREEN_RESULT') {
            expect(replies[0].aborted).toBe(false);
            expect(replies[0].alertCount).toBe(0);
        }
    });

    it('ConjunctionWorkerClient ignores stale requestId/catalogRevision replies and handles aborted SCREEN_RESULT', async () => {
        const origWorker = globalThis.Worker;
        const spawned: Array<{
            onmessage: ((ev: MessageEvent) => void) | null;
            onerror: ((ev: ErrorEvent) => void) | null;
            messages: Array<Record<string, unknown>>;
            postMessage: (msg: Record<string, unknown>) => void;
            terminate: () => void;
        }> = [];
        class FakeWorker {
            onmessage: ((ev: MessageEvent) => void) | null = null;
            onerror: ((ev: ErrorEvent) => void) | null = null;
            messages: Array<Record<string, unknown>> = [];
            constructor() {
                spawned.push(this);
            }
            postMessage(msg: Record<string, unknown>) {
                this.messages.push(msg);
            }
            terminate() {}
        }
        globalThis.Worker = FakeWorker as unknown as typeof Worker;
        try {
            const client = new ConjunctionWorkerClient({ maxShardWorkers: 1 });
            const T0 = Date.UTC(2026, 5, 1, 0, 0, 0);
            const r = EARTH_RADIUS_KM + 500;
            const vCirc = Math.sqrt(MU / r);
            const satA = stateVectorToTLE([r, 0, 0], [0, vCirc, 0], T0, 'STALE-A', 93201);
            const satB = stateVectorToTLE([r + 2, 0, 0], [0, vCirc, 0.1], T0, 'STALE-B', 93202);
            const catalog = [satA, satB];
            client.syncCatalog(catalog, () => 'LEO');
            const w = spawned[0];

            const p = client.requestScreenPass(
                {
                    simTimeMs: T0,
                    thresholdKm: 25,
                    lookaheadSec: 60,
                    maxAlerts: 10,
                    includeSiblingDebris: true,
                    visibilityBitset: new Uint8Array([1, 1]),
                },
                catalog,
            );
            const pass = w.messages.find((m) => m.type === 'SCREEN_PASS')!;
            const slab = pass.returnSlab as ArrayBuffer;

            // Stale requestId reply must be ignored
            let resolved = false;
            p.then(() => {
                resolved = true;
            });
            w.onmessage?.({
                data: {
                    type: 'SCREEN_RESULT',
                    requestId: (pass.requestId as number) - 1,
                    catalogRevision: pass.catalogRevision,
                    alertCount: 0,
                    aborted: false,
                    candidatePairs: 0,
                    effectiveBroadPhaseKm: 25,
                    elapsedMs: 1,
                    resultSlab: new ArrayBuffer(slab.byteLength),
                },
            } as MessageEvent);
            await Promise.resolve();
            expect(resolved).toBe(false);

            // Matching reply with aborted: true resolves with aborted: true and 0 events
            w.onmessage?.({
                data: {
                    type: 'SCREEN_RESULT',
                    requestId: pass.requestId,
                    catalogRevision: pass.catalogRevision,
                    alertCount: 0,
                    aborted: true,
                    candidatePairs: 0,
                    effectiveBroadPhaseKm: 25,
                    elapsedMs: 1,
                    resultSlab: slab,
                },
            } as MessageEvent);
            const res = await p;
            expect(res === null || (res.aborted === true && res.events.length === 0)).toBe(true);
            client.terminate();
        } finally {
            globalThis.Worker = origWorker;
        }
    });

    it('SCREEN_ERROR transfers non-empty visibilityBitset buffer and omits empty/missing buffers, preserving numeric IDs and handling worker lifecycle messages (kills #35, #36)', async () => {
        // 1. Non-empty visibilityBitset MUST be returned in response & transfer list
        const nonEmptyVis = new Uint8Array([1, 0, 1]);
        const slab1 = new ArrayBuffer(10 * RESULT_SLAB_BYTES_PER_ALERT);
        const out1: Array<{ res: ConjunctionWorkerResponse; transfer?: Transferable[] }> = [];
        handleConjunctionWorkerMessage(
            {
                type: 'SCREEN_PASS',
                requestId: 321,
                catalogRevision: 44,
                simTimeMs: Date.UTC(2026, 5, 1),
                thresholdKm: -10,
                lookaheadSec: 60,
                maxAlerts: 10,
                includeSiblingDebris: true,
                visibilityBitset: nonEmptyVis,
                returnSlab: slab1,
            },
            (res, transfer) => out1.push({ res, transfer }),
        );
        expect(out1.length).toBe(1);
        expect(out1[0].res.type).toBe('SCREEN_ERROR');
        if (out1[0].res.type === 'SCREEN_ERROR') {
            expect(out1[0].res.requestId).toBe(321);
            expect(out1[0].res.catalogRevision).toBe(44);
            expect(out1[0].res.returnedVisibilityBitset).toBe(nonEmptyVis.buffer);
            expect(out1[0].transfer).toBeDefined();
            expect(out1[0].transfer).toContain(nonEmptyVis.buffer);
            expect(out1[0].transfer).toContain(slab1);
        }

        // 2. Empty visibilityBitset (byteLength === 0) MUST return undefined and omit from transfer list
        const emptyVis = new Uint8Array(0);
        const slab2 = new ArrayBuffer(10 * RESULT_SLAB_BYTES_PER_ALERT);
        const out2: Array<{ res: ConjunctionWorkerResponse; transfer?: Transferable[] }> = [];
        handleConjunctionWorkerMessage(
            {
                type: 'SCREEN_PASS',
                requestId: 322,
                catalogRevision: 44,
                simTimeMs: Date.UTC(2026, 5, 1),
                thresholdKm: -10,
                lookaheadSec: 60,
                maxAlerts: 10,
                includeSiblingDebris: true,
                visibilityBitset: emptyVis,
                returnSlab: slab2,
            },
            (res, transfer) => out2.push({ res, transfer }),
        );
        expect(out2.length).toBe(1);
        expect(out2[0].res.type).toBe('SCREEN_ERROR');
        if (out2[0].res.type === 'SCREEN_ERROR') {
            expect(out2[0].res.returnedVisibilityBitset).toBeUndefined();
            expect(out2[0].transfer).toEqual([slab2]);
        }

        // 3. Omitted visibilityBitset MUST return undefined and not throw
        const slab3 = new ArrayBuffer(10 * RESULT_SLAB_BYTES_PER_ALERT);
        const out3: Array<{ res: ConjunctionWorkerResponse; transfer?: Transferable[] }> = [];
        handleConjunctionWorkerMessage(
            {
                type: 'SCREEN_PASS',
                requestId: 323,
                catalogRevision: 44,
                simTimeMs: Date.UTC(2026, 5, 1),
                thresholdKm: -10,
                lookaheadSec: 60,
                maxAlerts: 10,
                includeSiblingDebris: true,
                visibilityBitset: undefined,
                returnSlab: slab3,
            } as unknown as Parameters<typeof handleConjunctionWorkerMessage>[0],
            (res, transfer) => out3.push({ res, transfer }),
        );
        expect(out3.length).toBe(1);
        expect(out3[0].res.type).toBe('SCREEN_ERROR');
        if (out3[0].res.type === 'SCREEN_ERROR') {
            expect(out3[0].res.returnedVisibilityBitset).toBeUndefined();
            expect(out3[0].transfer).toEqual([slab3]);
        }

        // 4. EVICT_CA_PACK, CLEAR_CA_PACKS, ABORT execute cleanly; top-level self listener registration guard respects addEventListener === 'function'
        const lifecycleReplies: ConjunctionWorkerResponse[] = [];
        handleConjunctionWorkerMessage({ type: 'EVICT_CA_PACK', packId: 'none', packVersion: 1 }, (r) => lifecycleReplies.push(r));
        handleConjunctionWorkerMessage({ type: 'CLEAR_CA_PACKS', packVersion: 2 }, (r) => lifecycleReplies.push(r));
        handleConjunctionWorkerMessage({ type: 'ABORT', upToRequestId: 5, catalogRevision: 44 }, (r) => lifecycleReplies.push(r));
        expect(lifecycleReplies.length).toBe(0);

        const addEventListener = vi.fn();
        vi.resetModules();
        vi.stubGlobal('self', { addEventListener, postMessage: vi.fn() });
        try {
            await import('../../src/services/conjunction.worker');
            expect(addEventListener).toHaveBeenCalledWith('message', expect.any(Function));
        } finally {
            vi.unstubAllGlobals();
        }
        vi.resetModules();
        vi.stubGlobal('self', { addEventListener: 'not-a-function', postMessage: vi.fn() });
        try {
            await expect(import('../../src/services/conjunction.worker')).resolves.toBeDefined();
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('ConjunctionWorkerClient allocates exact slab/bitset capacities, merges multi-shard stats and 6-DOF vectors, and handles partial shard failure (kills #49, #50, #53, #54)', async () => {
        const origWorker = globalThis.Worker;
        const spawned: Array<{
            onmessage: ((ev: MessageEvent) => void) | null;
            onerror: ((ev: ErrorEvent) => void) | null;
            messages: Array<Record<string, unknown>>;
            postMessage: (msg: Record<string, unknown>) => void;
            terminate: () => void;
        }> = [];
        class FakeShardWorker {
            onmessage: ((ev: MessageEvent) => void) | null = null;
            onerror: ((ev: ErrorEvent) => void) | null = null;
            messages: Array<Record<string, unknown>> = [];
            constructor() {
                spawned.push(this);
            }
            postMessage(msg: Record<string, unknown>) {
                this.messages.push(msg);
            }
            terminate() {}
        }
        globalThis.Worker = FakeShardWorker as unknown as typeof Worker;
        try {
            const client = new ConjunctionWorkerClient({ maxShardWorkers: 2 });
            const T0 = Date.UTC(2026, 5, 1, 0, 0, 0);
            const r = EARTH_RADIUS_KM + 500;
            const vCirc = Math.sqrt(MU / r);
            const satA = stateVectorToTLE([r, 0, 0], [0, vCirc, 0], T0, 'SH-A', 95101);
            const satB = stateVectorToTLE([r + 1, 0, 0], [0, vCirc, 0.05], T0, 'SH-B', 95102);
            const satC = stateVectorToTLE([r + 2, 0, 0], [0, vCirc, 0.1], T0, 'SH-C', 95103);
            const satD = stateVectorToTLE([r + 3, 0, 0], [0, vCirc, 0.15], T0, 'SH-D', 95104);
            const catalog = [satA, satB, satC, satD];

            client.syncCatalog(catalog, () => 'LEO');

            // 1. Verify default 500 * 192 = 96,000 B slab allocation and multi-shard merge
            const pMerge = client.requestScreenPass(
                {
                    simTimeMs: T0,
                    thresholdKm: 30,
                    lookaheadSec: 180,
                    maxAlerts: 10,
                    includeSiblingDebris: true,
                    visibilityBitset: new Uint8Array([1, 1, 1, 1]),
                },
                catalog,
            );
            const dispatched = spawned
                .map((w) => ({ w, msg: w.messages.find((m) => m.type === 'SCREEN_PASS') }))
                .filter((x): x is { w: (typeof spawned)[number]; msg: Record<string, unknown> } => Boolean(x.msg));
            expect(dispatched.length).toBeGreaterThanOrEqual(1);
            const firstSlab = dispatched[0].msg.returnSlab as ArrayBuffer;
            expect(firstSlab.byteLength).toBe(500 * RESULT_SLAB_BYTES_PER_ALERT);

            const writeFullAlert = (
                slab: ArrayBuffer,
                slot: number,
                a: number,
                b: number,
                curDist: number,
                miss: number,
                tca: number,
                relSpd: number,
                seedOffset: number,
            ) => {
                const f64 = new Float64Array(slab);
                const base = slot * RESULT_SLAB_STRIDE_F64;
                f64[base + 0] = a;
                f64[base + 1] = b;
                f64[base + 2] = curDist;
                f64[base + 3] = miss;
                f64[base + 4] = tca;
                f64[base + 5] = relSpd;
                for (let k = 6; k < 24; k++) {
                    f64[base + k] = seedOffset + k * 0.1;
                }
            };

            if (dispatched.length >= 2) {
                const s0 = dispatched[0].msg.returnSlab as ArrayBuffer;
                const s1 = dispatched[1].msg.returnSlab as ArrayBuffer;
                writeFullAlert(s0, 0, 0, 1, 11.5, 4.0, 20.0, 7.1, 100);
                writeFullAlert(s0, 1, 1, 2, 19.5, 9.0, 35.0, 6.2, 200);
                writeFullAlert(s1, 0, 2, 3, 25.5, 2.0, 15.0, 8.3, 300);
                // Duplicate pair (0,1) with worse miss (8.0 vs 4.0) should deduplicate to 4.0
                writeFullAlert(s1, 1, 0, 1, 11.5, 8.0, 21.0, 7.1, 400);

                dispatched[0].w.onmessage?.({
                    data: {
                        type: 'SCREEN_RESULT',
                        requestId: dispatched[0].msg.requestId,
                        catalogRevision: dispatched[0].msg.catalogRevision,
                        aborted: false,
                        candidatePairs: 17,
                        indexedObjects: 4,
                        knotPrepropMs: 3.5,
                        indexBuildMs: 1.5,
                        narrowPhaseMs: 4.0,
                        totalWallMs: 9.0,
                        outOfDomainCount: 1,
                        broadPhaseCapped: false,
                        effectiveBroadPhaseKm: 250,
                        alertCount: 2,
                        resultSlab: s0,
                        returnedVisibilityBitset: (dispatched[0].msg.visibilityBitset as Uint8Array).buffer,
                    },
                } as MessageEvent);
                dispatched[1].w.onmessage?.({
                    data: {
                        type: 'SCREEN_RESULT',
                        requestId: dispatched[1].msg.requestId,
                        catalogRevision: dispatched[1].msg.catalogRevision,
                        aborted: false,
                        candidatePairs: 29,
                        indexedObjects: 4,
                        knotPrepropMs: 2.0,
                        indexBuildMs: 1.0,
                        narrowPhaseMs: 6.5,
                        totalWallMs: 9.5,
                        outOfDomainCount: 2,
                        broadPhaseCapped: true,
                        effectiveBroadPhaseKm: 265,
                        alertCount: 2,
                        resultSlab: s1,
                        returnedVisibilityBitset: (dispatched[1].msg.visibilityBitset as Uint8Array).buffer,
                    },
                } as MessageEvent);

                const merged = await pMerge;
                expect(merged).not.toBeNull();
                expect(merged!.candidatePairs).toBe(46);
                expect(merged!.broadPhaseCapped).toBe(true);
                expect(merged!.effectiveBroadPhaseKm).toBe(265);
                expect(merged!.outOfDomainCount).toBe(2);
                expect(merged!.events.length).toBe(3);
                expect(merged!.events[0].missDistanceKm).toBeCloseTo(2.0, 6);
                expect(merged!.events[0].currentDistanceKm).toBeCloseTo(25.5, 6);
                expect(merged!.events[0].relativeSpeedKmS).toBeCloseTo(8.3, 6);
                expect((merged!.events[0] as unknown as { primaryPosEci: [number, number, number] }).primaryPosEci[1]).toBeCloseTo(300.7, 6);
                expect(merged!.events[0].primaryPosTcaKm).toEqual([301.2, 301.3, 301.4]);
                expect(merged!.events[0].primaryVelTcaKmS).toEqual([301.5, 301.6, 301.7]);
                expect(merged!.events[0].secondaryPosTcaKm).toEqual([301.8, 301.9, 302.0]);
                expect(merged!.events[0].secondaryVelTcaKmS).toEqual([302.1, 302.2, 302.3]);
                expect(merged!.events[1].missDistanceKm).toBeCloseTo(4.0, 6);
                expect(merged!.events[2].missDistanceKm).toBeCloseTo(9.0, 6);

                // 2. Partial shard failure: shard 0 errors, shard 1 succeeds -> MUST NOT resolve with merged results!
                const pFail = client.requestScreenPass(
                    {
                        simTimeMs: T0,
                        thresholdKm: 30,
                        lookaheadSec: 180,
                        maxAlerts: 10,
                        includeSiblingDebris: true,
                        visibilityBitset: new Uint8Array([1, 1, 1, 1]),
                    },
                    catalog,
                );
                const passF = spawned.map((w) => ({ w, msg: w.messages.filter((m) => m.type === 'SCREEN_PASS')[1] }));
                expect(passF[0].msg).toBeDefined();
                expect(passF[1].msg).toBeDefined();
                passF[0].w.onmessage?.({
                    data: {
                        type: 'SCREEN_ERROR',
                        requestId: passF[0].msg.requestId,
                        catalogRevision: passF[0].msg.catalogRevision,
                        message: 'shard 0 boom',
                        resultSlab: passF[0].msg.returnSlab,
                        returnedVisibilityBitset: (passF[0].msg.visibilityBitset as Uint8Array).buffer,
                    },
                } as MessageEvent);
                // Shard 1 completes AFTER shard 0 failed — must NOT resolve with shard 1's valid alerts
                const f1Slab = passF[1].msg.returnSlab as ArrayBuffer;
                writeFullAlert(f1Slab, 0, 0, 1, 12, 3.0, 20.0, 7.0, 500);
                passF[1].w.onmessage?.({
                    data: {
                        type: 'SCREEN_RESULT',
                        requestId: passF[1].msg.requestId,
                        catalogRevision: passF[1].msg.catalogRevision,
                        aborted: false,
                        candidatePairs: 1,
                        indexedObjects: 4,
                        knotPrepropMs: 1,
                        indexBuildMs: 1,
                        narrowPhaseMs: 1,
                        totalWallMs: 3,
                        outOfDomainCount: 0,
                        broadPhaseCapped: false,
                        effectiveBroadPhaseKm: 250,
                        alertCount: 1,
                        resultSlab: f1Slab,
                        returnedVisibilityBitset: (passF[1].msg.visibilityBitset as Uint8Array).buffer,
                    },
                } as MessageEvent);
                // Failed multi-shard flight must return null (or reject), never a merged alert result
                const failOutcome = await pFail.then(
                    (val) => ({ ok: true as const, val }),
                    (err: Error) => ({ ok: false as const, err }),
                );
                if (failOutcome.ok) {
                    expect(failOutcome.val).toBeNull();
                } else {
                    expect(failOutcome.err.message).toContain('shard 0 boom');
                }

                // Subsequent pass recovers cleanly
                const pRecover = client.requestScreenPass(
                    {
                        simTimeMs: T0,
                        thresholdKm: 30,
                        lookaheadSec: 180,
                        maxAlerts: 10,
                        includeSiblingDebris: true,
                        visibilityBitset: new Uint8Array([1, 1, 1, 1]),
                    },
                    catalog,
                );
                const passR = spawned.map((w) => ({ w, msg: w.messages.filter((m) => m.type === 'SCREEN_PASS')[2] }));
                for (const { w, msg } of passR) {
                    w.onmessage?.({
                        data: {
                            type: 'SCREEN_RESULT',
                            requestId: msg.requestId,
                            catalogRevision: msg.catalogRevision,
                            aborted: false,
                            candidatePairs: 5,
                            indexedObjects: 4,
                            knotPrepropMs: 1,
                            indexBuildMs: 1,
                            narrowPhaseMs: 1,
                            totalWallMs: 3,
                            outOfDomainCount: 0,
                            broadPhaseCapped: false,
                            effectiveBroadPhaseKm: 250,
                            alertCount: 0,
                            resultSlab: msg.returnSlab,
                            returnedVisibilityBitset: (msg.visibilityBitset as Uint8Array).buffer,
                        },
                    } as MessageEvent);
                }
                const recovered = await pRecover;
                expect(recovered).not.toBeNull();
                expect(recovered!.candidatePairs).toBe(10);
            } else {
                // Fallback if single worker dispatched: still verify slab size
                dispatched[0].w.onmessage?.({
                    data: {
                        type: 'SCREEN_RESULT',
                        requestId: dispatched[0].msg.requestId,
                        catalogRevision: dispatched[0].msg.catalogRevision,
                        aborted: false,
                        candidatePairs: 1,
                        indexedObjects: 4,
                        knotPrepropMs: 1,
                        indexBuildMs: 1,
                        narrowPhaseMs: 1,
                        totalWallMs: 3,
                        outOfDomainCount: 0,
                        broadPhaseCapped: false,
                        effectiveBroadPhaseKm: 250,
                        alertCount: 0,
                        resultSlab: firstSlab,
                        returnedVisibilityBitset: (dispatched[0].msg.visibilityBitset as Uint8Array).buffer,
                    },
                } as MessageEvent);
                await pMerge;
            }

            // 3. Large catalog (> 40,000 entries) grows visibility bitset via Math.ceil(len * 1.25) (kills #49)
            const bigCat = Array.from({ length: 40_004 }, (_, i) => catalog[i % catalog.length]);
            client.syncCatalog(bigCat, () => 'LEO');
            const pBig = client.requestScreenPass(
                {
                    simTimeMs: T0,
                    thresholdKm: 30,
                    lookaheadSec: 180,
                    maxAlerts: 700,
                    includeSiblingDebris: true,
                    visibilityBitset: new Uint8Array(bigCat.length).fill(1),
                },
                bigCat,
            );
            const bigPasses = spawned
                .map((w) => ({ w, msg: w.messages.filter((m) => m.type === 'SCREEN_PASS').at(-1) }))
                .filter((x): x is { w: (typeof spawned)[number]; msg: Record<string, unknown> } => Boolean(x.msg));
            const bigPass = bigPasses[0].msg;
            expect((bigPass.returnSlab as ArrayBuffer).byteLength).toBeGreaterThanOrEqual(700 * RESULT_SLAB_BYTES_PER_ALERT);
            expect((bigPass.visibilityBitset as Uint8Array).byteLength).toBe(Math.ceil(40_004 * 1.25));
            for (const { w, msg } of bigPasses) {
                w.onmessage?.({
                    data: {
                        type: 'SCREEN_RESULT',
                        requestId: msg.requestId,
                        catalogRevision: msg.catalogRevision,
                        aborted: true,
                        candidatePairs: 0,
                        indexedObjects: 0,
                        knotPrepropMs: 0,
                        indexBuildMs: 0,
                        narrowPhaseMs: 0,
                        totalWallMs: 0,
                        outOfDomainCount: 0,
                        broadPhaseCapped: false,
                        effectiveBroadPhaseKm: 250,
                        alertCount: 0,
                        resultSlab: msg.returnSlab,
                        returnedVisibilityBitset: (msg.visibilityBitset as Uint8Array).buffer,
                    },
                } as MessageEvent);
            }
            expect(await pBig).toBeNull();

            client.terminate();
        } finally {
            globalThis.Worker = origWorker;
        }
    });

    it('Round 2: mergeShardResults preserves exact primaryPosEci[1] (slot 7) and relativeSpeedKmS (slot 5) (kills #53, #54)', () => {
        const T0 = Date.UTC(2026, 5, 1, 0, 0, 0);
        const r = EARTH_RADIUS_KM + 500;
        const vCirc = Math.sqrt(MU / r);
        const satA = stateVectorToTLE([r, 0, 0], [0, vCirc, 0], T0, 'MS-A', 96301);
        const satB = stateVectorToTLE([r + 1, 0, 0], [0, vCirc, 0.1], T0, 'MS-B', 96302);

        const copySlab = new Float64Array(RESULT_SLAB_STRIDE_F64);
        copySlab[0] = 0;         // primaryIndex
        copySlab[1] = 1;         // secondaryIndex
        copySlab[2] = 18.25;     // currentDistanceKm
        copySlab[3] = 3.5;       // missDistanceKm
        copySlab[4] = 42.0;      // timeToClosestSec
        copySlab[5] = 12.5;      // relativeSpeedKmS (id=54)
        copySlab[6] = 6812.1;    // pNow[0]
        copySlab[7] = 1234.567;  // pNow[1] (id=53)
        copySlab[8] = -456.789;  // pNow[2]
        copySlab[9] = 6820.2;    // sNow[0]
        copySlab[10] = 1240.3;   // sNow[1]
        copySlab[11] = -460.4;   // sNow[2]
        for (let k = 12; k < 24; k++) {
            copySlab[k] = 500 + k;
        }

        const merged = mergeShardResults(
            {
                options: {
                    simTimeMs: T0,
                    thresholdKm: 25,
                    lookaheadSec: 60,
                    maxAlerts: 10,
                    includeSiblingDebris: true,
                    visibilityBitset: new Uint8Array([1, 1]),
                },
                catalogSnapshot: [satA, satB],
            } as never,
            [
                {
                    res: {
                        type: 'SCREEN_RESULT',
                        requestId: 1,
                        catalogRevision: 1,
                        aborted: false,
                        candidatePairs: 11,
                        indexedObjects: 2,
                        knotPrepropMs: 2,
                        indexBuildMs: 1,
                        narrowPhaseMs: 3,
                        totalWallMs: 6,
                        outOfDomainCount: 0,
                        broadPhaseCapped: false,
                        effectiveBroadPhaseKm: 250,
                        alertCount: 1,
                        resultSlab: copySlab.buffer,
                        returnedVisibilityBitset: new ArrayBuffer(2),
                    },
                    copySlab,
                } as never,
            ],
        );
        expect(merged.events.length).toBe(1);
        expect(merged.events[0].relativeSpeedKmS).toBe(12.5);
        expect((merged.events[0] as unknown as { primaryPosEci: [number, number, number] }).primaryPosEci[1]).toBe(copySlab[7]);
    });
});
