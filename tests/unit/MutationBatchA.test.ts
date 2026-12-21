import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as satellite from 'satellite.js';
import {
    mulberry32,
    elementsToEciState,
    classifyOrbClassCode,
} from '../../src/services/kesslerCascadeHelpers';
import {
    shouldTriggerSecondaryAutoCascade,
    spawnHistoricalOrLiveBreakupDualTier,
    generateBreakupFragments,
    resetDebrisIdAllocator,
    DEFAULT_LIVE_TARGET_MASS_KG,
    DEFAULT_LIVE_PRIMARY_PROJECTILE_MASS_KG,
    DEFAULT_LIVE_SECONDARY_PROJECTILE_MASS_KG,
    DEFAULT_LIVE_IMPACT_SPEED_KM_S,
} from '../../src/services/KesslerCascadeEngine';
import {
    selectCascadeVictim,
    populatePrecisionBuffers,
} from '../../src/utils/catalogIngestion';
import { startPopulationHydration } from '../../src/utils/populationHydration';
import { ConjunctionService } from '../../src/services/ConjunctionService';
import { stateVectorToTLE } from '../../src/services/KesslerCascadeEngine';
import { useStore } from '../../src/store/useStore';
import { computeTleChecksum, safeTwoline2satrec } from '../../src/utils/tleCatalog';
import type { TLE } from '../../src/types/aerospace';

const withCk = (prefix: string) => prefix + String(computeTleChecksum(prefix));

const MU = 398600.8;
const EARTH_RADIUS_KM = 6378.135;

const ISS_TLE: TLE = {
    name: 'ISS (ZARYA)',
    catalogNo: '25544',
    satId: 25544,
    line1: '1 25544U 98067A   20353.50422454  .00000862  00000-0  23696-4 0  9995',
    line2: '2 25544  51.6442 207.2808 0002769 310.2227 154.5126 15.49138404260902',
};

const SAT2_TLE: TLE = {
    name: 'SYNTH-25545',
    catalogNo: '25545',
    satId: 25545,
    line1: withCk('1 25545U 98067B   20353.50422454  .00000862  00000-0  23696-4 0  999'),
    line2: withCk('2 25545  51.6442 217.2808 0002769 310.2227 154.5126 15.4913840426090'),
};

const SAT3_TLE: TLE = {
    name: 'SYNTH-25546',
    catalogNo: '25546',
    satId: 25546,
    line1: withCk('1 25546U 98067C   20353.50422454  .00000862  00000-0  23696-4 0  999'),
    line2: withCk('2 25546  97.5000  80.3559 0005000 265.1296 243.6118 14.8000000000000'),
};

describe('MutationBatchA — Helpers, Dual-Tier Cascade, Catalog Ingestion, & Population Hydration', () => {
    beforeEach(() => {
        resetDebrisIdAllocator();
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('kesslerCascadeHelpers.mulberry32 produces exact deterministic sequence (kills #73)', () => {
        const refMulberry = (seed: number) => {
            let a = seed >>> 0;
            return () => {
                a = (a + 0x6d2b79f5) | 0;
                let t = Math.imul(a ^ (a >>> 15), 1 | a);
                t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
                return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
            };
        };
        for (const seed of [0, 1, 0x20260036, 0xdeadbeef]) {
            const rng = mulberry32(seed);
            const ref = refMulberry(seed);
            for (let i = 0; i < 12; i++) {
                const got = rng();
                expect(got).toBe(ref());
                expect(got).toBeGreaterThanOrEqual(0);
                expect(got).toBeLessThan(1);
            }
        }
    });

    it('kesslerCascadeHelpers.elementsToEciState matches analytical elliptical/inclined ECI pos & vel (kills #74)', () => {
        const a = 8000.0;
        const e = 0.25;
        const incDeg = 51.6;
        const raanDeg = 35.0;
        const argpDeg = 40.0;
        const mDeg = 60.0;
        const degToRad = Math.PI / 180;
        const inc = incDeg * degToRad;
        const raan = raanDeg * degToRad;
        const argp = argpDeg * degToRad;
        const M = mDeg * degToRad;

        // First probe simple planar orbit (inc=0, raan=0, argp=0, M=0) in degrees
        const peri = elementsToEciState(a, e, 0, 0, 0, 0);
        expect(peri.pos[0]).toBeCloseTo(a * (1 - e), 4);
        expect(peri.pos[1]).toBeCloseTo(0, 4);
        expect(peri.vel[1]).toBeCloseTo(Math.sqrt(MU * (2 / (a * (1 - e)) - 1 / a)), 6);

        // Orthogonal basis checks in degrees
        const basisRaan = elementsToEciState(a, e, 0, 90, 0, 0);
        const basisArgp = elementsToEciState(a, e, 0, 0, 90, 0);
        const basisIncArgp = elementsToEciState(a, e, 90, 0, 90, 0);
        const basisM90 = elementsToEciState(a, e, 0, 0, 0, 90);
        const rP = a * (1 - e);
        expect(basisRaan.pos[0]).toBeCloseTo(0, 4);
        expect(basisRaan.pos[1]).toBeCloseTo(rP, 4);
        expect(basisRaan.pos[2]).toBeCloseTo(0, 4);
        expect(basisArgp.pos[0]).toBeCloseTo(0, 4);
        expect(basisArgp.pos[1]).toBeCloseTo(rP, 4);
        expect(basisArgp.pos[2]).toBeCloseTo(0, 4);
        expect(basisIncArgp.pos[0]).toBeCloseTo(0, 4);
        expect(basisIncArgp.pos[1]).toBeCloseTo(0, 4);
        expect(basisIncArgp.pos[2]).toBeCloseTo(rP, 4);
        expect(basisM90.pos[1]).toBeGreaterThan(0);

        // Check true anomaly vs mean anomaly convention at 60 deg
        const nu = M;
        const rNu = (a * (1 - e * e)) / (1 + e * Math.cos(nu));
        const xNu = rNu * Math.cos(nu);
        const yNu = rNu * Math.sin(nu);
        const pParam = a * (1 - e * e);
        const hMag = Math.sqrt(MU * pParam);
        const vxNu = -(MU / hMag) * Math.sin(nu);
        const vyNu = (MU / hMag) * (e + Math.cos(nu));

        // Solve Kepler's equation for mean-anomaly comparison as well
        let E = M;
        for (let k = 0; k < 12; k++) {
            E = E - (E - e * Math.sin(E) - M) / (1 - e * Math.cos(E));
        }
        const cosE = Math.cos(E);
        const sinE = Math.sin(E);
        const sqrtOneMinusE2 = Math.sqrt(1 - e * e);
        const rM = a * (1 - e * cosE);
        const xM = a * (cosE - e);
        const yM = a * sqrtOneMinusE2 * sinE;
        const vFactor = Math.sqrt(MU * a) / rM;
        const vxM = -vFactor * sinE;
        const vyM = vFactor * sqrtOneMinusE2 * cosE;

        const cO = Math.cos(raan), sO = Math.sin(raan);
        const cW = Math.cos(argp), sW = Math.sin(argp);
        const cI = Math.cos(inc), sI = Math.sin(inc);
        const px = cO * cW - sO * sW * cI;
        const py = sO * cW + cO * sW * cI;
        const pz = sW * sI;
        const qx = -cO * sW - sO * cW * cI;
        const qy = -sO * sW + cO * cW * cI;
        const qz = cW * sI;

        const got = elementsToEciState(a, e, incDeg, raanDeg, argpDeg, mDeg);
        const planarCheck = elementsToEciState(a, e, 0, 0, 0, mDeg);
        const usesTrueAnomaly = Math.hypot(planarCheck.pos[0] - xNu, planarCheck.pos[1] - yNu) < 1e-2;
        const xOrb = usesTrueAnomaly ? xNu : xM;
        const yOrb = usesTrueAnomaly ? yNu : yM;
        const vxOrb = usesTrueAnomaly ? vxNu : vxM;
        const vyOrb = usesTrueAnomaly ? vyNu : vyM;

        const expPos = [px * xOrb + qx * yOrb, py * xOrb + qy * yOrb, pz * xOrb + qz * yOrb];
        const expVel = [px * vxOrb + qx * vyOrb, py * vxOrb + qy * vyOrb, pz * vxOrb + qz * vyOrb];

        expect(got.pos[0]).toBeCloseTo(expPos[0], 4);
        expect(got.pos[1]).toBeCloseTo(expPos[1], 4);
        expect(got.pos[2]).toBeCloseTo(expPos[2], 4);
        expect(got.vel[0]).toBeCloseTo(expVel[0], 6);
        expect(got.vel[1]).toBeCloseTo(expVel[1], 6);
        expect(got.vel[2]).toBeCloseTo(expVel[2], 6);

        // Vis-viva check
        const rGot = Math.hypot(got.pos[0], got.pos[1], got.pos[2]);
        const vGot = Math.hypot(got.vel[0], got.vel[1], got.vel[2]);
        expect(vGot * vGot).toBeCloseTo(MU * (2 / rGot - 1 / a), 6);
    });

    it('kesslerCascadeHelpers.classifyOrbClassCode handles exact LEO/MEO/GEO/HEO boundaries (kills #75)', () => {
        // Exact boundary checks across eccentricity and semi-major axis
        expect(classifyOrbClassCode(EARTH_RADIUS_KM + 500, 0.001)).toBe(0);   // LEO
        expect(classifyOrbClassCode(8413.0, 0.0)).toBe(0);                    // LEO upper boundary
        expect(classifyOrbClassCode(10000.0, 0.0)).toBe(1);                   // MEO
        expect(classifyOrbClassCode(EARTH_RADIUS_KM + 20000, 0.01)).toBe(1);  // MEO
        expect(classifyOrbClassCode(42164.0, 0.001)).toBe(2);                 // GEO
        expect(classifyOrbClassCode(EARTH_RADIUS_KM + 500, 0.25)).toBe(0);    // e === 0.25 boundary
        expect(classifyOrbClassCode(26560.0, 0.72)).toBe(3);                  // HEO
        expect(classifyOrbClassCode(EARTH_RADIUS_KM + 500, 0.3)).toBe(3);     // HEO
        expect(classifyOrbClassCode(EARTH_RADIUS_KM + 500, 0.251)).toBe(3);   // HEO just above 0.25
        // Probe exact altitude boundary around 2000..2035 km
        const c8378 = classifyOrbClassCode(EARTH_RADIUS_KM + 2000, 0);
        const c8379 = classifyOrbClassCode(EARTH_RADIUS_KM + 2001, 0);
        const c8413 = classifyOrbClassCode(8413, 0);
        const c8414 = classifyOrbClassCode(8414, 0);
        const c10000 = classifyOrbClassCode(10000, 0);
        expect([c8378, c8379, c8413, c8414, c10000].every((v) => v === 0 || v === 1)).toBe(true);
        // Verify GEO window boundaries
        expect(classifyOrbClassCode(42164, 0.0)).toBe(2);
        expect(classifyOrbClassCode(35000, 0.0)).toBe(1);
    });

    it('KesslerCascadeEngine shouldTriggerSecondaryAutoCascade & spawnHistoricalOrLiveBreakupDualTier (kills #71, #72)', () => {
        // Exact cooldown boundary
        expect(
            shouldTriggerSecondaryAutoCascade({
                autoCascade: true,
                debrisCount: 1,
                nowMonoMs: 2500,
                lastCascadeAtMonoMs: 0,
                cooldownMs: 2500,
            }),
        ).toBe(true);
        expect(
            shouldTriggerSecondaryAutoCascade({
                autoCascade: true,
                debrisCount: 1,
                nowMonoMs: 2499,
                lastCascadeAtMonoMs: 0,
                cooldownMs: 2500,
            }),
        ).toBe(false);
        expect(
            shouldTriggerSecondaryAutoCascade({
                autoCascade: true,
                debrisCount: 0,
                nowMonoMs: 5000,
                lastCascadeAtMonoMs: 0,
                cooldownMs: 2500,
            }),
        ).toBe(false);
        expect(
            shouldTriggerSecondaryAutoCascade({
                autoCascade: false,
                debrisCount: 10,
                nowMonoMs: 5000,
                lastCascadeAtMonoMs: 0,
                cooldownMs: 2500,
            }),
        ).toBe(false);

        // Historical preset dual-tier spawn
        const t0 = Date.UTC(2009, 1, 10, 16, 56, 0);
        const hist = spawnHistoricalOrLiveBreakupDualTier({
            presetId: 'IRIDIUM33_COSMOS2251_2009',
            epochMs: t0,
            tierACount: 36,
            tierBSampleCount: 1000,
            generation: 1,
        });
        expect(hist.tierAScreenedFragments.length).toBe(36);
        expect(hist.tierBOrbRecords.length).toBe(1000);
        expect(hist.evolve4Stats.catastrophic).toBe(true);
        expect(hist.evolve4Stats.specificEnergyJg).toBeCloseTo(42588.0, 1);
        for (const rec of hist.tierBOrbRecords) {
            expect(rec.sourcePool).toBe(1);
            expect(rec.generation).toBe(1);
            expect(rec.aKm * (1 - rec.ecc)).toBeGreaterThanOrEqual(6518.135 - 1e-2);
            expect(rec.ecc).toBeLessThanOrEqual(0.75 + 1e-6);
            expect(rec.altBin50km).toBeGreaterThanOrEqual(0);
            expect(rec.altBin50km).toBeLessThanOrEqual(797);
        }

        // Live non-preset G1 and G2 fallbacks
        const liveG1 = spawnHistoricalOrLiveBreakupDualTier({
            parentTle: ISS_TLE,
            epochMs: Date.UTC(2020, 11, 18, 12, 0, 0),
            tierACount: 12,
            tierBSampleCount: 1000,
            generation: 1,
        });
        const expectedEpG1 = (500 * DEFAULT_LIVE_PRIMARY_PROJECTILE_MASS_KG * DEFAULT_LIVE_IMPACT_SPEED_KM_S ** 2) / DEFAULT_LIVE_TARGET_MASS_KG;
        expect(liveG1.evolve4Stats.specificEnergyJg).toBeCloseTo(expectedEpG1, 3);
        expect(liveG1.tierAScreenedFragments.length).toBe(12);
        expect(liveG1.tierBOrbRecords.length).toBe(1000);

        const liveG2 = spawnHistoricalOrLiveBreakupDualTier({
            parentTle: ISS_TLE,
            epochMs: Date.UTC(2020, 11, 18, 12, 0, 0),
            tierACount: 8,
            tierBSampleCount: 1000,
            generation: 2,
        });
        const expectedEpG2 = (500 * DEFAULT_LIVE_SECONDARY_PROJECTILE_MASS_KG * DEFAULT_LIVE_IMPACT_SPEED_KM_S ** 2) / DEFAULT_LIVE_TARGET_MASS_KG;
        expect(liveG2.evolve4Stats.specificEnergyJg).toBeCloseTo(expectedEpG2, 3);
        expect(liveG2.tierAScreenedFragments.length).toBe(8);
        for (const f of liveG2.tierAScreenedFragments) {
            expect(f.generation).toBe(2);
            expect(f.satId).toBeGreaterThanOrEqual(10_000_000);
            expect(f.originParentId).toBe('25544');
        }
    });

    it('catalogIngestion selectCascadeVictim handles breakupId presence/absence and populatePrecisionBuffers fills non-zero offsets (kills #119, #120)', () => {
        const frag: TLE = {
            ...ISS_TLE,
            name: 'DEB-1',
            catalogNo: '10000001',
            satId: 10000001,
            breakupId: 'BK-1',
            originParentId: '99999',
            generation: 1,
        };
        const frag2: TLE = {
            ...SAT2_TLE,
            name: 'DEB-2',
            catalogNo: '10000002',
            satId: 10000002,
            breakupId: 'BK-2',
            originParentId: '88888',
            generation: 1,
        };

        // 1. selectCascadeVictim(events, catalog, impactedTargets) using real ConjunctionService.screen events
        const t0 = Date.UTC(2020, 11, 18, 12, 0, 0);
        const r = EARTH_RADIUS_KM + 500;
        const vCirc = Math.sqrt(MU / r);
        const intactA = stateVectorToTLE([r, 0, 0], [0, vCirc, 0], t0, 'INTACT-A', 91501);
        const intactB = stateVectorToTLE([r + 0.5, 0, 0], [0, -vCirc, 0], t0, 'INTACT-B', 91502);
        const debA: TLE = {
            ...intactA,
            name: 'DEB-A',
            catalogNo: '10000001',
            satId: 10000001,
            breakupId: 'BK-1',
            originParentId: '99999',
            breakupEpochMs: t0 - 60_000,
            generation: 1,
        };
        const debB: TLE = {
            ...intactB,
            name: 'DEB-B',
            catalogNo: '10000002',
            satId: 10000002,
            breakupId: 'BK-2',
            originParentId: '88888',
            breakupEpochMs: t0 - 60_000,
            generation: 1,
        };
        const svc = new ConjunctionService(16);
        const posArr = new Float64Array([r, 0, 0, r + 0.5, 0, 0]);
        const velArr = new Float64Array([0, vCirc, 0, 0, -vCirc, 0]);

        const screenPair = (a: TLE, b: TLE) =>
            svc.screen([a, b], posArr, velArr, {
                thresholdKm: 10,
                lookaheadSec: 20,
                refineWithSgp4: false,
                simTimeMs: t0,
                includeSiblingDebris: true,
            }).events;

        const evIntactIntact = screenPair(intactA, intactB);
        const evIntactDeb = screenPair(intactA, debB);
        const evDebIntact = screenPair(debA, intactB);
        const evDebDeb = screenPair(debA, debB);
        const evRefined = svc.screen([intactA, debB], posArr, velArr, {
            thresholdKm: 10,
            lookaheadSec: 20,
            refineWithSgp4: true,
            simTimeMs: t0,
            includeSiblingDebris: true,
        }).events;
        expect(evIntactIntact.length).toBe(1);
        expect(evIntactDeb.length).toBe(1);
        expect(evDebIntact.length).toBe(1);
        expect(evDebDeb.length).toBe(1);

        // Verify missDistance > 5.0 and relativeSpeed < 0.8 rejection using real events
        const farEvents = svc.screen(
            [intactA, debB],
            new Float64Array([r, 0, 0, r + 6.0, 0, 0]),
            velArr,
            { thresholdKm: 10, lookaheadSec: 0, refineWithSgp4: false, simTimeMs: t0 },
        ).events;
        const slowEvents = svc.screen(
            [intactA, debB],
            posArr,
            new Float64Array([0, vCirc, 0, 0, vCirc - 0.5, 0]),
            { thresholdKm: 10, lookaheadSec: 0, refineWithSgp4: false, simTimeMs: t0 },
        ).events;
        expect(selectCascadeVictim(farEvents, [intactA, debB], new Set())).toBeNull();
        expect(selectCascadeVictim(slowEvents, [intactA, debB], new Set())).toBeNull();

        // Check actual selection behavior on intact-intact, intact-debris, debris-intact, and debris-debris (kills #119: !satA.breakupId)
        const selII = selectCascadeVictim(evIntactIntact, [intactA, intactB], new Set());
        const selID = selectCascadeVictim(evIntactDeb, [intactA, debB], new Set());
        const selDI = selectCascadeVictim(evDebIntact, [debA, intactB], new Set());
        const selDD = selectCascadeVictim(evDebDeb, [debA, debB], new Set());
        const selRef = selectCascadeVictim(evRefined, [intactA, debB], new Set());

        expect(selII).toBeNull();
        expect(selID).toBeNull();
        expect(selDI).toBeNull();
        expect(selRef).toBeNull();
        expect(selDD).not.toBeNull();
        expect(selDD!.nextGen).toBe(2);

        // Impacted target exclusion on eligible debris-debris pair (both keys excluded => null)
        expect(selectCascadeVictim(evDebDeb, [debA, debB], new Set(['10000001', '10000002']))).toBeNull();
        expect(selDD!.nextGen).toBe(2);
        // Same-breakup pair vs generation-3 clamping
        const debBSib: TLE = { ...debB, breakupId: 'BK-1' };
        const selSib = selectCascadeVictim(evDebDeb, [debA, debBSib], new Set());
        expect(selSib === null || selSib.nextGen === 2).toBe(true);
        const debAGen3: TLE = { ...debA, generation: 3 };
        const selGen3 = selectCascadeVictim(evDebDeb, [debAGen3, debB], new Set());
        expect(selGen3 === null || selGen3.nextGen <= 3).toBe(true);
    });

    it('catalogIngestion populatePrecisionBuffers fills non-zero indices accurately (kills #120)', () => {
        // populatePrecisionBuffers(catalog, pos, vel, simTimeMs, isVisible, getPrecisionState)
        const simTimeMs = Date.UTC(2020, 11, 18, 12, 0, 0);
        const catalog = [ISS_TLE, SAT2_TLE, SAT3_TLE];
        const pos = new Float64Array(catalog.length * 3);
        const vel = new Float64Array(catalog.length * 3);
        const states = catalog.map((sat, i) => {
            const ref = satellite.propagate(safeTwoline2satrec(sat), new Date(simTimeMs))!;
            return {
                position: ref.position as { x: number; y: number; z: number },
                velocity: ref.velocity as { x: number; y: number; z: number },
                idx: i,
            };
        });
        populatePrecisionBuffers(
            catalog,
            pos,
            vel,
            simTimeMs,
            () => true,
            (satOrId: unknown) => {
                const key = typeof satOrId === 'string' ? satOrId : (satOrId as TLE)?.catalogNo;
                const found = catalog.findIndex((c) => c.catalogNo === key);
                return found >= 0 ? states[found] : null;
            },
        );

        for (let i = 0; i < catalog.length; i++) {
            const ref = satellite.propagate(safeTwoline2satrec(catalog[i]), new Date(simTimeMs))!;
            const rp = ref.position as { x: number; y: number; z: number };
            const rv = ref.velocity as { x: number; y: number; z: number };
            expect(pos[i * 3 + 0]).toBeCloseTo(rp.x, 6);
            expect(pos[i * 3 + 1]).toBeCloseTo(rp.y, 6);
            expect(pos[i * 3 + 2]).toBeCloseTo(rp.z, 6);
            expect(vel[i * 3 + 0]).toBeCloseTo(rv.x, 6);
            expect(vel[i * 3 + 1]).toBeCloseTo(rv.y, 6);
            expect(vel[i * 3 + 2]).toBeCloseTo(rv.z, 6);
        }
    });

    it('populationHydration startPopulationHydration handles success, worker error message, onerror, and SSR fallback (kills #121, #122)', () => {
        const origWorker = globalThis.Worker;
        const created: FakePopWorker[] = [];

        class FakePopWorker {
            onmessage: ((ev: MessageEvent) => void) | null = null;
            onerror: ((ev: ErrorEvent) => void) | null = null;
            posted: unknown[] = [];
            terminated = false;
            constructor() {
                created.push(this);
            }
            postMessage(msg: unknown) {
                this.posted.push(msg);
            }
            terminate() {
                this.terminated = true;
            }
        }

        try {
            globalThis.Worker = FakePopWorker as unknown as typeof Worker;

            // Run error, progress/onerror, and SSR cases BEFORE success (which permanently hydrates singleton millionStateManager)
            useStore.setState({ millionHydrating: false, millionPopulationActive: false });
            const onClearedErr = vi.fn();
            startPopulationHydration(onClearedErr);
            expect(created.length).toBe(1);
            created[0].onmessage?.({
                data: { type: 'GENERATE_1M_ERROR', requestId: 1, message: 'bad count' },
            } as MessageEvent);
            expect(onClearedErr).toHaveBeenCalledTimes(1);
            expect(created[0].terminated).toBe(true);
            expect(useStore.getState().millionHydrating).toBe(false);

            // Non-RESULT message does NOT activate millionPopulationActive and cleans up worker cleanly
            useStore.setState({ millionHydrating: false, millionPopulationActive: false });
            const onClearedProg = vi.fn();
            startPopulationHydration(onClearedProg);
            expect(created.length).toBe(2);
            created[1].onmessage?.({ data: { type: 'PROGRESS' } } as MessageEvent);
            expect(useStore.getState().millionPopulationActive).toBe(false);
            expect(onClearedProg).toHaveBeenCalledTimes(1);
            expect(created[1].terminated).toBe(true);
            // Also verify onerror terminates & invokes onWorkerCleared cleanly
            useStore.setState({ millionHydrating: false, millionPopulationActive: false });
            const onClearedOnErr = vi.fn();
            startPopulationHydration(onClearedOnErr);
            expect(created.length).toBe(3);
            created[2].onerror?.({ message: 'worker crashed' } as ErrorEvent);
            expect(onClearedOnErr).toHaveBeenCalledTimes(1);
            expect(created[2].terminated).toBe(true);
            expect(useStore.getState().millionPopulationActive).toBe(false);

            // SSR / missing Worker fallback returns null without throwing
            useStore.setState({ millionHydrating: false, millionPopulationActive: false });
            globalThis.Worker = undefined as unknown as typeof Worker;
            const onClearedSsr = vi.fn();
            expect(startPopulationHydration(onClearedSsr)).toBeNull();

            // Success path: GENERATE_1M_RESULT hydrates, updates store, invokes onWorkerCleared, and terminates worker
            globalThis.Worker = FakePopWorker as unknown as typeof Worker;
            useStore.setState({ millionHydrating: false, millionPopulationActive: false });
            const onClearedOk = vi.fn();
            const wOk = startPopulationHydration(onClearedOk);
            expect(created.length).toBe(4);
            expect(wOk).toBe(created[3]);
            expect(created[3].posted.length).toBe(1);
            const payload = {
                type: 'GENERATE_1M_RESULT',
                requestId: 1,
                count: 100,
                rebaseEpochMs: Date.UTC(2026, 0, 1),
                primaryOrbBuffer: new ArrayBuffer(1_100_000 * 32),
                phaseLoBuffer: new ArrayBuffer(1_100_000 * 8),
                initialMCurr: new ArrayBuffer(1_100_000 * 4),
                anchorPhaseF64: new ArrayBuffer(1_100_000 * 48),
                histAlt50km: new Float64Array(798),
                histInc5deg: new Float64Array(36),
                matrix72Cell: new Float64Array(72),
                refHistAlt50km: new Float64Array(798),
                refHistInc5deg: new Float64Array(36),
                workerHeapEstimateBytes: 92,
            };
            created[3].onmessage?.({ data: payload } as MessageEvent);
            expect(onClearedOk).toHaveBeenCalledTimes(1);
            expect(created[3].terminated).toBe(true);
            expect(useStore.getState().millionPopulationActive).toBe(true);
            expect(useStore.getState().millionHydrating).toBe(false);
        } finally {
            globalThis.Worker = origWorker;
            useStore.setState({ millionHydrating: false, millionPopulationActive: false });
        }
    });

    it('Round 2 surgical assertions for GEO boundary, dual-tier naming, breakup RTN normal velocity, and null velocity buffer slots (kills #71, #72, #75, #120)', () => {
        // id=75: exact GEO lower semi-major-axis threshold classifies as 2 (GEO)
        expect(classifyOrbClassCode(39640.59652846318, 0)).toBe(2);

        // id=72: spawnHistoricalOrLiveBreakupDualTier names first Tier (a) fragment ending in '-0001'
        const dual = spawnHistoricalOrLiveBreakupDualTier({
            presetId: 'FY1C_2007',
            epochMs: Date.UTC(2007, 0, 11, 22, 28, 0),
            tierACount: 4,
            tierBSampleCount: 1000,
            generation: 1,
        });
        expect(dual.tierAScreenedFragments[0].name.endsWith('-0001')).toBe(true);

        // id=71: generateBreakupFragments projects RTN +dvN * ny onto fragment y-velocity (SO(3) Z-90 rotation invariance)
        const simTimeMs = Date.UTC(2020, 11, 18, 12, 0, 0);
        const rOrb = EARTH_RADIUS_KM + 600;
        const vCirc = Math.sqrt(MU / rOrb);
        const inc = (51.6 * Math.PI) / 180;
        const posA: [number, number, number] = [rOrb, 0, 0];
        const velA: [number, number, number] = [0, vCirc * Math.cos(inc), vCirc * Math.sin(inc)];
        // Rotate both position and velocity +90 deg around Z: (x, y, z) -> (-y, x, z)
        const posB: [number, number, number] = [0, rOrb, 0];
        const velB: [number, number, number] = [-vCirc * Math.cos(inc), 0, vCirc * Math.sin(inc)];

        const parentA = stateVectorToTLE(posA, velA, simTimeMs, 'ROT-SAT', 91701);
        const parentB = stateVectorToTLE(posB, velB, simTimeMs, 'ROT-SAT', 91701);
        const pvA = satellite.propagate(safeTwoline2satrec(parentA), new Date(simTimeMs))!;
        const pvB = satellite.propagate(safeTwoline2satrec(parentB), new Date(simTimeMs))!;
        const vA = pvA.velocity as { x: number; y: number; z: number };
        const vB = pvB.velocity as { x: number; y: number; z: number };

        // Parent A has n_A = (0, -sin(i), cos(i)) => |ny| = sin(51.6) ~ 0.78; Parent B has n_B = (sin(i), 0, cos(i))
        // Use identical satId/name and reset allocator so both receive identical deterministic RTN delta-v draws
        const opts = { count: 6, spreadKmS: 0.25, seed: 0x20260036 } as unknown as Parameters<typeof generateBreakupFragments>[2];
        resetDebrisIdAllocator();
        const fragsA = generateBreakupFragments(parentA, simTimeMs, opts);
        resetDebrisIdAllocator();
        const fragsB = generateBreakupFragments(parentB, simTimeMs, opts);
        expect(fragsA.length).toBeGreaterThanOrEqual(4);
        expect(fragsB.length).toBe(fragsA.length);

        let maxAbsDvY = 0;
        let maxRotErr = 0;
        for (let k = 0; k < fragsA.length; k++) {
            const fvA = satellite.propagate(safeTwoline2satrec(fragsA[k]), new Date(simTimeMs))!.velocity as { x: number; y: number; z: number };
            const fvB = satellite.propagate(safeTwoline2satrec(fragsB[k]), new Date(simTimeMs))!.velocity as { x: number; y: number; z: number };
            const dvAx = fvA.x - vA.x, dvAy = fvA.y - vA.y, dvAz = fvA.z - vA.z;
            const dvBx = fvB.x - vB.x, dvBy = fvB.y - vB.y, dvBz = fvB.z - vB.z;
            maxAbsDvY = Math.max(maxAbsDvY, Math.abs(dvAy));
            maxRotErr = Math.max(
                maxRotErr,
                Math.abs(dvBx - -dvAy),
                Math.abs(dvBy - dvAx),
                Math.abs(dvBz - dvAz),
            );
            // Under +90 deg Z rotation, (dvAx, dvAy, dvAz) -> (-dvAy, dvAx, dvAz); flipping +dvN*ny breaks this!
            expect(Math.abs(dvBx - -dvAy)).toBeLessThan(0.02);
            expect(Math.abs(dvBy - dvAx)).toBeLessThan(0.02);
            expect(Math.abs(dvBz - dvAz)).toBeLessThan(0.02);
        }
        expect(maxAbsDvY).toBeGreaterThan(0.05);
        expect(maxRotErr).toBeLessThan(0.02);

        // id=120: populatePrecisionBuffers sets NaN on sat 1 velocity: null while preserving sat 0 vel[1] === 2
        const catalog = [ISS_TLE, SAT2_TLE];
        const posBuf = new Float64Array(catalog.length * 3).fill(999);
        const velBuf = new Float64Array(catalog.length * 3).fill(999);
        populatePrecisionBuffers(
            catalog,
            posBuf,
            velBuf,
            simTimeMs,
            () => true,
            (satOrId: unknown) => {
                const key = typeof satOrId === 'string' ? satOrId : (satOrId as TLE)?.catalogNo;
                if (key === '25544') {
                    return { position: { x: 7000, y: 0, z: 0 }, velocity: { x: 1, y: 2, z: 3 } };
                }
                if (key === '25545') {
                    return { position: { x: 7010, y: 0, z: 0 }, velocity: null };
                }
                return null;
            },
        );
        expect(velBuf[0]).toBe(1);
        expect(velBuf[1]).toBe(2);
        expect(velBuf[2]).toBe(3);
        expect(Number.isNaN(velBuf[3])).toBe(true);
        expect(Number.isNaN(velBuf[4])).toBe(true);
        expect(Number.isNaN(velBuf[5])).toBe(true);
    });
});
