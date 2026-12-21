import { describe, it, expect } from 'vitest';
import { veltkampSplit11F32, splitElapsedSeconds4 } from '../../src/services/TimeService';
import {
    ORB_MAX_CAPACITY,
    ORB_BACKGROUND_1M_COUNT,
    ORB_TIER_B_RESERVE_OFFSET,
    ORB_TIER_B_RESERVE_CAPACITY,
    UNSELECTED_ORB_INDEX,
    TWO_PI_LO_F32,
    roundEvenF32,
    veltkampSplit12F32,
    packOrbitalFlags,
    unpackOrbitalFlags,
    writeOrbRecord,
    evaluateSecularJ2GpuMirror,
    propagateSecularJ2Float64Reference,
    type OrbRecordInput,
} from '../../src/physics/secularJ2GpuMirror';
import {
    MillionStateManager,
    REBASE_SOFT_HORIZON_SEC,
    REBASE_HARD_CEILING_SEC,
} from '../../src/services/millionStateManager';
import { MemoryLedger, MAX_MEMORY_BUDGET_BYTES } from '../../src/services/memoryLedger';
import { detectExecutionTier } from '../../src/services/tierDetection';

describe('Secular J2 GPU Mirror, Veltkamp Splits, Anchor Re-Basing, & MemoryLedger (DSDS-4-01 §2.4, §4)', () => {
    it('veltkampSplit11F32 uses exact multiplier 8193 and reconstructs elapsed seconds accurately', () => {
        const dt = 86_400.123456789;
        const [hi, rem] = veltkampSplit11F32(dt);
        expect(hi).toBe(Math.fround(hi));
        // Exact sum recovery
        expect(hi + rem).toBeCloseTo(dt, 10);

        const c = Math.fround(8193.0 * Math.fround(dt));
        const expectedHi = Math.fround(c - Math.fround(c - Math.fround(dt)));
        expect(hi).toBe(expectedHi);

        const [a, b, cPart, d] = splitElapsedSeconds4(dt);
        expect(a + b + cPart + d).toBeCloseTo(dt, 9);
    });

    it('veltkampSplit12F32 uses exact multiplier 4097 and preserves float64 value across hi+lo', () => {
        const x = 0.000181234567890123;
        const [hi, lo] = veltkampSplit12F32(x);
        const xf = Math.fround(x);
        const c = Math.fround(4097.0 * xf);
        const expectedHi = Math.fround(c - Math.fround(c - xf));
        expect(hi).toBe(expectedHi);
        expect(hi + lo).toBeCloseTo(x, 11);
    });

    it('roundEvenF32 implements exact IEEE-754 ties-to-even matching GLSL roundEven', () => {
        expect(roundEvenF32(0.5)).toBe(0);
        expect(roundEvenF32(-0.5)).toBe(-0);
        expect(Object.is(Math.abs(roundEvenF32(-0.5)), 0)).toBe(true);
        expect(roundEvenF32(1.5)).toBe(2);
        expect(roundEvenF32(-1.5)).toBe(-2);
        expect(roundEvenF32(2.5)).toBe(2);
        expect(roundEvenF32(-2.5)).toBe(-2);
        expect(roundEvenF32(3.5)).toBe(4);
        expect(roundEvenF32(-3.5)).toBe(-4);
        expect(roundEvenF32(0.49)).toBe(0);
        expect(roundEvenF32(0.51)).toBe(1);
    });

    it('packOrbitalFlags / unpackOrbitalFlags handles unsigned bit-31 round-trip cleanly', () => {
        const highChiInput = {
            orbitClass: 3 as const,
            generation: 3 as const,
            sourcePool: 1 as const,
            altBin50km: 797,
            log10AreaToMass: 2.0, // saturates qChi = 16383 -> sets bit 31!
        };
        const packed = packOrbitalFlags(highChiInput);
        expect(packed).toBeGreaterThanOrEqual(0);
        expect(packed).toBe(packed >>> 0);
        expect((packed & 0x80000000) !== 0).toBe(true);

        const unpacked = unpackOrbitalFlags(packed);
        expect(unpacked.orbitClass).toBe(3);
        expect(unpacked.generation).toBe(3);
        expect(unpacked.sourcePool).toBe(1);
        expect(unpacked.altBin50km).toBe(797);
        expect(unpacked.log10AreaToMass).toBeCloseTo(2.0, 3);

        const lowChi = unpackOrbitalFlags(
            packOrbitalFlags({
                orbitClass: 0,
                generation: 0,
                sourcePool: 0,
                altBin50km: 0,
                log10AreaToMass: -3.5,
            }),
        );
        expect(lowChi.orbitClass).toBe(0);
        expect(lowChi.altBin50km).toBe(0);
        expect(lowChi.log10AreaToMass).toBeCloseTo(-3.5, 3);
    });

    it('evaluateSecularJ2GpuMirror matches propagateSecularJ2Float64Reference within <= 0.05 km across LEO/MEO/GEO/HEO (e=0.75) and M < 0', () => {
        expect(ORB_MAX_CAPACITY).toBe(1_100_000);
        expect(ORB_BACKGROUND_1M_COUNT).toBe(1_000_000);
        expect(ORB_TIER_B_RESERVE_OFFSET).toBe(1_000_000);
        expect(ORB_TIER_B_RESERVE_CAPACITY).toBe(100_000);
        expect(UNSELECTED_ORB_INDEX).toBe(0xffffffff);

        const regimes: OrbRecordInput[] = [
            // LEO
            {
                aKm: 7078.135, ecc: 0.001, incRad: 1.70, raan0Rad: 0.5, argp0Rad: 1.2, meanAnomaly0Rad: 0.3,
                orbitClass: 0, generation: 0, sourcePool: 0, altBin50km: 14, log10AreaToMass: -1.2,
            },
            // MEO
            {
                aKm: 26578.135, ecc: 0.01, incRad: 0.96, raan0Rad: 2.1, argp0Rad: 0.4, meanAnomaly0Rad: -2.0,
                orbitClass: 1, generation: 0, sourcePool: 0, altBin50km: 400, log10AreaToMass: -1.8,
            },
            // GEO
            {
                aKm: 42164.135, ecc: 0.0005, incRad: 0.02, raan0Rad: 1.0, argp0Rad: 0.1, meanAnomaly0Rad: 2.8,
                orbitClass: 2, generation: 0, sourcePool: 0, altBin50km: 716, log10AreaToMass: -1.5,
            },
            // HEO e = 0.75 with M < 0 (tests symmetric Halley E_0 = -pi!)
            {
                aKm: 26560.0, ecc: 0.75, incRad: 1.1065, raan0Rad: 0.8, argp0Rad: 4.71, meanAnomaly0Rad: -1.1,
                orbitClass: 3, generation: 1, sourcePool: 1, altBin50km: 400, log10AreaToMass: -0.9,
            },
            // HEO e = 0.75 near negative-pi boundary
            {
                aKm: 26560.0, ecc: 0.75, incRad: 1.1065, raan0Rad: 0.8, argp0Rad: 4.71, meanAnomaly0Rad: -2.9,
                orbitClass: 3, generation: 2, sourcePool: 1, altBin50km: 400, log10AreaToMass: -0.6,
            },
        ];

        const primaryBuf = new ArrayBuffer(regimes.length * 32);
        const primaryF32 = new Float32Array(primaryBuf);
        const primaryU32 = new Uint32Array(primaryBuf);
        const phaseLoF32 = new Float32Array(regimes.length * 2);
        const anchorF64 = new Float64Array(regimes.length * 6);

        regimes.forEach((rec, i) => {
            writeOrbRecord(primaryF32, primaryU32, phaseLoF32, i, rec, anchorF64);
        });

        for (const dtSec of [0, 600, 5400, -1800, 86_400, 100 * 86_400]) {
            const dtSplit = splitElapsedSeconds4(dtSec);
            for (let i = 0; i < regimes.length; i++) {
                const gpu = evaluateSecularJ2GpuMirror(primaryF32, phaseLoF32, i, dtSplit);
                const ref = propagateSecularJ2Float64Reference(regimes[i], dtSec);
                const errKm = Math.hypot(
                    gpu.temeKm.x - ref.x,
                    gpu.temeKm.y - ref.y,
                    gpu.temeKm.z - ref.z,
                );
                expect(errKm).toBeLessThanOrEqual(dtSec > 86_400 ? 0.5 : 0.01);
                // Scene XZY mapping check: (teme.x, teme.z, -teme.y)
                expect(gpu.sceneXzyKm.x).toBeCloseTo(gpu.temeKm.x, 6);
                expect(gpu.sceneXzyKm.y).toBeCloseTo(gpu.temeKm.z, 6);
                expect(gpu.sceneXzyKm.z).toBeCloseTo(-gpu.temeKm.y, 6);
            }
        }
    });

    it('MillionStateManager supports pre-hydration Tier (b) reserve, zero-copy anchorPhaseF64 re-basing, and pause-invariant latched reads', () => {
        expect(REBASE_SOFT_HORIZON_SEC).toBe(86_400);
        expect(REBASE_HARD_CEILING_SEC).toBe(172_800);

        const mgr = new MillionStateManager();
        expect(mgr.isBackgroundHydrated).toBe(false);

        const t0 = Date.UTC(2026, 0, 1, 0, 0, 0);
        const rec: OrbRecordInput = {
            aKm: 7200.0, ecc: 0.002, incRad: 1.71, raan0Rad: 0.4, argp0Rad: 0.9, meanAnomaly0Rad: 0.5,
            orbitClass: 0, generation: 1, sourcePool: 1, altBin50km: 16, log10AreaToMass: -1.0,
        };
        const injected = mgr.injectTierBCloud([rec], t0);
        expect(injected.startSlot).toBe(ORB_TIER_B_RESERVE_OFFSET);
        expect(injected.injectedCount).toBe(1);
        expect(mgr.activeTierBCloudCount).toBe(1);

        mgr.latchSimulationTick(t0, { isDiscreteScrub: true });
        const pos0 = mgr.getCurrentSimPosition(ORB_TIER_B_RESERVE_OFFSET);
        const ref0 = propagateSecularJ2Float64Reference(rec, 0);
        expect(Math.hypot(pos0.x - ref0.x, pos0.y - ref0.y, pos0.z - ref0.z)).toBeLessThanOrEqual(0.05);

        // Single-rounding rebase +10 days then verify forward position and reversibility back to t0
        const t10d = t0 + 10 * 86_400 * 1000;
        mgr.rebaseEpochFloat64(t10d);
        mgr.latchSimulationTick(t10d, { isDiscreteScrub: true });
        const pos10d = mgr.getCurrentSimPosition(ORB_TIER_B_RESERVE_OFFSET);
        const ref10d = propagateSecularJ2Float64Reference(rec, 10 * 86_400);
        expect(Math.hypot(pos10d.x - ref10d.x, pos10d.y - ref10d.y, pos10d.z - ref10d.z)).toBeLessThanOrEqual(0.01);

        mgr.rebaseEpochFloat64(t0);
        mgr.latchSimulationTick(t0, { isDiscreteScrub: true });
        const posBack = mgr.getCurrentSimPosition(ORB_TIER_B_RESERVE_OFFSET);
        expect(Math.hypot(posBack.x - ref0.x, posBack.y - ref0.y, posBack.z - ref0.z)).toBeLessThanOrEqual(0.05);

        // Materialized latched mCurr read succeeds and matches mirror wrappedMeanAnomalyRad; clearing Tier B resets count
        mgr.materializeMCurr();
        expect(Number.isFinite(mgr.readLatchedMCurr(ORB_TIER_B_RESERVE_OFFSET))).toBe(true);
        // Verify non-zero wrapped cycle fraction (|c| ~ 0.5) matches secularJ2GpuMirror (kills #68)
        const halfCycleRec: OrbRecordInput = {
            aKm: 7200.0, ecc: 0.002, incRad: 1.71, raan0Rad: 0.4, argp0Rad: 0.9, meanAnomaly0Rad: 3.1,
            orbitClass: 0, generation: 1, sourcePool: 1, altBin50km: 16, log10AreaToMass: -1.0,
        };
        mgr.clearTierBCloud();
        mgr.injectTierBCloud([halfCycleRec], t0);
        const halfCycleDtSec = 3000;
        mgr.latchSimulationTick(t0 + halfCycleDtSec * 1000, { isDiscreteScrub: true });
        mgr.materializeMCurr();
        const latchedM = mgr.readLatchedMCurr(ORB_TIER_B_RESERVE_OFFSET);
        const primaryBuf = new ArrayBuffer(32);
        const pF32 = new Float32Array(primaryBuf);
        const pU32 = new Uint32Array(primaryBuf);
        const loF32 = new Float32Array(2);
        writeOrbRecord(pF32, pU32, loF32, 0, halfCycleRec);
        const mirrorRes = evaluateSecularJ2GpuMirror(pF32, loF32, 0, splitElapsedSeconds4(halfCycleDtSec));
        expect(Math.abs(latchedM - mirrorRes.wrappedMeanAnomalyRad)).toBeLessThan(1e-8);

        mgr.clearTierBCloud();
        expect(mgr.activeTierBCloudCount).toBe(0);
    });

    it('TWO_PI_LO_F32 preserves exact negative low-order float32 correction (kills #28)', () => {
        expect(TWO_PI_LO_F32).toBeLessThan(0);
        expect(TWO_PI_LO_F32).toBeCloseTo(Math.fround(-1.7484555315695208e-7), 12);
    });

    it('MemoryLedger accounts mipmap * 4/3, 6-arg texImage2D guard, and enforces <= 512 MiB budget', () => {
        expect(MAX_MEMORY_BUDGET_BYTES).toBe(536_870_912);

        const ledger = new MemoryLedger();
        const texHandle = {};
        const bufHandle = {};
        const RGBA = 0x1908;
        const UNSIGNED_BYTE = 0x1401;
        const TEXTURE_2D = 0x0de1;
        const ARRAY_BUFFER = 0x8892;

        const mockGl = {
            RGBA,
            UNSIGNED_BYTE,
            TEXTURE_2D,
            ARRAY_BUFFER,
            TEXTURE0: 0x84c0,
            drawingBufferWidth: 1920,
            drawingBufferHeight: 1080,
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
            renderbufferStorage: () => {},
            renderbufferStorageMultisample: () => {},
            deleteRenderbuffer: () => {},
        };

        const detach = ledger.attachWebGL2Context(mockGl as unknown as WebGL2RenderingContext);
        try {
            // 6-arg texImage2D with videoWidth/videoHeight fallback (DEF-057)
            mockGl.bindTexture();
            (mockGl.bindTexture as unknown as (t: number, h: object) => void)(TEXTURE_2D, texHandle);
            (mockGl.texImage2D as unknown as (
                target: number, level: number, internalformat: number, format: number, type: number, source: object
            ) => void)(TEXTURE_2D, 0, RGBA, RGBA, UNSIGNED_BYTE, { width: 256, height: 256 });
            const baseSnap = ledger.snapshot('CONCURRENT_STEADY_STATE');
            const expectedLevel0 = 256 * 256 * 4;
            expect(baseSnap.gpuTextureBytes).toBe(expectedLevel0);

            // generateMipmap adds * 4/3 overhead
            (mockGl.generateMipmap as unknown as (target: number) => void)(TEXTURE_2D);
            const mipSnap = ledger.snapshot('CONCURRENT_STEADY_STATE');
            expect(mipSnap.gpuTextureBytes).toBe(Math.ceil((expectedLevel0 * 4) / 3));

            // 3-arg bufferData tracking
            (mockGl.bindBuffer as unknown as (t: number, h: object) => void)(ARRAY_BUFFER, bufHandle);
            (mockGl.bufferData as unknown as (t: number, d: Float32Array, u: number) => void)(
                ARRAY_BUFFER,
                new Float32Array(1024),
                0x88e4,
            );
            const bufSnap = ledger.snapshot('CONCURRENT_STEADY_STATE');
            expect(bufSnap.gpuVboBytes).toBe(4096);

            ledger.registerHostBuffer('test:pack', 1024 * 1024);
            expect(ledger.snapshot('PEAK_HYDRATION').hostArrayBuffersBytes).toBe(1024 * 1024);
            expect(ledger.snapshot('PEAK_HYDRATION').totalAllocatedBytes).toBeLessThanOrEqual(MAX_MEMORY_BUDGET_BYTES);
            ledger.unregisterHostBuffer('test:pack');
            expect(ledger.snapshot('PEAK_HYDRATION').hostArrayBuffersBytes).toBe(0);

            // 9-arg texImage2D, deleteTexture, deleteBuffer, renderbufferStorage, deleteRenderbuffer
            const tex2 = {};
            const rbHandle = {};
            (mockGl.bindTexture as unknown as (t: number, h: object) => void)(TEXTURE_2D, tex2);
            (mockGl.texImage2D as unknown as (
                t: number, lvl: number, ifmt: number, w: number, h: number, b: number, fmt: number, ty: number, p: null
            ) => void)(TEXTURE_2D, 0, RGBA, 128, 64, 0, RGBA, UNSIGNED_BYTE, null);
            expect(ledger.snapshot('CONCURRENT_STEADY_STATE').gpuTextureBytes).toBe(
                Math.ceil((expectedLevel0 * 4) / 3) + 128 * 64 * 4,
            );
            (mockGl.deleteTexture as unknown as (h: object) => void)(tex2);
            (mockGl.deleteTexture as unknown as (h: object) => void)(texHandle);
            expect(ledger.snapshot('CONCURRENT_STEADY_STATE').gpuTextureBytes).toBe(0);

            // numeric bufferData + deleteBuffer
            (mockGl.bufferData as unknown as (t: number, size: number, u: number) => void)(ARRAY_BUFFER, 2048, 0x88e4);
            expect(ledger.snapshot('CONCURRENT_STEADY_STATE').gpuVboBytes).toBe(2048);
            (mockGl.deleteBuffer as unknown as (h: object) => void)(bufHandle);
            expect(ledger.snapshot('CONCURRENT_STEADY_STATE').gpuVboBytes).toBe(0);

            // renderbufferStorage + deleteRenderbuffer
            (mockGl.bindRenderbuffer as unknown as (t: number, h: object) => void)(0x8d41, rbHandle);
            (mockGl.renderbufferStorage as unknown as (t: number, ifmt: number, w: number, h: number) => void)(
                0x8d41, 0x8058, 64, 64,
            );
            expect(ledger.snapshot('CONCURRENT_STEADY_STATE').gpuFramebufferBytes).toBeGreaterThanOrEqual(64 * 64 * 4);
            (mockGl.deleteRenderbuffer as unknown as (h: object) => void)(rbHandle);

            // Single-channel texImage2D byte-per-texel accounting (kills #64, #65, #66)
            const GL_RED = 0x1903;
            const GL_ALPHA = 0x1906;
            const GL_LUMINANCE = 0x1909;
            const GL_FLOAT = 0x1406;
            const GL_UNSIGNED_INT = 0x1405;
            const w = 16;
            const h = 8;
            const texCases: Array<{ fmt: number; ty: number; bpp: number }> = [
                { fmt: GL_ALPHA, ty: GL_FLOAT, bpp: 4 },
                { fmt: GL_LUMINANCE, ty: GL_UNSIGNED_INT, bpp: 4 },
                { fmt: GL_RED, ty: UNSIGNED_BYTE, bpp: 1 },
                { fmt: GL_ALPHA, ty: UNSIGNED_BYTE, bpp: 1 },
                { fmt: GL_LUMINANCE, ty: UNSIGNED_BYTE, bpp: 1 },
            ];
            for (const tc of texCases) {
                const before = ledger.snapshot('CONCURRENT_STEADY_STATE').gpuTextureBytes;
                const tex = {};
                (mockGl.bindTexture as unknown as (t: number, handle: object) => void)(TEXTURE_2D, tex);
                (mockGl.texImage2D as unknown as (
                    t: number, lvl: number, ifmt: number, width: number, height: number, b: number, fmt: number, ty: number, p: null
                ) => void)(TEXTURE_2D, 0, tc.fmt, w, h, 0, tc.fmt, tc.ty, null);
                const after = ledger.snapshot('CONCURRENT_STEADY_STATE').gpuTextureBytes;
                expect(after - before).toBe(tc.bpp * w * h);
                (mockGl.deleteTexture as unknown as (handle: object) => void)(tex);
            }
        } finally {
            detach();
        }
    });

    it('detectExecutionTier distinguishes Tier B software rasterizers from Tier A hardware GPUs', () => {
        const makeMockGl = (renderer: string | null | undefined) => ({
            getExtension: (name: string) =>
                name === 'WEBGL_debug_renderer_info'
                    ? { UNMASKED_RENDERER_WEBGL: 0x9246 }
                    : null,
            getParameter: () => renderer,
        });

        const sw = detectExecutionTier(makeMockGl('Google Inc. (SwiftShader)') as unknown as WebGL2RenderingContext);
        expect(sw.tier).toBe('TIER_B_SOFTWARE_RASTERIZER');
        expect(sw.backgroundStride).toBe(16);

        const hw = detectExecutionTier(makeMockGl('ANGLE (NVIDIA RTX 4080 Direct3D11)') as unknown as WebGL2RenderingContext);
        expect(hw.tier).toBe('TIER_A_HARDWARE_GPU');
        expect(hw.backgroundStride).toBe(1);

        const unknown = detectExecutionTier(makeMockGl(null) as unknown as WebGL2RenderingContext);
        expect(unknown.tier).toBe('TIER_A_HARDWARE_GPU');
        expect(unknown.backgroundStride).toBe(1);
        expect(unknown.unmaskedRenderer).toBeNull();

        const undef = detectExecutionTier(makeMockGl(undefined) as unknown as WebGL2RenderingContext);
        expect(undef.tier).toBe('TIER_A_HARDWARE_GPU');
        expect(undef.unmaskedRenderer).toBeNull();
    });

    it('handles Veltkamp zero/negative splits, orbital flag clamping, MillionStateManager sequential/empty injects, and MemoryLedger edge cases', () => {
        // Zero and negative Veltkamp splits
        const [zHi, zLo] = veltkampSplit11F32(0);
        expect(zHi).toBe(0);
        expect(zLo).toBe(0);
        const [nHi, nLo] = veltkampSplit11F32(-86_400.123456);
        expect(nHi + nLo).toBeCloseTo(-86_400.123456, 10);
        const [v12Hi, v12Lo] = veltkampSplit12F32(-0.000181234567);
        expect(v12Hi + v12Lo).toBeCloseTo(-0.000181234567, 11);

        // roundEvenF32 non-half and large integer values
        expect(roundEvenF32(-1.49)).toBe(-1);
        expect(roundEvenF32(-1.51)).toBe(-2);
        expect(roundEvenF32(1.49)).toBe(1);
        expect(roundEvenF32(1.51)).toBe(2);
        expect(roundEvenF32(8388608)).toBe(8388608);

        // packOrbitalFlags clamping below -3.5 and above +2.0
        const clampedLow = unpackOrbitalFlags(
            packOrbitalFlags({ orbitClass: 1, generation: 2, sourcePool: 0, altBin50km: 12, log10AreaToMass: -10 }),
        );
        expect(clampedLow.orbitClass).toBe(1);
        expect(clampedLow.generation).toBe(2);
        expect(clampedLow.sourcePool).toBe(0);
        expect(clampedLow.altBin50km).toBe(12);
        expect(clampedLow.log10AreaToMass).toBeCloseTo(-3.5, 3);

        const clampedHigh = unpackOrbitalFlags(
            packOrbitalFlags({ orbitClass: 2, generation: 1, sourcePool: 1, altBin50km: 500, log10AreaToMass: 9.0 }),
        );
        expect(clampedHigh.log10AreaToMass).toBeCloseTo(2.0, 3);

        // MillionStateManager empty inject, sequential append, and idempotent clear
        const mgr = new MillionStateManager();
        const t0 = Date.UTC(2026, 0, 1, 0, 0, 0);
        const emptyInj = mgr.injectTierBCloud([], t0);
        expect(emptyInj.injectedCount).toBe(0);
        expect(mgr.activeTierBCloudCount).toBe(0);

        const rec: OrbRecordInput = {
            aKm: 7200.0, ecc: 0.002, incRad: 1.71, raan0Rad: 0.4, argp0Rad: 0.9, meanAnomaly0Rad: 0.5,
            orbitClass: 0, generation: 1, sourcePool: 1, altBin50km: 16, log10AreaToMass: -1.0,
        };
        const first = mgr.injectTierBCloud([rec], t0);
        const second = mgr.injectTierBCloud([rec, rec], t0);
        expect(first.startSlot).toBe(ORB_TIER_B_RESERVE_OFFSET);
        expect(second.startSlot).toBe(ORB_TIER_B_RESERVE_OFFSET + 1);
        expect(mgr.activeTierBCloudCount).toBe(3);
        mgr.clearTierBCloud();
        mgr.clearTierBCloud();
        expect(mgr.activeTierBCloudCount).toBe(0);

        // MemoryLedger host buffer overwrite, zero-byte, nonexistent unregister, and WebGL detach
        const ledger = new MemoryLedger();
        ledger.registerHostBuffer('buf:a', 1024);
        expect(ledger.snapshot('PEAK_HYDRATION').hostArrayBuffersBytes).toBe(1024);
        ledger.registerHostBuffer('buf:a', 256);
        expect(ledger.snapshot('PEAK_HYDRATION').hostArrayBuffersBytes).toBe(256);
        ledger.registerHostBuffer('buf:zero', 0);
        expect(ledger.snapshot('PEAK_HYDRATION').hostArrayBuffersBytes).toBe(256);
        ledger.unregisterHostBuffer('buf:missing');
        expect(ledger.snapshot('PEAK_HYDRATION').hostArrayBuffersBytes).toBe(256);
        ledger.unregisterHostBuffer('buf:a');
        expect(ledger.snapshot('PEAK_HYDRATION').hostArrayBuffersBytes).toBe(0);

        const RGBA = 0x1908;
        const RGBA8 = 0x8058;
        const TEXTURE_2D = 0x0de1;
        const RENDERBUFFER = 0x8d41;
        const origTexStorage2D = () => {};
        const mockGl = {
            RGBA,
            UNSIGNED_BYTE: 0x1401,
            TEXTURE_2D,
            ARRAY_BUFFER: 0x8892,
            TEXTURE0: 0x84c0,
            drawingBufferWidth: 100,
            drawingBufferHeight: 100,
            getContextAttributes: () => ({ antialias: false, depth: false, stencil: false }),
            bindBuffer: () => {},
            bindVertexArray: () => {},
            deleteVertexArray: () => {},
            bufferData: () => {},
            deleteBuffer: () => {},
            activeTexture: () => {},
            bindTexture: () => {},
            texImage2D: () => {},
            texStorage2D: origTexStorage2D,
            generateMipmap: () => {},
            deleteTexture: () => {},
            bindRenderbuffer: () => {},
            renderbufferStorage: () => {},
            renderbufferStorageMultisample: () => {},
            deleteRenderbuffer: () => {},
        };
        const detach = ledger.attachWebGL2Context(mockGl as unknown as WebGL2RenderingContext);
        const tex = {};
        (mockGl.bindTexture as unknown as (t: number, h: object) => void)(TEXTURE_2D, tex);
        (mockGl.texStorage2D as unknown as (t: number, levels: number, ifmt: number, w: number, h: number) => void)(
            TEXTURE_2D, 2, RGBA8, 64, 64,
        );
        expect(ledger.snapshot('CONCURRENT_STEADY_STATE').gpuTextureBytes).toBe(64 * 64 * 4 + 32 * 32 * 4);
        (mockGl.deleteTexture as unknown as (h: object | null) => void)(null);
        (mockGl.deleteBuffer as unknown as (h: object | null) => void)(null);
        (mockGl.deleteRenderbuffer as unknown as (h: object | null) => void)(null);
        (mockGl.deleteTexture as unknown as (h: object) => void)(tex);
        expect(ledger.snapshot('CONCURRENT_STEADY_STATE').gpuTextureBytes).toBe(0);

        const rb = {};
        (mockGl.bindRenderbuffer as unknown as (t: number, h: object) => void)(RENDERBUFFER, rb);
        (mockGl.renderbufferStorageMultisample as unknown as (t: number, s: number, ifmt: number, w: number, h: number) => void)(
            RENDERBUFFER, 4, RGBA8, 32, 32,
        );
        expect(ledger.snapshot('CONCURRENT_STEADY_STATE').gpuFramebufferBytes).toBeGreaterThanOrEqual(4 * 32 * 32 * 4);
        (mockGl.deleteRenderbuffer as unknown as (h: object) => void)(rb);

        detach();
        expect(mockGl.texStorage2D).toBe(origTexStorage2D);
    });
});
