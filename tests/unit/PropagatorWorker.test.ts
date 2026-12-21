import { describe, it, expect, vi } from 'vitest';
import * as satellite from 'satellite.js';
import {
    attachPropagatorWorkerScope,
    type PropagatorWorkerScope,
} from '../../src/services/propagator.worker';
import { extractOrbitalElements, propagateKeplerian } from '../../src/services/keplerian-propagator';
import { computeTleChecksum, safeTwoline2satrec } from '../../src/utils/tleCatalog';
import type { TLE } from '../../src/types/aerospace';

const ISS_TLE: TLE = {
    name: 'ISS (ZARYA)',
    catalogNo: '25544',
    satId: 25544,
    line1: '1 25544U 98067A   20353.50422454  .00000862  00000-0  23696-4 0  9995',
    line2: '2 25544  51.6442 207.2808 0002769 310.2227 154.5126 15.49138404260902',
};

describe('propagator.worker Node-safe attachPropagatorWorkerScope (DSDS-4-01 §2.4, REQ-3-20)', () => {
    it('handles init, setTime, pause, step, and addSatellite messages cleanly in Node', () => {
        const posted: Array<{ msg: unknown; transfer?: Transferable[] }> = [];
        const scope: PropagatorWorkerScope = {
            onmessage: null,
            postMessage: (msg: unknown, transfer?: Transferable[]) => {
                posted.push({ msg, transfer });
            },
        };

        attachPropagatorWorkerScope(scope);
        expect(typeof scope.onmessage).toBe('function');

        // Emits initial config handshake
        expect(posted.length).toBeGreaterThanOrEqual(1);
        const cfg = posted[0].msg as { type: string; physicsInterval?: number };
        expect(cfg.type).toBe('config');
        expect(cfg.physicsInterval).toBe(100);

        const t0 = Date.UTC(2020, 11, 18, 12, 0, 0);
        const send = (data: unknown) => scope.onmessage?.({ data } as MessageEvent);

        // 1. init
        send({ type: 'init', data: { satellites: [ISS_TLE], time: t0, requestId: 1 } });
        const initReply = posted.at(-1)!.msg as { type: string; positions?: ArrayBuffer | Float32Array; velocities?: ArrayBuffer | Float32Array; requestId?: number };
        expect(initReply.type).toBe('positions');
        expect(initReply.requestId).toBe(1);
        const initPos = initReply.positions instanceof ArrayBuffer ? new Float32Array(initReply.positions) : initReply.positions;
        const initVel = initReply.velocities instanceof ArrayBuffer ? new Float32Array(initReply.velocities) : initReply.velocities;
        expect(initPos?.length).toBe(3);
        expect(initVel?.length).toBe(3);

        // 2. setTime
        const t1 = t0 + 60_000;
        send({ type: 'setTime', data: { time: t1, requestId: 2 } });
        const setTimeReply = posted.at(-1)!.msg as { type: string; requestId?: number; time?: number };
        expect(setTimeReply.type).toBe('positions');
        expect(setTimeReply.requestId).toBe(2);

        // 3. pause
        const countBeforePause = posted.length;
        send({ type: 'pause' });
        expect(posted.length).toBe(countBeforePause);

        // 4. resume + step
        send({ type: 'resume' });
        const t2 = t1 + 1000;
        send({ type: 'step', data: { time: t2, requestId: 3 } });
        const stepReply = posted.at(-1)!.msg as { type: string; requestId?: number };
        expect(stepReply.type).toBe('positions');
        expect(stepReply.requestId).toBe(3);

        // 5. addSatellite
        const sat2: TLE = {
            name: 'SYNTH-10000',
            catalogNo: '10000',
            satId: 10000,
            line1: '1 10000U 26914R   26033.49236111  .00000000  00000-0  10000-3 0  9998',
            line2: '2 10000  57.5484  80.3559 0275029 265.1296 243.6118 15.58421628000009',
        };
        send({ type: 'addSatellite', data: { tle: sat2, satellite: sat2 } });
        send({ type: 'step', data: { time: t2 + 1000, requestId: 4 } });
        const afterAddReply = posted.at(-1)!.msg as { type: string; positions?: ArrayBuffer | Float32Array; requestId?: number };
        expect(afterAddReply.type).toBe('positions');
        expect(afterAddReply.requestId).toBe(4);
        const afterPos = afterAddReply.positions instanceof ArrayBuffer ? new Float32Array(afterAddReply.positions) : afterAddReply.positions;
        expect(afterPos?.length).toBe(6);

        // 6. setSGP4Priority (valid index & -1 clear) and setTimeMultiplier
        send({ type: 'setSGP4Priority', data: { index: 0 } });
        send({ type: 'setTimeMultiplier', data: { multiplier: 10 } });
        send({ type: 'step', data: { time: t2 + 2000, requestId: 5 } });
        const prioReply = posted.at(-1)!.msg as { type: string; requestId?: number; positions?: ArrayBuffer | Float32Array };
        expect(prioReply.type).toBe('positions');
        expect(prioReply.requestId).toBe(5);
        const prioPos = prioReply.positions instanceof ArrayBuffer ? new Float32Array(prioReply.positions) : prioReply.positions;
        expect(prioPos && Number.isFinite(prioPos[0])).toBe(true);

        send({ type: 'setSGP4Priority', data: { index: -1 } });
        send({ type: 'step', data: { time: t2 + 3000, requestId: 6 } });
        const clearPrioReply = posted.at(-1)!.msg as { type: string; requestId?: number; positions?: ArrayBuffer | Float32Array };
        expect(clearPrioReply.type).toBe('positions');
        expect(clearPrioReply.requestId).toBe(6);
    });

    it('propagates accurate ISS orbital radius/speed, scrubs backward/forward identically, and handles empty/unknown/out-of-bounds commands', () => {
        const posted: Array<{ msg: unknown; transfer?: Transferable[] }> = [];
        const scope: PropagatorWorkerScope = {
            onmessage: null,
            postMessage: (msg: unknown, transfer?: Transferable[]) => {
                posted.push({ msg, transfer });
            },
        };
        attachPropagatorWorkerScope(scope);
        const send = (data: unknown) => scope.onmessage?.({ data } as MessageEvent);

        const t0 = Date.UTC(2020, 11, 18, 12, 0, 0);
        send({ type: 'init', data: { satellites: [ISS_TLE], time: t0, requestId: 10 } });
        const r0 = posted.at(-1)!.msg as { positions: ArrayBuffer | Float32Array; velocities: ArrayBuffer | Float32Array };
        const p0 = r0.positions instanceof ArrayBuffer ? new Float32Array(r0.positions) : r0.positions;
        const v0 = r0.velocities instanceof ArrayBuffer ? new Float32Array(r0.velocities) : r0.velocities;
        const radius0 = Math.hypot(p0[0], p0[1], p0[2]);
        const speed0 = Math.hypot(v0[0], v0[1], v0[2]);
        expect(radius0).toBeGreaterThan(6750);
        expect(radius0).toBeLessThan(6850);
        expect(speed0).toBeGreaterThan(7.5);
        expect(speed0).toBeLessThan(7.8);

        // Scrub forward 60 s -> chord > 400 km, then scrub back to t0 -> matches p0
        send({ type: 'setTime', data: { time: t0 + 60_000, requestId: 11 } });
        const r1 = posted.at(-1)!.msg as { positions: ArrayBuffer | Float32Array };
        const p1 = r1.positions instanceof ArrayBuffer ? new Float32Array(r1.positions) : r1.positions;
        expect(Math.hypot(p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2])).toBeGreaterThan(400);

        send({ type: 'setTime', data: { time: t0, requestId: 12 } });
        const rBack = posted.at(-1)!.msg as { positions: ArrayBuffer | Float32Array };
        const pBack = rBack.positions instanceof ArrayBuffer ? new Float32Array(rBack.positions) : rBack.positions;
        expect(Math.hypot(pBack[0] - p0[0], pBack[1] - p0[1], pBack[2] - p0[2])).toBeLessThan(0.1);

        // Unknown message type & out-of-bounds priority index do not throw or break subsequent step
        expect(() => send({ type: 'unknownCommand', data: {} })).not.toThrow();
        expect(() => send({ type: 'setSGP4Priority', data: { index: 999 } })).not.toThrow();
        send({ type: 'step', data: { time: t0 + 1000, requestId: 13 } });
        const afterUnknown = posted.at(-1)!.msg as { type: string; requestId?: number; positions?: ArrayBuffer | Float32Array };
        expect(afterUnknown.type).toBe('positions');
        expect(afterUnknown.requestId).toBe(13);

        // Empty catalog init replies with zero-length buffers
        send({ type: 'init', data: { satellites: [], time: t0, requestId: 14 } });
        const emptyReply = posted.at(-1)!.msg as { type: string; positions?: ArrayBuffer | Float32Array; velocities?: ArrayBuffer | Float32Array };
        expect(emptyReply.type).toBe('positions');
        const ep = emptyReply.positions instanceof ArrayBuffer ? new Float32Array(emptyReply.positions) : emptyReply.positions;
        const ev = emptyReply.velocities instanceof ArrayBuffer ? new Float32Array(emptyReply.velocities) : emptyReply.velocities;
        expect(ep?.length).toBe(0);
        expect(ev?.length).toBe(0);
    });

    it('matches exact SGP4 on priority and Keplerian on non-priority satellites, handles pause/stop/resume/addSatellite variants and malformed messages (kills #91, #92, #93)', () => {
        const posted: Array<{ msg: unknown; transfer?: Transferable[] }> = [];
        const scope: PropagatorWorkerScope = {
            onmessage: null,
            postMessage: (msg: unknown, transfer?: Transferable[]) => {
                posted.push({ msg, transfer });
            },
        };
        attachPropagatorWorkerScope(scope);
        const send = (data: unknown) => scope.onmessage?.({ data } as MessageEvent);
        const getLast = () => posted.at(-1)!.msg as {
            type: string;
            requestId?: number;
            positions?: ArrayBuffer | Float32Array;
            velocities?: ArrayBuffer | Float32Array;
        };
        const toF32 = (v?: ArrayBuffer | Float32Array) =>
            v instanceof ArrayBuffer ? new Float32Array(v) : v!;

        const withCk = (p: string) => p + String(computeTleChecksum(p));
        const sat2: TLE = {
            name: 'SYNTH-2',
            catalogNo: '25545',
            satId: 25545,
            line1: withCk('1 25545U 98067B   20353.50422454  .00000862  00000-0  23696-4 0  999'),
            line2: withCk('2 25545  51.6442 217.2808 0002769 310.2227 154.5126 15.4913840426090'),
        };
        // Checksum-valid VLEO satellite that triggers SGP4 fallback path (not Keplerian)
        const vleoSat: TLE = {
            name: 'VLEO-88888',
            catalogNo: '88888',
            satId: 88888,
            line1: '1 88888U          80275.98708465  .00073094  13844-3  66816-4 0     9',
            line2: '2 88888  72.8435 115.9689 0086731  52.6988 110.5714 16.05824518   103',
        };
        const t0 = Date.UTC(2020, 11, 18, 12, 0, 0);

        // Init with 2 satellites (index 0 & index 1) — neither should default to SGP4 priority (+1 bug!)
        send({ type: 'init', data: { satellites: [ISS_TLE, sat2], time: t0, requestId: 20 } });
        const initMsg = getLast();
        expect(initMsg.type).toBe('positions');
        const pInit = toF32(initMsg.positions);
        const vInit = toF32(initMsg.velocities);
        expect(pInit.length).toBe(6);
        expect(vInit.length).toBe(6);

        // Verify both positions & velocities closely match reference SGP4
        const rec0 = safeTwoline2satrec(ISS_TLE);
        const ref0 = satellite.propagate(rec0, new Date(t0))!;
        const r0 = ref0.position as { x: number; y: number; z: number };
        const w0 = ref0.velocity as { x: number; y: number; z: number };
        expect(Math.hypot(pInit[0] - r0.x, pInit[1] - r0.y, pInit[2] - r0.z)).toBeLessThan(20);
        expect(Math.hypot(vInit[0] - w0.x, vInit[1] - w0.y, vInit[2] - w0.z)).toBeLessThan(0.1);

        // Promote index 0 to SGP4 priority -> must match SGP4 within Float32 rounding (< 0.01 km)
        send({ type: 'setSGP4Priority', data: { index: 0 } });
        send({ type: 'setTime', data: { time: t0, requestId: 21 } });
        const pPrio = toF32(getLast().positions);
        const vPrio = toF32(getLast().velocities);
        expect(Math.hypot(pPrio[0] - r0.x, pPrio[1] - r0.y, pPrio[2] - r0.z)).toBeLessThan(0.01);
        expect(Math.hypot(vPrio[0] - w0.x, vPrio[1] - w0.y, vPrio[2] - w0.z)).toBeLessThan(0.001);

        // Pause -> step with no resume should still handle cleanly without crashing
        send({ type: 'pause' });
        const countAfterPause = posted.length;
        send({ type: 'setTimeMultiplier', data: { multiplier: 5 } });
        send({ type: 'stop' });
        expect(posted.length).toBe(countAfterPause);

        // Resume + addSatellite via { satellite } (and verify { tle } without satellite is safely ignored)
        send({ type: 'resume' });
        send({ type: 'addSatellite', data: { satellite: vleoSat } });
        send({ type: 'step', data: { time: t0 + 1000, requestId: 22 } });
        const pAfterTle = toF32(getLast().positions);
        expect(pAfterTle.length).toBe(9);
        expect(Number.isFinite(pAfterTle[0])).toBe(true);

        // addSatellite via { satellite } with second LEO object
        const sat3: TLE = {
            ...sat2,
            name: 'SYNTH-3',
            catalogNo: '25546',
            satId: 25546,
            line1: withCk('1 25546U 98067C   20353.50422454  .00000862  00000-0  23696-4 0  999'),
            line2: withCk('2 25546  51.6442 227.2808 0002769 310.2227 154.5126 15.4913840426090'),
        };
        send({ type: 'addSatellite', data: { satellite: sat3 } });
        send({ type: 'step', data: { time: t0 + 2000, requestId: 23 } });
        const pAfterSat = toF32(getLast().positions);
        expect(pAfterSat.length).toBe(12);

        // Clear priority back to -1 and confirm index 1 still propagates properly
        send({ type: 'setSGP4Priority', data: { index: -1 } });
        send({ type: 'step', data: { time: t0 + 3000, requestId: 24 } });
        const pCleared = toF32(getLast().positions);
        expect(pCleared.length).toBe(12);
        const ref1 = satellite.propagate(safeTwoline2satrec(sat2), new Date(t0 + 3000))!.position as { x: number; y: number; z: number };
        expect(Math.hypot(pCleared[3] - ref1.x, pCleared[4] - ref1.y, pCleared[5] - ref1.z)).toBeLessThan(20);

        // Corrupt TLE added should not crash or corrupt valid sat 0
        const badTle: TLE = {
            name: 'BAD',
            catalogNo: '99998',
            satId: 99998,
            line1: '1 99998U BAD LINE',
            line2: '2 99998 BAD LINE',
        };
        send({ type: 'init', data: { satellites: [ISS_TLE, badTle], time: t0, requestId: 25 } });
        const pWithBad = toF32(getLast().positions);
        expect(pWithBad.length).toBe(6);
        expect(Math.hypot(pWithBad[0] - r0.x, pWithBad[1] - r0.y, pWithBad[2] - r0.z)).toBeLessThan(20);
        expect(pWithBad[3]).toBe(0);
        expect(pWithBad[4]).toBe(0);
        expect(pWithBad[5]).toBe(0);

        // Explicitly check setSGP4Priority at index 0 vs 1 with identical epoch
        send({ type: 'init', data: { satellites: [ISS_TLE, sat2], time: t0 + 3600_000, requestId: 26 } });
        const pDefaultBoth = new Float32Array(toF32(getLast().positions));
        send({ type: 'setSGP4Priority', data: { index: 1 } });
        send({ type: 'setTime', data: { time: t0 + 3600_000, requestId: 27 } });
        const pPrio1 = new Float32Array(toF32(getLast().positions));
        const ref1Later = satellite.propagate(safeTwoline2satrec(sat2), new Date(t0 + 3600_000))!.position as { x: number; y: number; z: number };
        expect(Math.hypot(pPrio1[3] - ref1Later.x, pPrio1[4] - ref1Later.y, pPrio1[5] - ref1Later.z)).toBeLessThan(0.01);
        // Sat 1 on default Keplerian (before priority=1) MUST differ slightly from exact SGP4 (proves initial priority !== 1!)
        const errDefault1 = Math.hypot(pDefaultBoth[3] - ref1Later.x, pDefaultBoth[4] - ref1Later.y, pDefaultBoth[5] - ref1Later.z);
        expect(errDefault1).toBeGreaterThan(0.05);
    });

    it('defaults sgp4PriorityIndex to -1 before init and auto-attaches to globalThis.self on dynamic import (kills #91, #93)', async () => {
        const withCk = (p: string) => p + String(computeTleChecksum(p));
        const sat2: TLE = {
            name: 'SYNTH-2',
            catalogNo: '25545',
            satId: 25545,
            line1: withCk('1 25545U 98067B   20353.50422454  .00000862  00000-0  23696-4 0  999'),
            line2: withCk('2 25545  51.6442 217.2808 0002769 310.2227 154.5126 15.4913840426090'),
        };
        const t1 = Date.UTC(2020, 11, 18, 12, 0, 0) + 86_400_000; // +1 day

        // id=91: freshly loaded module WITHOUT sending 'init' first; add 2 valid low-drag TLEs, setTime +1 day
        vi.resetModules();
        const freshMod = await import('../../src/services/propagator.worker');
        const posted: Array<{ msg: unknown }> = [];
        const mockScope: PropagatorWorkerScope = {
            onmessage: null,
            postMessage: (msg: unknown) => {
                posted.push({ msg });
            },
        };
        freshMod.attachPropagatorWorkerScope(mockScope);
        mockScope.onmessage?.({ data: { type: 'addSatellite', data: { satellite: ISS_TLE } } } as MessageEvent);
        mockScope.onmessage?.({ data: { type: 'addSatellite', data: { satellite: sat2 } } } as MessageEvent);
        mockScope.onmessage?.({ data: { type: 'setTime', data: { time: t1, requestId: 91 } } } as MessageEvent);
        const reply = posted.at(-1)!.msg as { positions: ArrayBuffer | Float32Array };
        const pos = reply.positions instanceof ArrayBuffer ? new Float32Array(reply.positions) : reply.positions;
        expect(pos.length).toBe(6);

        const rec2 = safeTwoline2satrec(sat2);
        const el2 = extractOrbitalElements(rec2)!;
        const kepRet = propagateKeplerian(el2, new Date(t1)) as { position: { x: number; y: number; z: number } };
        const sgp4Pos = satellite.propagate(rec2, new Date(t1))!.position as { x: number; y: number; z: number };
        const errKep = Math.hypot(pos[3] - kepRet.position.x, pos[4] - kepRet.position.y, pos[5] - kepRet.position.z);
        const errSgp4 = Math.hypot(pos[3] - sgp4Pos.x, pos[4] - sgp4Pos.y, pos[5] - sgp4Pos.z);
        expect(errKep).toBeLessThan(1.0);
        expect(Math.hypot(kepRet.position.x - sgp4Pos.x, kepRet.position.y - sgp4Pos.y, kepRet.position.z - sgp4Pos.z)).toBeGreaterThan(0.5);
        expect(errKep).toBeLessThan(errSgp4);

        // id=93: globalThis.self auto-attach on dynamic import emits config handshake once and assigns onmessage
        const origSelf = (globalThis as { self?: unknown }).self;
        const selfPost = vi.fn();
        const fakeSelf: { onmessage: unknown; postMessage: typeof selfPost } = {
            onmessage: null,
            postMessage: selfPost,
        };
        Object.defineProperty(globalThis, 'self', { value: fakeSelf, configurable: true, writable: true });
        try {
            vi.resetModules();
            await import('../../src/services/propagator.worker');
            expect(typeof fakeSelf.onmessage).toBe('function');
            expect(selfPost).toHaveBeenCalledTimes(1);
            expect(selfPost).toHaveBeenCalledWith({ type: 'config', physicsInterval: 100 });
        } finally {
            if (origSelf === undefined) {
                delete (globalThis as { self?: unknown }).self;
            } else {
                Object.defineProperty(globalThis, 'self', { value: origSelf, configurable: true, writable: true });
            }
        }
    });
});
