import { calculateGMST } from '../math/coordinate-transforms';

const CELESTRAK_EOP_LAST_5_YEARS = 'https://celestrak.org/SpaceData/EOP-Last5Years.txt';

// Current Leap Seconds (TAI - UTC): total TAI - UTC = 37s
const CURRENT_LEAP_SECONDS = 37;
const TT_OFFSET_SECONDS = 32.184;

export interface TimeContext {
    utc: number; // Unix Millis
    tt: number;  // Terrestrial Time (Unix Millis equivalent for continuity)
    ut1: number; // Universal Time 1 (Unix Millis equivalent)
    eop: EOPData;
}

export interface EOPData {
    mjd: number;
    x: number;      // Polar Motion X (arcsec)
    y: number;      // Polar Motion Y (arcsec)
    dut1: number;   // UT1 - UTC (seconds)
    lod: number;    // Length of Day excess (seconds)
    dX: number;     // Correction to X (arcsec)
    dY: number;     // Correction to Y (arcsec)
}

export class TimeService {
    private eopData: Map<number, EOPData> = new Map();
    private serverOffset: number = 0; // ms (Server - Local)
    private fixedEpochMs: number | null = null;
    private readyPromise: Promise<void>;

    constructor() {
        this.readyPromise = this.isRemoteSyncEnabled() ? this.init() : Promise.resolve();
    }

    private isRemoteSyncEnabled(): boolean {
        return (
            typeof import.meta !== 'undefined' &&
            import.meta.env?.VITE_ENABLE_REMOTE_TIME_SYNC === 'true'
        );
    }

    public async sync(): Promise<void> {
        if (!this.isRemoteSyncEnabled()) {
            this.readyPromise = Promise.resolve();
            return this.readyPromise;
        }
        this.readyPromise = this.init();
        return this.readyPromise;
    }

    public setFixedEpoch(epochMs: number | null): void {
        if (epochMs !== null && !Number.isFinite(epochMs)) {
            throw new RangeError('setFixedEpoch requires a finite epoch timestamp or null');
        }
        this.fixedEpochMs = epochMs;
    }

    private async init() {
        console.log('[TimeService] Initializing...');

        try {
            await Promise.all([
                this.syncClock(),
                this.fetchEOP()
            ]);
            console.log('[TimeService] Ready. Offset:', this.serverOffset, 'ms. EOP Records:', this.eopData.size);
        } catch (e) {
            console.warn('[TimeService] Initialization failed, using fallbacks:', e);
        }
    }

    private async syncClock() {
        try {
            const start = performance.now();
            const res = await fetch('https://worldtimeapi.org/api/ip');
            const data = await res.json();
            const end = performance.now();

            const latency = (end - start) / 2;
            const serverTime = new Date(data.utc_datetime).getTime();
            const localTime = Date.now();
            this.serverOffset = (serverTime + latency) - localTime;

            console.log('[TimeService] Synced. Offset:', this.serverOffset.toFixed(2), 'ms', 'Latency:', latency.toFixed(2), 'ms');
        } catch (e) {
            console.warn('[TimeService] Sync failed, assuming 0 offset:', e);
            this.serverOffset = 0;
        }
    }

    private async fetchEOP() {
        try {
            const res = await fetch(CELESTRAK_EOP_LAST_5_YEARS);
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const text = await res.text();
            this.parseEOP(text);
        } catch (e) {
            console.warn('[TimeService] EOP fetch failed:', e);
        }
    }

    private parseEOP(text: string) {
        const lines = text.split('\n');
        for (const line of lines) {
            const parts = line.trim().split(/\s+/);
            if (parts.length < 8) continue;
            if (
                !/^\d{4}$/.test(parts[0]) ||
                !/^\d{1,2}$/.test(parts[1]) ||
                !/^\d{1,2}$/.test(parts[2])
            ) {
                continue;
            }

            const mjd = parseFloat(parts[3]);
            const xRaw = parseFloat(parts[4]);
            const yRaw = parseFloat(parts[5]);
            const dut1 = parseFloat(parts[6]);
            const lodRaw = parseFloat(parts[7]);
            const dXRaw = parts.length > 10 ? parseFloat(parts[10]) : NaN;
            const dYRaw = parts.length > 11 ? parseFloat(parts[11]) : NaN;

            if (Number.isFinite(mjd) && Number.isFinite(dut1)) {
                this.eopData.set(Math.floor(mjd), {
                    mjd,
                    x: Number.isFinite(xRaw) ? xRaw : 0,
                    y: Number.isFinite(yRaw) ? yRaw : 0,
                    dut1,
                    lod: Number.isFinite(lodRaw) ? lodRaw : 0,
                    dX: Number.isFinite(dXRaw) ? dXRaw : 0,
                    dY: Number.isFinite(dYRaw) ? dYRaw : 0
                });
            }
        }
    }

    public get ready() {
        return this.readyPromise;
    }

    /**
     * Get the TimeContext for a given UTC timestamp (defaults to this.now()).
     */
    public getContext(utcMillis: number = this.now()): TimeContext {
        // Unix Epoch (1970-01-01T00:00:00Z) is JD 2440587.5 -> MJD = JD - 2400000.5 = 40587.0
        const mjd = (utcMillis / 86400000) + 40587.0;

        const mjdInt = Math.floor(mjd);
        let eop = this.eopData.get(mjdInt);

        if (!eop) {
            eop = this.eopData.get(mjdInt - 1) || {
                mjd, x: 0, y: 0, dut1: 0, lod: 0, dX: 0, dY: 0
            };
        }

        const tt = utcMillis + ((CURRENT_LEAP_SECONDS + TT_OFFSET_SECONDS) * 1000);
        const ut1 = utcMillis + (eop.dut1 * 1000);

        return {
            utc: utcMillis,
            tt,
            ut1,
            eop
        };
    }

    /**
     * Get deterministic fixed epoch (if set) or current UTC time (System + Offset).
     */
    public now(): number {
        return this.fixedEpochMs !== null ? this.fixedEpochMs : Date.now() + this.serverOffset;
    }

    /**
     * Get GMST (Greenwich Mean Sidereal Time) in radians for the given UT1 timestamp.
     */
    public getGMST(ut1Millis: number): number {
        return calculateGMST(new Date(ut1Millis));
    }
}

/**
 * Exact 11-bit Veltkamp float32 splitter using multiplier 8193.0 (2^13 + 1).
 * hi11F32 retains at most 24 - 13 = 11 active significand bits so products
 * with 12-bit Veltkamp-split cycle frequencies (12 + 11 = 23 <= 24 bits)
 * incur zero float32 rounding error.
 */
export function veltkampSplit11F32(valF64: number): [number, number] {
    const xf = Math.fround(valF64);
    const c = Math.fround(8193.0 * xf);
    const hi = Math.fround(c - Math.fround(c - xf));
    return [hi, valF64 - hi];
}

/**
 * Split elapsed seconds into four sequential 11-bit Veltkamp float32 limbs
 * for the WebGL2 secular-J2 uniform block `uDtSplit`.
 */
export function splitElapsedSeconds4(dtSec: number): [number, number, number, number] {
    const [a, r1] = veltkampSplit11F32(dtSec);
    const [b, r2] = veltkampSplit11F32(r1);
    const [c, r3] = veltkampSplit11F32(r2);
    return [a, b, c, Math.fround(r3)];
}

export const timeService = new TimeService();
