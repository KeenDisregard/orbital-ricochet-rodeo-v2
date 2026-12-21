import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { WorkerPool, toFloat32Payload } from '../../src/services/WorkerPool';
import { simulationService } from '../../src/services/SimulationService';
import type { TLE } from '../../src/types/aerospace';

const VALID_TLES: TLE[] = [
    {
        name: 'ISS (ZARYA)',
        catalogNo: '25544',
        satId: 25544,
        line1: '1 25544U 98067A   20353.50422454  .00000862  00000-0  23696-4 0  9995',
        line2: '2 25544  51.6442 207.2808 0002769 310.2227 154.5126 15.49138404260902',
    },
    {
        name: 'SYNTH-10000',
        catalogNo: '10000',
        satId: 10000,
        line1: '1 10000U 26914R   26033.49236111  .00000000  00000-0  10000-3 0  9998',
        line2: '2 10000  57.5484  80.3559 0275029 265.1296 243.6118 15.58421628000009',
    },
    {
        name: 'REG-003',
        catalogNo: '3',
        satId: 3,
        line1: '1 00003U 23003A   23001.00000000  .00000000  00000-0  00000-0 0  9997',
        line2: '2 00003  53.0000  90.0000 0010000   0.0000   0.0000 15.00000000    10',
    },
    {
        name: 'SAT-99999',
        catalogNo: '99999',
        satId: 99999,
        line1: '1 99999U 26001A   26033.49236111  .00000000  00000-0  10000-3 0  9999',
        line2: '2 99999  97.5000  80.3559 0005000 265.1296 243.6118 14.80000000000002',
    },
    {
        name: 'SAT-A0000',
        catalogNo: '100000',
        satId: 100000,
        line1: '1 A0000U 26001A   26033.49236111  .00000000  00000-0  10000-3 0  9994',
        line2: '2 A0000  97.5000  80.3559 0005000 265.1296 243.6118 14.80000000000007',
    },
    {
        name: 'SAT-1089999',
        catalogNo: '1089999',
        satId: 1089999,
        line1: '1 1089999U 26001A   26033.49236111  .00000000  00000-0  10000-3 0  9999',
        line2: '2 1089999  97.5000  80.3559 0005000 265.1296 243.6118 14.80000000000002',
    },
];

interface RecordedMsg {
    type: string;
    data?: Record<string, unknown>;
}

let createdWorkers: MockWorker[] = [];

class MockWorker {
    public onmessage: ((ev: MessageEvent) => void) | null = null;
    public onerror: ((ev: ErrorEvent) => void) | null = null;
    public onmessageerror: ((ev: MessageEvent) => void) | null = null;
    public messages: RecordedMsg[] = [];
    public terminated = false;
    private listeners: Record<string, Array<(ev: Event) => void>> = {};

    constructor(_url: string | URL, _options?: WorkerOptions) {
        createdWorkers.push(this);
    }

    postMessage(msg: RecordedMsg): void {
        this.messages.push(msg);
    }

    addEventListener(type: string, cb: (ev: Event) => void): void {
        if (!this.listeners[type]) this.listeners[type] = [];
        this.listeners[type].push(cb);
    }

    removeEventListener(type: string, cb: (ev: Event) => void): void {
        if (!this.listeners[type]) return;
        this.listeners[type] = this.listeners[type].filter((f) => f !== cb);
    }

    terminate(): void {
        this.terminated = true;
    }

    emitError(message = 'Simulated worker error'): void {
        const ev = { message, error: new Error(message) } as ErrorEvent;
        this.onerror?.(ev);
        for (const fn of this.listeners['error'] ?? []) {
            fn(ev);
        }
    }

    emitMessageError(data: unknown = null): void {
        const ev = { data } as MessageEvent;
        this.onmessageerror?.(ev);
        for (const fn of this.listeners['messageerror'] ?? []) {
            fn(ev);
        }
    }

    emitRawMessage(data: unknown): void {
        const ev = { data } as MessageEvent;
        this.onmessage?.(ev);
        for (const fn of this.listeners['message'] ?? []) {
            fn(ev);
        }
    }

    emitPositions(positions: Float32Array, velocities: Float32Array, time: number, requestId: number): void {
        const posCopy = new Float32Array(positions);
        const velCopy = new Float32Array(velocities);
        const payload = {
            positions: posCopy,
            velocities: velCopy,
            posBuffer: posCopy.buffer,
            velBuffer: velCopy.buffer,
            time,
            simTime: time,
            requestId,
        };
        const ev = {
            data: {
                type: 'positions',
                ...payload,
                data: payload,
            },
        } as MessageEvent;
        this.onmessage?.(ev);
        for (const fn of this.listeners['message'] ?? []) {
            fn(ev);
        }
    }
}

describe('WorkerPool & SimulationService (REQ-3-02, ICD-3-03, DEF-002, DEF-028, DEF-039)', () => {
    const origWorker = globalThis.Worker;

    beforeEach(() => {
        createdWorkers = [];
        globalThis.Worker = MockWorker as unknown as typeof Worker;
    });

    afterEach(() => {
        simulationService.stop();
        globalThis.Worker = origWorker;
    });

    it('init sends time & requestId, updateAuthoritativeTime does not postMessage, and setTime drops stale replies', () => {
        const pool = new WorkerPool();
        const updates: Array<{ pos: Float32Array; vel: Float32Array; simTime: number }> = [];
        pool.onUpdate((pos, vel, simTime) => {
            updates.push({
                pos: new Float32Array(pos),
                vel: new Float32Array(vel),
                simTime,
            });
        });

        const t0 = Date.UTC(2026, 1, 2, 0, 0, 0);
        pool.init(VALID_TLES, t0);
        expect(createdWorkers.length).toBeGreaterThan(0);

        const initReqIds: number[] = [];
        const shardSizes: number[] = [];
        for (const w of createdWorkers) {
            expect(w.messages.length).toBe(1);
            expect(w.messages[0].type).toBe('init');
            expect(w.messages[0].data?.time).toBe(t0);
            expect(typeof w.messages[0].data?.requestId).toBe('number');
            initReqIds.push(w.messages[0].data!.requestId as number);
            shardSizes.push((w.messages[0].data!.satellites as TLE[]).length);
        }
        expect(shardSizes.reduce((a, b) => a + b, 0)).toBe(VALID_TLES.length);
        const initReqId = initReqIds[0];

        // updateAuthoritativeTime MUST NOT postMessage to any worker (DEF-028 / DEF-039)
        const msgCountsBefore = createdWorkers.map((w) => w.messages.length);
        pool.updateAuthoritativeTime(t0 + 5000);
        expect(createdWorkers.map((w) => w.messages.length)).toEqual(msgCountsBefore);

        // setTime increments requestId and broadcasts setTime to all shards
        const t1 = t0 + 60_000;
        pool.setTime(t1);
        const setTimeReqId = createdWorkers[0].messages.at(-1)!.data!.requestId as number;
        expect(setTimeReqId).toBeGreaterThan(initReqId);
        for (const w of createdWorkers) {
            const last = w.messages.at(-1)!;
            expect(last.type).toBe('setTime');
            expect(last.data?.time).toBe(t1);
            expect(last.data?.requestId).toBe(setTimeReqId);
        }

        // Superseded stale replies carrying initReqId MUST be dropped
        createdWorkers.forEach((w, shardIdx) => {
            const n = shardSizes[shardIdx];
            const stalePos = new Float32Array(n * 3).fill(1111);
            const staleVel = new Float32Array(n * 3).fill(1);
            w.emitPositions(stalePos, staleVel, t0, initReqId);
        });
        expect(updates.length).toBe(0);

        // Active replies carrying setTimeReqId complete the frame with both positions & 3-axis velocities
        createdWorkers.forEach((w, shardIdx) => {
            const n = shardSizes[shardIdx];
            const pos = new Float32Array(n * 3);
            const vel = new Float32Array(n * 3);
            for (let i = 0; i < n; i++) {
                pos[i * 3 + 0] = 7000 + shardIdx * 100 + i;
                pos[i * 3 + 1] = 200;
                pos[i * 3 + 2] = -100;
                vel[i * 3 + 0] = 0.5;
                vel[i * 3 + 1] = 7.5;
                vel[i * 3 + 2] = -0.25;
            }
            w.emitPositions(pos, vel, t1, setTimeReqId);
        });
        expect(updates.length).toBe(1);
        expect(updates[0].simTime).toBe(t1);
        expect(updates[0].pos[0]).toBeCloseTo(7000, 3);
        expect(updates[0].vel[1]).toBeCloseTo(7.5, 3);

        pool.terminate();
    });

    it('setPrioritySatellite maps global index to shard-local index and -1 on non-owning shards or null', () => {
        const pool = new WorkerPool();
        pool.init(VALID_TLES, Date.UTC(2026, 1, 2, 0, 0, 0));

        const shardRanges: Array<{ start: number; end: number }> = [];
        let cursor = 0;
        for (const w of createdWorkers) {
            const count = (w.messages[0].data!.satellites as TLE[]).length;
            shardRanges.push({ start: cursor, end: cursor + count });
            cursor += count;
        }

        const targetGlobal = VALID_TLES.length - 1;
        pool.setPrioritySatellite(targetGlobal);
        createdWorkers.forEach((w, idx) => {
            const last = w.messages.at(-1)!;
            expect(last.type).toBe('setSGP4Priority');
            const range = shardRanges[idx];
            const expectedLocal =
                targetGlobal >= range.start && targetGlobal < range.end
                    ? targetGlobal - range.start
                    : -1;
            expect(last.data?.index).toBe(expectedLocal);
        });

        pool.setPrioritySatellite(null);
        for (const w of createdWorkers) {
            const last = w.messages.at(-1)!;
            expect(last.type).toBe('setSGP4Priority');
            expect(last.data?.index).toBe(-1);
        }

        pool.terminate();
    });

    it('addSatellite synchronously rejects invalid TLEs before mutating buffers and handles empty-pool fallback', () => {
        const pool = new WorkerPool();
        const t0 = Date.UTC(2026, 1, 2, 0, 0, 0);
        pool.init(VALID_TLES.slice(0, 2), t0);

        const msgCountsBefore = createdWorkers.map((w) => w.messages.length);
        const badTle: TLE = {
            name: 'BAD-CHECKSUM',
            line1: '1 25544U 98067A   20353.50422454  .00000862  00000-0  23696-4 0  9997',
            line2: '2 25544  51.6442 207.2808 0002769 310.2227 154.5126 15.49138404260902',
        };
        expect(() => pool.addSatellite(badTle)).toThrow();
        // Zero messages posted after synchronous rejection
        expect(createdWorkers.map((w) => w.messages.length)).toEqual(msgCountsBefore);

        // Valid append goes to terminal shard and returns index 2
        const appendedIdx = pool.addSatellite(VALID_TLES[2]);
        expect(appendedIdx).toBe(2);
        const terminalWorker = createdWorkers[createdWorkers.length - 1];
        expect(terminalWorker.messages.at(-1)!.type).toBe('addSatellite');
        pool.terminate();

        // Empty-pool fallback
        createdWorkers = [];
        const emptyPool = new WorkerPool();
        const idx0 = emptyPool.addSatellite(VALID_TLES[0]);
        expect(idx0).toBe(0);
        expect(createdWorkers.length).toBeGreaterThan(0);
        emptyPool.terminate();
    });

    it('preserves simTime === 0 (1970) and simTime < 0 (1965) and freezes extrapolation when paused', () => {
        const testEpochs = [0, Date.UTC(1965, 0, 1, 0, 0, 0)];

        for (const epochMs of testEpochs) {
            createdWorkers = [];
            simulationService.init(VALID_TLES.slice(0, 2), epochMs);
            const initReqId = createdWorkers[0].messages[0].data!.requestId as number;

            // Emit positions & velocities at exact epochMs (0 or negative 1965)
            let offset = 0;
            for (const w of createdWorkers) {
                const count = (w.messages[0].data!.satellites as TLE[]).length;
                const pos = new Float32Array(count * 3);
                const vel = new Float32Array(count * 3);
                for (let i = 0; i < count; i++) {
                    pos[i * 3 + 0] = 6800 + offset + i;
                    pos[i * 3 + 1] = 100;
                    pos[i * 3 + 2] = 0;
                    vel[i * 3 + 0] = 1.0;
                    vel[i * 3 + 1] = 7.5;
                    vel[i * 3 + 2] = -0.5;
                }
                w.emitPositions(pos, vel, epochMs, initReqId);
                offset += count;
            }

            // While paused, getInterpolatedPosition MUST freeze extrapolation (dtSim === 0)
            simulationService.setPaused(true);
            const pausedPos = simulationService.getInterpolatedPosition(0, epochMs + 1000);
            expect(pausedPos).not.toBeNull();
            expect(pausedPos!.x).toBeCloseTo(6800, 3);
            expect(pausedPos!.y).toBeCloseTo(100, 3);
            expect(pausedPos!.z).toBeCloseTo(0, 3);

            // While playing, getInterpolatedPosition extrapolates by v * dtSim (even for simTime === 0 and < 0)
            simulationService.setPaused(false);
            const playingPos = simulationService.getInterpolatedPosition(0, epochMs + 1000);
            expect(playingPos).not.toBeNull();
            expect(playingPos!.x).toBeCloseTo(6801.0, 2);
            expect(playingPos!.y).toBeCloseTo(107.5, 2);
            expect(playingPos!.z).toBeCloseTo(-0.5, 2);
        }
    });

    it('getInterpolatedPosition safely returns null on negative, non-integer, NaN, out-of-bounds, and empty-catalog indices', () => {
        const epochMs = Date.UTC(2026, 2, 1, 0, 0, 0);
        simulationService.init(VALID_TLES.slice(0, 2), epochMs);
        const initReqId = createdWorkers[0].messages[0].data!.requestId as number;

        for (const w of createdWorkers) {
            const count = (w.messages[0].data!.satellites as TLE[]).length;
            const pos = new Float32Array(count * 3).fill(7000);
            const vel = new Float32Array(count * 3).fill(0.5);
            w.emitPositions(pos, vel, epochMs, initReqId);
        }

        // Valid indices succeed
        expect(simulationService.getInterpolatedPosition(0, epochMs)).not.toBeNull();
        expect(simulationService.getInterpolatedPosition(1, epochMs)).not.toBeNull();

        // Invalid indices return null without throwing
        expect(simulationService.getInterpolatedPosition(-1, epochMs)).toBeNull();
        expect(simulationService.getInterpolatedPosition(-100, epochMs)).toBeNull();
        expect(simulationService.getInterpolatedPosition(0.5, epochMs)).toBeNull();
        expect(simulationService.getInterpolatedPosition(1.99, epochMs)).toBeNull();
        expect(simulationService.getInterpolatedPosition(Number.NaN, epochMs)).toBeNull();
        expect(simulationService.getInterpolatedPosition(Number.POSITIVE_INFINITY, epochMs)).toBeNull();
        expect(simulationService.getInterpolatedPosition(Number.NEGATIVE_INFINITY, epochMs)).toBeNull();
        expect(simulationService.getInterpolatedPosition(2, epochMs)).toBeNull();
        expect(simulationService.getInterpolatedPosition(999, epochMs)).toBeNull();

        // Empty catalog
        createdWorkers = [];
        simulationService.init([], epochMs);
        expect(simulationService.getInterpolatedPosition(0, epochMs)).toBeNull();
        expect(simulationService.getInterpolatedPosition(-1, epochMs)).toBeNull();
    });

    it('re-initialization via init() resets receiveTime to 0 and simTime to null before new worker frames arrive (DEF-048)', () => {
        const t0 = Date.UTC(2026, 3, 1, 0, 0, 0);
        const t1 = t0 + 60_000;
        const t2 = t1 + 60_000;

        simulationService.init(VALID_TLES.slice(0, 2), t0);
        const req0 = createdWorkers[0].messages[0].data!.requestId as number;
        for (const w of createdWorkers) {
            const n = (w.messages[0].data!.satellites as TLE[]).length;
            w.emitPositions(new Float32Array(n * 3).fill(7000), new Float32Array(n * 3).fill(1), t0, req0);
        }
        expect(simulationService.currentData.receiveTime).toBeGreaterThan(0);
        expect(simulationService.currentData.simTime).toBe(t0);

        // Re-init with reloaded catalog (<= 20k) -> receiveTime MUST reset to 0 and simTime to null immediately
        createdWorkers = [];
        simulationService.init(VALID_TLES, t1);
        expect(simulationService.currentData.receiveTime).toBe(0);
        expect(simulationService.currentData.simTime).toBeNull();

        // Complete the second init frame
        const req1 = createdWorkers[0].messages[0].data!.requestId as number;
        for (const w of createdWorkers) {
            const n = (w.messages[0].data!.satellites as TLE[]).length;
            w.emitPositions(new Float32Array(n * 3).fill(7100), new Float32Array(n * 3).fill(2), t1, req1);
        }
        expect(simulationService.currentData.receiveTime).toBeGreaterThan(0);
        expect(simulationService.currentData.simTime).toBe(t1);

        // Re-init switching from <= 20k to > 20k (20,001 satellites)
        const largeCatalog: TLE[] = Array.from({ length: 20_001 }, (_, i) => VALID_TLES[i % VALID_TLES.length]);
        createdWorkers = [];
        simulationService.init(largeCatalog, t2);
        expect(simulationService.currentData.receiveTime).toBe(0);
        expect(simulationService.currentData.simTime).toBeNull();

        const req2 = createdWorkers[0].messages[0].data!.requestId as number;
        for (const w of createdWorkers) {
            const n = (w.messages[0].data!.satellites as TLE[]).length;
            w.emitPositions(new Float32Array(n * 3).fill(7200), new Float32Array(n * 3).fill(3), t2, req2);
        }
        expect(simulationService.currentData.receiveTime).toBeGreaterThan(0);
        expect(simulationService.currentData.simTime).toBe(t2);
        expect(simulationService.currentData.positions.length).toBe(20_001 * 3);
    });

    it('WorkerPool tick() dispatches zero messages on empty/uninitialized or paused pool', () => {
        const emptyPool = new WorkerPool();
        expect(() => emptyPool.tick()).not.toThrow();
        expect(createdWorkers.length).toBe(0);
        emptyPool.terminate();

        const pool = new WorkerPool();
        const t0 = Date.UTC(2026, 4, 1, 0, 0, 0);
        pool.init(VALID_TLES, t0);
        const initReqId = createdWorkers[0].messages[0].data!.requestId as number;
        for (const w of createdWorkers) {
            const n = (w.messages[0].data!.satellites as TLE[]).length;
            w.emitPositions(new Float32Array(n * 3).fill(7000), new Float32Array(n * 3).fill(1), t0, initReqId);
        }

        // Paused pool must dispatch zero messages on tick()
        pool.setPaused(true);
        const countsWhenPaused = createdWorkers.map((w) => w.messages.length);
        pool.tick();
        pool.tick();
        expect(createdWorkers.map((w) => w.messages.length)).toEqual(countsWhenPaused);

        // Unpaused pool dispatches exactly one step per active worker on tick()
        pool.setPaused(false);
        pool.updateAuthoritativeTime(t0 + 1000);
        pool.tick();
        for (let i = 0; i < createdWorkers.length; i++) {
            expect(createdWorkers[i].messages.length).toBe(countsWhenPaused[i] + 1);
            expect(createdWorkers[i].messages.at(-1)!.type).toBe('step');
        }

        pool.terminate();
    });

    it('WorkerPool tick() enforces in-flight backpressure and dispatches zero steps while a request is pending (ICD-3-03)', () => {
        const pool = new WorkerPool();
        const updates: Array<{ simTime: number }> = [];
        pool.onUpdate((_pos, _vel, simTime) => {
            updates.push({ simTime });
        });

        const t0 = Date.UTC(2026, 4, 1, 0, 0, 0);
        pool.init(VALID_TLES, t0);
        pool.setPaused(false);
        expect(createdWorkers.length).toBeGreaterThan(0);
        expect(pool.deadWorkerCount).toBe(0);

        const shardSizes = createdWorkers.map((w) => (w.messages[0].data!.satellites as TLE[]).length);
        const initReqId = createdWorkers[0].messages[0].data!.requestId as number;

        // While init is still in-flight, repeated tick() calls MUST dispatch zero step messages
        const countsDuringInit = createdWorkers.map((w) => w.messages.length);
        pool.updateAuthoritativeTime(t0 + 1000);
        pool.tick();
        pool.tick();
        pool.tick();
        expect(createdWorkers.map((w) => w.messages.length)).toEqual(countsDuringInit);
        expect(updates.length).toBe(0);

        // Once all active workers reply to init, next tick() dispatches step with incremented requestId
        createdWorkers.forEach((w, idx) => {
            w.emitPositions(
                new Float32Array(shardSizes[idx] * 3).fill(7000),
                new Float32Array(shardSizes[idx] * 3).fill(1),
                t0,
                initReqId,
            );
        });
        expect(updates.length).toBe(1);

        const t1 = t0 + 2000;
        pool.updateAuthoritativeTime(t1);
        pool.tick();
        const step1ReqId = createdWorkers[0].messages.at(-1)!.data!.requestId as number;
        expect(step1ReqId).toBeGreaterThan(initReqId);
        for (let i = 0; i < createdWorkers.length; i++) {
            expect(createdWorkers[i].messages.length).toBe(countsDuringInit[i] + 1);
            expect(createdWorkers[i].messages.at(-1)!.type).toBe('step');
            expect(createdWorkers[i].messages.at(-1)!.data?.requestId).toBe(step1ReqId);
        }

        // While step 1 is still in-flight, additional tick() calls MUST dispatch zero messages
        const countsDuringStep1 = createdWorkers.map((w) => w.messages.length);
        pool.updateAuthoritativeTime(t0 + 3000);
        pool.tick();
        pool.tick();
        expect(createdWorkers.map((w) => w.messages.length)).toEqual(countsDuringStep1);

        // Complete step 1, then verify next tick() dispatches step 2 with a further incremented requestId
        createdWorkers.forEach((w, idx) => {
            w.emitPositions(
                new Float32Array(shardSizes[idx] * 3).fill(7010),
                new Float32Array(shardSizes[idx] * 3).fill(1),
                t1,
                step1ReqId,
            );
        });
        expect(updates.length).toBe(2);

        const t2 = t0 + 4000;
        pool.updateAuthoritativeTime(t2);
        pool.tick();
        const step2ReqId = createdWorkers[0].messages.at(-1)!.data!.requestId as number;
        expect(step2ReqId).toBeGreaterThan(step1ReqId);
        for (let i = 0; i < createdWorkers.length; i++) {
            expect(createdWorkers[i].messages.length).toBe(countsDuringStep1[i] + 1);
            expect(createdWorkers[i].messages.at(-1)!.type).toBe('step');
            expect(createdWorkers[i].messages.at(-1)!.data?.requestId).toBe(step2ReqId);
        }

        pool.terminate();
    });

    it('WorkerPool isolates permanently dead workers on error and never stalls subsequent ticks (DEF-049)', () => {
        const pool = new WorkerPool();
        const updates: Array<{ simTime: number }> = [];
        const errors: Array<{
            workerIdx: number;
            kind: string;
            detail: string;
            allWorkersFailed: boolean;
            activeWorkersRemaining: number;
            completedWorkersInRequest: number;
        }> = [];
        pool.onUpdate((_pos, _vel, simTime) => {
            updates.push({ simTime });
        });
        pool.onError((info) => {
            errors.push(info);
        });

        const t0 = Date.UTC(2026, 4, 1, 0, 0, 0);
        const catalog: TLE[] = Array.from({ length: 12 }, (_, i) => VALID_TLES[i % VALID_TLES.length]);
        pool.init(catalog, t0);
        expect(createdWorkers.length).toBeGreaterThanOrEqual(2);
        expect(pool.deadWorkerCount).toBe(0);

        const shardSizes = createdWorkers.map((w) => (w.messages[0].data!.satellites as TLE[]).length);
        const initReqId = createdWorkers[0].messages[0].data!.requestId as number;
        createdWorkers.forEach((w, idx) => {
            w.emitPositions(
                new Float32Array(shardSizes[idx] * 3).fill(7000),
                new Float32Array(shardSizes[idx] * 3).fill(1),
                t0,
                initReqId,
            );
        });
        expect(updates.length).toBe(1);

        // Tick 1: worker 0 crashes mid-request; surviving workers reply -> request MUST settle
        const t1 = t0 + 1000;
        pool.setPaused(false);
        pool.updateAuthoritativeTime(t1);
        pool.tick();

        const deadWorker = createdWorkers[0];
        const survivors = createdWorkers.slice(1);
        const step1ReqId = survivors[0].messages.at(-1)!.data!.requestId as number;

        deadWorker.emitError('Worker 0 fatal crash');
        expect(pool.deadWorkerCount).toBe(1);
        expect(errors.length).toBe(1);
        expect(errors[0].workerIdx).toBe(0);
        expect(errors[0].allWorkersFailed).toBe(false);
        expect(errors[0].activeWorkersRemaining).toBe(survivors.length);

        survivors.forEach((w, idx) => {
            const n = shardSizes[idx + 1];
            w.emitPositions(new Float32Array(n * 3).fill(7010), new Float32Array(n * 3).fill(1), t1, step1ReqId);
        });
        expect(updates.length).toBe(2);
        expect(updates[1].simTime).toBe(t1);

        // Tick 2 & Tick 3: deadWorker MUST NOT be re-added to awaiting workers or stall future ticks
        const deadMsgCountAfterCrash = deadWorker.messages.length;
        for (const [stepIdx, nextTime] of [[2, t0 + 2000], [3, t0 + 3000]] as const) {
            pool.updateAuthoritativeTime(nextTime);
            pool.tick();

            expect(deadWorker.messages.length).toBe(deadMsgCountAfterCrash);
            const reqId = survivors[0].messages.at(-1)!.data!.requestId as number;
            survivors.forEach((w, idx) => {
                const n = shardSizes[idx + 1];
                w.emitPositions(
                    new Float32Array(n * 3).fill(7000 + stepIdx * 10),
                    new Float32Array(n * 3).fill(1),
                    nextTime,
                    reqId,
                );
            });
            expect(updates.length).toBe(stepIdx + 1);
            expect(updates[stepIdx].simTime).toBe(nextTime);
        }

        pool.terminate();
    });

    it('WorkerPool invokes onError deterministically and suppresses onUpdate with unpopulated buffers when completedWorkersInRequest === 0', () => {
        // Case 1: Sole worker fails on first error before any worker succeeds
        const solePool = new WorkerPool();
        const soleUpdates: Array<{ simTime: number }> = [];
        const soleErrors: Array<{
            workerIdx: number;
            kind: string;
            detail: string;
            allWorkersFailed: boolean;
            activeWorkersRemaining: number;
            completedWorkersInRequest: number;
        }> = [];
        solePool.onUpdate((_pos, _vel, simTime) => {
            soleUpdates.push({ simTime });
        });
        solePool.onError((info) => {
            soleErrors.push(info);
        });

        const t0 = Date.UTC(2026, 4, 2, 0, 0, 0);
        solePool.init(VALID_TLES.slice(0, 1), t0);
        expect(createdWorkers.length).toBe(1);

        createdWorkers[0].emitError('Sole worker failed before first reply');
        expect(soleUpdates.length).toBe(0);
        expect(solePool.deadWorkerCount).toBe(1);
        expect(soleErrors.length).toBe(1);
        expect(soleErrors[0].workerIdx).toBe(0);
        expect(soleErrors[0].completedWorkersInRequest).toBe(0);
        expect(soleErrors[0].allWorkersFailed).toBe(true);
        expect(soleErrors[0].activeWorkersRemaining).toBe(0);

        // Subsequent ticks with zero live workers must not throw or dispatch messages
        const msgCountBefore = createdWorkers[0].messages.length;
        solePool.setPaused(false);
        expect(() => solePool.tick()).not.toThrow();
        expect(createdWorkers[0].messages.length).toBe(msgCountBefore);
        solePool.terminate();

        // Case 2: Multi-worker pool where ALL workers fail before any worker succeeds
        createdWorkers = [];
        const allFailPool = new WorkerPool();
        const allFailUpdates: Array<{ simTime: number }> = [];
        const allFailErrors: Array<{
            workerIdx: number;
            kind: string;
            detail: string;
            allWorkersFailed: boolean;
            activeWorkersRemaining: number;
            completedWorkersInRequest: number;
        }> = [];
        allFailPool.onUpdate((_pos, _vel, simTime) => {
            allFailUpdates.push({ simTime });
        });
        allFailPool.onError((info) => {
            allFailErrors.push(info);
        });

        const catalog: TLE[] = Array.from({ length: 12 }, (_, i) => VALID_TLES[i % VALID_TLES.length]);
        allFailPool.init(catalog, t0);
        const totalWorkers = createdWorkers.length;
        expect(totalWorkers).toBeGreaterThanOrEqual(2);

        // Fail every worker before any emits positions
        for (let i = 0; i < totalWorkers; i++) {
            createdWorkers[i].emitError(`Worker ${i} failed`);
            expect(allFailUpdates.length).toBe(0);
            expect(allFailErrors.length).toBe(i + 1);
            expect(allFailErrors[i].workerIdx).toBe(i);
            expect(allFailErrors[i].completedWorkersInRequest).toBe(0);
            expect(allFailErrors[i].activeWorkersRemaining).toBe(totalWorkers - 1 - i);
            expect(allFailErrors[i].allWorkersFailed).toBe(i === totalWorkers - 1);
        }
        expect(allFailPool.deadWorkerCount).toBe(totalWorkers);
        expect(allFailUpdates.length).toBe(0);

        const allCountsBefore = createdWorkers.map((w) => w.messages.length);
        allFailPool.setPaused(false);
        expect(() => allFailPool.tick()).not.toThrow();
        expect(createdWorkers.map((w) => w.messages.length)).toEqual(allCountsBefore);
        allFailPool.terminate();
    });

    it('WorkerPool handles onmessageerror and malformed onmessage payloads without throwing or deadlocking (L2-04)', () => {
        const t0 = Date.UTC(2026, 4, 3, 0, 0, 0);
        const catalog: TLE[] = Array.from({ length: 12 }, (_, i) => VALID_TLES[i % VALID_TLES.length]);

        // Case 1: worker onmessageerror marks worker dead with kind === 'messageerror' and does not deadlock ticks
        const pool1 = new WorkerPool();
        const updates1: number[] = [];
        const errors1: Array<{ workerIdx: number; kind: string; allWorkersFailed: boolean }> = [];
        pool1.onUpdate((_p, _v, simTime) => updates1.push(simTime));
        pool1.onError((info) => errors1.push(info));

        pool1.init(catalog, t0);
        const sizes1 = createdWorkers.map((w) => (w.messages[0].data!.satellites as TLE[]).length);
        const initReq1 = createdWorkers[0].messages[0].data!.requestId as number;
        createdWorkers.forEach((w, i) => {
            w.emitPositions(new Float32Array(sizes1[i] * 3).fill(7000), new Float32Array(sizes1[i] * 3).fill(1), t0, initReq1);
        });
        expect(updates1.length).toBe(1);

        pool1.setPaused(false);
        pool1.updateAuthoritativeTime(t0 + 1000);
        pool1.tick();
        const survivors1 = createdWorkers.slice(1);
        const stepReq1 = survivors1[0].messages.at(-1)!.data!.requestId as number;

        expect(() => createdWorkers[0].emitMessageError()).not.toThrow();
        expect(pool1.deadWorkerCount).toBe(1);
        expect(errors1.length).toBe(1);
        expect(errors1[0].workerIdx).toBe(0);
        expect(errors1[0].kind).toBe('messageerror');
        expect(errors1[0].allWorkersFailed).toBe(false);

        survivors1.forEach((w, i) => {
            const n = sizes1[i + 1];
            w.emitPositions(new Float32Array(n * 3).fill(7010), new Float32Array(n * 3).fill(1), t0 + 1000, stepReq1);
        });
        expect(updates1.length).toBe(2);

        // Next tick completes cleanly without deadlock
        pool1.updateAuthoritativeTime(t0 + 2000);
        pool1.tick();
        const stepReq2 = survivors1[0].messages.at(-1)!.data!.requestId as number;
        survivors1.forEach((w, i) => {
            const n = sizes1[i + 1];
            w.emitPositions(new Float32Array(n * 3).fill(7020), new Float32Array(n * 3).fill(1), t0 + 2000, stepReq2);
        });
        expect(updates1.length).toBe(3);
        pool1.terminate();

        // Case 2: malformed onmessage payload (positions: null, velocities: null) triggers messageerror without throwing or deadlocking
        createdWorkers = [];
        const pool2 = new WorkerPool();
        const updates2: number[] = [];
        const errors2: Array<{ workerIdx: number; kind: string }> = [];
        pool2.onUpdate((_p, _v, simTime) => updates2.push(simTime));
        pool2.onError((info) => errors2.push(info));

        pool2.init(catalog, t0);
        const sizes2 = createdWorkers.map((w) => (w.messages[0].data!.satellites as TLE[]).length);
        const initReq2 = createdWorkers[0].messages[0].data!.requestId as number;
        createdWorkers.forEach((w, i) => {
            w.emitPositions(new Float32Array(sizes2[i] * 3).fill(7000), new Float32Array(sizes2[i] * 3).fill(1), t0, initReq2);
        });

        pool2.setPaused(false);
        pool2.updateAuthoritativeTime(t0 + 1000);
        pool2.tick();
        const survivors2 = createdWorkers.slice(1);
        const malReq = survivors2[0].messages.at(-1)!.data!.requestId as number;

        expect(() =>
            createdWorkers[0].emitRawMessage({
                type: 'positions',
                requestId: malReq,
                time: t0 + 1000,
                positions: null,
                velocities: null,
                posBuffer: null,
                velBuffer: null,
                data: {
                    requestId: malReq,
                    time: t0 + 1000,
                    positions: null,
                    velocities: null,
                    posBuffer: null,
                    velBuffer: null,
                },
            }),
        ).not.toThrow();
        expect(pool2.deadWorkerCount).toBe(1);
        expect(errors2.length).toBe(1);
        expect(errors2[0].workerIdx).toBe(0);
        expect(errors2[0].kind).toBe('messageerror');

        survivors2.forEach((w, i) => {
            const n = sizes2[i + 1];
            w.emitPositions(new Float32Array(n * 3).fill(7015), new Float32Array(n * 3).fill(1), t0 + 1000, malReq);
        });
        expect(updates2.length).toBe(2);
        pool2.terminate();
    });

    it('WorkerPool handles partial-worker error (completedWorkersInRequest > 0) and ignores late replies from dead workers (L2-06)', () => {
        const pool = new WorkerPool();
        const updates: Array<{ pos0: number; simTime: number }> = [];
        const errors: Array<{
            workerIdx: number;
            completedWorkersInRequest: number;
            allWorkersFailed: boolean;
            activeWorkersRemaining: number;
        }> = [];
        pool.onUpdate((pos, _vel, simTime) => updates.push({ pos0: pos[0], simTime }));
        pool.onError((info) => errors.push(info));

        const t0 = Date.UTC(2026, 4, 4, 0, 0, 0);
        const catalog: TLE[] = Array.from({ length: 12 }, (_, i) => VALID_TLES[i % VALID_TLES.length]);
        pool.init(catalog, t0);
        const total = createdWorkers.length;
        expect(total).toBeGreaterThanOrEqual(2);

        const sizes = createdWorkers.map((w) => (w.messages[0].data!.satellites as TLE[]).length);
        const initReq = createdWorkers[0].messages[0].data!.requestId as number;
        createdWorkers.forEach((w, i) => {
            w.emitPositions(new Float32Array(sizes[i] * 3).fill(7000), new Float32Array(sizes[i] * 3).fill(1), t0, initReq);
        });
        expect(updates.length).toBe(1);

        // Start step 1: worker 0 completes FIRST (completedWorkersInRequest === 1), then workers 1..total-1 error
        const t1 = t0 + 1000;
        pool.setPaused(false);
        pool.updateAuthoritativeTime(t1);
        pool.tick();
        const step1Req = createdWorkers[0].messages.at(-1)!.data!.requestId as number;

        createdWorkers[0].emitPositions(
            new Float32Array(sizes[0] * 3).fill(7050),
            new Float32Array(sizes[0] * 3).fill(1),
            t1,
            step1Req,
        );
        expect(updates.length).toBe(1);

        for (let i = 1; i < total; i++) {
            createdWorkers[i].emitError(`Worker ${i} failed after worker 0 succeeded`);
        }
        const lastErr = errors.at(-1)!;
        expect(lastErr.completedWorkersInRequest).toBe(1);
        expect(lastErr.allWorkersFailed).toBe(false);
        expect(lastErr.activeWorkersRemaining).toBe(1);
        // Partial update MUST be delivered immediately when the final awaiting worker fails with completedWorkersInRequest > 0
        expect(updates.length).toBe(2);
        expect(updates[1].simTime).toBe(t1);
        expect(updates[1].pos0).toBeCloseTo(7050, 3);

        // Start step 2: only surviving worker 0 gets 'step'; late replies from dead worker 1 MUST be ignored
        const t2 = t0 + 2000;
        const dead1CountBefore = createdWorkers[1].messages.length;
        pool.updateAuthoritativeTime(t2);
        pool.tick();
        expect(createdWorkers[1].messages.length).toBe(dead1CountBefore);
        const step2Req = createdWorkers[0].messages.at(-1)!.data!.requestId as number;

        // Delayed / spoofed replies from dead worker 1 (both old reqId and active step2Req) must NOT settle or corrupt state
        createdWorkers[1].emitPositions(
            new Float32Array(sizes[1] * 3).fill(9999),
            new Float32Array(sizes[1] * 3).fill(9),
            t1,
            step1Req,
        );
        createdWorkers[1].emitPositions(
            new Float32Array(sizes[1] * 3).fill(9999),
            new Float32Array(sizes[1] * 3).fill(9),
            t2,
            step2Req,
        );
        expect(updates.length).toBe(2);

        // Surviving worker 0 completes step 2 cleanly
        createdWorkers[0].emitPositions(
            new Float32Array(sizes[0] * 3).fill(7080),
            new Float32Array(sizes[0] * 3).fill(1),
            t2,
            step2Req,
        );
        expect(updates.length).toBe(3);
        expect(updates[2].simTime).toBe(t2);
        expect(updates[2].pos0).toBeCloseTo(7080, 3);
        pool.terminate();
    });

    it('WorkerPool rejects addSatellite (-1) when terminal or all workers are dead and skips dead workers on broadcast commands (L2-03, L2-07)', () => {
        const t0 = Date.UTC(2026, 4, 5, 0, 0, 0);
        const catalog: TLE[] = Array.from({ length: 12 }, (_, i) => VALID_TLES[i % VALID_TLES.length]);
        const pool = new WorkerPool();
        pool.init(catalog, t0);
        expect(createdWorkers.length).toBeGreaterThanOrEqual(2);

        // Kill terminal worker and verify addSatellite returns -1 without dispatching messages
        const terminalWorker = createdWorkers[createdWorkers.length - 1];
        terminalWorker.emitError('Terminal worker died');
        const msgCountsBeforeAdd = createdWorkers.map((w) => w.messages.length);
        const deadTermResult = pool.addSatellite(VALID_TLES[0]);
        expect(deadTermResult).toBe(-1);
        expect(createdWorkers.map((w) => w.messages.length)).toEqual(msgCountsBeforeAdd);

        // Post-death setTime(), setPrioritySatellite(), and setTimeMultiplier() must dispatch ONLY to alive workers
        const deadTermMsgsBefore = terminalWorker.messages.length;
        const aliveWorkers = createdWorkers.slice(0, -1);
        const aliveCountsBefore = aliveWorkers.map((w) => w.messages.length);

        pool.setTime(t0 + 30_000);
        pool.setPrioritySatellite(0);
        pool.setPrioritySatellite(null);
        pool.setTimeMultiplier(10);

        expect(terminalWorker.messages.length).toBe(deadTermMsgsBefore);
        aliveWorkers.forEach((w, idx) => {
            expect(w.messages.length).toBe(aliveCountsBefore[idx] + 4);
            const types = w.messages.slice(aliveCountsBefore[idx]).map((m) => m.type);
            expect(types).toEqual(['setTime', 'setSGP4Priority', 'setSGP4Priority', 'setTimeMultiplier']);
        });

        // Kill all remaining workers -> addSatellite still returns -1 cleanly
        for (const w of aliveWorkers) {
            w.emitError('Remaining worker died');
        }
        expect(pool.deadWorkerCount).toBe(createdWorkers.length);
        expect(pool.addSatellite(VALID_TLES[1])).toBe(-1);
        pool.terminate();
    });

    it('SimulationService forwards onError, exposes deadWorkerCount, and resets state on same-length init() catalog replacement (L2-10)', () => {
        const t0 = Date.UTC(2026, 4, 6, 0, 0, 0);
        const t1 = t0 + 60_000;
        const dataA = VALID_TLES.slice(0, 2);
        const dataB = VALID_TLES.slice(2, 4);
        expect(dataA.length).toBe(dataB.length);

        const simErrors: Array<{ workerIdx: number; kind: string }> = [];
        simulationService.onError((info) => simErrors.push(info));

        simulationService.init(dataA, t0);
        expect(simulationService.deadWorkerCount).toBe(0);
        const reqA = createdWorkers[0].messages[0].data!.requestId as number;
        for (const w of createdWorkers) {
            const n = (w.messages[0].data!.satellites as TLE[]).length;
            w.emitPositions(new Float32Array(n * 3).fill(7000), new Float32Array(n * 3).fill(1), t0, reqA);
        }
        expect(simulationService.currentData.receiveTime).toBeGreaterThan(0);
        expect(simulationService.currentData.simTime).toBe(t0);
        expect(simulationService.currentData.catalog).toBe(dataA);

        // Worker fault forwards through SimulationService.onError and increments deadWorkerCount
        createdWorkers[0].emitError('SimService worker fault');
        expect(simulationService.deadWorkerCount).toBe(1);
        expect(simErrors.length).toBe(1);
        expect(simErrors[0].workerIdx).toBe(0);

        // Re-init with a distinct catalog array of the exact same length (2 -> 2)
        createdWorkers = [];
        simulationService.init(dataB, t1);
        expect(simulationService.currentData.receiveTime).toBe(0);
        expect(simulationService.currentData.simTime).toBeNull();
        expect(simulationService.currentData.catalog).toBe(dataB);
        expect(simulationService.deadWorkerCount).toBe(0);
    });

    it('toFloat32Payload rejects misaligned byteLength (% 4 !== 0) with RangeError and non-objects with TypeError (DEF-052 #43)', () => {
        const misaligned = new Uint8Array(new ArrayBuffer(10), 0, 10);
        expect(() => toFloat32Payload(misaligned)).toThrow(RangeError);
        expect(() => toFloat32Payload(new ArrayBuffer(6))).toThrow(RangeError);
        expect(() => toFloat32Payload(null)).toThrow(TypeError);
        expect(() => toFloat32Payload(null)).toThrow(/Malformed worker payload/i);
        expect(() => toFloat32Payload(null)).not.toThrow(/Cannot read properties of null/i);
        expect(() => toFloat32Payload(0)).toThrow(TypeError);
        expect(() => toFloat32Payload(0)).toThrow(/Malformed worker payload/i);
        expect(() => toFloat32Payload(123)).toThrow(TypeError);
        expect(() => toFloat32Payload(123)).toThrow(/Malformed worker payload/i);
        expect(() => toFloat32Payload(123)).not.toThrow(/Cannot read properties/i);

        const valid = new Float32Array([1.5, 2.5, 3.5]);
        const out = toFloat32Payload(valid);
        expect(out.length).toBe(3);
        expect(out[0]).toBeCloseTo(1.5, 6);
    });

    it('forwards setPrioritySatellite, setTime, setTimeMultiplier, and addSatellite (including -1 on dead worker)', () => {
        const t0 = Date.UTC(2026, 4, 7, 0, 0, 0);
        simulationService.init(VALID_TLES.slice(0, 2), t0);
        expect(createdWorkers.length).toBeGreaterThanOrEqual(1);

        simulationService.setPrioritySatellite(0);
        expect(createdWorkers[0].messages.at(-1)!.type).toBe('setSGP4Priority');
        simulationService.setPrioritySatellite(null);
        expect(createdWorkers[0].messages.at(-1)!.data?.index).toBe(-1);

        simulationService.setTime(t0 + 10_000);
        expect(createdWorkers[0].messages.at(-1)!.type).toBe('setTime');

        const added = simulationService.addSatellite(VALID_TLES[2]);
        expect(added).toBe(2);

        const terminal = createdWorkers[createdWorkers.length - 1];
        terminal.emitError('kill terminal');
        expect(simulationService.addSatellite(VALID_TLES[3])).toBe(-1);
    });

    it('supports toFloat32Payload on ArrayBuffer and offset views, empty WorkerPool.init, and idempotent stop()', () => {
        const raw = new Float32Array([10.5, 20.5, 30.5, 40.5]);
        const fromBuf = toFloat32Payload(raw.buffer);
        expect(fromBuf.length).toBe(4);
        expect(fromBuf[2]).toBeCloseTo(30.5, 6);

        const subView = new Float32Array(raw.buffer, 4, 2);
        const fromSub = toFloat32Payload(subView);
        expect(fromSub.length).toBe(2);
        expect(fromSub[0]).toBeCloseTo(20.5, 6);
        expect(fromSub[1]).toBeCloseTo(30.5, 6);

        const alignedBytes = new Uint8Array(raw.buffer, 0, 12);
        const fromBytes = toFloat32Payload(alignedBytes);
        expect(fromBytes.length).toBe(3);
        expect(fromBytes[0]).toBeCloseTo(10.5, 6);

        createdWorkers = [];
        const emptyPool = new WorkerPool();
        expect(() => emptyPool.init([], Date.UTC(2026, 4, 8, 0, 0, 0))).not.toThrow();
        emptyPool.setTimeMultiplier(5);
        emptyPool.setPaused(true);
        emptyPool.setPaused(false);
        emptyPool.terminate();

        expect(() => simulationService.stop()).not.toThrow();
        expect(() => simulationService.stop()).not.toThrow();
    });
});
