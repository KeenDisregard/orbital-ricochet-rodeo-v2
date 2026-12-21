import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as satellite from 'satellite.js';
import {
    ConjunctionService,
    isBirthWindowGuarded,
} from '../../src/services/ConjunctionService';
import {
    projectBoundEllipticalVelocity,
    stateVectorToTLE,
    generateBreakupFragments,
    generateMegaShellTLEs,
    resetDebrisIdAllocator,
} from '../../src/services/KesslerCascadeEngine';
import {
    formatCatalogId5,
    validateTleChecksum,
    safeTwoline2satrec,
} from '../../src/utils/tleCatalog';
import type { TLE, Vector3D } from '../../src/types/aerospace';

type Vec3Tuple = [number, number, number];

const MU = 398600.8;
const EARTH_RADIUS_KM = 6378.135;
const MIN_PERIGEE_KM = 6518.135;
const MAX_ECCENTRICITY = 0.72;
const MAX_MM_REV_DAY = 16.49750;

const ISS_TLE: TLE = {
    name: 'ISS (ZARYA)',
    catalogNo: '25544',
    satId: 25544,
    line1: '1 25544U 98067A   20353.50422454  .00000862  00000-0  23696-4 0  9995',
    line2: '2 25544  51.6442 207.2808 0002769 310.2227 154.5126 15.49138404260902',
};

function computeClassicalBounds(pos: Vec3Tuple, vel: Vec3Tuple) {
    const [px, py, pz] = pos;
    const [vx, vy, vz] = vel;
    const r = Math.hypot(px, py, pz);
    const v = Math.hypot(vx, vy, vz);
    const vEsc = Math.sqrt((2 * MU) / r);
    const eps = 0.5 * v * v - MU / r;
    const a = -MU / (2 * eps);
    const rDotV = px * vx + py * vy + pz * vz;
    const c1 = v * v - MU / r;
    const ex = (c1 * px - rDotV * vx) / MU;
    const ey = (c1 * py - rDotV * vy) / MU;
    const ez = (c1 * pz - rDotV * vz) / MU;
    const e = Math.hypot(ex, ey, ez);
    const rp = a * (1 - e);
    const mm = (Math.sqrt(MU / (a * a * a)) * 86400) / (2 * Math.PI);
    return { r, v, vEsc, a, e, rp, mm };
}

function sgp4StateAt(tle: Pick<TLE, 'line1' | 'line2'>, epochMs: number): { position: Vector3D; velocity: Vector3D } {
    const rec = safeTwoline2satrec(tle);
    const pv = satellite.propagate(rec, new Date(epochMs));
    if (!pv || typeof pv.position !== 'object' || typeof pv.velocity !== 'object') {
        throw new Error('SGP4 propagation failed in test fixture');
    }
    return {
        position: { x: pv.position.x, y: pv.position.y, z: pv.position.z },
        velocity: { x: pv.velocity.x, y: pv.velocity.y, z: pv.velocity.z },
    };
}

describe('ConjunctionService (REQ-3-07, ICD-3-04, DEF-007, DEF-037, DEF-040)', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('throws RangeError on invalid thresholdKm / lookaheadSec and handles non-finite broadPhaseKm cleanly', () => {
        const svc = new ConjunctionService(16);
        const pos = new Float64Array([6800, 0, 0, 6805, 0, 0]);
        const vel = new Float64Array([0, 7.6, 0, 0, 7.6, 0]);
        const sats: TLE[] = [
            { ...ISS_TLE, name: 'S1', catalogNo: '25544' },
            { ...ISS_TLE, name: 'S2', catalogNo: '25545' },
        ];

        expect(() => svc.screen(sats, pos, vel, { thresholdKm: 0, lookaheadSec: 0 })).toThrow(RangeError);
        expect(() => svc.screen(sats, pos, vel, { thresholdKm: -5, lookaheadSec: 0 })).toThrow(RangeError);
        expect(() => svc.screen(sats, pos, vel, { thresholdKm: Number.NaN, lookaheadSec: 0 })).toThrow(RangeError);
        expect(() => svc.screen(sats, pos, vel, { thresholdKm: 10, lookaheadSec: -1 })).toThrow(RangeError);
        expect(() => svc.screen(sats, pos, vel, { thresholdKm: 10, lookaheadSec: Number.POSITIVE_INFINITY })).toThrow(RangeError);

        // Non-finite broadPhaseKm must be sanitized rather than poisoning screening
        const res = svc.screen(sats, pos, vel, {
            thresholdKm: 10,
            lookaheadSec: 0,
            broadPhaseKm: Number.NaN,
            refineWithSgp4: false,
        });
        expect(res.events.length).toBe(1);
        expect(res.effectiveBroadPhaseKm).toBe(10);
    });

    it('detects extended-lookahead (>= 90 s) curved SGP4 crossing LEO encounter with < 0.5 s TCA and < 1.0 km miss', () => {
        const T0 = Date.UTC(2026, 5, 1, 0, 0, 0);
        const crossOffsetSec = 150;
        const lookaheadSec = 180;
        const crossEpochMs = T0 + crossOffsetSec * 1000;

        // Asymmetric crossing orbits (circular inclined LEO vs eccentric polar orbit)
        // intersecting at crossEpochMs so orbital curvature creates > 5 km linear miss error
        const r = EARTH_RADIUS_KM + 650; // 7028.135 km
        const vCirc = Math.sqrt(MU / r);
        const posCross: Vec3Tuple = [r, 0, 0];
        const velA: Vec3Tuple = [0, vCirc * Math.cos(0.4), vCirc * Math.sin(0.4)];
        const velB: Vec3Tuple = [1.6, 0, vCirc * 1.12];

        const satA = stateVectorToTLE(posCross, velA, crossEpochMs, 'CROSS-A', 91001);
        const satB = stateVectorToTLE(posCross, velB, crossEpochMs, 'CROSS-B', 91002);

        // Compute direct SGP4 ground truth minimum separation over [0, 180 s]
        let trueMinDist = Infinity;
        let trueTcaSec = 0;
        for (let step = 0; step <= lookaheadSec * 10; step++) {
            const tSec = step * 0.1;
            const sA = sgp4StateAt(satA, T0 + tSec * 1000);
            const sB = sgp4StateAt(satB, T0 + tSec * 1000);
            const d = Math.hypot(
                sA.position.x - sB.position.x,
                sA.position.y - sB.position.y,
                sA.position.z - sB.position.z,
            );
            if (d < trueMinDist) {
                trueMinDist = d;
                trueTcaSec = tSec;
            }
        }
        expect(trueTcaSec).toBeGreaterThan(145);
        expect(trueTcaSec).toBeLessThan(155);
        expect(trueMinDist).toBeLessThan(5.0);

        // Verify linear straight-line extrapolation from T0 has > 1.0 km error (proving curved SGP4 necessity)
        const initA = sgp4StateAt(satA, T0);
        const initB = sgp4StateAt(satB, T0);
        const rx = initB.position.x - initA.position.x;
        const ry = initB.position.y - initA.position.y;
        const rz = initB.position.z - initA.position.z;
        const vx = initB.velocity.x - initA.velocity.x;
        const vy = initB.velocity.y - initA.velocity.y;
        const vz = initB.velocity.z - initA.velocity.z;
        const linTca = Math.max(0, Math.min(lookaheadSec, -(rx * vx + ry * vy + rz * vz) / (vx * vx + vy * vy + vz * vz)));
        const linMiss = Math.hypot(rx + vx * linTca, ry + vy * linTca, rz + vz * linTca);
        expect(Math.abs(linMiss - trueMinDist)).toBeGreaterThan(1.0);

        const posArr = new Float64Array([
            initA.position.x, initA.position.y, initA.position.z,
            initB.position.x, initB.position.y, initB.position.z,
        ]);
        const velArr = new Float64Array([
            initA.velocity.x, initA.velocity.y, initA.velocity.z,
            initB.velocity.x, initB.velocity.y, initB.velocity.z,
        ]);

        const svc = new ConjunctionService(16);
        const result = svc.screen([satA, satB], posArr, velArr, {
            thresholdKm: 15,
            lookaheadSec,
            refineWithSgp4: true,
            simTimeMs: T0,
        });

        expect(result.events.length).toBe(1);
        const ev = result.events[0];
        expect(Math.abs(ev.timeToClosestSec - trueTcaSec)).toBeLessThan(0.5);
        expect(Math.abs(ev.missDistanceKm - trueMinDist)).toBeLessThan(1.0);
        expect([ev.primaryCatalogNo, ev.secondaryCatalogNo].sort()).toEqual(['91001', '91002']);
    });

    it('supports cooperative screenAsync and immediate shouldAbort cancellation', async () => {
        const T0 = Date.UTC(2026, 5, 1, 0, 0, 0);
        const r = EARTH_RADIUS_KM + 450;
        const vCirc = Math.sqrt(MU / r);
        const satA = stateVectorToTLE([r, 0, 0], [0, vCirc, 0], T0, 'ASYNC-A', 92001);
        const satB = stateVectorToTLE([r + 2, 0, 0], [0, vCirc, 0.2], T0, 'ASYNC-B', 92002);
        const sats: TLE[] = [satA, satB];

        const svc = new ConjunctionService(16);
        const fullRes = await svc.screenAsync(sats, {
            thresholdKm: 10,
            lookaheadSec: 20,
            refineWithSgp4: true,
            simTimeMs: T0,
            frameBudgetMs: 8,
            shouldAbort: () => false,
        });
        expect(fullRes.aborted).not.toBe(true);
        expect(fullRes.events.length).toBe(1);

        const abortedRes = await svc.screenAsync(sats, {
            thresholdKm: 10,
            lookaheadSec: 20,
            refineWithSgp4: true,
            simTimeMs: T0,
            frameBudgetMs: 8,
            shouldAbort: () => true,
        });
        expect(abortedRes.aborted).toBe(true);
        expect(abortedRes.events.length).toBe(0);
    });

    it('enforces 15s birth-window grace (incl. backward scrub pre-birth immunity), toggleable sibling debris filter, and full sorting before maxAlerts', () => {
        const birthEpochMs = Date.UTC(2026, 5, 1, 1, 0, 0);
        const parent: TLE = { ...ISS_TLE, catalogNo: '25544', satId: 25544 };
        const frag1: TLE = {
            ...ISS_TLE,
            name: 'DEB-1',
            catalogNo: '10000000',
            satId: 10000000,
            breakupId: 'BK-1',
            originParentId: '25544',
            breakupEpochMs: birthEpochMs,
            generation: 1,
        };
        const frag2: TLE = {
            ...ISS_TLE,
            name: 'DEB-2',
            catalogNo: '10000001',
            satId: 10000001,
            breakupId: 'BK-1',
            originParentId: '25544',
            breakupEpochMs: birthEpochMs,
            generation: 1,
        };

        // Pre-birth backward scrub immunity (< birthEpochMs)
        expect(isBirthWindowGuarded(frag1, frag2, birthEpochMs - 5000, 1.0, -1.0)).toBe(true);
        expect(isBirthWindowGuarded(parent, frag1, birthEpochMs - 1000, 1.0, -1.0)).toBe(true);
        // Inside 15 s birth grace window
        expect(isBirthWindowGuarded(frag1, frag2, birthEpochMs + 14_999, 1.0, -1.0)).toBe(true);
        // After 15 s birth grace window with active approaching TCA > 1e-3 s
        expect(isBirthWindowGuarded(frag1, frag2, birthEpochMs + 15_000, 1.0, -1.0)).toBe(false);

        // Unequal breakupEpochMs (G1 born T - 60s, G2 child born T - 5s): Math.max must protect newer G2
        const nowT = birthEpochMs + 60_000;
        const g1Parent: TLE = {
            ...ISS_TLE,
            name: 'DEB-G1',
            catalogNo: '10000010',
            satId: 10000010,
            breakupId: 'BK-G1',
            originParentId: '25544',
            breakupEpochMs: nowT - 60_000,
            generation: 1,
        };
        const g2Child: TLE = {
            ...ISS_TLE,
            name: 'DEB-G2',
            catalogNo: '10000011',
            satId: 10000011,
            breakupId: 'BK-G2',
            originParentId: '10000010',
            breakupEpochMs: nowT - 5_000,
            generation: 2,
        };
        expect(isBirthWindowGuarded(g1Parent, g2Child, nowT, 1.0, -1.0)).toBe(true);
        expect(isBirthWindowGuarded(g2Child, g1Parent, nowT, 1.0, -1.0)).toBe(true);

        // Null velocities branch: ConjunctionService.screen must still detect close encounter without false velocity-Taylor rejection
        const svcNull = new ConjunctionService(16);
        const T0Null = Date.UTC(2026, 5, 1, 0, 0, 0);
        const rNull = EARTH_RADIUS_KM + 500;
        const vCircNull = Math.sqrt(MU / rNull);
        const satNullA = stateVectorToTLE([rNull, 0, 0], [0, vCircNull, 0], T0Null, 'NULLV-A', 95001);
        const satNullB = stateVectorToTLE([rNull + 3, 0, 0], [0, vCircNull, 0.1], T0Null, 'NULLV-B', 95002);
        const nullPos = new Float64Array([rNull, 0, 0, rNull + 3, 0, 0]);
        const nullRes = svcNull.screen([satNullA, satNullB], nullPos, null, {
            thresholdKm: 10,
            lookaheadSec: 20,
            refineWithSgp4: true,
            simTimeMs: T0Null,
        });
        expect(nullRes.events.length).toBe(1);
        expect(nullRes.events[0].missDistanceKm).toBeLessThanOrEqual(5);

        // Toggleable sibling debris filter (< 1.2 km/s) on actively approaching pair (r_rel . v_rel < 0, tca = 20 s > 1e-3 s)
        const svc = new ConjunctionService(16);
        const sibPos = new Float64Array([6800, 0, 0, 6804, 0, 0]);
        const sibVel = new Float64Array([0.2, 7.6, 0, 0, 7.6, 0]); // relSpeed = 0.2 km/s < 1.2 km/s, approaching to 0 km at tca = 20 s
        const suppressed = svc.screen([frag1, frag2], sibPos, sibVel, {
            thresholdKm: 10,
            lookaheadSec: 20,
            refineWithSgp4: false,
            simTimeMs: birthEpochMs + 20_000,
            includeSiblingDebris: false,
        });
        expect(suppressed.events.length).toBe(0);

        const included = svc.screen([frag1, frag2], sibPos, sibVel, {
            thresholdKm: 10,
            lookaheadSec: 20,
            refineWithSgp4: false,
            simTimeMs: birthEpochMs + 20_000,
            includeSiblingDebris: true,
        });
        expect(included.events.length).toBe(1);

        // Full ranking BEFORE maxAlerts slice
        const rankSats: TLE[] = [
            { ...ISS_TLE, name: 'A1', catalogNo: '101' },
            { ...ISS_TLE, name: 'A2', catalogNo: '102' },
            { ...ISS_TLE, name: 'B1', catalogNo: '201' },
            { ...ISS_TLE, name: 'B2', catalogNo: '202' },
            { ...ISS_TLE, name: 'C1', catalogNo: '301' },
            { ...ISS_TLE, name: 'C2', catalogNo: '302' },
            { ...ISS_TLE, name: 'D1', catalogNo: '401' },
            { ...ISS_TLE, name: 'D2', catalogNo: '402' },
        ];
        // Pair separations: 25 km, 15 km, 2 km, 8 km (placed in widely separated clusters)
        const rankPos = new Float64Array([
            7000, 0, 0, 7025, 0, 0,
            0, 7000, 0, 0, 7015, 0,
            -7000, 0, 0, -7002, 0, 0,
            0, -7000, 0, 0, -7008, 0,
        ]);
        const rankVel = new Float64Array(rankPos.length);
        const ranked = svc.screen(rankSats, rankPos, rankVel, {
            thresholdKm: 30,
            lookaheadSec: 0,
            refineWithSgp4: false,
            maxAlerts: 2,
        });
        expect(ranked.events.length).toBe(2);
        expect(ranked.events[0].missDistanceKm).toBeCloseTo(2, 6);
        expect(ranked.events[1].missDistanceKm).toBeCloseTo(8, 6);
    });

    it('guards post-birth receding fragments (tcaSec <= 1e-3 && rRelDotVRel >= 0) without suppressing approaching or unrelated pairs', () => {
        const birthEpochMs = Date.UTC(2026, 5, 1, 1, 0, 0);
        const postBirthMs = birthEpochMs + 30_000; // strictly after 15 s birth window

        const parent: TLE = { ...ISS_TLE, name: 'PARENT', catalogNo: '25544', satId: 25544 };
        const unrelated: TLE = { ...ISS_TLE, name: 'OTHER', catalogNo: '25599', satId: 25599 };
        const frag1: TLE = {
            ...ISS_TLE,
            name: 'DEB-R1',
            catalogNo: '10000100',
            satId: 10000100,
            breakupId: 'BK-RECEDE',
            originParentId: '25544',
            breakupEpochMs: birthEpochMs,
            generation: 1,
        };
        const frag2: TLE = {
            ...ISS_TLE,
            name: 'DEB-R2',
            catalogNo: '10000101',
            satId: 10000101,
            breakupId: 'BK-RECEDE',
            originParentId: '25544',
            breakupEpochMs: birthEpochMs,
            generation: 1,
        };

        // Direct unit assertions on post-birth receding guard
        expect(isBirthWindowGuarded(frag1, frag2, postBirthMs, 0, 0)).toBe(true);
        expect(isBirthWindowGuarded(frag1, frag2, postBirthMs, 1e-3, 0.25)).toBe(true);
        expect(isBirthWindowGuarded(parent, frag1, postBirthMs, 0, 0.5)).toBe(true);
        expect(isBirthWindowGuarded(frag1, parent, postBirthMs, 5e-4, 0)).toBe(true);

        // Approaching (rRelDotVRel < 0) or non-zero future TCA (> 1e-3) after 15 s MUST NOT be suppressed
        expect(isBirthWindowGuarded(frag1, frag2, postBirthMs, 0, -0.5)).toBe(false);
        expect(isBirthWindowGuarded(frag1, frag2, postBirthMs, 2e-3, 0.5)).toBe(false);
        expect(isBirthWindowGuarded(parent, frag1, postBirthMs, 1.0, -0.5)).toBe(false);

        // Unrelated objects are never suppressed by birth-window/receding guard
        expect(isBirthWindowGuarded(parent, unrelated, postBirthMs, 0, 0.5)).toBe(false);
        expect(isBirthWindowGuarded(frag1, unrelated, birthEpochMs + 1000, 0, 0.5)).toBe(false);

        // End-to-end ConjunctionService.screen verification after 15 s birth window
        const svc = new ConjunctionService(16);
        const posClose = new Float64Array([6800, 0, 0, 6804, 0, 0]);
        // Receding: r_rel = [+4, 0, 0], v_rel = [+0.5, 0, 0] -> r_rel . v_rel = +2 > 0, tca = 0
        const velReceding = new Float64Array([0, 7.6, 0, 0.5, 7.6, 0]);
        // Approaching: r_rel = [+4, 0, 0], v_rel = [-0.5, 0, 0] -> r_rel . v_rel = -2 < 0, tca = 8 s
        const velApproaching = new Float64Array([0.5, 7.6, 0, 0, 7.6, 0]);

        const recedingSibs = svc.screen([frag1, frag2], posClose, velReceding, {
            thresholdKm: 10,
            lookaheadSec: 20,
            refineWithSgp4: false,
            simTimeMs: postBirthMs,
            includeSiblingDebris: true,
        });
        expect(recedingSibs.events.length).toBe(0);

        const approachingSibs = svc.screen([frag1, frag2], posClose, velApproaching, {
            thresholdKm: 10,
            lookaheadSec: 20,
            refineWithSgp4: false,
            simTimeMs: postBirthMs,
            includeSiblingDebris: true,
        });
        expect(approachingSibs.events.length).toBe(1);

        const recedingUnrelated = svc.screen([parent, unrelated], posClose, velReceding, {
            thresholdKm: 10,
            lookaheadSec: 20,
            refineWithSgp4: false,
            simTimeMs: postBirthMs,
            includeSiblingDebris: true,
        });
        expect(recedingUnrelated.events.length).toBe(1);
    });

    it('gracefully handles single-object SGP4 propagation failures while still detecting valid conjunctions', async () => {
        const T0 = Date.UTC(2026, 5, 1, 0, 0, 0);
        const r = EARTH_RADIUS_KM + 500;
        const vCirc = Math.sqrt(MU / r);
        const satA = stateVectorToTLE([r, 0, 0], [0, vCirc, 0], T0, 'GOOD-A', 96001);
        const satB = stateVectorToTLE([r + 2.5, 0, 0], [0, vCirc, 0.15], T0, 'GOOD-B', 96002);
        const corruptSat: TLE = {
            name: 'BAD-SGP4',
            catalogNo: '96999',
            satId: 96999,
            line1: '1 96999U INVALID TLE LINE',
            line2: '2 96999 INVALID TLE LINE',
        };

        const stA = sgp4StateAt(satA, T0);
        const stB = sgp4StateAt(satB, T0);
        const sats = [corruptSat, satA, satB];

        // 1. Explicit finite Float32 caller (pos, vel) with corrupt TLE: no throw; valid SGP4-refined pair has isPrecisionState=true; corrupt linear fallback has isPrecisionState=false
        const posFiniteF32 = new Float32Array([
            r + 1, 0, 0,
            stA.position.x, stA.position.y, stA.position.z,
            stB.position.x, stB.position.y, stB.position.z,
        ]);
        const velFiniteF32 = new Float32Array([
            0, vCirc, 0,
            stA.velocity.x, stA.velocity.y, stA.velocity.z,
            stB.velocity.x, stB.velocity.y, stB.velocity.z,
        ]);

        const svc = new ConjunctionService(16);
        const syncFinite = svc.screen(sats, posFiniteF32, velFiniteF32, {
            thresholdKm: 10,
            lookaheadSec: 20,
            refineWithSgp4: true,
            simTimeMs: T0,
        });
        const validPairEv = syncFinite.events.find((ev) => {
            const ids = [ev.primaryCatalogNo, ev.secondaryCatalogNo].sort();
            return ids[0] === '96001' && ids[1] === '96002';
        });
        expect(validPairEv).toBeDefined();
        expect(validPairEv!.isPrecisionState).toBe(true);
        for (const ev of syncFinite.events) {
            if (ev.primaryCatalogNo === '96999' || ev.secondaryCatalogNo === '96999') {
                expect(ev.isPrecisionState).toBe(false);
            }
        }

        // 2. Unpropagated / NaN state for corrupt TLE in screen(): skipped cleanly so only valid pair is reported
        const posWithNan = new Float64Array([
            Number.NaN, Number.NaN, Number.NaN,
            stA.position.x, stA.position.y, stA.position.z,
            stB.position.x, stB.position.y, stB.position.z,
        ]);
        const velFiniteF64 = new Float64Array([
            0, vCirc, 0,
            stA.velocity.x, stA.velocity.y, stA.velocity.z,
            stB.velocity.x, stB.velocity.y, stB.velocity.z,
        ]);
        const syncSkipped = svc.screen(sats, posWithNan, velFiniteF64, {
            thresholdKm: 10,
            lookaheadSec: 20,
            refineWithSgp4: true,
            simTimeMs: T0,
        });
        expect(syncSkipped.events.length).toBe(1);
        expect([syncSkipped.events[0].primaryCatalogNo, syncSkipped.events[0].secondaryCatalogNo].sort()).toEqual(['96001', '96002']);
        expect(syncSkipped.events[0].isPrecisionState).toBe(true);

        // 3. screenAsync propagates directly from TLEs: corrupt TLE skipped cleanly, only valid precision pair returned
        const asyncRes = await svc.screenAsync(sats, {
            thresholdKm: 10,
            lookaheadSec: 20,
            refineWithSgp4: true,
            simTimeMs: T0,
            frameBudgetMs: 8,
        });
        expect(asyncRes.aborted).not.toBe(true);
        expect(asyncRes.events.length).toBe(1);
        expect([asyncRes.events[0].primaryCatalogNo, asyncRes.events[0].secondaryCatalogNo].sort()).toEqual(['96001', '96002']);
        expect(asyncRes.events[0].isPrecisionState).toBe(true);
    });

    it('excludes idxA === idxB self-conjunctions for single objects, coincident states, and Morton cell-boundary clusters (DEF-047)', () => {
        const svc = new ConjunctionService(32);

        // Single satellite -> zero self-conjunctions
        const singleRes = svc.screen(
            [{ ...ISS_TLE, name: 'SOLO', catalogNo: '97001' }],
            new Float64Array([7000, 0, 0]),
            new Float64Array([0, 7.5, 0]),
            { thresholdKm: 50, lookaheadSec: 0, refineWithSgp4: false },
        );
        expect(singleRes.events.length).toBe(0);

        // Exact coincident positions at Morton cell edge (k = 512 -> x = 0.0) and interior
        const edge = -50000 + 512 * (100000 / 1024); // 0.0 km
        const sats: TLE[] = [
            { ...ISS_TLE, name: 'C0', catalogNo: '97010' },
            { ...ISS_TLE, name: 'C1', catalogNo: '97011' },
            { ...ISS_TLE, name: 'C2', catalogNo: '97012' },
            { ...ISS_TLE, name: 'C3', catalogNo: '97013' },
        ];
        const pos = new Float64Array([
            edge, 7000, 0,
            edge, 7000, 0,
            edge - 1e-6, 7000, 0,
            edge + 1e-6, 7000, 0,
        ]);
        const vel = new Float64Array(pos.length);

        const res = svc.screen(sats, pos, vel, {
            thresholdKm: 10,
            lookaheadSec: 0,
            refineWithSgp4: false,
            maxAlerts: 50,
        });
        // C(4, 2) = 6 unique unordered pairs, zero self-pairs, zero duplicates
        expect(res.events.length).toBe(6);
        const pairKeys = new Set<string>();
        for (const ev of res.events) {
            expect(ev.primaryIndex).not.toBe(ev.secondaryIndex);
            expect(ev.primaryCatalogNo).not.toBe(ev.secondaryCatalogNo);
            const lo = Math.min(ev.primaryIndex, ev.secondaryIndex);
            const hi = Math.max(ev.primaryIndex, ev.secondaryIndex);
            pairKeys.add(`${lo}:${hi}`);
        }
        expect(pairKeys.size).toBe(6);
    });

    it('prunes strictly to top maxAlerts sorted by ascending missDistanceKm', () => {
        const distancesKm = [28, 19, 3.5, 11, 0.8, 22, 6.2, 14.5, 1.5, 9.0, 25, 4.1];
        const sats: TLE[] = [];
        const pos = new Float64Array(distancesKm.length * 2 * 3);
        const vel = new Float64Array(pos.length);

        for (let i = 0; i < distancesKm.length; i++) {
            const angle = (i / distancesKm.length) * Math.PI * 2;
            const cx = Math.cos(angle) * 9000;
            const cy = Math.sin(angle) * 9000;
            const cz = (i % 3) * 1500;
            const idxA = i * 2;
            const idxB = i * 2 + 1;
            sats.push({ ...ISS_TLE, name: `P${i}A`, catalogNo: String(98000 + idxA) });
            sats.push({ ...ISS_TLE, name: `P${i}B`, catalogNo: String(98000 + idxB) });
            pos[idxA * 3 + 0] = cx;
            pos[idxA * 3 + 1] = cy;
            pos[idxA * 3 + 2] = cz;
            pos[idxB * 3 + 0] = cx + distancesKm[i];
            pos[idxB * 3 + 1] = cy;
            pos[idxB * 3 + 2] = cz;
        }

        const svc = new ConjunctionService(64);
        const top5 = svc.screen(sats, pos, vel, {
            thresholdKm: 30,
            lookaheadSec: 0,
            refineWithSgp4: false,
            maxAlerts: 5,
        });
        expect(top5.events.length).toBe(5);
        const expectedTop5 = [...distancesKm].sort((a, b) => a - b).slice(0, 5);
        for (let i = 0; i < 5; i++) {
            expect(top5.events[i].missDistanceKm).toBeCloseTo(expectedTop5[i], 6);
        }

        const top1 = svc.screen(sats, pos, vel, {
            thresholdKm: 30,
            lookaheadSec: 0,
            refineWithSgp4: false,
            maxAlerts: 1,
        });
        expect(top1.events.length).toBe(1);
        expect(top1.events[0].missDistanceKm).toBeCloseTo(0.8, 6);
    });

    it('screenAsync yields cooperatively across multiple frameBudgetMs ticks and matches synchronous screen() identically', async () => {
        const T0 = Date.UTC(2026, 5, 1, 0, 0, 0);
        const sats: TLE[] = [];
        const rBase = EARTH_RADIUS_KM + 550;
        const vCirc = Math.sqrt(MU / rBase);

        // 40 satellites across 8 clusters (5 satellites per cluster) producing multiple conjunctions
        for (let c = 0; c < 8; c++) {
            const angle = (c / 8) * Math.PI * 2;
            const px = Math.cos(angle) * rBase;
            const py = Math.sin(angle) * rBase;
            const vx = -Math.sin(angle) * vCirc;
            const vy = Math.cos(angle) * vCirc;
            for (let m = 0; m < 5; m++) {
                const id = 99000 + c * 10 + m;
                const offset = m * 3.2;
                sats.push(
                    stateVectorToTLE(
                        [px + offset, py, m * 0.5],
                        [vx, vy, (m - 2) * 0.08],
                        T0,
                        `ASYNC-C${c}-M${m}`,
                        id,
                    ),
                );
            }
        }

        const posArr = new Float64Array(sats.length * 3);
        const velArr = new Float64Array(sats.length * 3);
        for (let i = 0; i < sats.length; i++) {
            const st = sgp4StateAt(sats[i], T0);
            posArr[i * 3 + 0] = st.position.x;
            posArr[i * 3 + 1] = st.position.y;
            posArr[i * 3 + 2] = st.position.z;
            velArr[i * 3 + 0] = st.velocity.x;
            velArr[i * 3 + 1] = st.velocity.y;
            velArr[i * 3 + 2] = st.velocity.z;
        }

        const svcSync = new ConjunctionService(64);
        const syncRes = svcSync.screen(sats, posArr, velArr, {
            thresholdKm: 12,
            lookaheadSec: 20,
            refineWithSgp4: true,
            simTimeMs: T0,
            maxAlerts: 100,
        });
        expect(syncRes.events.length).toBeGreaterThan(5);

        // Deterministic advancing monotonic clock to force multi-tick cooperative yielding
        let fakeNowMs = 1000;
        const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => {
            fakeNowMs += 2.0;
            return fakeNowMs;
        });

        let abortChecks = 0;
        const svcAsync = new ConjunctionService(64);
        const asyncRes = await svcAsync.screenAsync(sats, {
            thresholdKm: 12,
            lookaheadSec: 20,
            refineWithSgp4: true,
            simTimeMs: T0,
            maxAlerts: 100,
            frameBudgetMs: 3,
            shouldAbort: () => {
                abortChecks++;
                return false;
            },
        });

        expect(asyncRes.aborted).not.toBe(true);
        expect(abortChecks).toBeGreaterThan(1);
        expect(asyncRes.events.length).toBe(syncRes.events.length);

        const toMap = (events: typeof syncRes.events) => {
            const map = new Map<string, { miss: number; tca: number }>();
            for (const ev of events) {
                const pair = [ev.primaryCatalogNo, ev.secondaryCatalogNo].sort().join(':');
                map.set(pair, { miss: ev.missDistanceKm, tca: ev.timeToClosestSec });
            }
            return map;
        };
        const syncMap = toMap(syncRes.events);
        const asyncMap = toMap(asyncRes.events);
        expect([...asyncMap.keys()].sort()).toEqual([...syncMap.keys()].sort());
        for (const [key, sVal] of syncMap.entries()) {
            const aVal = asyncMap.get(key)!;
            expect(Math.abs(aVal.miss - sVal.miss)).toBeLessThan(1e-3);
            expect(Math.abs(aVal.tca - sVal.tca)).toBeLessThan(0.05);
        }

        // Mid-flight cooperative abort after first check
        let midChecks = 0;
        const midAbort = await svcAsync.screenAsync(sats, {
            thresholdKm: 12,
            lookaheadSec: 20,
            refineWithSgp4: true,
            simTimeMs: T0,
            frameBudgetMs: 3,
            shouldAbort: () => {
                midChecks++;
                return midChecks >= 2;
            },
        });
        nowSpy.mockRestore();
        expect(midAbort.aborted).toBe(true);
        expect(midAbort.events.length).toBe(0);
    });

    it('screenAsync cooperatively yields and aborts during initial scan on large (>= 300) catalogs crossing the 256-satellite chunk boundary', async () => {
        const T0 = Date.UTC(2026, 6, 1, 0, 0, 0);
        const largeCatalog = generateMegaShellTLEs(600, T0, 100000);

        let fakeNowMs = 500;
        const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => {
            fakeNowMs += 1.5;
            return fakeNowMs;
        });

        let abortChecks = 0;
        let visitedCount = 0;
        const svc = new ConjunctionService(largeCatalog.length);
        const aborted = await svc.screenAsync(largeCatalog, {
            thresholdKm: 10,
            lookaheadSec: 20,
            refineWithSgp4: true,
            simTimeMs: T0,
            frameBudgetMs: 1,
            isVisible: () => {
                visitedCount++;
                return true;
            },
            shouldAbort: () => {
                abortChecks++;
                return abortChecks >= 2;
            },
        });

        nowSpy.mockRestore();

        expect(aborted.aborted).toBe(true);
        expect(aborted.events.length).toBe(0);
        expect(abortChecks).toBeGreaterThanOrEqual(2);
        // Proves cooperative yield + abort occurred at the 256-satellite scan chunk boundary (not spuriously at index 0)
        expect(visitedCount).toBeGreaterThanOrEqual(256);
        expect(visitedCount).toBeLessThan(largeCatalog.length);
    });

    it('computes exact 3D linear kinematics, tie-break ordering, elapsedMs bounds, and broad-phase reach (kills #42, #44, #45, #48)', () => {
        const svc = new ConjunctionService(32);

        // Two pairs with identical CRITICAL missDistanceKm = 2.0 km, different TCAs (5 s vs 15 s)
        // Pair A: r_rel(0) = [10, 2, 0], v_rel(0) = [-2, 0, 0] -> TCA = 5 s, miss = 2 km, cur = sqrt(104), relSpd = 2 km/s
        // Pair B: r_rel(0) = [30, 2, 0], v_rel(0) = [-2, 0, 0] -> TCA = 15 s, miss = 2 km, cur = sqrt(904), relSpd = 2 km/s
        const sats: TLE[] = [
            { ...ISS_TLE, name: 'TIE-B1', catalogNo: '99101' },
            { ...ISS_TLE, name: 'TIE-B2', catalogNo: '99102' },
            { ...ISS_TLE, name: 'TIE-A1', catalogNo: '99103' },
            { ...ISS_TLE, name: 'TIE-A2', catalogNo: '99104' },
        ];
        const pos = new Float64Array([
            0, 7000, 0, 30, 7002, 0,       // Pair B (TCA = 15 s)
            7000, 0, 0, 7010, 2, 0,        // Pair A (TCA = 5 s)
        ]);
        const vel = new Float64Array([
            2, 0, 0, 0, 0, 0,              // v_rel = [-2, 0, 0]
            2, 0, 0, 0, 0, 0,              // v_rel = [-2, 0, 0]
        ]);

        let nowMs = 5000;
        const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => {
            nowMs += 3;
            return nowMs;
        });
        const res = svc.screen(sats, pos, vel, {
            thresholdKm: 10,
            lookaheadSec: 20,
            refineWithSgp4: false,
            maxAlerts: 10,
        });
        nowSpy.mockRestore();

        expect(res.events.length).toBe(2);
        // Smaller timeToClosestSec (5 s) MUST precede larger (15 s) when severity & missDistanceKm tie
        expect(res.events[0].timeToClosestSec).toBeCloseTo(5, 6);
        expect(res.events[1].timeToClosestSec).toBeCloseTo(15, 6);
        expect(res.events[0].missDistanceKm).toBeCloseTo(2, 6);
        expect(res.events[0].currentDistanceKm).toBeCloseTo(Math.hypot(10, 2, 0), 6);
        expect(res.events[1].currentDistanceKm).toBeCloseTo(Math.hypot(30, 2, 0), 6);
        expect(res.events[0].relativeSpeedKmS).toBeCloseTo(2, 6);
        expect(res.events[0].severity).toBe('CRITICAL');
        expect(res.candidatePairs).toBeGreaterThanOrEqual(2);
        // Broad-phase reach for lookaheadSec=20, thresholdKm=10 must stay tightly bounded (not inflated by * -> /)
        expect(res.effectiveBroadPhaseKm).toBeGreaterThanOrEqual(10 + 20 * 20);
        expect(res.effectiveBroadPhaseKm).toBeLessThan(10 + 30 * 20);

        // maxAlerts = 2 across 5 closing pairs [5, 10, 40, 60, 80] with thresholdKm = 100 (DSDS §8.3.3 #30)
        const misses = [40, 60, 5, 80, 10];
        const pruneSats: TLE[] = [];
        const prunePos = new Float64Array(misses.length * 6);
        const pruneVel = new Float64Array(misses.length * 6);
        misses.forEach((m, i) => {
            const ang = (i / misses.length) * Math.PI * 2;
            const cx = Math.cos(ang) * 9000;
            const cy = Math.sin(ang) * 9000;
            const cz = i * 800;
            pruneSats.push({ ...ISS_TLE, name: `PR-${i}A`, catalogNo: String(99200 + i * 2) });
            pruneSats.push({ ...ISS_TLE, name: `PR-${i}B`, catalogNo: String(99201 + i * 2) });
            prunePos[i * 6 + 0] = cx;
            prunePos[i * 6 + 1] = cy;
            prunePos[i * 6 + 2] = cz;
            prunePos[i * 6 + 3] = cx + 10;
            prunePos[i * 6 + 4] = cy + m;
            prunePos[i * 6 + 5] = cz;
            pruneVel[i * 6 + 0] = 1.0;
            pruneVel[i * 6 + 3] = 0.0;
        });
        const pruned = svc.screen(pruneSats, prunePos, pruneVel, {
            thresholdKm: 100,
            lookaheadSec: 20,
            refineWithSgp4: false,
            maxAlerts: 2,
        });
        expect(pruned.events.length).toBe(2);
        expect(pruned.events[0].missDistanceKm).toBeCloseTo(5, 5);
        expect(pruned.events[0].timeToClosestSec).toBeCloseTo(10, 5);
        expect(pruned.events[1].missDistanceKm).toBeCloseTo(10, 5);
        expect(pruned.events[1].timeToClosestSec).toBeCloseTo(10, 5);
    });

    it('refines asymmetric curved SGP4 encounters tightly across interior, tail, grazing, and near-zero TCAs (kills #44, #45)', () => {
        const T0 = Date.UTC(2026, 5, 1, 0, 0, 0);
        const r = EARTH_RADIUS_KM + 600;
        const vCirc = Math.sqrt(MU / r);
        const svc = new ConjunctionService(16);

        // Test TCAs at: 0.02 s (near zero), 7.3 s (interior of [0, 20]), 48.3 s (non-multiple tail lookaheadSec=55)
        for (const [crossSec, lookaheadSec, offsetKm] of [
            [0.02, 20, 0.4],
            [7.3, 20, 0.5],
            [48.3, 55, 0.6],
            [179.5, 180, 0.8],
        ] as const) {
            const crossMs = T0 + crossSec * 1000;
            const satA = stateVectorToTLE([r, 0, 0], [0, vCirc * Math.cos(0.35), vCirc * Math.sin(0.35)], crossMs, 'R-A', 99301);
            const satB = stateVectorToTLE([r + offsetKm, 0, 0], [1.4, 0, vCirc * 1.1], crossMs, 'R-B', 99302);
            const initA = sgp4StateAt(satA, T0);
            const initB = sgp4StateAt(satB, T0);

            const pos = new Float64Array([
                initA.position.x, initA.position.y, initA.position.z,
                initB.position.x, initB.position.y, initB.position.z,
            ]);
            const vel = new Float64Array([
                initA.velocity.x, initA.velocity.y, initA.velocity.z,
                initB.velocity.x, initB.velocity.y, initB.velocity.z,
            ]);

            const res = svc.screen([satA, satB], pos, vel, {
                thresholdKm: 15,
                lookaheadSec,
                refineWithSgp4: true,
                simTimeMs: T0,
            });
            expect(res.events.length).toBe(1);
            const ev = res.events[0];
            const tcaMs = T0 + ev.timeToClosestSec * 1000;
            const tA = sgp4StateAt(satA, tcaMs);
            const tB = sgp4StateAt(satB, tcaMs);
            const exactDistAtTca = Math.hypot(
                tA.position.x - tB.position.x,
                tA.position.y - tB.position.y,
                tA.position.z - tB.position.z,
            );
            const exactRelSpdAtTca = Math.hypot(
                tA.velocity.x - tB.velocity.x,
                tA.velocity.y - tB.velocity.y,
                tA.velocity.z - tB.velocity.z,
            );
            const exactCurDist = Math.hypot(
                initA.position.x - initB.position.x,
                initA.position.y - initB.position.y,
                initA.position.z - initB.position.z,
            );
            expect(Math.abs(ev.timeToClosestSec - crossSec)).toBeLessThan(0.05);
            expect(Math.abs(ev.missDistanceKm - offsetKm)).toBeLessThan(0.05);
            expect(ev.missDistanceKm).toBeCloseTo(exactDistAtTca, 3);
            expect(ev.relativeSpeedKmS).toBeCloseTo(exactRelSpdAtTca, 3);
            expect(ev.currentDistanceKm).toBeCloseTo(exactCurDist, 3);
            expect(ev.isPrecisionState).toBe(true);
        }

        // Grazing oracle around thresholdKm = 50 km: 49.90 km MUST be detected, 50.15 km MUST NOT
        const crossMs = T0 + 13_400;
        const grazA = stateVectorToTLE([r, 0, 0], [0, vCirc * Math.cos(0.4), vCirc * Math.sin(0.4)], crossMs, 'GZ-A', 99311);
        const grazIn = stateVectorToTLE([r + 49.90, 0, 0], [0, vCirc * Math.cos(-0.4), vCirc * Math.sin(-0.4)], crossMs, 'GZ-IN', 99312);
        const grazOut = stateVectorToTLE([r + 50.15, 0, 0], [0, vCirc * Math.cos(-0.4), vCirc * Math.sin(-0.4)], crossMs, 'GZ-OUT', 99313);
        const gInitA = sgp4StateAt(grazA, T0);
        const gInitIn = sgp4StateAt(grazIn, T0);
        const gInitOut = sgp4StateAt(grazOut, T0);
        const gResIn = svc.screen(
            [grazA, grazIn],
            new Float64Array([gInitA.position.x, gInitA.position.y, gInitA.position.z, gInitIn.position.x, gInitIn.position.y, gInitIn.position.z]),
            new Float64Array([gInitA.velocity.x, gInitA.velocity.y, gInitA.velocity.z, gInitIn.velocity.x, gInitIn.velocity.y, gInitIn.velocity.z]),
            { thresholdKm: 50, lookaheadSec: 20, refineWithSgp4: true, simTimeMs: T0 },
        );
        expect(gResIn.events.length).toBe(1);
        expect(gResIn.events[0].missDistanceKm).toBeCloseTo(49.90, 1);

        const gResOut = svc.screen(
            [grazA, grazOut],
            new Float64Array([gInitA.position.x, gInitA.position.y, gInitA.position.z, gInitOut.position.x, gInitOut.position.y, gInitOut.position.z]),
            new Float64Array([gInitA.velocity.x, gInitA.velocity.y, gInitA.velocity.z, gInitOut.velocity.x, gInitOut.velocity.y, gInitOut.velocity.z]),
            { thresholdKm: 50, lookaheadSec: 20, refineWithSgp4: true, simTimeMs: T0 },
        );
        expect(gResOut.events.length).toBe(0);
    });

    it('screenAsync respects generous frameBudgetMs without spurious yielding and handles visibility, extended lookahead, and >256-sat completion (kills #38, #39)', async () => {
        const T0 = Date.UTC(2026, 5, 1, 0, 0, 0);
        const r = EARTH_RADIUS_KM + 550;
        const vCirc = Math.sqrt(MU / r);

        const satA = stateVectorToTLE([r, 0, 0], [0, vCirc * Math.cos(0.4), vCirc * Math.sin(0.4)], T0 + 150_000, 'SA-A', 99401);
        const satB = stateVectorToTLE([r + 0.5, 0, 0], [1.5, 0, vCirc * 1.12], T0 + 150_000, 'SA-B', 99402);
        const satHidden = stateVectorToTLE([r + 0.2, 0, 0], [1.5, 0, vCirc * 1.12], T0 + 150_000, 'SA-HID', 99403);

        // Generous budget (1500 ms) with mocked clock starting at 1000 (+0.5 ms/call):
        // original (now - start) stays << 1500 so yieldToMainThread (rAF/setTimeout) must NOT trigger;
        // mutant (now + start) >= 2000 >= 1500 triggers spurious yields on every check!
        const origRaf = globalThis.requestAnimationFrame;
        let rafYields = 0;
        globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
            rafYields++;
            cb(0);
            return rafYields;
        }) as typeof requestAnimationFrame;
        const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
        let fakeNowMs = 1000;
        const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => {
            fakeNowMs += 0.5;
            return fakeNowMs;
        });
        let abortChecks = 0;
        const svc = new ConjunctionService(32);
        let res: Awaited<ReturnType<typeof svc.screenAsync>>;
        try {
            res = await svc.screenAsync([satA, satB, satHidden], {
                thresholdKm: 15,
                lookaheadSec: 180,
                refineWithSgp4: true,
                simTimeMs: T0,
                frameBudgetMs: 1500,
                isVisible: (sat) => sat.catalogNo !== '99403',
                shouldAbort: () => {
                    abortChecks++;
                    return false;
                },
            });
        } finally {
            nowSpy.mockRestore();
            setTimeoutSpy.mockRestore();
            globalThis.requestAnimationFrame = origRaf;
        }

        expect(res.aborted).not.toBe(true);
        // Generous budget must cause 0 cooperative timer/rAF yields (note: shouldAbort is polled per phase)
        expect(rafYields).toBe(0);
        expect(setTimeoutSpy.mock.calls.length).toBe(0);
        expect(abortChecks).toBeGreaterThanOrEqual(1);
        expect(res.events.length).toBe(1);
        const ev = res.events[0];
        expect([ev.primaryCatalogNo, ev.secondaryCatalogNo].sort()).toEqual(['99401', '99402']);
        const saAtTca = sgp4StateAt(satA, T0 + ev.timeToClosestSec * 1000);
        const sbAtTca = sgp4StateAt(satB, T0 + ev.timeToClosestSec * 1000);
        const exactMiss = Math.hypot(
            saAtTca.position.x - sbAtTca.position.x,
            saAtTca.position.y - sbAtTca.position.y,
            saAtTca.position.z - sbAtTca.position.z,
        );
        expect(Math.abs(ev.timeToClosestSec - 150)).toBeLessThan(2.0);
        expect(ev.missDistanceKm).toBeCloseTo(exactMiss, 3);
        expect(ev.missDistanceKm).toBeLessThan(15);

        // Complete non-aborted screenAsync on 280 satellites crossing 256-sat chunk boundary with target pair at indices 270 & 271
        const bigCatalog = generateMegaShellTLEs(270, T0, 100000);
        const farA = stateVectorToTLE([r + 1200, 0, 0], [0, vCirc, 0], T0 + 25_000, 'BIG-A', 99501);
        const farB = stateVectorToTLE([r + 1201, 0, 0], [0, vCirc * 0.9, 0.5], T0 + 25_000, 'BIG-B', 99502);
        bigCatalog.push(farA, farB);
        const bigSvc = new ConjunctionService(bigCatalog.length);
        const bigRes = await bigSvc.screenAsync(bigCatalog, {
            thresholdKm: 10,
            lookaheadSec: 50,
            refineWithSgp4: true,
            simTimeMs: T0,
            frameBudgetMs: 50,
        });
        expect(bigRes.aborted).not.toBe(true);
        const foundBig = bigRes.events.find((e) => {
            const ids = [e.primaryCatalogNo, e.secondaryCatalogNo].sort();
            return ids[0] === '99501' && ids[1] === '99502';
        });
        expect(foundBig).toBeDefined();
        expect(Math.abs(foundBig!.timeToClosestSec - 25)).toBeLessThan(0.2);
    });

    it('Round 2: kills id=38, id=39 (screenAsync linear y-vel & completedInMs), and id=48 (currentDistanceKm tie-break)', async () => {
        const T0 = Date.UTC(2026, 5, 1, 0, 0, 0);
        const r = EARTH_RADIUS_KM + 550;
        const vCirc = Math.sqrt(MU / r);
        const svc = new ConjunctionService(32);

        // id=38: lookaheadSec > 0, refineWithSgp4: false, 3 satellites [A, B, hidden] approaching with non-zero rel y-velocity
        const appA = stateVectorToTLE([r, 0, 0], [0, vCirc, 0], T0 + 15_000, 'Y-A', 99601);
        const appB = stateVectorToTLE([r + 1.0, 0, 0], [0, vCirc * 0.96, 0.3], T0 + 15_000, 'Y-B', 99602);
        const hiddenC = stateVectorToTLE([r + 0.5, 0, 0], [0, vCirc, 0], T0 + 15_000, 'Y-HID', 99603);
        // Verify non-zero relative y-velocity at T0
        const initA = sgp4StateAt(appA, T0);
        const initB = sgp4StateAt(appB, T0);
        expect(Math.abs(initB.velocity.y - initA.velocity.y)).toBeGreaterThan(0.01);

        // id=39: mock performance.now() starting at 1000 and finishing at 1005 -> completedInMs <= 5 + eps
        let callCount = 0;
        const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => {
            callCount++;
            return callCount === 1 ? 1000 : 1005;
        });
        let asyncRes: Awaited<ReturnType<typeof svc.screenAsync>>;
        try {
            asyncRes = await svc.screenAsync([appA, appB, hiddenC], {
                thresholdKm: 150,
                lookaheadSec: 30,
                refineWithSgp4: false,
                simTimeMs: T0,
                frameBudgetMs: 1000,
                isVisible: (sat) => sat.catalogNo !== '99603',
            });
        } finally {
            nowSpy.mockRestore();
        }
        expect(asyncRes.aborted).not.toBe(true);
        expect(asyncRes.events.length).toBe(1);
        expect(Number.isFinite(asyncRes.events[0].relativeSpeedKmS)).toBe(true);
        expect(asyncRes.events[0].relativeSpeedKmS).toBeGreaterThan(0);
        expect(asyncRes.events[0].missDistanceKm).toBeLessThan(asyncRes.events[0].currentDistanceKm);
        const completedInMs = (asyncRes as unknown as { completedInMs?: number }).completedInMs;
        if (completedInMs !== undefined) {
            expect(completedInMs).toBeGreaterThanOrEqual(0);
            expect(completedInMs).toBeLessThanOrEqual(5 + 1e-6);
        }

        // id=48: two qualifying pairs with identical missDistanceKm = 2.0 km and identical TCA = 10 s,
        // but different currentDistanceKm (40 km encountered first, 20 km encountered second)
        const miss = 2.0;
        const tca = 10.0;
        const vxFar = Math.sqrt(40 * 40 - miss * miss) / tca;
        const vxNear = Math.sqrt(20 * 20 - miss * miss) / tca;
        const tieSats: TLE[] = [
            { ...ISS_TLE, name: 'CD-FAR-A', catalogNo: '99611' },
            { ...ISS_TLE, name: 'CD-FAR-B', catalogNo: '99612' },
            { ...ISS_TLE, name: 'CD-NEAR-A', catalogNo: '99613' },
            { ...ISS_TLE, name: 'CD-NEAR-B', catalogNo: '99614' },
        ];
        const tiePos = new Float64Array([
            7000, 0, 0, 7000 + Math.sqrt(40 * 40 - miss * miss), miss, 0,   // curDist = 40 km
            0, 7000, 0, Math.sqrt(20 * 20 - miss * miss), 7000 + miss, 0,   // curDist = 20 km
        ]);
        const tieVel = new Float64Array([
            vxFar, 0, 0, 0, 0, 0,
            vxNear, 0, 0, 0, 0, 0,
        ]);
        const tieRes = svc.screen(tieSats, tiePos, tieVel, {
            thresholdKm: 10,
            lookaheadSec: 20,
            refineWithSgp4: false,
            maxAlerts: 10,
        });
        expect(tieRes.events.length).toBe(2);
        expect(tieRes.events[0].missDistanceKm).toBeCloseTo(2.0, 6);
        expect(tieRes.events[1].missDistanceKm).toBeCloseTo(2.0, 6);
        expect(tieRes.events[0].timeToClosestSec).toBeCloseTo(10.0, 6);
        expect(tieRes.events[1].timeToClosestSec).toBeCloseTo(10.0, 6);
        expect(tieRes.events[0].currentDistanceKm).toBeLessThanOrEqual(tieRes.events[1].currentDistanceKm);
        expect(tieRes.events[0].currentDistanceKm).toBeCloseTo(20, 6);
        expect(tieRes.events[1].currentDistanceKm).toBeCloseTo(40, 6);
    });
});

describe('KesslerCascadeEngine (REQ-3-08, ICD-3-06, DEF-008, DEF-018)', () => {
    beforeEach(() => {
        resetDebrisIdAllocator();
    });

    it('throws RangeError on sub-6518.135 km sub-orbital input states', () => {
        const subOrbPos: Vec3Tuple = [6400, 0, 0];
        const vel: Vec3Tuple = [0, 7.8, 0];
        expect(() => projectBoundEllipticalVelocity(subOrbPos, vel)).toThrow(RangeError);
        expect(() => stateVectorToTLE(subOrbPos, vel, Date.UTC(2026, 0, 1), 'SUB-ORB', 93001)).toThrow(RangeError);
    });

    it('projects hyper-velocity and steep collinear radial plunges onto joint (v, e, r_p, mm) bounds', () => {
        // 1. Hyper-velocity escape impulse (1.5 * v_escape at r = 7000 km)
        const pos1: Vec3Tuple = [7000, 0, 0];
        const vEsc1 = Math.sqrt((2 * MU) / 7000);
        const res1 = projectBoundEllipticalVelocity(pos1, [0, 1.5 * vEsc1, 0]);
        expect(res1.clamped).toBe(true);
        const b1 = computeClassicalBounds(pos1, res1.velocity);
        expect(b1.v).toBeLessThanOrEqual(0.94 * b1.vEsc + 1e-6);
        expect(b1.e).toBeLessThanOrEqual(MAX_ECCENTRICITY + 1e-6);
        expect(b1.rp).toBeGreaterThanOrEqual(MIN_PERIGEE_KM - 1e-6);
        expect(b1.mm).toBeLessThanOrEqual(MAX_MM_REV_DAY + 1e-6);
        expect(res1.elements.eccentricity).toBeLessThanOrEqual(MAX_ECCENTRICITY + 1e-6);
        expect(res1.elements.meanMotionRevPerDay).toBeLessThanOrEqual(MAX_MM_REV_DAY + 1e-6);

        // 2. Steep collinear downward radial plunge (r x v === 0!)
        const pos2: Vec3Tuple = [6800, 0, 0];
        const res2 = projectBoundEllipticalVelocity(pos2, [-7.5, 0, 0]);
        expect(res2.clamped).toBe(true);
        expect(
            Number.isFinite(res2.velocity[0]) &&
            Number.isFinite(res2.velocity[1]) &&
            Number.isFinite(res2.velocity[2]),
        ).toBe(true);
        const b2 = computeClassicalBounds(pos2, res2.velocity);
        expect(b2.v).toBeLessThanOrEqual(0.94 * b2.vEsc + 1e-6);
        expect(b2.e).toBeLessThanOrEqual(MAX_ECCENTRICITY + 1e-6);
        expect(b2.rp).toBeGreaterThanOrEqual(MIN_PERIGEE_KM - 1e-6);
        expect(b2.mm).toBeLessThanOrEqual(MAX_MM_REV_DAY + 1e-6);

        // 3. Near-perigee r in [6518.135, 6518.136) radial plunge with 1e-7 eccentricity quantization floor (DEF-044)
        const pos3: Vec3Tuple = [6518.1355, 0, 0];
        const res3 = projectBoundEllipticalVelocity(pos3, [-7.8, 0, 0]);
        expect(res3.clamped).toBe(true);
        const b3 = computeClassicalBounds(pos3, res3.velocity);
        const rpQuant3 = b3.a * (1 - Math.max(b3.e, 1e-7));
        expect(rpQuant3).toBeGreaterThanOrEqual(MIN_PERIGEE_KM - 1e-9);
        expect(b3.e).toBeLessThanOrEqual(MAX_ECCENTRICITY + 1e-6);
        expect(b3.mm).toBeLessThanOrEqual(MAX_MM_REV_DAY + 1e-6);
    });

    it('stateVectorToTLE achieves < 2.0 km position and < 0.01 km/s velocity epoch residual on unclamped bound LEO orbit', () => {
        const epochMs = Date.UTC(2026, 2, 15, 6, 0, 0);
        const r = 6820.0;
        const vCirc = Math.sqrt(MU / r);
        const inc = (51.6 * Math.PI) / 180;
        const pos: Vec3Tuple = [r, 0, 0];
        const vel: Vec3Tuple = [0, vCirc * Math.cos(inc), vCirc * Math.sin(inc)];

        const tle = stateVectorToTLE(pos, vel, epochMs, 'BOUND-LEO', 94001);
        expect(validateTleChecksum(tle.line1)).toBe(true);
        expect(validateTleChecksum(tle.line2)).toBe(true);

        const recovered = sgp4StateAt(tle, epochMs);
        const posErrKm = Math.hypot(
            recovered.position.x - pos[0],
            recovered.position.y - pos[1],
            recovered.position.z - pos[2],
        );
        const velErrKmS = Math.hypot(
            recovered.velocity.x - vel[0],
            recovered.velocity.y - vel[1],
            recovered.velocity.z - vel[2],
        );

        expect(posErrKm).toBeLessThan(2.0);
        expect(velErrKmS).toBeLessThan(0.01);
    });

    it('generateBreakupFragments throws on invalid parent TLE and rebases legacy 80000/85000 seeds onto monotonic >= 10,000,000 IDs', () => {
        const simTimeMs = Date.UTC(2020, 11, 18, 12, 0, 0);

        const badParent: TLE = {
            name: 'CORRUPT',
            line1: '1 25544U INVALID LINE',
            line2: '2 25544 INVALID LINE',
        };
        expect(() => generateBreakupFragments(badParent, simTimeMs, { count: 6 })).toThrow();

        const frags1 = generateBreakupFragments(ISS_TLE, simTimeMs, {
            count: 8,
            baseNoradId: 80000,
            generation: 1,
        });
        expect(frags1.length).toBeGreaterThan(0);
        const names1 = new Set<string>();
        const ids1 = new Set<number>();
        for (const f of frags1) {
            expect(f.satId).toBeGreaterThanOrEqual(10_000_000);
            expect(f.catalogNo).toBe(String(f.satId));
            expect(f.line1.slice(2, 7)).toBe('00000');
            expect(f.line2.slice(2, 7)).toBe('00000');
            expect(validateTleChecksum(f.line1)).toBe(true);
            expect(validateTleChecksum(f.line2)).toBe(true);
            expect(f.originParentId).toBe('25544');
            expect(f.breakupEpochMs).toBe(simTimeMs);
            expect(f.breakupId).toBeTruthy();
            names1.add(f.name);
            ids1.add(f.satId!);
        }
        expect(names1.size).toBe(frags1.length);
        expect(ids1.size).toBe(frags1.length);

        const maxId1 = Math.max(...ids1);
        const frags2 = generateBreakupFragments(ISS_TLE, simTimeMs + 5000, {
            count: 6,
            baseNoradId: 85000,
            generation: 2,
        });
        for (const f of frags2) {
            expect(f.satId).toBeGreaterThan(maxId1);
            expect(f.breakupId).not.toBe(frags1[0].breakupId);
        }
    });

    it('generateMegaShellTLEs emits valid Alpha-5 encoded TLEs for 100,000..339,999', () => {
        const epochMs = Date.UTC(2026, 11, 18, 0, 0, 0);
        const shell = generateMegaShellTLEs(40, epochMs, 100000);
        expect(shell.length).toBe(40);

        for (let i = 0; i < shell.length; i++) {
            const sat = shell[i];
            const expectedId = 100000 + i;
            const expectedCol5 = formatCatalogId5(expectedId);
            expect(sat.satId).toBe(expectedId);
            expect(sat.catalogNo).toBe(String(expectedId));
            expect(sat.line1.slice(2, 7)).toBe(expectedCol5);
            expect(sat.line2.slice(2, 7)).toBe(expectedCol5);
            expect(validateTleChecksum(sat.line1)).toBe(true);
            expect(validateTleChecksum(sat.line2)).toBe(true);
            expect(() => safeTwoline2satrec(sat)).not.toThrow();
        }
    });

    it('breakup fragments satisfy velocity (0.94 * v_escape), e <= 0.72, r_p >= 6518.135 km, monotonic >= 10M IDs, max(genA, genB)+1 generation, and zero NaN', () => {
        const simTimeMs = Date.UTC(2026, 4, 10, 12, 0, 0);
        // Low-LEO parent near 6550 km radius to stress perigee + velocity projection bounds
        const rLow = 6550.0;
        const vCircLow = Math.sqrt(MU / rLow);
        const lowParent = stateVectorToTLE([rLow, 0, 0], [0, vCircLow * Math.cos(0.9), vCircLow * Math.sin(0.9)], simTimeMs, 'LOW-LEO', 94100);

        const g1Gen = Math.max(0, 0) + 1;
        const g1Frags = generateBreakupFragments(lowParent, simTimeMs, {
            count: 12,
            generation: g1Gen,
        });
        expect(g1Frags.length).toBeGreaterThan(0);

        const g2Gen = Math.max(g1Frags[0].generation ?? 0, 0) + 1;
        const g2Frags = generateBreakupFragments(g1Frags[0], simTimeMs + 20_000, {
            count: 8,
            generation: g2Gen,
        });
        expect(g2Frags.length).toBeGreaterThan(0);

        const g3Gen = Math.max(g2Frags[0].generation ?? 0, g1Frags[0].generation ?? 0) + 1;
        const g3Frags = generateBreakupFragments(g2Frags[0], simTimeMs + 40_000, {
            count: 6,
            generation: g3Gen,
        });
        expect(g3Frags.length).toBeGreaterThan(0);

        const batches: Array<{ frags: TLE[]; epochMs: number; expectedGen: number }> = [
            { frags: g1Frags, epochMs: simTimeMs, expectedGen: 1 },
            { frags: g2Frags, epochMs: simTimeMs + 20_000, expectedGen: 2 },
            { frags: g3Frags, epochMs: simTimeMs + 40_000, expectedGen: 3 },
        ];

        let prevId = 9_999_999;
        for (const { frags, epochMs, expectedGen } of batches) {
            for (const f of frags) {
                expect(f.satId).toBeGreaterThanOrEqual(10_000_000);
                expect(f.satId!).toBeGreaterThan(prevId);
                prevId = f.satId!;
                expect(f.generation).toBe(expectedGen);
                expect(validateTleChecksum(f.line1)).toBe(true);
                expect(validateTleChecksum(f.line2)).toBe(true);

                const rec = safeTwoline2satrec(f);
                expect(Number.isFinite(rec.ecco)).toBe(true);
                expect(rec.ecco).toBeLessThanOrEqual(MAX_ECCENTRICITY + 1e-6);

                const nRadSec = rec.no / 60;
                const aBrouwer = Math.pow(MU / (nRadSec * nRadSec), 1 / 3);
                const rpBrouwer = aBrouwer * (1 - rec.ecco);
                expect(Number.isFinite(rpBrouwer)).toBe(true);
                expect(rpBrouwer).toBeGreaterThanOrEqual(MIN_PERIGEE_KM - 1e-2);

                const st = sgp4StateAt(f, epochMs);
                const { position: p, velocity: v } = st;
                expect(Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z)).toBe(true);
                expect(Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z)).toBe(true);
                const rMag = Math.hypot(p.x, p.y, p.z);
                const vMag = Math.hypot(v.x, v.y, v.z);
                const vEsc = Math.sqrt((2 * MU) / rMag);
                expect(vMag).toBeLessThanOrEqual(0.94 * vEsc + 1e-2);
            }
        }
    });

    it('stateVectorToTLE maintains < 15 km 1-orbit drift vs reference SGP4 on unclamped bound LEO orbit', () => {
        // Use ISS_TLE's own epoch (2020 day 353) so reference SGP4 is fresh and un-decayed
        const epochMs = Date.UTC(2020, 11, 18, 12, 0, 0);
        const refRec = safeTwoline2satrec(ISS_TLE);
        const ref0 = sgp4StateAt(ISS_TLE, epochMs);
        const inverted = stateVectorToTLE(
            [ref0.position.x, ref0.position.y, ref0.position.z],
            [ref0.velocity.x, ref0.velocity.y, ref0.velocity.z],
            epochMs,
            'INV-1ORBIT',
            94200,
        );

        const nRadSec = refRec.no / 60;
        const oneOrbitMs = ((2 * Math.PI) / nRadSec) * 1000;
        const refAfter = sgp4StateAt(ISS_TLE, epochMs + oneOrbitMs);
        const invAfter = sgp4StateAt(inverted, epochMs + oneOrbitMs);
        const drift1OrbitKm = Math.hypot(
            invAfter.position.x - refAfter.position.x,
            invAfter.position.y - refAfter.position.y,
            invAfter.position.z - refAfter.position.z,
        );
        expect(drift1OrbitKm).toBeLessThan(15.0);
    });

    it('generateBreakupFragments throws on a syntactically valid TLE that decays / fails SGP4 propagation at epoch (DEF-008)', () => {
        // Syntactically valid, checksum-valid high-drag VLEO TLE (epoch 1980 day 275, ~200 km perigee)
        const decayedParent: TLE = {
            name: 'VLEO-DECAY',
            catalogNo: '88888',
            satId: 88888,
            line1: '1 88888U          80275.98708465  .00073094  13844-3  66816-4 0     9',
            line2: '2 88888  72.8435 115.9689 0086731  52.6988 110.5714 16.05824518   103',
        };
        expect(validateTleChecksum(decayedParent.line1)).toBe(true);
        expect(validateTleChecksum(decayedParent.line2)).toBe(true);

        // Confirm TLE parses cleanly via safeTwoline2satrec, yet SGP4 propagation fails at +100 years
        const rec = safeTwoline2satrec(decayedParent);
        const decayedEpochMs = Date.UTC(2080, 0, 1, 0, 0, 0);
        const pv = satellite.propagate(rec, new Date(decayedEpochMs));
        const propFailed =
            !pv ||
            typeof pv.position !== 'object' ||
            !Number.isFinite(pv.position.x) ||
            !Number.isFinite(pv.position.y) ||
            !Number.isFinite(pv.position.z);
        expect(propFailed).toBe(true);

        // Must throw explicitly rather than emitting silent [7000, 0, 0] fallback fragments
        expect(() => generateBreakupFragments(decayedParent, decayedEpochMs, { count: 6 })).toThrow();
    });

    it('kills DEF-052 surviving mutants #23, #29, #30, #36 via strict boundary tests', () => {
        // #30: ConjunctionService.screen with maxAlerts: 2, thresholdKm: 100 across 5 closing pairs [5, 10, 40, 60, 80 km]
        const svc = new ConjunctionService(32);
        const misses = [80, 40, 10, 60, 5];
        const sats: TLE[] = [];
        const pos = new Float64Array(misses.length * 2 * 3);
        const vel = new Float64Array(pos.length);
        for (let i = 0; i < misses.length; i++) {
            const ang = (i / misses.length) * Math.PI * 2;
            const cx = Math.cos(ang) * 9500;
            const cy = Math.sin(ang) * 9500;
            const cz = i * 2500;
            const a = i * 2;
            const b = i * 2 + 1;
            sats.push({ ...ISS_TLE, name: `M${i}A`, catalogNo: String(99100 + a) });
            sats.push({ ...ISS_TLE, name: `M${i}B`, catalogNo: String(99100 + b) });
            pos[a * 3 + 0] = cx;
            pos[a * 3 + 1] = cy;
            pos[a * 3 + 2] = cz;
            pos[b * 3 + 0] = cx + misses[i];
            pos[b * 3 + 1] = cy;
            pos[b * 3 + 2] = cz;
        }
        const top2 = svc.screen(sats, pos, vel, {
            thresholdKm: 100,
            lookaheadSec: 0,
            refineWithSgp4: false,
            maxAlerts: 2,
        });
        expect(top2.events.length).toBe(2);
        expect(top2.events[0].missDistanceKm).toBeCloseTo(5, 6);
        expect(top2.events[1].missDistanceKm).toBeCloseTo(10, 6);

        // #36: component-wise NaN / Infinity rejection in stateVectorToTLE
        const validEpoch = Date.UTC(2026, 2, 15, 6, 0, 0);
        for (let axis = 0; axis < 3; axis++) {
            const badPos: Vec3Tuple = [7000, 0, 0];
            badPos[axis] = Number.NaN;
            expect(() => stateVectorToTLE(badPos, [0, 7.5, 0], validEpoch, 'NAN-P', 99200)).toThrow();

            const infPos: Vec3Tuple = [7000, 0, 0];
            infPos[axis] = Number.POSITIVE_INFINITY;
            expect(() => stateVectorToTLE(infPos, [0, 7.5, 0], validEpoch, 'INF-P', 99201)).toThrow();

            const badVel: Vec3Tuple = [0, 7.5, 0];
            badVel[axis] = Number.NaN;
            expect(() => stateVectorToTLE([7000, 0, 0], badVel, validEpoch, 'NAN-V', 99202)).toThrow();

            const infVel: Vec3Tuple = [0, 7.5, 0];
            infVel[axis] = Number.NEGATIVE_INFINITY;
            expect(() => stateVectorToTLE([7000, 0, 0], infVel, validEpoch, 'INF-V', 99203)).toThrow();
        }
    });

    it('screenAsync supports refineWithSgp4=false / lookaheadSec=0, excludes sub-6000km objects, and resetDebrisIdAllocator guards invalid seeds', async () => {
        const svc = new ConjunctionService(16);
        const T0 = Date.UTC(2026, 5, 1, 0, 0, 0);
        const r = EARTH_RADIUS_KM + 500;
        const vCirc = Math.sqrt(MU / r);
        const satA = stateVectorToTLE([r, 0, 0], [0, vCirc, 0], T0, 'NO-REF-A', 99301);
        const satB = stateVectorToTLE([r + 2, 0, 0], [0, vCirc, 0], T0, 'NO-REF-B', 99302);

        const resNoRef = await svc.screenAsync([satA, satB], {
            thresholdKm: 10,
            lookaheadSec: 0,
            refineWithSgp4: false,
            simTimeMs: T0,
            frameBudgetMs: 8,
        });
        expect(resNoRef.aborted).not.toBe(true);
        expect(resNoRef.events.length).toBe(1);

        // Sub-6000 km points must be excluded
        const subRes = svc.screen(
            [satA, satB],
            new Float64Array([5000, 0, 0, 5001, 0, 0]),
            new Float64Array([0, 7.5, 0, 0, 7.5, 0]),
            { thresholdKm: 10, lookaheadSec: 0, refineWithSgp4: false },
        );
        expect(subRes.events.length).toBe(0);

        // resetDebrisIdAllocator validates non-finite, negative, non-integer, and low IDs
        expect(() => resetDebrisIdAllocator(Number.NaN)).toThrow(RangeError);
        expect(() => resetDebrisIdAllocator(10_000_000.5)).toThrow(RangeError);
        expect(() => resetDebrisIdAllocator(-5)).toThrow(RangeError);
        expect(() => resetDebrisIdAllocator(9_999_999)).toThrow(RangeError);

        resetDebrisIdAllocator(10_000_500);
        const fCustom = generateBreakupFragments(ISS_TLE, T0, { count: 2 });
        expect(fCustom[0].satId).toBe(10_000_500);

        resetDebrisIdAllocator();
    });

    it('computes exact analytical missDistanceKm, timeToClosestSec, and relativeSpeedKmS for crossing/clamped/receding trajectories and exact threshold boundaries', () => {
        const svc = new ConjunctionService(16);
        const sats: TLE[] = [
            { ...ISS_TLE, name: 'X1', catalogNo: '99401' },
            { ...ISS_TLE, name: 'X2', catalogNo: '99402' },
        ];

        // 1. Non-parallel crossing trajectory: r_rel = [20, 0, 0], v_rel = [-1, 1, 0]
        // Exact analytical TCA = -(r·v)/(v·v) = 20 / 2 = 10 s
        // Relative position at TCA = [10, 10, 0] -> miss = 10 * sqrt(2) km
        // Relative speed = sqrt(2) km/s
        const crossRes = svc.screen(
            sats,
            new Float64Array([7000, 0, 0, 7020, 0, 0]),
            new Float64Array([0, 7.5, 0, -1, 8.5, 0]),
            { thresholdKm: 15, lookaheadSec: 30, refineWithSgp4: false },
        );
        expect(crossRes.events.length).toBe(1);
        expect(crossRes.events[0].timeToClosestSec).toBeCloseTo(10, 6);
        expect(crossRes.events[0].missDistanceKm).toBeCloseTo(10 * Math.SQRT2, 6);
        expect(crossRes.events[0].relativeSpeedKmS).toBeCloseTo(Math.SQRT2, 6);

        // 2. TCA beyond lookaheadSec gets clamped to lookaheadSec
        // r_rel = [100, 0, 0], v_rel = [-2, 0, 0] -> raw TCA = 50 s, clamped to 20 s -> miss = 60 km
        const clampedRes = svc.screen(
            sats,
            new Float64Array([7000, 0, 0, 7100, 0, 0]),
            new Float64Array([0, 7.5, 0, -2, 7.5, 0]),
            { thresholdKm: 65, lookaheadSec: 20, refineWithSgp4: false },
        );
        expect(clampedRes.events.length).toBe(1);
        expect(clampedRes.events[0].timeToClosestSec).toBeCloseTo(20, 6);
        expect(clampedRes.events[0].missDistanceKm).toBeCloseTo(60, 6);
        expect(clampedRes.events[0].relativeSpeedKmS).toBeCloseTo(2, 6);

        // 3. Receding trajectory (r_rel · v_rel > 0): clamped TCA = 0 s, miss = initial separation
        const recedingRes = svc.screen(
            sats,
            new Float64Array([7000, 0, 0, 7012, 0, 0]),
            new Float64Array([0, 7.5, 0, 1.5, 7.5, 0]),
            { thresholdKm: 15, lookaheadSec: 30, refineWithSgp4: false },
        );
        expect(recedingRes.events.length).toBe(1);
        expect(recedingRes.events[0].timeToClosestSec).toBeCloseTo(0, 6);
        expect(recedingRes.events[0].missDistanceKm).toBeCloseTo(12, 6);

        // 4. Exact threshold boundary (<= thresholdKm included, > thresholdKm excluded)
        const exactIn = svc.screen(
            sats,
            new Float64Array([7000, 0, 0, 7010, 0, 0]),
            new Float64Array([0, 7.5, 0, 0, 7.5, 0]),
            { thresholdKm: 10, lookaheadSec: 0, refineWithSgp4: false },
        );
        expect(exactIn.events.length).toBe(1);
        expect(exactIn.events[0].missDistanceKm).toBeCloseTo(10, 6);

        const justOut = svc.screen(
            sats,
            new Float64Array([7000, 0, 0, 7010.001, 0, 0]),
            new Float64Array([0, 7.5, 0, 0, 7.5, 0]),
            { thresholdKm: 10, lookaheadSec: 0, refineWithSgp4: false },
        );
        expect(justOut.events.length).toBe(0);

        // 5. Empty catalog returns 0 events cleanly
        const emptyRes = svc.screen([], new Float64Array(0), new Float64Array(0), {
            thresholdKm: 10,
            lookaheadSec: 0,
            refineWithSgp4: false,
        });
        expect(emptyRes.events.length).toBe(0);

        // 6. Negative-coordinate octant pair separated by < thresholdKm
        const negOctant = svc.screen(
            sats,
            new Float64Array([-7000, -7000, -7000, -7003, -7004, -7000]),
            new Float64Array([0, 0, 0, 0, 0, 0]),
            { thresholdKm: 5.5, lookaheadSec: 0, refineWithSgp4: false },
        );
        expect(negOctant.events.length).toBe(1);
        expect(negOctant.events[0].missDistanceKm).toBeCloseTo(5, 6);
    });

    it('handles sibling debris relative-speed threshold, missing lineage fields, and unclamped/retrograde/eccentric Kessler conversions', () => {
        const birthEpochMs = Date.UTC(2026, 5, 1, 1, 0, 0);
        const postBirthMs = birthEpochMs + 30_000;
        const plainA: TLE = { ...ISS_TLE, name: 'PLAIN-A', catalogNo: '99501', satId: 99501 };
        const plainB: TLE = { ...ISS_TLE, name: 'PLAIN-B', catalogNo: '99502', satId: 99502 };
        expect(isBirthWindowGuarded(plainA, plainB, birthEpochMs, 0, 0)).toBe(false);

        const frag1: TLE = {
            ...ISS_TLE,
            name: 'SIB-1',
            catalogNo: '10000200',
            satId: 10000200,
            breakupId: 'BK-SPD',
            originParentId: '25544',
            breakupEpochMs: birthEpochMs,
            generation: 1,
        };
        const frag2: TLE = {
            ...ISS_TLE,
            name: 'SIB-2',
            catalogNo: '10000201',
            satId: 10000201,
            breakupId: 'BK-SPD',
            originParentId: '25544',
            breakupEpochMs: birthEpochMs,
            generation: 1,
        };
        const svc = new ConjunctionService(16);
        // Approaching at 1.5 km/s (> 1.2 km/s sibling threshold) MUST be reported even when includeSiblingDebris is false
        const fastSib = svc.screen(
            [frag1, frag2],
            new Float64Array([6800, 0, 0, 6815, 0, 0]),
            new Float64Array([1.5, 7.6, 0, 0, 7.6, 0]),
            {
                thresholdKm: 10,
                lookaheadSec: 20,
                refineWithSgp4: false,
                simTimeMs: postBirthMs,
                includeSiblingDebris: false,
            },
        );
        expect(fastSib.events.length).toBe(1);
        expect(fastSib.events[0].relativeSpeedKmS).toBeCloseTo(1.5, 6);
        expect(fastSib.events[0].timeToClosestSec).toBeCloseTo(10, 6);

        // Unclamped circular orbit in projectBoundEllipticalVelocity
        const rCirc = 7000;
        const vCirc = Math.sqrt(MU / rCirc);
        const unclamped = projectBoundEllipticalVelocity([rCirc, 0, 0], [0, vCirc, 0]);
        expect(unclamped.clamped).toBe(false);
        expect(unclamped.velocity[0]).toBeCloseTo(0, 6);
        expect(unclamped.velocity[1]).toBeCloseTo(vCirc, 6);
        expect(unclamped.velocity[2]).toBeCloseTo(0, 6);

        // Retrograde orbit (inc = 135 deg) round-trip through stateVectorToTLE
        const epochMs = Date.UTC(2026, 2, 15, 6, 0, 0);
        const incRetro = (135 * Math.PI) / 180;
        const vRetro: Vec3Tuple = [0, vCirc * Math.cos(incRetro), vCirc * Math.sin(incRetro)];
        const retroTle = stateVectorToTLE([rCirc, 0, 0], vRetro, epochMs, 'RETRO', 99510);
        expect(validateTleChecksum(retroTle.line1)).toBe(true);
        expect(validateTleChecksum(retroTle.line2)).toBe(true);
        const retroRec = sgp4StateAt(retroTle, epochMs);
        expect(retroRec.velocity.y).toBeLessThan(0);
        expect(retroRec.velocity.z).toBeGreaterThan(0);
        expect(Math.hypot(retroRec.position.x - rCirc, retroRec.position.y, retroRec.position.z)).toBeLessThan(2.0);
        expect(Math.hypot(retroRec.velocity.x - vRetro[0], retroRec.velocity.y - vRetro[1], retroRec.velocity.z - vRetro[2])).toBeLessThan(0.01);

        // Eccentric orbit (e = 0.25 at perigee 6900 km) round-trip
        const rp = 6900;
        const eTarget = 0.25;
        const aTarget = rp / (1 - eTarget);
        const vp = Math.sqrt(MU * (2 / rp - 1 / aTarget));
        const eccTle = stateVectorToTLE([rp, 0, 0], [0, vp, 0], epochMs, 'ECC-25', 99511);
        const eccSatrec = safeTwoline2satrec(eccTle);
        expect(Math.abs(eccSatrec.ecco - eTarget)).toBeLessThan(1e-3);
        const eccState = sgp4StateAt(eccTle, epochMs);
        expect(Math.hypot(eccState.position.x - rp, eccState.position.y, eccState.position.z)).toBeLessThan(2.0);
        expect(Math.hypot(eccState.velocity.x, eccState.velocity.y - vp, eccState.velocity.z)).toBeLessThan(0.01);

        // Custom baseNoradId >= 10,000,000 preserved & monotonic; single fragment count=1
        resetDebrisIdAllocator();
        const customFrags = generateBreakupFragments(ISS_TLE, epochMs, { count: 1, baseNoradId: 10_002_000 });
        expect(customFrags.length).toBe(1);
        expect(customFrags[0].satId).toBeGreaterThanOrEqual(10_000_000);
        expect(validateTleChecksum(customFrags[0].line1)).toBe(true);
        expect(validateTleChecksum(customFrags[0].line2)).toBe(true);
    });
});
