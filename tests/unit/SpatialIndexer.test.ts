import { describe, it, expect, vi, afterEach } from 'vitest';
import {
    WORLD_MIN,
    WORLD_MAX,
    CELL_SIZE_KM,
    MAX_COORD,
    quantizeAxis,
    compactBits,
    encodeMorton3,
    encodeMortonBatch,
    encodeQuantizedMorton,
    decodeMorton3,
} from '../../src/math/morton';
import { SpatialIndexer } from '../../src/services/SpatialIndexer';
import { COARSE_CELL_SLACK } from '../../src/services/spatialHashCursor';

function makePrng(seed: number): () => number {
    let s = seed >>> 0;
    return () => {
        s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
        return s / 0x100000000;
    };
}

function pairKey(a: number, b: number): string {
    return a < b ? `${a}:${b}` : `${b}:${a}`;
}

function bruteForcePairs(
    positions: Float64Array,
    count: number,
    radiusKm: number,
    minNormSqKm = 0,
): Set<string> {
    const rSq = radiusKm * radiusKm;
    const out = new Set<string>();
    for (let i = 0; i < count; i++) {
        const ix = positions[i * 3];
        const iy = positions[i * 3 + 1];
        const iz = positions[i * 3 + 2];
        if (!Number.isFinite(ix) || !Number.isFinite(iy) || !Number.isFinite(iz)) continue;
        if (minNormSqKm > 0 && ix * ix + iy * iy + iz * iz < minNormSqKm) continue;

        for (let j = i + 1; j < count; j++) {
            const jx = positions[j * 3];
            const jy = positions[j * 3 + 1];
            const jz = positions[j * 3 + 2];
            if (!Number.isFinite(jx) || !Number.isFinite(jy) || !Number.isFinite(jz)) continue;
            if (minNormSqKm > 0 && jx * jx + jy * jy + jz * jz < minNormSqKm) continue;

            const dx = ix - jx;
            const dy = iy - jy;
            const dz = iz - jz;
            if (dx * dx + dy * dy + dz * dz <= rSq) {
                out.add(pairKey(i, j));
            }
        }
    }
    return out;
}

describe('Morton & SpatialIndexer (REQ-3-07, ICD-3-04, DEF-013, DEF-029, DEF-034)', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('quantizeAxis rejects NaN/Infinity with -1 and clamps exact +50000.0 km to 1023 without wrapping', () => {
        expect(WORLD_MIN).toBe(-50000);
        expect(WORLD_MAX).toBe(50000);
        expect(MAX_COORD).toBe(1023);
        expect(CELL_SIZE_KM).toBeCloseTo(100000 / 1024, 10);

        expect(quantizeAxis(Number.NaN)).toBe(-1);
        expect(quantizeAxis(Number.POSITIVE_INFINITY)).toBe(-1);
        expect(quantizeAxis(Number.NEGATIVE_INFINITY)).toBe(-1);
        expect(quantizeAxis(-50000.0)).toBe(0);
        expect(quantizeAxis(50000.0)).toBe(1023);
        expect(encodeQuantizedMorton(1023, 1023, 1023)).toBe(0x3fffffff);
    });

    it('enforces 4-stage guard: finite-first, per-point < 6000 km exclusion without dropping straddling neighbor, and OOD segregation', () => {
        // Points:
        // 0: NaN (rejected first -> nonFiniteCount)
        // 1: +Infinity (rejected first -> nonFiniteCount, NOT OOD!)
        // 2: [5990, 0, 0] (r < 6000 km, shares same Morton cell as #3 [6020, 0, 0]!)
        // 3: [6020, 0, 0] (valid, r >= 6000 km)
        // 4: [6040, 0, 0] (valid, 20 km from #3)
        // 5: [55000, 0, 0] (OOD)
        const positions = new Float64Array([
            Number.NaN, 0, 0,
            Number.POSITIVE_INFINITY, 0, 0,
            5990, 0, 0,
            6020, 0, 0,
            6040, 0, 0,
            55000, 0, 0,
        ]);

        const indexer = new SpatialIndexer(16);
        const minNormSq = 6000 * 6000;
        indexer.rebuild(positions, 6, minNormSq);

        expect(indexer.nonFiniteCount).toBe(2);
        expect(indexer.subOriginNonZeroCount).toBe(1);
        expect(indexer.outOfDomainCount).toBe(1);

        const pairs: string[] = [];
        indexer.forEachNeighborPair(
            positions,
            50,
            (a, b) => pairs.push(pairKey(a, b)),
            minNormSq,
        );
        // Point #3 and #4 MUST still match despite sharing a cell with excluded point #2
        expect(pairs).toEqual(['3:4']);
    });

    it('achieves 100% recall and 0 duplicates vs O(N^2) reference across all 8 octants', () => {
        const rand = makePrng(424242);
        const count = 240;
        const positions = new Float64Array(count * 3);

        // Cluster points across all 8 octant seams near ±50 km around origin (beyond 6000 km? use minNormSq=0 here)
        // plus orbital shells at 7000..45000 km across all 8 octants
        for (let i = 0; i < count; i++) {
            const oct = i % 8;
            const sx = (oct & 1) ? 1 : -1;
            const sy = (oct & 2) ? 1 : -1;
            const sz = (oct & 4) ? 1 : -1;

            if (i < 80) {
                // Tight cluster straddling the 511/512 octant boundaries around (0, 0, 0)
                positions[i * 3 + 0] = sx * rand() * 80;
                positions[i * 3 + 1] = sy * rand() * 80;
                positions[i * 3 + 2] = sz * rand() * 80;
            } else {
                // Clusters across 8 octants at ~7000 km
                positions[i * 3 + 0] = sx * (4000 + rand() * 400);
                positions[i * 3 + 1] = sy * (4000 + rand() * 400);
                positions[i * 3 + 2] = sz * (4000 + rand() * 400);
            }
        }

        const radiusKm = 250;
        const expected = bruteForcePairs(positions, count, radiusKm, 0);
        expect(expected.size).toBeGreaterThan(100);

        const indexer = new SpatialIndexer(count);
        indexer.rebuild(positions, count, 0);
        expect(indexer.broadPhaseCapped).toBe(false);

        const found: string[] = [];
        indexer.forEachNeighborPair(positions, radiusKm, (a, b) => {
            found.push(pairKey(a, b));
        });

        const uniqueFound = new Set(found);
        expect(uniqueFound.size).toBe(found.length); // 0 duplicates
        expect(uniqueFound).toEqual(expected); // 100% recall, 0 false positives
    });

    it('handles OOD x boundary-band (27-neighbor bipartite), OOD x OOD, and total-valid early-return edge cases', () => {
        // 1. Minimal total-valid edge case: inDomainCount === 1, outOfDomainCount === 1
        const edgePos = new Float64Array([
            49950, 0, 0,
            50050, 0, 0,
        ]);
        const edgeIndexer = new SpatialIndexer(8);
        edgeIndexer.rebuild(edgePos, 2, 0);
        expect(edgeIndexer.inDomainCount).toBe(1);
        expect(edgeIndexer.outOfDomainCount).toBe(1);
        const edgePairs: string[] = [];
        edgeIndexer.forEachNeighborPair(edgePos, 200, (a, b) => edgePairs.push(pairKey(a, b)));
        expect(edgePairs).toEqual(['0:1']);

        // 2. Pure OOD x OOD edge case: inDomainCount === 0, outOfDomainCount === 2
        const oodOnlyPos = new Float64Array([
            80000, 1000, -500,
            80050, 1000, -500,
        ]);
        edgeIndexer.rebuild(oodOnlyPos, 2, 0);
        expect(edgeIndexer.inDomainCount).toBe(0);
        expect(edgeIndexer.outOfDomainCount).toBe(2);
        const oodOnlyPairs: string[] = [];
        edgeIndexer.forEachNeighborPair(oodOnlyPos, 100, (a, b) => oodOnlyPairs.push(pairKey(a, b)));
        expect(oodOnlyPairs).toEqual(['0:1']);

        // 3. Large bipartite OOD x boundary-band (> 4096 product triggering 27-neighbor hash) + OOD x OOD
        const rand = makePrng(98765);
        const nBoundary = 80;
        const nOod = 80;
        const total = nBoundary + nOod;
        const pos = new Float64Array(total * 3);

        for (let i = 0; i < nBoundary; i++) {
            const sign = i % 2 === 0 ? 1 : -1;
            pos[i * 3 + 0] = sign * (49800 + rand() * 200); // inside [49800, 50000]
            pos[i * 3 + 1] = (rand() - 0.5) * 600;
            pos[i * 3 + 2] = (rand() - 0.5) * 600;
        }
        for (let j = 0; j < nOod; j++) {
            const idx = nBoundary + j;
            const sign = j % 2 === 0 ? 1 : -1;
            pos[idx * 3 + 0] = sign * (50010 + rand() * 350); // outside > 50000
            pos[idx * 3 + 1] = (rand() - 0.5) * 600;
            pos[idx * 3 + 2] = (rand() - 0.5) * 600;
        }

        const radiusKm = 250;
        const expected = bruteForcePairs(pos, total, radiusKm, 0);
        expect(expected.size).toBeGreaterThan(20);

        const bigIndexer = new SpatialIndexer(total);
        bigIndexer.rebuild(pos, total, 0);
        expect(bigIndexer.outOfDomainCount).toBe(nOod);

        const found: string[] = [];
        bigIndexer.forEachNeighborPair(pos, radiusKm, (a, b) => found.push(pairKey(a, b)));
        expect(found.length).toBe(new Set(found).size);
        expect(new Set(found)).toEqual(expected);
    });

    it('switches immediately on radiusKm > 781.25 km (broadPhaseCapped === true) for both C <= 256 and C > 256', () => {
        const rand = makePrng(13579);
        const radiusKm = 1500; // > 781.25 km

        // Case 1: C <= 256 (small occupied cell count -> AABB pairwise O(C^2))
        const nSmall = 40;
        const posSmall = new Float64Array(nSmall * 3);
        for (let i = 0; i < nSmall; i++) {
            posSmall[i * 3 + 0] = 7000 + (rand() - 0.5) * 2000;
            posSmall[i * 3 + 1] = (rand() - 0.5) * 2000;
            posSmall[i * 3 + 2] = (rand() - 0.5) * 2000;
        }
        const idxSmall = new SpatialIndexer(nSmall);
        idxSmall.rebuild(posSmall, nSmall, 0);
        const foundSmall: string[] = [];
        idxSmall.forEachNeighborPair(posSmall, radiusKm, (a, b) => foundSmall.push(pairKey(a, b)));
        expect(idxSmall.broadPhaseCapped).toBe(true);
        expect(foundSmall.length).toBe(new Set(foundSmall).size);
        expect(new Set(foundSmall)).toEqual(bruteForcePairs(posSmall, nSmall, radiusKm, 0));

        // Case 2: C > 256 (> 300 distinct occupied cells -> O(N + K) coarse spatial hash)
        const nLarge = 320;
        const posLarge = new Float64Array(nLarge * 3);
        for (let i = 0; i < nLarge; i++) {
            // Spread points across > 300 distinct 97.65625 km Morton cells on a 7000 km sphere
            const theta = (i / nLarge) * Math.PI * 2;
            const phi = Math.acos(1 - (2 * (i + 0.5)) / nLarge);
            const r = 7000 + (i % 5) * 150;
            posLarge[i * 3 + 0] = r * Math.sin(phi) * Math.cos(theta);
            posLarge[i * 3 + 1] = r * Math.sin(phi) * Math.sin(theta);
            posLarge[i * 3 + 2] = r * Math.cos(phi);
        }
        const idxLarge = new SpatialIndexer(nLarge);
        idxLarge.rebuild(posLarge, nLarge, 0);
        const foundLarge: string[] = [];
        idxLarge.forEachNeighborPair(posLarge, radiusKm, (a, b) => foundLarge.push(pairKey(a, b)));
        expect(idxLarge.broadPhaseCapped).toBe(true);
        expect(idxLarge.lastCellCount).toBeGreaterThan(256);
        expect(foundLarge.length).toBe(new Set(foundLarge).size);
        expect(new Set(foundLarge)).toEqual(bruteForcePairs(posLarge, nLarge, radiusKm, 0));
    });

    it('resumable createNeighborPairCursor / stepNeighborPairs matches forEachNeighborPair identically', () => {
        const rand = makePrng(777);
        const count = 120;
        const pos = new Float64Array(count * 3);
        for (let i = 0; i < count; i++) {
            pos[i * 3 + 0] = 6800 + (rand() - 0.5) * 600;
            pos[i * 3 + 1] = (rand() - 0.5) * 600;
            pos[i * 3 + 2] = (rand() - 0.5) * 600;
        }
        const indexer = new SpatialIndexer(count);
        indexer.rebuild(pos, count, 0);

        const directPairs = new Set<string>();
        indexer.forEachNeighborPair(pos, 200, (a, b) => directPairs.add(pairKey(a, b)));

        const cursor = indexer.createNeighborPairCursor(pos, 200, 0);
        const steppedPairs: string[] = [];
        let steps = 0;
        let done = false;
        while (!done && steps < 10000) {
            done = indexer.stepNeighborPairs(cursor, 0.0001, (a, b) => steppedPairs.push(pairKey(a, b)));
            steps++;
        }
        expect(done).toBe(true);
        expect(steppedPairs.length).toBe(new Set(steppedPairs).size);
        expect(new Set(steppedPairs)).toEqual(directPairs);
    });

    it('encodeQuantizedMorton clamps negative, > 1023, boundary (0, 1023), and NaN independently on each axis', () => {
        expect(encodeQuantizedMorton(0, 0, 0)).toBe(0);
        expect(encodeQuantizedMorton(1023, 1023, 1023)).toBe(0x3fffffff);

        // Distinct, disjoint bit planes for each axis
        const maxX = encodeQuantizedMorton(1023, 0, 0);
        const maxY = encodeQuantizedMorton(0, 1023, 0);
        const maxZ = encodeQuantizedMorton(0, 0, 1023);
        expect(maxX).toBeGreaterThan(0);
        expect(maxY).toBeGreaterThan(0);
        expect(maxZ).toBeGreaterThan(0);
        expect(maxX).not.toBe(maxY);
        expect(maxY).not.toBe(maxZ);
        expect(maxX).not.toBe(maxZ);
        expect(maxX & maxY).toBe(0);
        expect(maxY & maxZ).toBe(0);
        expect(maxX & maxZ).toBe(0);
        expect(maxX | maxY | maxZ).toBe(0x3fffffff);

        // Negative clamping on each axis independently (distinct non-zero coordinates on the other two axes)
        const baseX0 = encodeQuantizedMorton(0, 137, 512);
        const baseY0 = encodeQuantizedMorton(137, 0, 512);
        const baseZ0 = encodeQuantizedMorton(137, 512, 0);

        expect(encodeQuantizedMorton(-1, 137, 512)).toBe(baseX0);
        expect(encodeQuantizedMorton(-9999, 137, 512)).toBe(baseX0);
        expect(encodeQuantizedMorton(-1, 137, 512)).not.toBe(encodeQuantizedMorton(1, 137, 512));

        expect(encodeQuantizedMorton(137, -1, 512)).toBe(baseY0);
        expect(encodeQuantizedMorton(137, -9999, 512)).toBe(baseY0);
        expect(encodeQuantizedMorton(137, -1, 512)).not.toBe(encodeQuantizedMorton(137, 1, 512));

        expect(encodeQuantizedMorton(137, 512, -1)).toBe(baseZ0);
        expect(encodeQuantizedMorton(137, 512, -9999)).toBe(baseZ0);
        expect(encodeQuantizedMorton(137, 512, -1)).not.toBe(encodeQuantizedMorton(137, 512, 1));

        // Out-of-range (> 1023) clamping on each axis independently (must not wrap 1024 -> 0)
        const baseXMax = encodeQuantizedMorton(1023, 137, 512);
        const baseYMax = encodeQuantizedMorton(137, 1023, 512);
        const baseZMax = encodeQuantizedMorton(137, 512, 1023);

        expect(encodeQuantizedMorton(1024, 0, 0)).toBe(maxX);
        expect(encodeQuantizedMorton(0, 1024, 0)).toBe(maxY);
        expect(encodeQuantizedMorton(0, 0, 1024)).toBe(maxZ);

        expect(encodeQuantizedMorton(1024, 137, 512)).toBe(baseXMax);
        expect(encodeQuantizedMorton(99999, 137, 512)).toBe(baseXMax);
        expect(encodeQuantizedMorton(1024, 137, 512)).not.toBe(baseX0);

        expect(encodeQuantizedMorton(137, 1024, 512)).toBe(baseYMax);
        expect(encodeQuantizedMorton(137, 99999, 512)).toBe(baseYMax);
        expect(encodeQuantizedMorton(137, 1024, 512)).not.toBe(baseY0);

        expect(encodeQuantizedMorton(137, 512, 1024)).toBe(baseZMax);
        expect(encodeQuantizedMorton(137, 512, 99999)).toBe(baseZMax);
        expect(encodeQuantizedMorton(137, 512, 1024)).not.toBe(baseZ0);

        // NaN clamping on each axis independently
        expect(encodeQuantizedMorton(Number.NaN, 0, 0)).toBe(0);
        expect(encodeQuantizedMorton(0, Number.NaN, 0)).toBe(0);
        expect(encodeQuantizedMorton(0, 0, Number.NaN)).toBe(0);

        const nanX = encodeQuantizedMorton(Number.NaN, 137, 512);
        const nanY = encodeQuantizedMorton(137, Number.NaN, 512);
        const nanZ = encodeQuantizedMorton(137, 512, Number.NaN);
        expect(nanX).toBe(baseX0);
        expect(nanY).toBe(baseY0);
        expect(nanZ).toBe(baseZ0);
        expect(nanX).not.toBe(baseXMax);
        expect(nanY).not.toBe(baseYMax);
        expect(nanZ).not.toBe(baseZMax);
    });

    it('compactBits and decodeMorton3 exhaustively round-trip 10-bit Morton codes across 0..1023 (DEF-047)', () => {
        for (let v = 0; v <= 1023; v++) {
            expect(compactBits(encodeQuantizedMorton(v, 0, 0))).toBe(v);
            expect(compactBits(encodeQuantizedMorton(0, v, 0) >>> 1)).toBe(v);
            expect(compactBits(encodeQuantizedMorton(0, 0, v) >>> 2)).toBe(v);
            const iy = 1023 - v;
            const iz = (v * 7) & 1023;
            expect(decodeMorton3(encodeQuantizedMorton(v, iy, iz))).toEqual([v, iy, iz]);
        }

        const triplets: Array<[number, number, number]> = [
            [0, 0, 0],
            [1023, 1023, 1023],
            [1023, 0, 0],
            [0, 1023, 0],
            [0, 0, 1023],
            [1, 2, 3],
            [137, 512, 888],
            [511, 512, 513],
            [256, 336, 768],
            [1022, 1, 500],
        ];
        for (const [ix, iy, iz] of triplets) {
            const code = encodeQuantizedMorton(ix, iy, iz);
            expect(compactBits(code)).toBe(ix);
            expect(compactBits(code >>> 1)).toBe(iy);
            expect(compactBits(code >>> 2)).toBe(iz);
            expect(decodeMorton3(code)).toEqual([ix, iy, iz]);
        }
    });

    it('preserves 1-ULP boundary-strip continuity, queryRange parity, exact CELL_SIZE_KM multiples, and Branch B recall (DEF-047)', () => {
        const f64Buf = new ArrayBuffer(8);
        const f64View = new Float64Array(f64Buf);
        const u64View = new BigUint64Array(f64Buf);

        const nextUp = (x: number): number => {
            if (x === 0) {
                u64View[0] = 1n;
                return f64View[0];
            }
            f64View[0] = x;
            u64View[0] = x > 0 ? u64View[0] + 1n : u64View[0] - 1n;
            return f64View[0];
        };

        const nextDown = (x: number): number => {
            if (x === 0) {
                u64View[0] = 0x8000000000000001n;
                return f64View[0];
            }
            f64View[0] = x;
            u64View[0] = x > 0 ? u64View[0] - 1n : u64View[0] + 1n;
            return f64View[0];
        };

        const step = (WORLD_MAX - WORLD_MIN) / 1024;
        const edgeOf = (k: number) => WORLD_MIN + k * step;

        // 1. queryRange parity across 1-ULP steps on k = 256..336 plus key strips across 1..1022
        const queryStrips: number[] = [1, 2, 128, 255];
        for (let k = 256; k <= 336; k++) queryStrips.push(k);
        queryStrips.push(511, 512, 513, 768, 1021, 1022);

        const qrCoords: number[] = [];
        for (const k of queryStrips) {
            const edge = edgeOf(k);
            const lo = nextDown(edge);
            const hi = nextUp(edge);
            expect(lo).toBeLessThan(edge);
            expect(hi).toBeGreaterThan(edge);
            qrCoords.push(lo, 7000, 0);
            qrCoords.push(edge, 7000, 0);
            qrCoords.push(hi, 7000, 0);
        }
        const qrPos = new Float64Array(qrCoords);
        const qrCount = qrPos.length / 3;
        const minNormSq = 6000 * 6000;
        const qrIndexer = new SpatialIndexer(qrCount);
        qrIndexer.rebuild(qrPos, qrCount, minNormSq);

        for (let i = 0; i < qrCount; i++) {
            const code = encodeMorton3(qrPos[i * 3], qrPos[i * 3 + 1], qrPos[i * 3 + 2]);
            const hits = qrIndexer.queryRange(code, code);
            expect(hits).toContain(i);
        }

        // 2. Branch A exact multiples of CELL_SIZE_KM (97.65625, 195.3125, 781.25 km) at 1-ULP below strip edges
        for (const mult of [1, 2, 8] as const) {
            const radiusKm = mult * CELL_SIZE_KM;
            const pairCoords: number[] = [];
            for (const baseK of [256, 257, 264, 300, 512, 768]) {
                const kHi = baseK + mult;
                const xA = nextDown(edgeOf(baseK));
                const xB = nextDown(edgeOf(kHi));
                const yAnchor = 7000 + baseK * 2;
                pairCoords.push(xA, yAnchor, 0);
                pairCoords.push(xB, yAnchor, 0);
            }
            const pArr = new Float64Array(pairCoords);
            const pCount = pArr.length / 3;
            const expected = bruteForcePairs(pArr, pCount, radiusKm, minNormSq);
            expect(expected.size).toBeGreaterThan(0);

            const idx = new SpatialIndexer(pCount);
            idx.rebuild(pArr, pCount, minNormSq);
            expect(idx.broadPhaseCapped).toBe(false);

            const found: string[] = [];
            let selfPairs = 0;
            idx.forEachNeighborPair(
                pArr,
                radiusKm,
                (a, b) => {
                    if (a === b) selfPairs++;
                    found.push(pairKey(a, b));
                },
                minNormSq,
            );
            expect(selfPairs).toBe(0);
            expect(found.length).toBe(new Set(found).size);
            expect(new Set(found)).toEqual(expected);
        }

        // 3. Branch B (radiusKm = 1000 km > 781.25 km) with 1-ULP boundary-straddling pairs
        const branchBCoords: number[] = [];
        for (let k = 256; k <= 276; k += 2) {
            const edge = edgeOf(k);
            branchBCoords.push(nextDown(edge), 7500, 0);
            branchBCoords.push(nextUp(edge), 7500, 0);
        }
        const branchBPos = new Float64Array(branchBCoords);
        const branchBCount = branchBPos.length / 3;
        const expectedB = bruteForcePairs(branchBPos, branchBCount, 1000, minNormSq);
        expect(expectedB.size).toBeGreaterThan(20);

        const idxB = new SpatialIndexer(branchBCount);
        idxB.rebuild(branchBPos, branchBCount, minNormSq);
        const foundB: string[] = [];
        let selfPairsB = 0;
        idxB.forEachNeighborPair(
            branchBPos,
            1000,
            (a, b) => {
                if (a === b) selfPairsB++;
                foundB.push(pairKey(a, b));
            },
            minNormSq,
        );
        expect(idxB.broadPhaseCapped).toBe(true);
        expect(selfPairsB).toBe(0);
        expect(foundB.length).toBe(new Set(foundB).size);
        expect(new Set(foundB)).toEqual(expectedB);
    });

    it('discovers pairs straddling exact Morton cell boundaries across strip indices without duplicates or self-pairs (DEF-047)', () => {
        const worldRange = WORLD_MAX - WORLD_MIN;
        const step = worldRange / 1024;
        const stripIndices = [1, 2, 17, 128, 255, 256, 511, 512, 513, 768, 1021, 1022];
        const eps = 1e-6;
        const coords: number[] = [];

        // Straddle exact X, Y, and Z cell edges with |r| >= 7000 km
        for (let s = 0; s < stripIndices.length; s++) {
            const k = stripIndices[s];
            const edge = WORLD_MIN + k * step;
            expect(quantizeAxis(edge - eps)).toBe(k - 1);
            expect(quantizeAxis(edge + eps)).toBe(k);

            const anchor = 7000 + s * 500;
            // X-axis boundary pair + exact-edge point
            coords.push(edge - eps, anchor, 0);
            coords.push(edge + eps, anchor, 0);
            coords.push(edge, anchor + 1e-9, 0);

            // Y-axis boundary pair
            coords.push(anchor, edge - eps, 100);
            coords.push(anchor, edge + eps, 100);

            // Z-axis boundary pair
            coords.push(-anchor, 100, edge - eps);
            coords.push(-anchor, 100, edge + eps);
        }

        // 8-cell 3D corner straddle around (edge(512), edge(600), edge(400))
        const ex = WORLD_MIN + 512 * step;
        const ey = WORLD_MIN + 600 * step;
        const ez = WORLD_MIN + 400 * step;
        for (const sx of [-1, 1]) {
            for (const sy of [-1, 1]) {
                for (const sz of [-1, 1]) {
                    coords.push(ex + sx * 1e-9, ey + sy * 1e-9, ez + sz * 1e-9);
                }
            }
        }

        const positions = new Float64Array(coords);
        const count = positions.length / 3;
        const minNormSq = 6000 * 6000;
        const radiusKm = 5;

        const expected = bruteForcePairs(positions, count, radiusKm, minNormSq);
        expect(expected.size).toBeGreaterThan(stripIndices.length * 4);

        const indexer = new SpatialIndexer(count);
        indexer.rebuild(positions, count, minNormSq);

        const found: string[] = [];
        indexer.forEachNeighborPair(
            positions,
            radiusKm,
            (a, b) => {
                expect(a).not.toBe(b);
                found.push(pairKey(a, b));
            },
            minNormSq,
        );

        expect(found.length).toBe(new Set(found).size);
        expect(new Set(found)).toEqual(expected);
    });

    it('handles ensureCapacity growth, shrinking, empty rebuilds, and repeated reuse without stale index corruption', () => {
        const rand = makePrng(20261219);
        const indexer = new SpatialIndexer(4);

        const makeCluster = (n: number, baseRadius: number): Float64Array => {
            const arr = new Float64Array(n * 3);
            for (let i = 0; i < n; i++) {
                arr[i * 3 + 0] = baseRadius + (rand() - 0.5) * 400;
                arr[i * 3 + 1] = (rand() - 0.5) * 400;
                arr[i * 3 + 2] = (rand() - 0.5) * 400;
            }
            return arr;
        };

        // 1. Small initial batch (4)
        const p4 = makeCluster(4, 7000);
        indexer.rebuild(p4, 4, 0);
        expect(indexer.inDomainCount).toBe(4);
        const found4: string[] = [];
        indexer.forEachNeighborPair(p4, 150, (a, b) => {
            expect(a).toBeLessThan(4);
            expect(b).toBeLessThan(4);
            found4.push(pairKey(a, b));
        });
        expect(new Set(found4)).toEqual(bruteForcePairs(p4, 4, 150, 0));

        // 2. Grow far beyond initial capacity (512) + explicit ensureCapacity(1024)
        const p512 = makeCluster(512, 7200);
        indexer.rebuild(p512, 512, 0);
        expect(indexer.inDomainCount).toBe(512);
        const found512: string[] = [];
        indexer.forEachNeighborPair(p512, 120, (a, b) => found512.push(pairKey(a, b)));
        expect(found512.length).toBe(new Set(found512).size);
        expect(new Set(found512)).toEqual(bruteForcePairs(p512, 512, 120, 0));

        indexer.ensureCapacity(1024);

        // 3. Shrink dramatically to 10 (must not leak stale indices >= 10)
        const p10 = makeCluster(10, 6900);
        indexer.rebuild(p10, 10, 0);
        expect(indexer.inDomainCount).toBe(10);
        expect(indexer.outOfDomainCount).toBe(0);
        expect(indexer.nonFiniteCount).toBe(0);
        const found10: string[] = [];
        indexer.forEachNeighborPair(p10, 200, (a, b) => {
            expect(a).toBeGreaterThanOrEqual(0);
            expect(b).toBeGreaterThanOrEqual(0);
            expect(a).toBeLessThan(10);
            expect(b).toBeLessThan(10);
            found10.push(pairKey(a, b));
        });
        expect(found10.length).toBe(new Set(found10).size);
        expect(new Set(found10)).toEqual(bruteForcePairs(p10, 10, 200, 0));

        // 4. Grow again with mixed NaN, sub-origin, and OOD entries -> diagnostics reset cleanly
        const pMixed = makeCluster(300, 7500);
        pMixed[0] = Number.NaN;
        pMixed[3] = 5000; pMixed[4] = 0; pMixed[5] = 0; // sub-origin non-zero
        pMixed[6] = 60000; pMixed[7] = 0; pMixed[8] = 0; // OOD
        const minNormSq = 6000 * 6000;
        indexer.rebuild(pMixed, 300, minNormSq);
        expect(indexer.nonFiniteCount).toBe(1);
        expect(indexer.subOriginNonZeroCount).toBe(1);
        expect(indexer.outOfDomainCount).toBe(1);
        expect(indexer.inDomainCount).toBe(297);
        const foundMixed: string[] = [];
        indexer.forEachNeighborPair(pMixed, 120, (a, b) => foundMixed.push(pairKey(a, b)), minNormSq);
        expect(foundMixed.length).toBe(new Set(foundMixed).size);
        expect(new Set(foundMixed)).toEqual(bruteForcePairs(pMixed, 300, 120, minNormSq));

        // 5. Empty rebuild resets all counts and emits zero pairs
        const pEmpty = new Float64Array(0);
        indexer.rebuild(pEmpty, 0, 0);
        expect(indexer.inDomainCount).toBe(0);
        expect(indexer.outOfDomainCount).toBe(0);
        expect(indexer.nonFiniteCount).toBe(0);
        expect(indexer.subOriginNonZeroCount).toBe(0);
        const foundEmpty: string[] = [];
        indexer.forEachNeighborPair(pEmpty, 100, (a, b) => foundEmpty.push(pairKey(a, b)));
        expect(foundEmpty).toEqual([]);
    });

    it('stepNeighborPairs yields cooperatively across multiple frameBudgetMs resume ticks without missing or duplicating pairs', () => {
        const rand = makePrng(314159);
        const count = 80;
        const pos = new Float64Array(count * 3);
        for (let i = 0; i < count - 10; i++) {
            pos[i * 3 + 0] = 6800 + (rand() - 0.5) * 900;
            pos[i * 3 + 1] = (rand() - 0.5) * 900;
            pos[i * 3 + 2] = (rand() - 0.5) * 900;
        }
        // Add boundary-band + OOD points to cover OOD cursor stages too
        for (let i = count - 10; i < count - 5; i++) {
            pos[i * 3 + 0] = 49920 + rand() * 70;
            pos[i * 3 + 1] = (rand() - 0.5) * 200;
            pos[i * 3 + 2] = (rand() - 0.5) * 200;
        }
        for (let i = count - 5; i < count; i++) {
            pos[i * 3 + 0] = 50020 + rand() * 80;
            pos[i * 3 + 1] = (rand() - 0.5) * 200;
            pos[i * 3 + 2] = (rand() - 0.5) * 200;
        }

        const indexer = new SpatialIndexer(count);
        indexer.rebuild(pos, count, 0);

        for (const radiusKm of [220, 1200]) {
            const directPairs = new Set<string>();
            indexer.forEachNeighborPair(pos, radiusKm, (a, b) => directPairs.add(pairKey(a, b)));
            expect(directPairs.size).toBeGreaterThan(20);

            // Deterministic monotonic clock: advances 1.0 ms on every performance.now() read
            let fakeNowMs = 100;
            const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => {
                fakeNowMs += 1.0;
                return fakeNowMs;
            });

            const cursor = indexer.createNeighborPairCursor(pos, radiusKm, 0);
            const steppedPairs: string[] = [];
            let selfPairs = 0;
            let yields = 0;
            let ticks = 0;
            let done = false;

            while (!done && ticks < 50000) {
                done = indexer.stepNeighborPairs(cursor, 2.0, (a, b) => {
                    if (a === b) selfPairs++;
                    steppedPairs.push(pairKey(a, b));
                });
                ticks++;
                if (!done) yields++;
            }

            nowSpy.mockRestore();

            expect(done).toBe(true);
            expect(selfPairs).toBe(0);
            expect(yields).toBeGreaterThanOrEqual(2);
            expect(steppedPairs.length).toBe(new Set(steppedPairs).size);
            expect(new Set(steppedPairs)).toEqual(directPairs);

            // Generous budgetMs (5000 ms with +0.1 ms per read) MUST finish in strictly 1 call without spurious early yield
            let generousNowMs = 100;
            const generousSpy = vi.spyOn(performance, 'now').mockImplementation(() => {
                generousNowMs += 0.1;
                return generousNowMs;
            });

            const singleCursor = indexer.createNeighborPairCursor(pos, radiusKm, 0);
            const singlePassPairs: string[] = [];
            let singleSelfPairs = 0;
            let singleTicks = 0;
            let singleDone = false;
            while (!singleDone && singleTicks < 10) {
                singleDone = indexer.stepNeighborPairs(singleCursor, 5000, (a, b) => {
                    if (a === b) singleSelfPairs++;
                    singlePassPairs.push(pairKey(a, b));
                });
                singleTicks++;
            }

            generousSpy.mockRestore();

            expect(singleDone).toBe(true);
            expect(singleSelfPairs).toBe(0);
            expect(singleTicks).toBe(1);
            expect(singlePassPairs.length).toBe(new Set(singlePassPairs).size);
            expect(new Set(singlePassPairs)).toEqual(directPairs);
        }
    });

    it('handles exact distance === radiusKm boundary, single-point rebuild, and negative OOD cursor seams', () => {
        // Exact boundary distance === radiusKm must be included (<= vs <)
        const exactPos = new Float64Array([
            7000, 0, 0,
            7050, 0, 0,
            7050.001, 0, 0,
        ]);
        const idx = new SpatialIndexer(8);
        idx.rebuild(exactPos, 3, 0);
        const exactPairs: string[] = [];
        idx.forEachNeighborPair(exactPos, 50, (a, b) => exactPairs.push(pairKey(a, b)));
        expect(exactPairs).toContain('0:1');
        expect(exactPairs).not.toContain('0:2');

        // Single-point rebuild emits zero pairs
        idx.rebuild(exactPos, 1, 0);
        const soloPairs: string[] = [];
        idx.forEachNeighborPair(exactPos, 100, (a, b) => soloPairs.push(pairKey(a, b)));
        expect(soloPairs).toEqual([]);

        // Negative-side OOD + boundary-band cursor parity
        const negOodPos = new Float64Array([
            -49960, -100, -100,
            -49990, -100, -100,
            -50020, -100, -100,
            -50050, -100, -100,
        ]);
        idx.rebuild(negOodPos, 4, 0);
        expect(idx.outOfDomainCount).toBe(2);
        const expectedNeg = bruteForcePairs(negOodPos, 4, 100, 0);
        const directNeg = new Set<string>();
        idx.forEachNeighborPair(negOodPos, 100, (a, b) => directNeg.add(pairKey(a, b)));
        expect(directNeg).toEqual(expectedNeg);

        const cur = idx.createNeighborPairCursor(negOodPos, 100, 0);
        const steppedNeg = new Set<string>();
        let done = false;
        let guard = 0;
        while (!done && guard < 100) {
            done = idx.stepNeighborPairs(cur, 10, (a, b) => steppedNeg.add(pairKey(a, b)));
            guard++;
        }
        expect(done).toBe(true);
        expect(steppedNeg).toEqual(expectedNeg);
    });

    it('exposes indexedTotal === inDomainCount + outOfDomainCount, strict ensureCapacity growth, and COARSE_CELL_SLACK > 1 (kills #79, #82, #83, #84)', () => {
        expect(COARSE_CELL_SLACK).toBeGreaterThan(1);
        expect(COARSE_CELL_SLACK).toBeCloseTo(1 + 1e-9, 12);

        const pos = new Float64Array([
            7000, 0, 0,   // in-domain
            60000, 0, 0,  // out-of-domain
        ]);
        const idx = new SpatialIndexer(4);
        idx.rebuild(pos, 2, 0);
        expect(idx.inDomainCount).toBe(1);
        expect(idx.outOfDomainCount).toBe(1);
        expect(idx.indexedTotal).toBe(idx.inDomainCount + idx.outOfDomainCount);

        // ensureCapacity(needed) when needed === capacity must NOT reallocate/double
        const initialCap = (idx as unknown as { capacity: number }).capacity;
        expect(initialCap).toBe(4);
        idx.ensureCapacity(4);
        expect((idx as unknown as { capacity: number }).capacity).toBe(4);

        // ensureCapacity(needed) when capacity < needed < capacity * 2 must double capacity (4 -> 8, NOT 5)
        idx.ensureCapacity(5);
        expect((idx as unknown as { capacity: number }).capacity).toBe(8);
    });

    it('clamps quantizeAxis beyond WORLD_MIN/WORLD_MAX, ignores extraneous bits in compactBits, and handles empty queryRange', () => {
        expect(quantizeAxis(-50001)).toBe(0);
        expect(quantizeAxis(-1e9)).toBe(0);
        expect(quantizeAxis(50001)).toBe(1023);
        expect(quantizeAxis(1e9)).toBe(1023);
        expect(quantizeAxis(-0)).toBe(quantizeAxis(0));

        // encodeMorton3 at world corners matches quantized corners
        expect(encodeMorton3(-50000, -50000, -50000)).toBe(0);
        expect(encodeMorton3(50000, 50000, 50000)).toBe(0x3fffffff);
        expect(decodeMorton3(0x3fffffff)).toEqual([1023, 1023, 1023]);
        expect(decodeMorton3(0)).toEqual([0, 0, 0]);

        // compactBits reads only bits 0, 3, 6, ..., 27
        const noise = 0b010010010010010010010010010010;
        expect(compactBits(noise)).toBe(0);
        expect(compactBits(encodeQuantizedMorton(341, 0, 0) | noise)).toBe(341);

        // queryRange with inverted bounds returns empty array cleanly
        const pos = new Float64Array([7000, 0, 0, 7010, 0, 0]);
        const idx = new SpatialIndexer(4);
        idx.rebuild(pos, 2, 0);
        const c = encodeMorton3(7000, 0, 0);
        expect(idx.queryRange(c + 1, c)).toEqual([]);
        expect(idx.queryRange(0, 0x3fffffff).length).toBe(2);
    });

    it('encodeMortonBatch matches encodeMorton3 across multiple non-zero satellite indices (kills #6)', () => {
        const positions = new Float64Array([
            7000, -1200, 3400,
            -8500, 9200, -4100,
            12345, 23456, 34567,
            -49900, 49900, 0,
        ]);
        const count = 4;
        const out = new Uint32Array(count);
        encodeMortonBatch(positions, out);
        for (let i = 0; i < count; i++) {
            const expected = encodeMorton3(
                positions[i * 3 + 0],
                positions[i * 3 + 1],
                positions[i * 3 + 2],
            );
            expect(out[i]).toBe(expected);
        }
        // Distinct positions must produce distinct Morton codes (catches index sign flip i*3-1 / i*3-2)
        expect(new Set(out).size).toBe(count);
    });

    it('includes exact distance === radiusKm pairs across OOD x boundary-band, OOD x OOD, and Branch B cursors (kills #98, #99)', () => {
        const runCursor = (idx: SpatialIndexer, pos: Float64Array, radiusKm: number): Set<string> => {
            const cursor = idx.createNeighborPairCursor(pos, radiusKm, 0);
            const found = new Set<string>();
            let done = false;
            let guard = 0;
            while (!done && guard < 10000) {
                done = idx.stepNeighborPairs(cursor, 100, (a, b) => found.add(pairKey(a, b)));
                guard++;
            }
            expect(done).toBe(true);
            return found;
        };

        // 1. Branch A (radiusKm = 50): exact distance === 50 in both OOD x boundary-band and OOD x OOD
        const posA = new Float64Array([
            49980, 0, 0,   // 0: in-domain boundary band
            50030, 0, 0,   // 1: OOD, exact dist 50 from #0
            50080, 0, 0,   // 2: OOD, exact dist 50 from #1
            50130.1, 0, 0, // 3: OOD, dist 50.1 from #2 (excluded)
        ]);
        const idxA = new SpatialIndexer(8);
        idxA.rebuild(posA, 4, 0);
        expect(idxA.inDomainCount).toBe(1);
        expect(idxA.outOfDomainCount).toBe(3);
        const curA = runCursor(idxA, posA, 50);
        expect(curA).toContain('0:1');
        expect(curA).toContain('1:2');
        expect(curA).not.toContain('2:3');

        // 2. Branch B (radiusKm = 1000 > 781.25): exact distance === 1000 for inDomain x inDomain, OOD x boundary, and OOD x OOD
        const posB = new Float64Array([
            7000, 0, 0,     // 0: in-domain
            8000, 0, 0,     // 1: in-domain, exact dist 1000 from #0
            9000.1, 0, 0,   // 2: in-domain, dist 1000.1 from #1 (excluded)
            49500, 0, 0,    // 3: in-domain boundary
            50500, 0, 0,    // 4: OOD, exact dist 1000 from #3
            51500, 0, 0,    // 5: OOD, exact dist 1000 from #4
            52500.1, 0, 0,  // 6: OOD, dist 1000.1 from #5 (excluded)
        ]);
        const idxB = new SpatialIndexer(16);
        idxB.rebuild(posB, 7, 0);
        expect(idxB.outOfDomainCount).toBe(3);
        const curB = runCursor(idxB, posB, 1000);
        expect(idxB.broadPhaseCapped).toBe(true);
        expect(curB).toContain('0:1');
        expect(curB).not.toContain('1:2');
        expect(curB).toContain('3:4');
        expect(curB).toContain('4:5');
        expect(curB).not.toContain('5:6');

        // 3. Large bipartite OOD x boundary-band (> 4096 product -> 27-neighbor hash) with exact distance === radiusKm
        const nBoundary = 70;
        const nOod = 70;
        const bigCoords = new Float64Array((nBoundary + nOod) * 3);
        for (let i = 0; i < nBoundary; i++) {
            bigCoords[i * 3 + 0] = 49975;
            bigCoords[i * 3 + 1] = i * 200;
            bigCoords[i * 3 + 2] = 0;
        }
        for (let j = 0; j < nOod; j++) {
            const idx = nBoundary + j;
            bigCoords[idx * 3 + 0] = 50025; // exact distance 50 from matching boundary point i === j
            bigCoords[idx * 3 + 1] = j * 200;
            bigCoords[idx * 3 + 2] = 0;
        }
        const bigIdx = new SpatialIndexer(nBoundary + nOod);
        bigIdx.rebuild(bigCoords, nBoundary + nOod, 0);
        const bigFound = runCursor(bigIdx, bigCoords, 50);
        for (let i = 0; i < nBoundary; i++) {
            expect(bigFound).toContain(pairKey(i, nBoundary + i));
        }
        expect(bigFound.size).toBe(nBoundary);

        // 4. Branch B with C > 256 occupied cells + exact distance === 1000 pair inside coarse hash
        const nCells = 300;
        const coarsePos = new Float64Array((nCells + 2) * 3);
        for (let i = 0; i < nCells; i++) {
            const theta = (i / nCells) * Math.PI * 2;
            const phi = Math.acos(1 - (2 * (i + 0.5)) / nCells);
            const r = 7000 + (i % 5) * 150;
            coarsePos[i * 3 + 0] = r * Math.sin(phi) * Math.cos(theta);
            coarsePos[i * 3 + 1] = r * Math.sin(phi) * Math.sin(theta);
            coarsePos[i * 3 + 2] = r * Math.cos(phi);
        }
        coarsePos[nCells * 3 + 0] = 20000;
        coarsePos[nCells * 3 + 1] = 20000;
        coarsePos[nCells * 3 + 2] = 20000;
        coarsePos[(nCells + 1) * 3 + 0] = 21000; // exact distance 1000 km
        coarsePos[(nCells + 1) * 3 + 1] = 20000;
        coarsePos[(nCells + 1) * 3 + 2] = 20000;

        const coarseIdx = new SpatialIndexer(nCells + 2);
        coarseIdx.rebuild(coarsePos, nCells + 2, 0);
        const coarseFound = runCursor(coarseIdx, coarsePos, 1000);
        expect(coarseIdx.lastCellCount).toBeGreaterThan(256);
        expect(coarseFound).toContain(pairKey(nCells, nCells + 1));
    });
});
