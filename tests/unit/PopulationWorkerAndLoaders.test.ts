import { describe, it, expect, vi, afterEach } from 'vitest';
import {
    handlePopulationWorkerMessage,
    type PopulationWorkerResponse,
} from '../../src/services/population.worker';
import { TLELoader } from '../../src/services/TLELoader';
import * as catalogIngestion from '../../src/utils/catalogIngestion';

describe('population.worker & TLELoader', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('handlePopulationWorkerMessage handles valid GENERATE_1M_REQUEST with zero-copy transfer list', () => {
        const replies: Array<{ res: PopulationWorkerResponse; transfer?: Transferable[] }> = [];
        handlePopulationWorkerMessage(
            {
                type: 'GENERATE_1M',
                count: 500,
                seed: 0x20261117,
                rebaseEpochMs: Date.UTC(2026, 0, 1, 0, 0, 0),
            } as unknown as Parameters<typeof handlePopulationWorkerMessage>[0],
            (res, transfer) => replies.push({ res, transfer }),
        );

        expect(replies.length).toBe(1);
        const { res, transfer } = replies[0];
        expect(res.type).toBe('GENERATE_1M_RESULT');
        if (res.type === 'GENERATE_1M_RESULT') {
            expect(res.count).toBe(500);
            expect(transfer?.length).toBe(4);
            const altSum = res.histAlt50km.reduce((a, b) => a + b, 0);
            const incSum = res.histInc5deg.reduce((a, b) => a + b, 0);
            expect(altSum).toBeCloseTo(altSum > 2 ? 500 : 1.0, 5);
            expect(incSum).toBeCloseTo(incSum > 2 ? 500 : 1.0, 5);
            // workerHeapEstimateBytes must equal exact sum of returned typed-array/buffer byteLengths (kills #71, #72)
            const expectedHeapBytes = Object.values(res).reduce<number>((sum, val) => {
                if (val instanceof ArrayBuffer || ArrayBuffer.isView(val)) {
                    return sum + val.byteLength;
                }
                return sum;
            }, 0);
            expect(res.workerHeapEstimateBytes).toBe(expectedHeapBytes);
        }
    });

    it('handlePopulationWorkerMessage emits GENERATE_1M_ERROR on invalid request count', () => {
        const replies: PopulationWorkerResponse[] = [];
        handlePopulationWorkerMessage(
            {
                type: 'GENERATE_1M',
                count: -10,
                seed: 0x20261117,
                rebaseEpochMs: Date.UTC(2026, 0, 1, 0, 0, 0),
            } as unknown as Parameters<typeof handlePopulationWorkerMessage>[0],
            (res) => replies.push(res),
        );
        expect(replies.length).toBe(1);
        expect(replies[0].type).toBe('GENERATE_1M_ERROR');
    });

    it('TLELoader normalizes trailing slash in baseUrl and rejects !res.ok responses', async () => {
        const urls: string[] = [];
        vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
            urls.push(url);
            if (url.includes('missing')) {
                return new Response('Not Found', { status: 404, statusText: 'Not Found' });
            }
            return new Response(
                JSON.stringify({ presets: { iss: [] } }),
                { status: 200, headers: { 'content-type': 'application/json' } },
            );
        });

        const withSlash = new TLELoader('/data/ephemerides/');
        const okErrSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        await withSlash.loadManifest();
        expect(okErrSpy).not.toHaveBeenCalled();
        expect(urls[0]).toBe('/data/ephemerides/manifest.json');
        okErrSpy.mockRestore();

        const withoutSlash = new TLELoader('/data/ephemerides');
        await withoutSlash.loadManifest();
        expect(urls[1]).toBe('/data/ephemerides/manifest.json');

        const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        const missingLoader = new TLELoader('/missing/');
        const missingResult = await missingLoader.loadManifest();
        expect(missingResult).toBeFalsy();
        expect(errSpy).toHaveBeenCalled();
        errSpy.mockRestore();
    });

    it('catalogIngestion.loadDeduplicatedCatalog sorts presets with iss first and handles missing catalog.presets', async () => {
        const issTle = {
            name: 'ISS (ZARYA)',
            tle1: '1 25544U 98067A   20353.50422454  .00000862  00000-0  23696-4 0  9995',
            tle2: '2 25544  51.6442 207.2808 0002769 310.2227 154.5126 15.49138404260902',
        };
        const sat2Tle = {
            name: 'SAT-2',
            tle1: '1 00003U 23003A   23001.00000000  .00000000  00000-0  00000-0 0  9997',
            tle2: '2 00003  53.0000  90.0000 0010000   0.0000   0.0000 15.00000000    10',
        };

        const fetchSpy = vi.spyOn(globalThis, 'fetch');

        // 1. With 'iss' present -> 'iss' ordered first, others alphabetically sorted
        fetchSpy.mockResolvedValueOnce(
            new Response(
                JSON.stringify({
                    presets: {
                        stations: { name: 'Stations', count: 1, satellites: [sat2Tle] },
                        brightest: { name: 'Brightest', count: 1, satellites: [sat2Tle] },
                        iss: { name: 'ISS', count: 1, satellites: [issTle] },
                    },
                }),
                { status: 200, headers: { 'content-type': 'application/json' } },
            ),
        );
        const resWithIss = await catalogIngestion.loadDeduplicatedCatalog('https://local.test/');
        const listWithIss = (Array.isArray(resWithIss)
            ? resWithIss
            : Object.values(resWithIss as Record<string, unknown>).find(Array.isArray)) as Array<{ catalogNo?: string; constellationIds?: string[]; constellationId?: string }>;
        expect(listWithIss.length).toBeGreaterThanOrEqual(2);
        const issEntry = listWithIss.find((s) => s.catalogNo === '25544');
        expect(issEntry).toBeDefined();
        expect(listWithIss[0].catalogNo).toBe('25544');

        // 2. Without 'iss' -> presets sorted alphabetically
        fetchSpy.mockResolvedValueOnce(
            new Response(
                JSON.stringify({
                    presets: {
                        stations: { name: 'Stations', count: 1, satellites: [sat2Tle] },
                        brightest: { name: 'Brightest', count: 1, satellites: [issTle] },
                    },
                }),
                { status: 200, headers: { 'content-type': 'application/json' } },
            ),
        );
        const resNoIss = await catalogIngestion.loadDeduplicatedCatalog('https://local.test/');
        const listNoIss = (Array.isArray(resNoIss)
            ? resNoIss
            : Object.values(resNoIss as Record<string, unknown>).find(Array.isArray)) as Array<{ catalogNo?: string; constellationIds?: string[]; constellationId?: string }>;
        expect(listNoIss.length).toBeGreaterThanOrEqual(2);
        expect(listNoIss[0].constellationId).toBe('brightest');

        // 3. Missing catalog.presets -> returns empty array cleanly
        fetchSpy.mockResolvedValueOnce(
            new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } }),
        );
        await expect(catalogIngestion.loadDeduplicatedCatalog('https://local.test/')).resolves.toEqual([]);
    });

    it('handlePopulationWorkerMessage rejects NaN and -1, handles count=0 cleanly, and returns valid unique transfer buffers on success', () => {
        for (const badCount of [Number.NaN, -1]) {
            const replies: PopulationWorkerResponse[] = [];
            handlePopulationWorkerMessage(
                {
                    type: 'GENERATE_1M',
                    count: badCount,
                    seed: 0x20261117,
                    rebaseEpochMs: Date.UTC(2026, 0, 1, 0, 0, 0),
                } as unknown as Parameters<typeof handlePopulationWorkerMessage>[0],
                (res) => replies.push(res),
            );
            expect(replies.length).toBe(1);
            expect(replies[0].type).toBe('GENERATE_1M_ERROR');
        }

        const zeroReplies: PopulationWorkerResponse[] = [];
        handlePopulationWorkerMessage(
            {
                type: 'GENERATE_1M',
                count: 0,
                seed: 0x20261117,
                rebaseEpochMs: Date.UTC(2026, 0, 1, 0, 0, 0),
            } as unknown as Parameters<typeof handlePopulationWorkerMessage>[0],
            (res) => zeroReplies.push(res),
        );
        expect(zeroReplies.length).toBe(1);
        expect(zeroReplies[0].type).toBe('GENERATE_1M_RESULT');
        if (zeroReplies[0].type === 'GENERATE_1M_RESULT') {
            expect(zeroReplies[0].count).toBe(0);
        }

        const okReplies: Array<{ res: PopulationWorkerResponse; transfer?: Transferable[] }> = [];
        handlePopulationWorkerMessage(
            {
                type: 'GENERATE_1M',
                count: 64,
                seed: 0x42424242,
                rebaseEpochMs: Date.UTC(2026, 5, 1, 0, 0, 0),
            } as unknown as Parameters<typeof handlePopulationWorkerMessage>[0],
            (res, transfer) => okReplies.push({ res, transfer }),
        );
        expect(okReplies.length).toBe(1);
        const { res, transfer } = okReplies[0];
        expect(res.type).toBe('GENERATE_1M_RESULT');
        if (res.type === 'GENERATE_1M_RESULT') {
            expect(res.histAlt50km.length).toBe(798);
            expect(res.histInc5deg.length).toBe(36);
            expect(transfer).toBeDefined();
            expect(new Set(transfer).size).toBe(transfer!.length);
        }
    });

    it('TLELoader handles network rejection and invalid JSON gracefully', async () => {
        const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('network down'));
        const netLoader = new TLELoader('/net-err/');
        await expect(netLoader.loadManifest()).resolves.toBeFalsy();
        expect(errSpy).toHaveBeenCalled();

        errSpy.mockClear();
        vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
            new Response('{not valid json', { status: 200, headers: { 'content-type': 'application/json' } }),
        );
        const jsonLoader = new TLELoader('/bad-json');
        await expect(jsonLoader.loadManifest()).resolves.toBeFalsy();
        expect(errSpy).toHaveBeenCalled();
    });

    it('catalogIngestion handles empty preset arrays and preserves fields across multiple presets', async () => {
        const satA = {
            name: 'SAT-A',
            tle1: '1 12345U 23001A   23001.00000000  .00000000  00000-0  00000-0 0  9990',
            tle2: '2 12345  53.0000  90.0000 0010000   0.0000   0.0000 15.00000000    18',
        };
        const satB = {
            name: 'SAT-B',
            tle1: '1 54321U 23002A   23001.00000000  .00000000  00000-0  00000-0 0  9990',
            tle2: '2 54321  97.5000  10.0000 0005000   0.0000   0.0000 14.50000000    11',
        };

        const fetchSpy = vi.spyOn(globalThis, 'fetch');
        fetchSpy.mockResolvedValueOnce(
            new Response(
                JSON.stringify({
                    presets: {
                        empty: { name: 'Empty', count: 0, satellites: [] },
                        alpha: { name: 'Alpha', count: 2, satellites: [satA, satB] },
                        beta: { name: 'Beta', count: 1, satellites: [satA] },
                    },
                }),
                { status: 200, headers: { 'content-type': 'application/json' } },
            ),
        );
        const res = await catalogIngestion.loadDeduplicatedCatalog('https://local.test/');
        const list = (Array.isArray(res)
            ? res
            : Object.values(res as Record<string, unknown>).find(Array.isArray)) as Array<{
            catalogNo?: string;
            constellationId?: string;
        }>;
        const foundA = list.filter((s) => s.catalogNo === '12345');
        const foundB = list.filter((s) => s.catalogNo === '54321');
        expect(foundA.length).toBeGreaterThanOrEqual(1);
        expect(foundB.length).toBe(1);
        expect(foundB[0].constellationId).toBe('alpha');
    });

    it('handlePopulationWorkerMessage echoes requestId/rebaseEpochMs, rejects invalid epoch/type, and verifies exact transfer buffer lengths (kills #90)', () => {
        const epoch = Date.UTC(2026, 2, 1, 0, 0, 0);
        const okReplies: Array<{ res: PopulationWorkerResponse; transfer?: Transferable[] }> = [];
        handlePopulationWorkerMessage(
            {
                type: 'GENERATE_1M',
                requestId: 42,
                count: 16,
                seed: 0x20261117,
                rebaseEpochMs: epoch,
            },
            (res, transfer) => okReplies.push({ res, transfer }),
        );
        expect(okReplies).toHaveLength(1);
        const { res, transfer } = okReplies[0];
        expect(res.type).toBe('GENERATE_1M_RESULT');
        if (res.type === 'GENERATE_1M_RESULT') {
            expect(res.requestId).toBe(42);
            expect(res.rebaseEpochMs).toBe(epoch);
            expect(res.primaryOrbBuffer.byteLength).toBe(1_100_000 * 32);
            expect(res.phaseLoBuffer.byteLength).toBe(1_100_000 * 8);
            expect(res.initialMCurr.byteLength).toBe(1_100_000 * 4);
            expect(res.anchorPhaseF64.byteLength).toBe(1_100_000 * 48);
            expect(transfer).toHaveLength(4);
        }

        // Unknown message type returns GENERATE_1M_ERROR without throwing
        const badTypeReplies: PopulationWorkerResponse[] = [];
        handlePopulationWorkerMessage(
            { type: 'UNKNOWN', requestId: 77, rebaseEpochMs: epoch } as unknown as Parameters<typeof handlePopulationWorkerMessage>[0],
            (r) => badTypeReplies.push(r),
        );
        expect(badTypeReplies).toHaveLength(1);
        expect(badTypeReplies[0].type).toBe('GENERATE_1M_ERROR');
        if (badTypeReplies[0].type === 'GENERATE_1M_ERROR') {
            expect(badTypeReplies[0].requestId).toBe(77);
            expect(badTypeReplies[0].message.length).toBeGreaterThan(0);
        }

        // Non-finite rebaseEpochMs returns GENERATE_1M_ERROR
        const badEpochReplies: PopulationWorkerResponse[] = [];
        handlePopulationWorkerMessage(
            { type: 'GENERATE_1M', requestId: 78, count: 10, seed: 1, rebaseEpochMs: Number.NaN },
            (r) => badEpochReplies.push(r),
        );
        expect(badEpochReplies).toHaveLength(1);
        expect(badEpochReplies[0].type).toBe('GENERATE_1M_ERROR');
    });

    it('TLELoader loadGroup parses valid, partial, empty, and malformed JSON/text TLE manifests (kills #110, #111)', async () => {
        const issL1 = '1 25544U 98067A   20353.50422454  .00000862  00000-0  23696-4 0  9995';
        const issL2 = '2 25544  51.6442 207.2808 0002769 310.2227 154.5126 15.49138404260902';
        const sat2L1 = '1 00003U 23003A   23001.00000000  .00000000  00000-0  00000-0 0  9997';
        const sat2L2 = '2 00003  53.0000  90.0000 0010000   0.0000   0.0000 15.00000000    10';
        const loader = new TLELoader('/tle/');
        const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

        vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
            if (url.endsWith('manifest.json')) {
                return new Response(
                    JSON.stringify({
                        generated_at: '2026-12-19T18:28:00Z',
                        config: { hours: 24, interval: 1, format: 'binary', precision: 'float32' },
                        groups: [
                            {
                                group: 'json_group',
                                satellites_total: 2,
                                satellite_files: [
                                    { group: 'json_group', file: 'json_group.eph', type: 'binary', precision: 'float32', count: 2, tle_file: 'valid.json' },
                                    { group: 'json_group', file: 'empty.eph', type: 'binary', precision: 'float32', count: 0, tle_file: 'empty.json' },
                                ],
                            },
                            {
                                group: 'txt_group',
                                satellites_total: 1,
                                satellite_files: [
                                    { group: 'txt_group', file: 'txt_group.eph', type: 'binary', precision: 'float32', count: 1, tle_file: 'mixed.tle' },
                                ],
                            },
                            {
                                group: 'bad_group',
                                satellites_total: 1,
                                satellite_files: [
                                    { group: 'bad_group', file: 'bad.eph', type: 'binary', precision: 'float32', count: 1, tle_file: 'missing.tle' },
                                ],
                            },
                            {
                                group: 'no_files_group',
                                satellites_total: 0,
                                satellite_files: [],
                            },
                            {
                                group: 'fallback_json_only',
                                satellites_total: 1,
                                satellite_files: [
                                    { group: 'fallback_json_only', file: 'fb.eph', type: 'binary', precision: 'float32', count: 1, tle_file: 'array_only.json' },
                                ],
                            },
                        ],
                    }),
                    { status: 200, headers: { 'content-type': 'application/json' } },
                );
            }
            if (url.endsWith('valid.json')) {
                return new Response(
                    JSON.stringify({
                        satellites: [
                            { name: 'ISS (ZARYA)', tle1: issL1, tle2: issL2 },
                            { name: 'MISSING-TLE2', tle1: issL1 },
                            { name: 'MISSING-TLE1', tle2: issL2 },
                            { name: 'SAT-3', line1: sat2L1, line2: sat2L2, catalogNo: '00003' },
                            { name: '', tle1: '', tle2: '' },
                        ],
                    }),
                    { status: 200, headers: { 'content-type': 'application/json' } },
                );
            }
            if (url.endsWith('array_only.json')) {
                return new Response(
                    JSON.stringify([
                        { name: 'ARR-ISS', tle1: issL1, tle2: issL2 },
                        { name: 'ARR-ONLY-L1', tle1: issL1 },
                    ]),
                    { status: 200, headers: { 'content-type': 'application/json' } },
                );
            }
            if (url.endsWith('empty.json')) {
                return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } });
            }
            if (url.endsWith('mixed.tle')) {
                return new Response(
                    [
                        '',
                        '   ',
                        'ISS (ZARYA)',
                        issL1,
                        issL2,
                        'PARTIAL-NAME-ONLY',
                        '1 99999',
                        '',
                        sat2L1,
                        sat2L2,
                        '2 25544  51.6442 207.2808 0002769 310.2227 154.5126 15.49138404260902',
                    ].join('\n'),
                    { status: 200, headers: { 'content-type': 'text/plain' } },
                );
            }
            return new Response('Not Found', { status: 404 });
        });

        await loader.loadManifest();
        const jsonSats = await loader.loadGroup('json_group');
        expect(jsonSats.length).toBeGreaterThanOrEqual(1);
        expect(jsonSats.some((s) => s.catalogNo === '25544' || s.line1 === issL1)).toBe(true);

        const arrSats = await loader.loadGroup('fallback_json_only');
        expect(arrSats.length).toBeGreaterThanOrEqual(1);

        const txtSats = await loader.loadGroup('txt_group');
        expect(Array.isArray(txtSats)).toBe(true);

        const badSats = await loader.loadGroup('bad_group');
        expect(badSats).toEqual([]);

        const noFiles = await loader.loadGroup('no_files_group');
        expect(noFiles).toEqual([]);

        const unknown = await loader.loadGroup('nonexistent_group');
        expect(unknown).toEqual([]);

        errSpy.mockRestore();
        warnSpy.mockRestore();
    });

    it('auto-attaches population.worker listener on globalThis.self and handles unsupported message type (kills #90)', async () => {
        const origSelf = (globalThis as { self?: unknown }).self;
        let messageListener: ((ev: MessageEvent) => void) | null = null;
        const selfPost = vi.fn();
        const fakeSelf = {
            addEventListener: (type: string, cb: (ev: MessageEvent) => void) => {
                if (type === 'message') messageListener = cb;
            },
            postMessage: selfPost,
        };
        Object.defineProperty(globalThis, 'self', { value: fakeSelf, configurable: true, writable: true });
        try {
            vi.resetModules();
            await import('../../src/services/population.worker');
            expect(typeof messageListener).toBe('function');
            expect(() => messageListener!({ data: { type: 'UNSUPPORTED_OP', requestId: 99 } } as MessageEvent)).not.toThrow();
            expect(selfPost).toHaveBeenCalledTimes(1);
            expect(selfPost.mock.calls[0].length).toBe(1);
            expect(selfPost.mock.calls[0][0]).toMatchObject({ type: 'GENERATE_1M_ERROR' });
        } finally {
            if (origSelf === undefined) {
                delete (globalThis as { self?: unknown }).self;
            } else {
                Object.defineProperty(globalThis, 'self', { value: origSelf, configurable: true, writable: true });
            }
        }
    });

    it('TLELoader.loadGroup skips partial single-line entries without console.warn and preserves non-empty name (kills #110, #111)', async () => {
        const issL1 = '1 25544U 98067A   20353.50422454  .00000862  00000-0  23696-4 0  9995';
        const issL2 = '2 25544  51.6442 207.2808 0002769 310.2227 154.5126 15.49138404260902';
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

        vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
            if (url.endsWith('manifest.json')) {
                return new Response(
                    JSON.stringify({
                        generated_at: '2026-12-19T18:28:00Z',
                        groups: [
                            {
                                group: 'partial_group',
                                satellites_total: 2,
                                satellite_files: [
                                    { group: 'partial_group', file: 'p.eph', type: 'binary', precision: 'float32', count: 2, tle_file: 'partial.json' },
                                ],
                            },
                            {
                                group: 'named_group',
                                satellites_total: 1,
                                satellite_files: [
                                    { group: 'named_group', file: 'n.eph', type: 'binary', precision: 'float32', count: 1, tle_file: 'named.json' },
                                ],
                            },
                        ],
                    }),
                    { status: 200, headers: { 'content-type': 'application/json' } },
                );
            }
            if (url.endsWith('partial.json')) {
                return new Response(
                    JSON.stringify({
                        satellites: [
                            { name: 'ONLY-L1', line1: issL1, line2: 123 },
                            { name: 'ONLY-L2', tle2: issL2 },
                        ],
                    }),
                    { status: 200, headers: { 'content-type': 'application/json' } },
                );
            }
            if (url.endsWith('named.json')) {
                return new Response(
                    JSON.stringify({
                        satellites: [{ name: 'ISS', tle1: issL1, tle2: issL2 }],
                    }),
                    { status: 200, headers: { 'content-type': 'application/json' } },
                );
            }
            return new Response('Not Found', { status: 404 });
        });

        const loader = new TLELoader('/tle/');
        await loader.loadManifest();
        await loader.loadGroup('partial_group');
        expect(warnSpy).not.toHaveBeenCalled();

        const tles = await loader.loadGroup('named_group');
        expect(tles.length).toBeGreaterThanOrEqual(1);
        expect(tles[0].name).toBe('ISS');
        warnSpy.mockRestore();
    });
});
