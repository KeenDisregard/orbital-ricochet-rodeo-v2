import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { EphemerisLoader } from '../../src/services/EphemerisLoader';
import { useStore } from '../../src/store/useStore';

function buildBinaryPack(
    headerObj: Record<string, unknown>,
    body: Float32Array | Float64Array,
    alignment: 4 | 8,
    extraTrailingBytes = 0,
): ArrayBuffer {
    const encoder = new TextEncoder();
    let jsonBytes = encoder.encode(JSON.stringify(headerObj));
    const rem = (4 + jsonBytes.byteLength) % alignment;
    if (rem !== 0) {
        const pad = alignment - rem;
        const padded = new Uint8Array(jsonBytes.byteLength + pad);
        padded.set(jsonBytes, 0);
        padded.fill(0x20, jsonBytes.byteLength);
        jsonBytes = padded;
    }

    const totalBytes = 4 + jsonBytes.byteLength + body.byteLength + extraTrailingBytes;
    const out = new ArrayBuffer(totalBytes);
    const dv = new DataView(out);
    dv.setUint32(0, jsonBytes.byteLength, true);
    new Uint8Array(out, 4, jsonBytes.byteLength).set(jsonBytes);
    new Uint8Array(out, 4 + jsonBytes.byteLength, body.byteLength).set(
        new Uint8Array(body.buffer, body.byteOffset, body.byteLength),
    );
    return out;
}

describe('EphemerisLoader (REQ-3-01, ICD-3-01, DEF-001, DEF-003, DEF-007)', () => {
    const START_ISO = '2026-01-01T00:00:00Z';
    const START_MS = Date.parse(START_ISO);

    afterEach(() => {
        vi.restoreAllMocks();
        useStore.setState({ availableConstellations: [] });
    });

    it('segregates .eph (float32) and .ca.eph (float64) stores so .eph never overwrites .ca.eph', () => {
        const loader = new EphemerisLoader();

        const caHeader = {
            version: 1,
            startTime: START_ISO,
            endTime: '2026-01-01T00:01:00Z',
            stepSize: 60,
            precision: 'float64',
            stride: 6,
            fields: ['x', 'y', 'z', 'vx', 'vy', 'vz'],
            satellites: { '25544': { offset: 0, count: 2 } },
        };
        const caBody = new Float64Array([
            6800.123456789, 10.5, -20.25, 0.1, 7.65, 0.05,
            6806.123456789, 469.5, -17.25, 0.09, 7.64, 0.05,
        ]);
        loader.parseBinaryPack(buildBinaryPack(caHeader, caBody, 8), 'test.ca.eph');

        const visHeader = {
            version: 1,
            startTime: START_ISO,
            endTime: '2026-01-01T00:01:00Z',
            stepSize: 60,
            precision: 'float32',
            stride: 3,
            fields: ['x', 'y', 'z'],
            satellites: {
                '25544': { offset: 0, count: 2 },
                '5': { offset: 2, count: 2 },
            },
        };
        const visBody = new Float32Array([
            9999.0, 9999.0, 9999.0,
            9999.0, 9999.0, 9999.0,
            7000.0, 0.0, 0.0,
            7000.0, 450.0, 0.0,
        ]);
        loader.parseBinaryPack(buildBinaryPack(visHeader, visBody, 4), 'test.eph');

        // 25544 remains precision float64 and was NOT overwritten by visual pack
        expect(loader.hasPrecisionData('25544')).toBe(true);
        expect(loader.hasData('25544')).toBe(true);
        const state25544 = loader.getState('25544', START_MS);
        expect(state25544).not.toBeNull();
        expect(state25544!.position.x).toBeCloseTo(6800.123456789, 8);
        expect(state25544!.velocity).not.toBeNull();
        expect(state25544!.velocity!.y).toBeCloseTo(7.65, 8);

        // getPosition prefers caEphemerides over ephemerides
        const pos25544 = loader.getPosition('25544', START_MS);
        expect(pos25544!.x).toBeCloseTo(6800.123456789, 8);

        // Sat 5 is visual-only: hasData=true, hasPrecisionData=false, getState=null
        expect(loader.hasData('00005')).toBe(true);
        expect(loader.hasPrecisionData('00005')).toBe(false);
        expect(loader.getState('00005', START_MS)).toBeNull();
        const pos5 = loader.getPosition('00005', START_MS);
        expect(pos5).toEqual({ x: 7000, y: 0, z: 0 });
    });

    it('achieves < 1e-3 km cubic Hermite 6-DOF midpoint accuracy on 60s circular 400 km LEO orbit', () => {
        const loader = new EphemerisLoader();
        const mu = 398600.8;
        const r = 6378.135 + 400.0; // 6778.135 km
        const omega = Math.sqrt(mu / (r * r * r));
        const vMag = omega * r;

        const samples = [0, 60, 120];
        const body = new Float64Array(samples.length * 6);
        for (let i = 0; i < samples.length; i++) {
            const theta = omega * samples[i];
            body[i * 6 + 0] = r * Math.cos(theta);
            body[i * 6 + 1] = r * Math.sin(theta);
            body[i * 6 + 2] = 0;
            body[i * 6 + 3] = -vMag * Math.sin(theta);
            body[i * 6 + 4] = vMag * Math.cos(theta);
            body[i * 6 + 5] = 0;
        }

        const header = {
            version: 1,
            startTime: START_ISO,
            endTime: '2026-01-01T00:02:00Z',
            stepSize: 60,
            precision: 'float64',
            stride: 6,
            fields: ['x', 'y', 'z', 'vx', 'vy', 'vz'],
            satellites: { '100000': { offset: 0, count: 3 } },
        };
        loader.parseBinaryPack(buildBinaryPack(header, body, 8), 'leo_hermite.ca.eph');

        // Query midpoint t = 30 s via Alpha-5 alias "A0000"
        const tMidSec = 30;
        const state = loader.getState('A0000', START_MS + tMidSec * 1000);
        expect(state).not.toBeNull();

        const trueTheta = omega * tMidSec;
        const trueX = r * Math.cos(trueTheta);
        const trueY = r * Math.sin(trueTheta);
        const trueVx = -vMag * Math.sin(trueTheta);
        const trueVy = vMag * Math.cos(trueTheta);

        const posErrKm = Math.hypot(
            state!.position.x - trueX,
            state!.position.y - trueY,
            state!.position.z,
        );
        const velErrKmS = Math.hypot(
            state!.velocity!.x - trueVx,
            state!.velocity!.y - trueVy,
            state!.velocity!.z,
        );

        // Cubic Hermite 60s circular LEO sagitta is ~0.000375 km (linear chord would be ~3.8 km)
        expect(posErrKm).toBeLessThan(1e-3);
        expect(velErrKmS).toBeLessThan(1e-4);

        // Inclusive boundary at time === endTime (t = 120 s) must NOT return null
        const endState = loader.getState(100000, START_MS + 120_000);
        expect(endState).not.toBeNull();
        expect(endState!.position.x).toBeCloseTo(body[12], 9);

        // Out-of-bounds and NaN times return null
        expect(loader.getState('A0000', START_MS - 1)).toBeNull();
        expect(loader.getState('A0000', START_MS + 120_001)).toBeNull();
        expect(loader.getState('A0000', Number.NaN)).toBeNull();
    });

    it('handles count === 1 inclusive boundary and misaligned Uint8Array slices without RangeError', () => {
        const loader = new EphemerisLoader();
        const header = {
            version: 1,
            startTime: START_ISO,
            endTime: START_ISO,
            stepSize: 60,
            precision: 'float64',
            stride: 6,
            fields: ['x', 'y', 'z', 'vx', 'vy', 'vz'],
            satellites: { '5': { offset: 0, count: 1 } },
        };
        const body = new Float64Array([7000.0, 100.0, -50.0, 0.1, 7.5, -0.2]);
        const packed = new Uint8Array(buildBinaryPack(header, body, 8));

        // Create a deliberately misaligned slice (byteOffset = 3, not divisible by 8)
        const host = new Uint8Array(packed.byteLength + 3);
        host.set(packed, 3);
        const misalignedView = new Uint8Array(host.buffer, 3, packed.byteLength);

        expect(() => loader.parseBinaryPack(misalignedView, 'misaligned.ca.eph')).not.toThrow();
        const st = loader.getState('00005', START_MS);
        expect(st).not.toBeNull();
        expect(st!.position).toEqual({ x: 7000, y: 100, z: -50 });
        expect(st!.velocity).toEqual({ x: 0.1, y: 7.5, z: -0.2 });
        expect(loader.getState('00005', START_MS + 1)).toBeNull();
    });

    it('rejects malformed headers, stride mismatches, duplicate keys, overlaps, and trailing bytes', () => {
        const loader = new EphemerisLoader();
        const validBody32 = new Float32Array([7000, 0, 0]);
        const validBody64 = new Float64Array([7000, 0, 0, 0, 7.5, 0]);

        // 1. Header length 0
        const zeroHdr = new ArrayBuffer(8);
        expect(() => loader.parseBinaryPack(zeroHdr)).toThrow();

        // 2. Conflicting dual timestamps
        expect(() =>
            loader.parseBinaryPack(
                buildBinaryPack(
                    {
                        version: 1,
                        startTime: START_ISO,
                        start_epoch: '2026-01-02T00:00:00Z',
                        stepSize: 60,
                        precision: 'float32',
                        stride: 3,
                        fields: ['x', 'y', 'z'],
                        satellites: { '1': { offset: 0, count: 1 } },
                    },
                    validBody32,
                    4,
                ),
            ),
        ).toThrow();

        // 3. Mismatched stride vs precision/fields
        expect(() =>
            loader.parseBinaryPack(
                buildBinaryPack(
                    {
                        version: 1,
                        startTime: START_ISO,
                        stepSize: 60,
                        precision: 'float64',
                        stride: 3,
                        fields: ['x', 'y', 'z'],
                        satellites: { '1': { offset: 0, count: 1 } },
                    },
                    validBody64,
                    8,
                ),
            ),
        ).toThrow();

        // 4. Duplicate canonical keys ("00005" and "5")
        expect(() =>
            loader.parseBinaryPack(
                buildBinaryPack(
                    {
                        version: 1,
                        startTime: START_ISO,
                        stepSize: 60,
                        precision: 'float32',
                        stride: 3,
                        fields: ['x', 'y', 'z'],
                        satellites: {
                            '00005': { offset: 0, count: 1 },
                            '5': { offset: 1, count: 1 },
                        },
                    },
                    new Float32Array([7000, 0, 0, 7100, 0, 0]),
                    4,
                ),
            ),
        ).toThrow();

        // 5. Duplicate canonical keys ("A0000" and "100000")
        expect(() =>
            loader.parseBinaryPack(
                buildBinaryPack(
                    {
                        version: 1,
                        startTime: START_ISO,
                        stepSize: 60,
                        precision: 'float32',
                        stride: 3,
                        fields: ['x', 'y', 'z'],
                        satellites: {
                            A0000: { offset: 0, count: 1 },
                            '100000': { offset: 1, count: 1 },
                        },
                    },
                    new Float32Array([7000, 0, 0, 7100, 0, 0]),
                    4,
                ),
            ),
        ).toThrow();

        // 6. Overlapping satellite slices
        expect(() =>
            loader.parseBinaryPack(
                buildBinaryPack(
                    {
                        version: 1,
                        startTime: START_ISO,
                        stepSize: 60,
                        precision: 'float32',
                        stride: 3,
                        fields: ['x', 'y', 'z'],
                        satellites: {
                            '1': { offset: 0, count: 2 },
                            '2': { offset: 1, count: 2 },
                        },
                    },
                    new Float32Array(9),
                    4,
                ),
            ),
        ).toThrow();

        // 7. Extra trailing garbage bytes
        expect(() =>
            loader.parseBinaryPack(
                buildBinaryPack(
                    {
                        version: 1,
                        startTime: START_ISO,
                        stepSize: 60,
                        precision: 'float32',
                        stride: 3,
                        fields: ['x', 'y', 'z'],
                        satellites: { '1': { offset: 0, count: 1 } },
                    },
                    validBody32,
                    4,
                    4,
                ),
            ),
        ).toThrow();
    });

    it('parses real on-disk dual packs (synthetic.eph & synthetic.ca.eph) with < 1e-3 km parity', () => {
        const dualDir = path.resolve(process.cwd(), 'public/data/ephemerides_test_dual');
        const ephRaw = fs.readFileSync(path.join(dualDir, 'synthetic.eph'));
        const caRaw = fs.readFileSync(path.join(dualDir, 'synthetic.ca.eph'));

        const hdrLen = caRaw.readUInt32LE(0);
        const header = JSON.parse(caRaw.subarray(4, 4 + hdrLen).toString('utf8')) as {
            startTime: string;
            satellites: Record<string, { offset: number; count: number }>;
        };
        const satIds = Object.keys(header.satellites);
        expect(satIds.length).toBeGreaterThan(0);

        const visLoader = new EphemerisLoader();
        const caLoader = new EphemerisLoader();
        visLoader.parseBinaryPack(ephRaw, 'synthetic.eph');
        caLoader.parseBinaryPack(caRaw, 'synthetic.ca.eph');

        const sampleEpochMs = Date.parse(header.startTime);
        for (const satId of satIds.slice(0, 10)) {
            const pVis = visLoader.getPosition(satId, sampleEpochMs);
            const stCa = caLoader.getState(satId, sampleEpochMs);
            expect(pVis).not.toBeNull();
            expect(stCa).not.toBeNull();
            expect(stCa!.velocity).not.toBeNull();

            const rKm = Math.hypot(stCa!.position.x, stCa!.position.y, stCa!.position.z);
            expect(rKm).toBeGreaterThan(6378);
            expect(rKm).toBeLessThan(50000);

            const diffKm = Math.hypot(
                pVis!.x - stCa!.position.x,
                pVis!.y - stCa!.position.y,
                pVis!.z - stCa!.position.z,
            );
            expect(diffKm).toBeLessThan(1e-3);
        }
    });

    it('loadManifest() handles omitted groups gracefully and maps present groups into availableConstellations', async () => {
        // Case 1: valid manifest JSON with populated groups array
        vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
            new Response(
                JSON.stringify({
                    generated_at: '2026-01-01T00:00:00Z',
                    groups: [
                        { group: 'iss', satellites_total: 1, file: 'iss.eph' },
                        { group: 'stations', satellites_total: 5, file: 'stations.eph' },
                    ],
                }),
                {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                },
            ),
        );

        const loaderWithGroups = new EphemerisLoader();
        const okWithGroups = await loaderWithGroups.loadManifest();
        expect(okWithGroups).toBe(true);
        const constellations = useStore.getState().availableConstellations;
        expect(constellations).toHaveLength(2);
        const extractId = (entry: unknown): unknown =>
            typeof entry === 'string'
                ? entry
                : ((entry as { id?: unknown; group?: unknown }).id ??
                    (entry as { group?: unknown }).group);
        expect(constellations.map(extractId)).toEqual(['iss', 'stations']);

        // Case 2: valid manifest JSON with omitted groups field resets availableConstellations to [] without throwing
        vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
            new Response(JSON.stringify({ generated_at: '2026-01-01T00:00:00Z' }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
            }),
        );

        const loaderMissingGroups = new EphemerisLoader();
        const okMissing = await loaderMissingGroups.loadManifest();
        expect(okMissing).toBe(true);
        expect(useStore.getState().availableConstellations).toEqual([]);
    });

    it('achieves < 1e-9 km position and < 1e-9 km/s velocity cross-language Go-to-TS float64 .ca.eph decode parity (DEF-051 #5)', () => {
        const loader = new EphemerisLoader();
        // Exact IEEE-754 little-endian float64 bit-exact round-trip mimicking Go binary.LittleEndian.PutUint64(math.Float64bits(v))
        const samplePos = [6781.234567891234, -1234.567890123456, 3456.789012345678];
        const sampleVel = [1.234567890123456, 7.123456789012345, -0.987654321098765];
        const bodyBuf = new ArrayBuffer(6 * 8);
        const dv = new DataView(bodyBuf);
        const all = [...samplePos, ...sampleVel];
        all.forEach((val, idx) => dv.setFloat64(idx * 8, val, true));

        const header = {
            version: 1,
            startTime: START_ISO,
            endTime: START_ISO,
            stepSize: 60,
            precision: 'float64',
            stride: 6,
            fields: ['x', 'y', 'z', 'vx', 'vy', 'vz'],
            satellites: { '25544': { offset: 0, count: 1 } },
        };
        loader.parseBinaryPack(buildBinaryPack(header, new Float64Array(bodyBuf), 8), 'go_parity.ca.eph');
        const st = loader.getState('25544', START_MS);
        expect(st).not.toBeNull();
        expect(st!.velocity).not.toBeNull();

        const posErr = Math.hypot(
            st!.position.x - samplePos[0],
            st!.position.y - samplePos[1],
            st!.position.z - samplePos[2],
        );
        const velErr = Math.hypot(
            st!.velocity!.x - sampleVel[0],
            st!.velocity!.y - sampleVel[1],
            st!.velocity!.z - sampleVel[2],
        );
        expect(posErr).toBeLessThan(1e-9);
        expect(velErr).toBeLessThan(1e-9);

        // If on-disk go_verification.eph exists, also verify non-empty header/body load
        const caDualPath = path.resolve(process.cwd(), 'public/data/ephemerides_test_dual/synthetic.ca.eph');
        if (fs.existsSync(caDualPath)) {
            const raw = fs.readFileSync(caDualPath);
            const hdrLen = raw.readUInt32LE(0);
            const parsedHdr = JSON.parse(raw.subarray(4, 4 + hdrLen).toString('utf8')) as {
                startTime: string;
                satellites: Record<string, { offset: number; count: number }>;
            };
            const bodyStart = 4 + hdrLen;
            const diskLoader = new EphemerisLoader();
            diskLoader.parseBinaryPack(raw, 'synthetic.ca.eph');
            const firstId = Object.keys(parsedHdr.satellites)[0];
            const meta = parsedHdr.satellites[firstId];
            const diskDv = new DataView(raw.buffer, raw.byteOffset + bodyStart + meta.offset * 6 * 8, 48);
            const goPos = [diskDv.getFloat64(0, true), diskDv.getFloat64(8, true), diskDv.getFloat64(16, true)];
            const goVel = [diskDv.getFloat64(24, true), diskDv.getFloat64(32, true), diskDv.getFloat64(40, true)];
            const tsState = diskLoader.getState(firstId, Date.parse(parsedHdr.startTime));
            expect(tsState).not.toBeNull();
            expect(Math.hypot(tsState!.position.x - goPos[0], tsState!.position.y - goPos[1], tsState!.position.z - goPos[2])).toBeLessThan(1e-9);
            expect(Math.hypot(tsState!.velocity!.x - goVel[0], tsState!.velocity!.y - goVel[1], tsState!.velocity!.z - goVel[2])).toBeLessThan(1e-9);
        }
    });

    it('normalizes trailing slash in baseUrl for loadManifest()', async () => {
        const requestedUrls: string[] = [];
        vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
            requestedUrls.push(url);
            return new Response(JSON.stringify({ generated_at: '2026-01-01T00:00:00Z', groups: [] }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
            });
        });

        const withSlash = new EphemerisLoader('/custom/eph/');
        await withSlash.loadManifest();
        expect(requestedUrls[0]).toBe('/custom/eph/manifest.json');

        const withoutSlash = new EphemerisLoader('/custom/eph');
        await withoutSlash.loadManifest();
        expect(requestedUrls[1]).toBe('/custom/eph/manifest.json');
    });

    it('evictPack removes only the evicted pack entries from precision and visual stores (kills #54)', () => {
        const loader = new EphemerisLoader();
        const caHeader = {
            version: 1,
            startTime: START_ISO,
            endTime: START_ISO,
            stepSize: 60,
            precision: 'float64',
            stride: 6,
            fields: ['x', 'y', 'z', 'vx', 'vy', 'vz'],
            satellites: { '25544': { offset: 0, count: 1 } },
        };
        loader.parseBinaryPack(buildBinaryPack(caHeader, new Float64Array([6800, 0, 0, 0, 7.6, 0]), 8), 'evict_ca.ca.eph');

        const visHeader = {
            version: 1,
            startTime: START_ISO,
            endTime: START_ISO,
            stepSize: 60,
            precision: 'float32',
            stride: 3,
            fields: ['x', 'y', 'z'],
            satellites: { '5': { offset: 0, count: 1 } },
        };
        loader.parseBinaryPack(buildBinaryPack(visHeader, new Float32Array([7000, 0, 0]), 4), 'evict_vis.eph');

        expect(loader.hasPrecisionData('25544')).toBe(true);
        expect(loader.hasData('00005')).toBe(true);

        loader.evictPack('evict_ca.ca.eph');
        expect(loader.hasPrecisionData('25544')).toBe(false);
        expect(loader.hasData('00005')).toBe(true);

        loader.evictPack('evict_vis.eph');
        expect(loader.hasData('00005')).toBe(false);
    });

    it('rejects empty/truncated buffers, invalid stepSize/precision/count/offset, and invalid JSON headers', () => {
        const loader = new EphemerisLoader();

        // Empty and sub-4-byte buffers
        expect(() => loader.parseBinaryPack(new ArrayBuffer(0))).toThrow();
        expect(() => loader.parseBinaryPack(new ArrayBuffer(3))).toThrow();

        // Header length exceeds buffer length
        const overflowHdr = new ArrayBuffer(8);
        new DataView(overflowHdr).setUint32(0, 1024, true);
        expect(() => loader.parseBinaryPack(overflowHdr)).toThrow();

        // Invalid JSON payload
        const badJsonBytes = new TextEncoder().encode('{not-json');
        const badJsonBuf = new ArrayBuffer(4 + badJsonBytes.byteLength);
        new DataView(badJsonBuf).setUint32(0, badJsonBytes.byteLength, true);
        new Uint8Array(badJsonBuf, 4).set(badJsonBytes);
        expect(() => loader.parseBinaryPack(badJsonBuf)).toThrow();

        // Truncated body (header declares 2 samples, buffer only holds 1)
        expect(() =>
            loader.parseBinaryPack(
                buildBinaryPack(
                    {
                        version: 1,
                        startTime: START_ISO,
                        stepSize: 60,
                        precision: 'float32',
                        stride: 3,
                        fields: ['x', 'y', 'z'],
                        satellites: { '1': { offset: 0, count: 2 } },
                    },
                    new Float32Array([7000, 0, 0]),
                    4,
                ),
            ),
        ).toThrow();

        // Invalid stepSize (0 and negative)
        for (const badStep of [0, -60]) {
            expect(() =>
                loader.parseBinaryPack(
                    buildBinaryPack(
                        {
                            version: 1,
                            startTime: START_ISO,
                            stepSize: badStep,
                            precision: 'float32',
                            stride: 3,
                            fields: ['x', 'y', 'z'],
                            satellites: { '1': { offset: 0, count: 1 } },
                        },
                        new Float32Array([7000, 0, 0]),
                        4,
                    ),
                ),
            ).toThrow();
        }

        // Negative offset and unsupported precision
        expect(() =>
            loader.parseBinaryPack(
                buildBinaryPack(
                    {
                        version: 1,
                        startTime: START_ISO,
                        stepSize: 60,
                        precision: 'float32',
                        stride: 3,
                        fields: ['x', 'y', 'z'],
                        satellites: { '1': { offset: -1, count: 1 } },
                    },
                    new Float32Array([7000, 0, 0]),
                    4,
                ),
            ),
        ).toThrow();
        expect(() =>
            loader.parseBinaryPack(
                buildBinaryPack(
                    {
                        version: 1,
                        startTime: START_ISO,
                        stepSize: 60,
                        precision: 'float16',
                        stride: 3,
                        fields: ['x', 'y', 'z'],
                        satellites: { '1': { offset: 0, count: 1 } },
                    },
                    new Float32Array([7000, 0, 0]),
                    4,
                ),
            ),
        ).toThrow();
    });

    it('linearly interpolates float32 visual packs, handles unknown IDs, no-op evictPack, and loadManifest HTTP/network failures', async () => {
        const loader = new EphemerisLoader();
        const header = {
            version: 1,
            startTime: START_ISO,
            endTime: '2026-01-01T00:01:00Z',
            stepSize: 60,
            precision: 'float32',
            stride: 3,
            fields: ['x', 'y', 'z'],
            satellites: {
                '7': { offset: 0, count: 2 },
                '8': { offset: 2, count: 1 },
            },
        };
        const body = new Float32Array([
            7000, 0, 0,
            7000, 400, 200,
            8000, -100, 50,
        ]);
        loader.parseBinaryPack(buildBinaryPack(header, body, 4), 'interp.eph');

        const p25 = loader.getPosition('00007', START_MS + 15_000);
        expect(p25).not.toBeNull();
        expect(p25!.x).toBeCloseTo(7000, 5);
        expect(p25!.y).toBeCloseTo(100, 5);
        expect(p25!.z).toBeCloseTo(50, 5);

        const p75 = loader.getPosition(7, START_MS + 45_000);
        expect(p75).not.toBeNull();
        expect(p75!.y).toBeCloseTo(300, 5);
        expect(p75!.z).toBeCloseTo(150, 5);

        const pEnd = loader.getPosition('7', START_MS + 60_000);
        expect(pEnd).not.toBeNull();
        expect(pEnd!.y).toBeCloseTo(400, 5);

        // Single-sample float32 pack bounds
        expect(loader.getPosition('8', START_MS)).toEqual({ x: 8000, y: -100, z: 50 });
        expect(loader.getPosition('8', START_MS - 1)).toBeNull();
        expect(loader.getPosition('8', START_MS + 1)).toBeNull();

        // Unknown satId and non-existent evictPack
        expect(loader.hasData('99999')).toBe(false);
        expect(loader.hasPrecisionData('99999')).toBe(false);
        expect(loader.getPosition('99999', START_MS)).toBeNull();
        expect(loader.getState('99999', START_MS)).toBeNull();
        loader.evictPack('does_not_exist.eph');
        expect(loader.hasData('00007')).toBe(true);

        // loadManifest HTTP 500 and rejected fetch return false cleanly
        vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('Server Error', { status: 500 }));
        expect(await loader.loadManifest()).toBe(false);

        vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('offline'));
        expect(await loader.loadManifest()).toBe(false);
    });

    it('interpolates multi-satellite non-zero-offset float64 packs across asymmetric u and interval indices with transfer hook (kills #65)', async () => {
        const loader = new EphemerisLoader('/eph/');
        const mu = 398600.8;
        const r1 = 6378.135 + 450.0;
        const omega1 = Math.sqrt(mu / (r1 * r1 * r1));
        const v1 = omega1 * r1;
        const r2 = 6378.135 + 800.0;
        const omega2 = Math.sqrt(mu / (r2 * r2 * r2));
        const v2 = omega2 * r2;
        const stepSize = 40;
        const times = [0, 40, 80, 120];
        const body = new Float64Array(2 * times.length * 6);
        for (let i = 0; i < times.length; i++) {
            const th1 = omega1 * times[i];
            body[i * 6 + 0] = r1 * Math.cos(th1);
            body[i * 6 + 1] = r1 * Math.sin(th1);
            body[i * 6 + 2] = 0;
            body[i * 6 + 3] = -v1 * Math.sin(th1);
            body[i * 6 + 4] = v1 * Math.cos(th1);
            body[i * 6 + 5] = 0;

            // Inclined second satellite at non-zero offset = 4
            const j = times.length + i;
            const th2 = omega2 * times[i];
            const inc = 0.9;
            body[j * 6 + 0] = r2 * Math.cos(th2);
            body[j * 6 + 1] = r2 * Math.sin(th2) * Math.cos(inc);
            body[j * 6 + 2] = r2 * Math.sin(th2) * Math.sin(inc);
            body[j * 6 + 3] = -v2 * Math.sin(th2);
            body[j * 6 + 4] = v2 * Math.cos(th2) * Math.cos(inc);
            body[j * 6 + 5] = v2 * Math.cos(th2) * Math.sin(inc);
        }

        const header = {
            version: 1,
            start_epoch: START_ISO,
            interval_sec: stepSize,
            precision: 'float64',
            stride: 6,
            fields: ['x', 'y', 'z', 'vx', 'vy', 'vz'],
            satellites: {
                '25544': { offset: 0, count: 4 },
                '100001': { offset: 4, count: 4 },
            },
        };
        const packBuf = buildBinaryPack(header, body, 8);
        vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
            new Response(packBuf, { status: 200, headers: { 'content-type': 'application/octet-stream' } }),
        );

        let hookCalls = 0;
        let hookPackId = '';
        let hookVersion = -1;
        let hookByteLen = 0;
        const ok = await loader.loadPrecisionPackWithTransferHook(
            'multi.ca.eph',
            '/eph/multi.ca.eph',
            (packId, packVersion, cloneBuf) => {
                hookCalls++;
                hookPackId = packId;
                hookVersion = packVersion;
                hookByteLen = cloneBuf.byteLength;
            },
        );
        expect(ok).toBe(true);
        expect(hookCalls).toBe(1);
        expect(hookPackId).toBe('multi.ca.eph');
        expect(hookVersion).toBe(loader.getPackVersion('multi.ca.eph'));
        expect(hookByteLen).toBe(packBuf.byteLength);

        // Query asymmetric fractions across intervals idx = 0, 1, 2 on sat at non-zero offset = 4
        for (const tSec of [8, 30, 52, 75, 92, 118]) {
            const st = loader.getState('A0001', START_MS + tSec * 1000);
            expect(st).not.toBeNull();
            const th2 = omega2 * tSec;
            const inc = 0.9;
            const trueX = r2 * Math.cos(th2);
            const trueY = r2 * Math.sin(th2) * Math.cos(inc);
            const trueZ = r2 * Math.sin(th2) * Math.sin(inc);
            const trueVx = -v2 * Math.sin(th2);
            const trueVy = v2 * Math.cos(th2) * Math.cos(inc);
            const trueVz = v2 * Math.cos(th2) * Math.sin(inc);
            expect(Math.hypot(st!.position.x - trueX, st!.position.y - trueY, st!.position.z - trueZ)).toBeLessThan(5e-4);
            expect(Math.hypot(st!.velocity!.x - trueVx, st!.velocity!.y - trueVy, st!.velocity!.z - trueVz)).toBeLessThan(1e-4);
        }

        // Exact endTime and sample points
        const stEnd = loader.getState('100001', START_MS + 120_000);
        expect(stEnd).not.toBeNull();
        expect(stEnd!.position.x).toBeCloseTo(body[7 * 6 + 0], 9);
        expect(stEnd!.position.z).toBeCloseTo(body[7 * 6 + 2], 9);
        expect(loader.getState('100001', START_MS + 120_001)).toBeNull();

        loader.evictPack('multi.ca.eph');
        expect(loader.hasPrecisionData('100001')).toBe(false);
        expect(loader.hasPrecisionData('25544')).toBe(false);
    });
});
