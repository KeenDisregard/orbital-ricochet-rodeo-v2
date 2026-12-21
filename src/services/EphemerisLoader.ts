import type { Vector3D } from '../types/aerospace';
import { normalizeCatalogKey, resolveBasePrefix } from '../utils/tleCatalog';
import { memoryLedger } from './memoryLedger';

export interface EphemerisHeader {
    start_epoch?: string;
    startTime?: string;
    end_epoch?: string;
    endTime?: string;
    interval_sec?: number;
    stepSize?: number;
    duration_min?: number;
    precision?: 'float32' | 'float64';
    fields?: string[];
    stride?: number;
    satellites: Record<string, {
        offset: number;
        count: number;
    }>;
}

interface EphemerisData {
    type: 'binary';
    positions: Float32Array | Float64Array;
    startTime: number;
    endTime: number;
    interval: number;
    count: number;
    stride: number;
}

interface ValidatedSatEntry {
    key: string;
    offset: number;
    count: number;
    end: number;
}

function resolveDefaultBaseUrl(): string {
    return `${resolveBasePrefix()}data/ephemerides`;
}

export class EphemerisLoader {
    private ephemerides = new Map<string, EphemerisData>();
    private caEphemerides = new Map<string, EphemerisData>();
    private packVersions = new Map<string, number>();
    private packKeys = new Map<string, { precision: 'float32' | 'float64'; keys: string[] }>();
    private manifest: any = null;
    private baseUrl: string;

    constructor(baseUrl: string = resolveDefaultBaseUrl()) {
        this.baseUrl = baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl;
    }

    public getBaseUrl(): string {
        return this.baseUrl;
    }

    public getPackVersion(packId: string): number {
        return this.packVersions.get(packId) ?? 0;
    }

    public evictPack(packId: string): void {
        const meta = this.packKeys.get(packId);
        if (meta) {
            const targetMap = meta.precision === 'float64' ? this.caEphemerides : this.ephemerides;
            for (const key of meta.keys) {
                targetMap.delete(key);
            }
            this.packKeys.delete(packId);
        }
        memoryLedger.unregisterHostBuffer(`ephemeris:${packId}`);
    }

    public clearCaPacks(): void {
        this.caEphemerides.clear();
        for (const [packId, meta] of this.packKeys.entries()) {
            if (meta.precision === 'float64') {
                memoryLedger.unregisterHostBuffer(`ephemeris:${packId}`);
                this.packKeys.delete(packId);
            }
        }
    }

    async loadManifest(): Promise<boolean> {
        try {
            const res = await fetch(`${this.baseUrl}/manifest.json`);
            if (!res.ok) throw new Error(`Failed to load manifest: ${res.statusText}`);
            this.manifest = await res.json();

            const { useStore } = await import('../store/useStore');
            const available = (this.manifest.groups || []).map((g: any) => ({
                id: g.group,
                name: g.group.toUpperCase().replace(/_/g, ' '),
                count: g.satellites_total,
                description: `Loaded from manifest (${g.satellites_total} sats)`
            }));
            useStore.getState().setAvailableConstellations(available);

            return true;
        } catch (e) {
            console.error('[EphemerisLoader] Error loading manifest:', e);
            return false;
        }
    }

    /**
     * Strictly validate and ingest a binary ephemeris pack (.eph float32 stride=3
     * or .ca.eph float64 stride=6) from an ArrayBuffer or ArrayBufferView.
     */
    parseBinaryPack(input: ArrayBuffer | ArrayBufferView, sourceLabel: string = 'memory'): void {
        let buffer: ArrayBufferLike;
        let byteOffset: number;
        let byteLength: number;

        if (input instanceof ArrayBuffer) {
            buffer = input;
            byteOffset = 0;
            byteLength = input.byteLength;
        } else if (ArrayBuffer.isView(input)) {
            buffer = input.buffer;
            byteOffset = input.byteOffset;
            byteLength = input.byteLength;
        } else {
            throw new Error(`[EphemerisLoader] Invalid binary pack input (${sourceLabel})`);
        }

        if (byteLength < 4) {
            throw new Error(
                `[EphemerisLoader] Binary pack truncated (${byteLength} bytes < 4-byte header prefix) (${sourceLabel})`
            );
        }

        const view = new DataView(buffer, byteOffset, byteLength);
        const headerLength = view.getUint32(0, true);
        const bodyOffset = 4 + headerLength;
        if (headerLength === 0 || bodyOffset > byteLength) {
            throw new Error(
                `[EphemerisLoader] Invalid header length ${headerLength} for ${byteLength}-byte pack (${sourceLabel})`
            );
        }

        const decoder = new TextDecoder('utf-8', { fatal: true });
        const jsonBytes = new Uint8Array(buffer, byteOffset + 4, headerLength);
        const headerStr = decoder.decode(jsonBytes);
        const header = JSON.parse(headerStr) as EphemerisHeader;

        if (
            !header ||
            typeof header !== 'object' ||
            !header.satellites ||
            typeof header.satellites !== 'object' ||
            Array.isArray(header.satellites)
        ) {
            throw new Error(`[EphemerisLoader] Malformed header or missing satellites map (${sourceLabel})`);
        }

        // Validate timestamps (reject missing, non-finite, or conflicting dual keys)
        const hasStartEpoch = header.start_epoch !== undefined;
        const hasStartTime = header.startTime !== undefined;
        if (!hasStartEpoch && !hasStartTime) {
            throw new Error(`[EphemerisLoader] Missing start_epoch/startTime in header (${sourceLabel})`);
        }
        const startEpochA = hasStartEpoch ? new Date(header.start_epoch!).getTime() : NaN;
        const startEpochB = hasStartTime ? new Date(header.startTime!).getTime() : NaN;
        if (hasStartEpoch && !Number.isFinite(startEpochA)) {
            throw new Error(`[EphemerisLoader] Invalid start_epoch "${header.start_epoch}" (${sourceLabel})`);
        }
        if (hasStartTime && !Number.isFinite(startEpochB)) {
            throw new Error(`[EphemerisLoader] Invalid startTime "${header.startTime}" (${sourceLabel})`);
        }
        if (hasStartEpoch && hasStartTime && startEpochA !== startEpochB) {
            throw new Error(
                `[EphemerisLoader] Conflicting start_epoch (${header.start_epoch}) and startTime (${header.startTime}) (${sourceLabel})`
            );
        }
        const startEpoch = hasStartEpoch ? startEpochA : startEpochB;

        // Validate intervals (reject missing, <= 0, non-finite, or conflicting dual keys)
        const hasIntervalSec = header.interval_sec !== undefined;
        const hasStepSize = header.stepSize !== undefined;
        if (!hasIntervalSec && !hasStepSize) {
            throw new Error(`[EphemerisLoader] Missing interval_sec/stepSize in header (${sourceLabel})`);
        }
        if (
            hasIntervalSec &&
            (typeof header.interval_sec !== 'number' || !Number.isFinite(header.interval_sec) || header.interval_sec <= 0)
        ) {
            throw new Error(`[EphemerisLoader] Invalid interval_sec (${header.interval_sec}) (${sourceLabel})`);
        }
        if (
            hasStepSize &&
            (typeof header.stepSize !== 'number' || !Number.isFinite(header.stepSize) || header.stepSize <= 0)
        ) {
            throw new Error(`[EphemerisLoader] Invalid stepSize (${header.stepSize}) (${sourceLabel})`);
        }
        if (hasIntervalSec && hasStepSize && header.interval_sec !== header.stepSize) {
            throw new Error(
                `[EphemerisLoader] Conflicting interval_sec (${header.interval_sec}) and stepSize (${header.stepSize}) (${sourceLabel})`
            );
        }
        const intervalSec = hasIntervalSec ? header.interval_sec! : header.stepSize!;
        const intervalMs = intervalSec * 1000;

        // Validate precision / fields / stride tuple
        const precision = header.precision ?? 'float32';
        if (precision !== 'float32' && precision !== 'float64') {
            throw new Error(`[EphemerisLoader] Unsupported precision "${String(precision)}" (${sourceLabel})`);
        }
        const expectedFields = precision === 'float64'
            ? ['x', 'y', 'z', 'vx', 'vy', 'vz']
            : ['x', 'y', 'z'];
        const fields = header.fields ?? expectedFields;
        if (
            !Array.isArray(fields) ||
            fields.length !== expectedFields.length ||
            fields.some((f, idx) => f !== expectedFields[idx])
        ) {
            throw new Error(
                `[EphemerisLoader] Invalid fields for precision "${precision}": [${Array.isArray(fields) ? fields.join(',') : String(fields)}] (${sourceLabel})`
            );
        }
        if (header.stride !== undefined && (!Number.isInteger(header.stride) || header.stride !== fields.length)) {
            throw new Error(
                `[EphemerisLoader] Header stride ${String(header.stride)} disagrees with fields.length ${fields.length} (${sourceLabel})`
            );
        }
        const effectiveStride = header.stride ?? fields.length;

        // Validate all satellite entries BEFORE mutating internal maps
        const seenKeys = new Set<string>();
        const validatedEntries: ValidatedSatEntry[] = [];
        for (const [idStr, info] of Object.entries(header.satellites)) {
            if (!info || typeof info !== 'object') {
                throw new Error(`[EphemerisLoader] Invalid metadata object for satellite "${idStr}" (${sourceLabel})`);
            }
            const canonicalKey = normalizeCatalogKey(idStr);
            if (seenKeys.has(canonicalKey)) {
                throw new Error(
                    `[EphemerisLoader] Duplicate canonical catalog key "${canonicalKey}" (from "${idStr}") (${sourceLabel})`
                );
            }
            seenKeys.add(canonicalKey);

            if (typeof info.offset !== 'number' || !Number.isInteger(info.offset) || info.offset < 0) {
                throw new Error(
                    `[EphemerisLoader] Invalid offset ${String(info.offset)} for satellite "${idStr}" (${sourceLabel})`
                );
            }
            if (typeof info.count !== 'number' || !Number.isInteger(info.count) || info.count < 1) {
                throw new Error(
                    `[EphemerisLoader] Invalid count ${String(info.count)} for satellite "${idStr}" (${sourceLabel})`
                );
            }

            validatedEntries.push({
                key: canonicalKey,
                offset: info.offset,
                count: info.count,
                end: info.offset + info.count
            });
        }

        // Check non-overlapping [offset, offset + count) intervals
        const sortedIntervals = validatedEntries.slice().sort((a, b) => a.offset - b.offset);
        let maxEndPoint = 0;
        for (let i = 0; i < sortedIntervals.length; i++) {
            const curr = sortedIntervals[i];
            if (i > 0 && sortedIntervals[i - 1].end > curr.offset) {
                throw new Error(
                    `[EphemerisLoader] Overlapping satellite slice intervals: "${sortedIntervals[i - 1].key}" [${sortedIntervals[i - 1].offset}, ${sortedIntervals[i - 1].end}) vs "${curr.key}" [${curr.offset}, ${curr.end}) (${sourceLabel})`
                );
            }
            if (curr.end > maxEndPoint) {
                maxEndPoint = curr.end;
            }
        }

        // Enforce exact body-byte parity
        const totalBodyScalars = maxEndPoint * effectiveStride;
        const bytesPerScalar = precision === 'float64' ? 8 : 4;
        const actualBodyBytes = byteLength - bodyOffset;
        const expectedBodyBytes = totalBodyScalars * bytesPerScalar;
        if (actualBodyBytes !== expectedBodyBytes) {
            throw new Error(
                `[EphemerisLoader] Body byte mismatch (${sourceLabel}): got ${actualBodyBytes}, expected ${expectedBodyBytes}`
            );
        }

        // Alignment-safe typed array view creation
        const absoluteBodyOffset = byteOffset + bodyOffset;
        let floatView: Float32Array | Float64Array;
        if (precision === 'float64') {
            if (absoluteBodyOffset % 8 !== 0) {
                const copied = buffer.slice(absoluteBodyOffset, byteOffset + byteLength);
                floatView = new Float64Array(copied);
            } else {
                floatView = new Float64Array(buffer, absoluteBodyOffset, totalBodyScalars);
            }
        } else {
            if (absoluteBodyOffset % 4 !== 0) {
                const copied = buffer.slice(absoluteBodyOffset, byteOffset + byteLength);
                floatView = new Float32Array(copied);
            } else {
                floatView = new Float32Array(buffer, absoluteBodyOffset, totalBodyScalars);
            }
        }

        // Commit validated entries into segregated precision store
        const targetMap = precision === 'float64' ? this.caEphemerides : this.ephemerides;
        const committedKeys: string[] = [];
        for (const entry of validatedEntries) {
            const scalarStart = entry.offset * effectiveStride;
            const scalarEnd = scalarStart + entry.count * effectiveStride;
            const positions = floatView.subarray(scalarStart, scalarEnd);
            const endTime = startEpoch + (entry.count - 1) * intervalMs;

            targetMap.set(entry.key, {
                type: 'binary',
                positions,
                startTime: startEpoch,
                endTime,
                interval: intervalMs,
                count: entry.count,
                stride: effectiveStride
            });
            committedKeys.push(entry.key);
        }

        const nextVersion = (this.packVersions.get(sourceLabel) ?? 0) + 1;
        this.packVersions.set(sourceLabel, nextVersion);
        this.packKeys.set(sourceLabel, { precision, keys: committedKeys });
        memoryLedger.registerHostBuffer(`ephemeris:${sourceLabel}`, byteLength);
    }

    async loadBinaryPack(url: string): Promise<boolean> {
        try {
            const res = await fetch(url);
            if (!res.ok) throw new Error(`Failed to fetch pack ${url} (HTTP ${res.status})`);
            const buffer = await res.arrayBuffer();
            this.parseBinaryPack(buffer, url);
            return true;
        } catch (e) {
            console.error(`[EphemerisLoader] Failed to load binary pack ${url}`, e);
            return false;
        }
    }

    /**
     * Load a binary precision ephemeris pack (.ca.eph), register its byte footprint
     * with `memoryLedger`, bump its monotonic pack version, and invoke `onPackLoaded`
     * with an isolated cloned ArrayBuffer suitable for Transferable postMessage.
     */
    async loadPrecisionPackWithTransferHook(
        packId: string,
        url: string,
        onPackLoaded?: (packId: string, packVersion: number, cloneBuffer: ArrayBuffer) => void
    ): Promise<boolean> {
        try {
            const res = await fetch(url);
            if (!res.ok) throw new Error(`Failed to fetch pack ${url} (HTTP ${res.status})`);
            const buffer = await res.arrayBuffer();
            this.parseBinaryPack(buffer, packId);
            const version = this.getPackVersion(packId);
            if (onPackLoaded) {
                onPackLoaded(packId, version, buffer.slice(0));
            }
            return true;
        } catch (e) {
            console.error(`[EphemerisLoader] Failed to load precision pack ${packId} from ${url}`, e);
            return false;
        }
    }

    /**
     * Retrieve precision 6-DOF state (position + velocity) strictly from .ca.eph (float64)
     * using C^1 cubic Hermite interpolation over inclusive [startTime, endTime].
     */
    getState(
        satId: string | number,
        time: number
    ): { position: Vector3D; velocity: Vector3D | null } | null {
        if (this.caEphemerides.size === 0 || !Number.isFinite(time)) return null;
        let key: string;
        try {
            key = normalizeCatalogKey(satId);
        } catch {
            return null;
        }

        const data = this.caEphemerides.get(key);
        if (!data || data.count < 1 || time < data.startTime || time > data.endTime) {
            return null;
        }

        const p = data.positions;
        if (data.count === 1) {
            return {
                position: { x: p[0], y: p[1], z: p[2] },
                velocity: { x: p[3], y: p[4], z: p[5] }
            };
        }

        if (time === data.endTime) {
            const last = (data.count - 1) * 6;
            return {
                position: { x: p[last], y: p[last + 1], z: p[last + 2] },
                velocity: { x: p[last + 3], y: p[last + 4], z: p[last + 5] }
            };
        }

        const idx = Math.min(data.count - 2, Math.max(0, Math.floor((time - data.startTime) / data.interval)));
        const u = (time - (data.startTime + idx * data.interval)) / data.interval;
        const h = data.interval / 1000;
        const u2 = u * u;
        const u3 = u2 * u;

        const h00 = 2 * u3 - 3 * u2 + 1;
        const h10 = u3 - 2 * u2 + u;
        const h01 = -2 * u3 + 3 * u2;
        const h11 = u3 - u2;

        const dh00 = (6 * u2 - 6 * u) / h;
        const dh10 = 3 * u2 - 4 * u + 1;
        const dh01 = (-6 * u2 + 6 * u) / h;
        const dh11 = 3 * u2 - 2 * u;

        const i0 = idx * 6;
        const i1 = i0 + 6;

        const x0 = p[i0], y0 = p[i0 + 1], z0 = p[i0 + 2];
        const vx0 = p[i0 + 3], vy0 = p[i0 + 4], vz0 = p[i0 + 5];
        const x1 = p[i1], y1 = p[i1 + 1], z1 = p[i1 + 2];
        const vx1 = p[i1 + 3], vy1 = p[i1 + 4], vz1 = p[i1 + 5];

        return {
            position: {
                x: h00 * x0 + h10 * h * vx0 + h01 * x1 + h11 * h * vx1,
                y: h00 * y0 + h10 * h * vy0 + h01 * y1 + h11 * h * vy1,
                z: h00 * z0 + h10 * h * vz0 + h01 * z1 + h11 * h * vz1
            },
            velocity: {
                x: dh00 * x0 + dh10 * vx0 + dh01 * x1 + dh11 * vx1,
                y: dh00 * y0 + dh10 * vy0 + dh01 * y1 + dh11 * vy1,
                z: dh00 * z0 + dh10 * vz0 + dh01 * z1 + dh11 * vz1
            }
        };
    }

    /**
     * Retrieve position for visualization: checks precision .ca.eph first, then visual .eph.
     */
    getPosition(satId: string | number, time: number): Vector3D | null {
        if ((this.caEphemerides.size === 0 && this.ephemerides.size === 0) || !Number.isFinite(time)) {
            return null;
        }
        if (this.caEphemerides.size > 0) {
            const precisionState = this.getState(satId, time);
            if (precisionState) {
                return precisionState.position;
            }
        }
        if (this.ephemerides.size === 0) {
            return null;
        }

        let key: string;
        try {
            key = normalizeCatalogKey(satId);
        } catch {
            return null;
        }

        const data = this.ephemerides.get(key);
        if (!data || data.count < 1 || time < data.startTime || time > data.endTime) {
            return null;
        }

        const p = data.positions;
        if (data.count === 1) {
            return { x: p[0], y: p[1], z: p[2] };
        }

        if (time === data.endTime) {
            const last = (data.count - 1) * data.stride;
            return { x: p[last], y: p[last + 1], z: p[last + 2] };
        }

        const idx = Math.min(data.count - 2, Math.max(0, Math.floor((time - data.startTime) / data.interval)));
        const alpha = (time - (data.startTime + idx * data.interval)) / data.interval;
        const p0Idx = idx * data.stride;
        const p1Idx = p0Idx + data.stride;

        return {
            x: p[p0Idx] + alpha * (p[p1Idx] - p[p0Idx]),
            y: p[p0Idx + 1] + alpha * (p[p1Idx + 1] - p[p0Idx + 1]),
            z: p[p0Idx + 2] + alpha * (p[p1Idx + 2] - p[p0Idx + 2])
        };
    }

    hasData(satId: string | number): boolean {
        if (this.caEphemerides.size === 0 && this.ephemerides.size === 0) {
            return false;
        }
        try {
            const key = normalizeCatalogKey(satId);
            return this.caEphemerides.has(key) || this.ephemerides.has(key);
        } catch {
            return false;
        }
    }

    hasPrecisionData(satId: string | number): boolean {
        if (this.caEphemerides.size === 0) {
            return false;
        }
        try {
            const key = normalizeCatalogKey(satId);
            return this.caEphemerides.has(key);
        } catch {
            return false;
        }
    }
}
