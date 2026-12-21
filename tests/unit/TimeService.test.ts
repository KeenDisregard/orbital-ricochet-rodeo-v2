import { describe, it, expect, vi, afterEach } from 'vitest';
import { TimeService, timeService } from '../../src/services/TimeService';
import {
    EARTH_RADIUS_KM,
    calculateGMST,
    latLonToVector3,
} from '../../src/math/coordinate-transforms';

describe('TimeService & coordinate-transforms (REQ-3-03, ICD-3-05, DEF-010, DEF-011)', () => {
    afterEach(() => {
        vi.unstubAllEnvs();
        timeService.setFixedEpoch(null);
        vi.restoreAllMocks();
    });

    it('uses WGS-72 Earth equatorial radius 6378.135 km', () => {
        expect(EARTH_RADIUS_KM).toBe(6378.135);
    });

    it('computes exact MJD = 40587.0 at Unix epoch 0 without -0.5 shift and 51544.5 at J2000.0', () => {
        const ts = new TimeService();
        ts.setFixedEpoch(0);
        const unixCtx = ts.getContext(0);
        expect(unixCtx.eop.mjd).toBe(40587.0);

        const j2000Ms = Date.UTC(2000, 0, 1, 12, 0, 0);
        ts.setFixedEpoch(j2000Ms);
        const j2000Ctx = ts.getContext(j2000Ms);
        expect(j2000Ctx.eop.mjd).toBeCloseTo(51544.5, 10);
    });

    it('supports deterministic fixed-epoch override via setFixedEpoch', () => {
        const ts = new TimeService();
        const fixedMs = Date.UTC(2026, 5, 15, 12, 30, 0);
        ts.setFixedEpoch(fixedMs);
        expect(ts.now()).toBe(fixedMs);
        expect(ts.now()).toBe(fixedMs);

        ts.setFixedEpoch(null);
        const liveNow = ts.now();
        expect(Math.abs(liveNow - Date.now())).toBeLessThan(5000);
    });

    it('gates remote TimeService.sync() offline with zero fetch() calls by default', async () => {
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
            throw new Error('Unexpected outbound fetch during offline sync()');
        });

        const ts = new TimeService();
        await ts.sync();
        expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('computes finite GMST advancing at Earth sidereal rotation rate over 1 hour', () => {
        const t0 = new Date(Date.UTC(2026, 0, 1, 0, 0, 0));
        const t1 = new Date(Date.UTC(2026, 0, 1, 1, 0, 0));
        const gmst0 = calculateGMST(t0);
        const gmst1 = calculateGMST(t1);

        expect(Number.isFinite(gmst0)).toBe(true);
        expect(Number.isFinite(gmst1)).toBe(true);

        const twoPi = 2 * Math.PI;
        let delta = (gmst1 - gmst0) % twoPi;
        if (delta < 0) delta += twoPi;

        // Sidereal rotation in 1 hour: 7.292115e-5 rad/s * 3600 s ≈ 0.262516 rad
        expect(delta).toBeCloseTo(0.262516, 4);
    });

    it('parses CelesTrak EOP text during opt-in sync(), filtering non-finite/malformed/comment rows and applying integer-day MJD lookup with 1-day prior fallback', async () => {
        // MJD 61041 = 2026-01-01T00:00:00Z, 61042 = 2026-01-02T00:00:00Z, 61044 = 2026-01-04T00:00:00Z
        const eopTxt = [
            '# CelesTrak EOP test fixture',
            '',
            'BEGIN OBSERVED',
            '   ',
            '# comment inside observed block',
            '2026 01 01 short',
            '2026 01 01 NaN      0.100000  0.300000  0.1200000  0.0010000  0.000000  0.000000  0.000000  0.000000  37',
            '2026 01 01 Infinity 0.100000  0.300000  0.1200000  0.0010000  0.000000  0.000000  0.000000  0.000000  37',
            '2026 01 01 61040    0.100000  0.300000  NaN        0.0010000  0.000000  0.000000  0.000000  0.000000  37',
            '2026 01 01 61040    0.100000  0.300000  Infinity   0.0010000  0.000000  0.000000  0.000000  0.000000  37',
            '2026 01 01 61040    0.100000  0.300000 -Infinity   0.0010000  0.000000  0.000000  0.000000  0.000000  37',
            '2026 01 01 61040    0.100000  0.300000  not_a_num  0.0010000  0.000000  0.000000  0.000000  0.000000  37',
            '2026 01 01 61041    0.100000  0.300000  0.1000000  0.0010000  0.000000  0.000000  0.000000  0.000000  37',
            '2026 01 02 61042    0.100000  0.300000  0.3000000  0.0010000  0.000000  0.000000  0.000000  0.000000  37',
            '2026 01 04 61044    0.100000  0.300000  0.5000000  0.0010000  0.000000  0.000000  0.000000  0.000000  37',
            'END OBSERVED',
        ].join('\n');

        const eopCsv = [
            'DATE,MJD,X,Y,UT1_UTC,LOD,DPSI,DEPS,DX,DY,DAT,DATA_TYPE',
            '2026-01-01,NaN,0.1,0.3,0.12,0.001,0,0,0,0,37,O',
            '2026-01-01,61040,0.1,0.3,Infinity,0.001,0,0,0,0,37,O',
            '2026-01-01,61041,0.1,0.3,0.10,0.001,0,0,0,0,37,O',
            '2026-01-02,61042,0.1,0.3,0.30,0.001,0,0,0,0,37,O',
            '2026-01-04,61044,0.1,0.3,0.50,0.001,0,0,0,0,37,O',
        ].join('\n');

        vi.stubEnv('VITE_ENABLE_REMOTE_TIME_SYNC', 'true');
        vi.resetModules();

        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
            if (/eop|celestrak/i.test(url)) {
                const body = /\.csv(\?|$)/i.test(url) ? eopCsv : eopTxt;
                return new Response(body, { status: 200, headers: { 'content-type': 'text/plain' } });
            }
            return new Response(JSON.stringify({ unixtime: Math.floor(Date.UTC(2026, 0, 2, 0, 0, 0) / 1000) }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
            });
        });

        const { TimeService: FreshTimeService } = await import('../../src/services/TimeService');
        const ts = new FreshTimeService();
        await ts.sync();
        expect(fetchSpy).toHaveBeenCalled();

        // Exact integer-day MJD matches (and intra-day fractional timestamps resolve via Math.floor(mjd))
        const t61041 = Date.UTC(2026, 0, 1, 0, 0, 0);
        const t61041Mid = Date.UTC(2026, 0, 1, 12, 0, 0); // MJD 61041.5 -> floor 61041 -> 0.10
        const t61042 = Date.UTC(2026, 0, 2, 0, 0, 0);
        const t61044 = Date.UTC(2026, 0, 4, 0, 0, 0);
        const ctx1 = ts.getContext(t61041);
        const ctx1Mid = ts.getContext(t61041Mid);
        const ctx2 = ts.getContext(t61042);
        const ctx4 = ts.getContext(t61044);

        expect(ctx1.eop.mjd).toBeCloseTo(61041.0, 10);
        expect(ctx1.eop.dut1).toBeCloseTo(0.10, 6);
        expect(ctx1.eop.x).toBeCloseTo(0.10, 6);
        expect(ctx1.eop.y).toBeCloseTo(0.30, 6);
        expect(ctx1.ut1).toBeCloseTo(t61041 + 100, 3);

        expect(ctx1Mid.eop.mjd).toBe(61041);
        expect(ctx1Mid.eop.dut1).toBeCloseTo(0.10, 6);
        expect(ctx1Mid.ut1).toBeCloseTo(t61041Mid + 100, 3);

        expect(ctx2.eop.mjd).toBeCloseTo(61042.0, 10);
        expect(ctx2.eop.dut1).toBeCloseTo(0.30, 6);
        expect(ctx2.ut1).toBeCloseTo(t61042 + 300, 3);

        expect(ctx4.eop.mjd).toBeCloseTo(61044.0, 10);
        expect(ctx4.eop.dut1).toBeCloseTo(0.50, 6);

        // 1-day prior fallback: MJD 61043 (absent) falls back to 61042 -> 0.30; MJD 61045 falls back to 61044 -> 0.50
        const t61043 = Date.UTC(2026, 0, 3, 0, 0, 0);
        const t61045 = Date.UTC(2026, 0, 5, 0, 0, 0);
        expect(ts.getContext(t61043).eop.dut1).toBeCloseTo(0.30, 6);
        expect(ts.getContext(t61045).eop.dut1).toBeCloseTo(0.50, 6);

        // Corrupt MJD 61040 rows were rejected -> querying 61040 falls back cleanly to 0
        expect(ts.getContext(Date.UTC(2025, 11, 31, 0, 0, 0)).eop.dut1).toBe(0);

        // Out-of-range MJDs where neither floor(mjd) nor floor(mjd)-1 exist default cleanly to dut1 = 0
        const beforeCtx = ts.getContext(Date.UTC(2020, 0, 1, 0, 0, 0));
        const afterCtx = ts.getContext(Date.UTC(2035, 0, 1, 0, 0, 0));
        expect(beforeCtx.eop.dut1).toBe(0);
        expect(afterCtx.eop.dut1).toBe(0);
        expect(Number.isFinite(beforeCtx.ut1)).toBe(true);
        expect(Number.isFinite(afterCtx.ut1)).toBe(true);
    });

    it('falls back safely to finite dut1 = 0 when EOP payload contains only malformed or non-finite rows', async () => {
        const malformedEop = [
            '# only comments and corrupt lines',
            '',
            'BEGIN OBSERVED',
            'bad line',
            '2026 01 01 NaN      0.1 0.2  0.5   0 0 0 0 0 37',
            '2026 01 01 61041    0.1 0.2  NaN   0 0 0 0 0 37',
            '2026 01 02 61042    0.1 0.2  Infinity 0 0 0 0 0 37',
            'END OBSERVED',
        ].join('\n');

        vi.stubEnv('VITE_ENABLE_REMOTE_TIME_SYNC', 'true');
        vi.resetModules();

        vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
            return new Response(malformedEop, { status: 200, headers: { 'content-type': 'text/plain' } });
        });

        const { TimeService: FreshTimeService } = await import('../../src/services/TimeService');
        const ts = new FreshTimeService();
        await expect(ts.sync()).resolves.toBeUndefined();

        const ctx = ts.getContext(Date.UTC(2026, 0, 1, 0, 0, 0));
        expect(ctx.eop.dut1).toBe(0);
        expect(Number.isFinite(ctx.ut1)).toBe(true);
    });

    it('maintains MJD and GMST invariants across zero, negative (pre-1970), J2000, leap-day, and far-future timestamps', () => {
        const ts = new TimeService();
        const epochs = [
            0,
            Date.UTC(1965, 0, 1, 0, 0, 0),
            Date.UTC(2000, 0, 1, 12, 0, 0),
            Date.UTC(2024, 1, 29, 0, 0, 0),
            Date.UTC(2099, 11, 31, 23, 59, 59),
        ];

        const twoPi = 2 * Math.PI;
        for (const ms of epochs) {
            const ctx = ts.getContext(ms);
            expect(ctx.eop.mjd).toBeCloseTo(ms / 86400000 + 40587.0, 10);
            expect(ctx.eop.dut1).toBe(0);
            expect(ctx.ut1).toBe(ms);

            const gmst = calculateGMST(new Date(ms));
            expect(Number.isFinite(gmst)).toBe(true);
        }

        // J2000.0 GMST is ~280.46061837 deg (~4.8949612 rad mod 2pi)
        const gmstJ2000 = ((calculateGMST(new Date(Date.UTC(2000, 0, 1, 12, 0, 0))) % twoPi) + twoPi) % twoPi;
        expect(gmstJ2000).toBeCloseTo((280.46061837 * Math.PI) / 180, 3);

        // Full sidereal day (~86164.0905 s) wraps GMST back to original angle
        const tBase = Date.UTC(2026, 6, 1, 0, 0, 0);
        const gmstStart = calculateGMST(new Date(tBase));
        const gmstSiderealDay = calculateGMST(new Date(tBase + 86164.0905 * 1000));
        let wrappedDiff = Math.abs((gmstSiderealDay - gmstStart) % twoPi);
        if (wrappedDiff > Math.PI) wrappedDiff = twoPi - wrappedDiff;
        expect(wrappedDiff).toBeLessThan(1e-3);

        // Half sidereal day advances GMST by ~pi radians
        const gmstHalfDay = calculateGMST(new Date(tBase + (86164.0905 * 1000) / 2));
        let halfDiff = ((gmstHalfDay - gmstStart) % twoPi + twoPi) % twoPi;
        expect(halfDiff).toBeCloseTo(Math.PI, 3);
    });

    it('uses fixed epoch for default getContext() arg and survives HTTP/network errors during opt-in sync()', async () => {
        const ts = new TimeService();
        const fixedMs = Date.UTC(2026, 3, 15, 6, 0, 0);
        ts.setFixedEpoch(fixedMs);
        const defaultCtx = ts.getContext();
        expect(defaultCtx.eop.mjd).toBeCloseTo(fixedMs / 86400000 + 40587.0, 10);
        expect(defaultCtx.ut1).toBe(fixedMs);

        vi.stubEnv('VITE_ENABLE_REMOTE_TIME_SYNC', 'true');
        vi.resetModules();
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('error', { status: 500 }));
        const { TimeService: FreshTs1 } = await import('../../src/services/TimeService');
        const ts500 = new FreshTs1();
        await expect(ts500.sync()).resolves.toBeUndefined();
        expect(ts500.getContext(fixedMs).eop.dut1).toBe(0);

        vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network down'));
        const { TimeService: FreshTs2 } = await import('../../src/services/TimeService');
        const tsReject = new FreshTs2();
        await expect(tsReject.sync()).resolves.toBeUndefined();
        expect(tsReject.getContext(fixedMs).eop.dut1).toBe(0);
    });

    it('latLonToVector3 preserves spherical radius and exact Cartesian components for non-zero angles (kills #3)', () => {
        const degToRad = Math.PI / 180;
        const radius = 6378.135;
        const cases: Array<[number, number, number]> = [
            [0, 0, radius],
            [90, 0, radius],
            [30, 60, radius],
            [-45, 135, 7000],
            [37.7749, -122.4194, 6500],
        ];
        for (const [latDeg, lonDeg, r] of cases) {
            const v = latLonToVector3(latDeg * degToRad, lonDeg * degToRad, r);
            expect(Number.isFinite(v.x)).toBe(true);
            expect(Number.isFinite(v.y)).toBe(true);
            expect(Number.isFinite(v.z)).toBe(true);
            expect(Math.hypot(v.x, v.y, v.z)).toBeCloseTo(r, 6);
        }
        // Check exact equator/prime-meridian & north pole coordinates (radians)
        const eq = latLonToVector3(0, 0, 10);
        expect(Math.abs(eq.y)).toBeCloseTo(0, 9);
        const pole = latLonToVector3(90 * degToRad, 0, 10);
        expect(Math.abs(pole.y)).toBeCloseTo(10, 9);
        expect(Math.hypot(pole.x, pole.z)).toBeCloseTo(0, 9);
        // At lat=30 deg, y = r * sin(30 deg) = 0.5 * r and horizontal norm = r * cos(30 deg)
        const v30 = latLonToVector3(30 * degToRad, 60 * degToRad, 100);
        expect(Math.abs(v30.y)).toBeCloseTo(50, 6);
        expect(Math.hypot(v30.x, v30.z)).toBeCloseTo(100 * Math.cos(Math.PI / 6), 6);
        // Exact longitude ratio |tan(lon)| between x and z components
        const ratio = Math.min(Math.abs(v30.x), Math.abs(v30.z)) / Math.max(Math.abs(v30.x), Math.abs(v30.z));
        expect(ratio).toBeCloseTo(Math.tan(Math.PI / 6), 6);
        // At lat=30, lon=0 vs lon=90: horizontal axes swap sign/role while |y| stays invariant
        const vLon0 = latLonToVector3(30 * degToRad, 0, 100);
        const vLon90 = latLonToVector3(30 * degToRad, 90 * degToRad, 100);
        expect(vLon0.y).toBeCloseTo(vLon90.y, 6);
        expect(Math.hypot(vLon0.x - vLon90.x, vLon0.z - vLon90.z)).toBeCloseTo(
            Math.SQRT2 * 100 * Math.cos(Math.PI / 6),
            6,
        );
    });

    it('defaults non-finite EOP polar motion x/y to 0 while keeping finite non-zero x/y (kills #107)', async () => {
        const eopTxt = [
            'BEGIN OBSERVED',
            '2026 01 01 61041    NaN       0.250000  0.1000000  0.0010000  0 0 0 0 0 37',
            '2026 01 02 61042    0.123456 -0.234567  0.2000000  0.0010000  0 0 0 0 0 37',
            'END OBSERVED',
        ].join('\n');

        vi.stubEnv('VITE_ENABLE_REMOTE_TIME_SYNC', 'true');
        vi.resetModules();
        vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
            if (/eop|celestrak/i.test(url)) {
                return new Response(eopTxt, { status: 200, headers: { 'content-type': 'text/plain' } });
            }
            return new Response(JSON.stringify({ unixtime: Math.floor(Date.UTC(2026, 0, 2, 0, 0, 0) / 1000) }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
            });
        });

        const { TimeService: FreshTs } = await import('../../src/services/TimeService');
        const ts = new FreshTs();
        await ts.sync();

        const ctxNan = ts.getContext(Date.UTC(2026, 0, 1, 0, 0, 0));
        expect(ctxNan.eop.x).toBe(0);
        expect(Number.isFinite(ctxNan.eop.x)).toBe(true);

        const ctxValid = ts.getContext(Date.UTC(2026, 0, 2, 0, 0, 0));
        expect(ctxValid.eop.x).toBeCloseTo(0.123456, 6);
        expect(ctxValid.eop.y).toBeCloseTo(-0.234567, 6);
        expect(ctxValid.eop.dut1).toBeCloseTo(0.2, 6);
    });
});
