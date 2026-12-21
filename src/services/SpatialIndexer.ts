/**
 * Spatial Indexer for Linear Octree & Out-of-Domain Float64 Broad-Phase Screening
 *
 * Features:
 * - 4-stage rebuild guard (finite -> per-point minNormSqKm -> OOD segregation -> Morton LSD radix sort)
 * - Cache-local dense codes/indices 3-pass 10-bit LSD radix sort with L1 LUT
 * - Branch A (radiusKm <= 781.25 km, cellStep <= 8): exact half-space Morton cell sweep
 * - Branch B (radiusKm > 781.25 km) & OOD cross-screening delegated to spatialHashCursor
 */

import {
    CELL_SIZE_KM,
    MAX_COORD,
    WORLD_MAX,
    WORLD_MIN,
    compactBits,
    encodeQuantizedMorton
} from '../math/morton';
import {
    COARSE_CELL_SLACK,
    buildBranchAOffsets,
    buildCoarseHash,
    collectOccupiedCells,
    isValidPoint,
    makeBaseCursor,
    stepBranchBAndOod,
    transitionToOodOod,
    type CursorPhase,
    type NeighborPairCursor
} from './spatialHashCursor';

export type { NeighborPairCursor };

// 4 KB L1-resident lookup table mapping 10-bit coordinate [0..1023] -> 30-bit expanded bits
const EXPAND_BITS_LUT = new Uint32Array(1024);
for (let i = 0; i < 1024; i++) {
    let x = i;
    x = (x | (x << 16)) & 0x030000FF;
    x = (x | (x << 8)) & 0x0300F00F;
    x = (x | (x << 4)) & 0x030C30C3;
    x = (x | (x << 2)) & 0x09249249;
    EXPAND_BITS_LUT[i] = x;
}

export class SpatialIndexer {
    private capacity: number;
    public codes: Uint32Array;
    private indices: Uint32Array;
    public count: number;

    // Public diagnostics
    public outOfDomainCount = 0;
    public nonFiniteCount = 0;
    public subOriginNonZeroCount = 0;
    public broadPhaseCapped = false;
    public lastCellCount = 0;
    public lastPairCheckCount = 0;
    public inDomainCount = 0;

    private outOfDomainIndices: number[] = [];

    // Pre-allocated LSD Radix Sort buffers
    private _tempCodes: Uint32Array;
    private _tempIndices: Uint32Array;
    private _hist0: Uint32Array;
    private _hist1: Uint32Array;
    private _hist2: Uint32Array;

    constructor(capacity: number) {
        const cap = Math.max(1, capacity);
        this.capacity = cap;
        this.codes = new Uint32Array(cap);
        this.indices = new Uint32Array(cap);
        this.count = 0;

        this._tempCodes = new Uint32Array(cap);
        this._tempIndices = new Uint32Array(cap);
        this._hist0 = new Uint32Array(1024);
        this._hist1 = new Uint32Array(1024);
        this._hist2 = new Uint32Array(1024);
    }

    public get indexedTotal(): number {
        return this.inDomainCount + this.outOfDomainCount;
    }

    ensureCapacity(needed: number): void {
        if (needed <= this.capacity) return;
        const nextCap = Math.max(needed, this.capacity * 2);
        this.capacity = nextCap;
        this.codes = new Uint32Array(nextCap);
        this.indices = new Uint32Array(nextCap);
        this._tempCodes = new Uint32Array(nextCap);
        this._tempIndices = new Uint32Array(nextCap);
    }

    /**
     * Rebuild the spatial index with strict 4-stage filtering:
     * 1. Finite guard
     * 2. Per-point minNormSqKm origin guard
     * 3. Out-of-domain (max(|x|,|y|,|z|) > WORLD_MAX) segregation
     * 4. Dense in-cube 30-bit Morton encoding + cache-local 3-pass 10-bit LSD radix sort
     */
    rebuild(
        positions: Float32Array | Float64Array,
        count: number | null = null,
        minNormSqKm: number = 0
    ): void {
        const n = count ?? Math.floor(positions.length / 3);
        this.ensureCapacity(n);

        this.outOfDomainCount = 0;
        this.nonFiniteCount = 0;
        this.subOriginNonZeroCount = 0;
        this.inDomainCount = 0;
        this.outOfDomainIndices.length = 0;

        const codes = this.codes;
        const indices = this.indices;
        const hist0 = this._hist0;
        const hist1 = this._hist1;
        const hist2 = this._hist2;
        hist0.fill(0);
        hist1.fill(0);
        hist2.fill(0);

        const invCellSize = 1 / CELL_SIZE_KM;
        const lut = EXPAND_BITS_LUT;
        let inDom = 0;
        let nonFinite = 0;
        let subOriginNonZero = 0;
        let identityIndices = true;

        if (minNormSqKm <= 0) {
            for (let i = 0, base = 0; i < n; i++, base += 3) {
                const x = positions[base];
                const y = positions[base + 1];
                const z = positions[base + 2];
                const fx = (x - WORLD_MIN) * invCellSize;
                const fy = (y - WORLD_MIN) * invCellSize;
                const fz = (z - WORLD_MIN) * invCellSize;

                if (fx >= 0 && fx < 1024 && fy >= 0 && fy < 1024 && fz >= 0 && fz < 1024) {
                    let cx = fx | 0;
                    if (WORLD_MIN + cx * CELL_SIZE_KM > x) cx--;
                    let cy = fy | 0;
                    if (WORLD_MIN + cy * CELL_SIZE_KM > y) cy--;
                    let cz = fz | 0;
                    if (WORLD_MIN + cz * CELL_SIZE_KM > z) cz--;

                    const code = (lut[cz] << 2) | (lut[cy] << 1) | lut[cx];
                    codes[inDom] = code;
                    if (!identityIndices) indices[inDom] = i;
                    inDom++;
                    hist0[code & 0x3FF]++;
                    hist1[(code >>> 10) & 0x3FF]++;
                    hist2[code >>> 20]++;
                } else if (
                    x >= WORLD_MIN && x <= WORLD_MAX &&
                    y >= WORLD_MIN && y <= WORLD_MAX &&
                    z >= WORLD_MIN && z <= WORLD_MAX
                ) {
                    let cx = fx | 0;
                    if (WORLD_MIN + cx * CELL_SIZE_KM > x) cx--;
                    if (cx > MAX_COORD) cx = MAX_COORD;
                    let cy = fy | 0;
                    if (WORLD_MIN + cy * CELL_SIZE_KM > y) cy--;
                    if (cy > MAX_COORD) cy = MAX_COORD;
                    let cz = fz | 0;
                    if (WORLD_MIN + cz * CELL_SIZE_KM > z) cz--;
                    if (cz > MAX_COORD) cz = MAX_COORD;

                    const code = (lut[cz] << 2) | (lut[cy] << 1) | lut[cx];
                    codes[inDom] = code;
                    if (!identityIndices) indices[inDom] = i;
                    inDom++;
                    hist0[code & 0x3FF]++;
                    hist1[(code >>> 10) & 0x3FF]++;
                    hist2[code >>> 20]++;
                } else {
                    if (identityIndices) {
                        for (let k = 0; k < inDom; k++) indices[k] = k;
                        identityIndices = false;
                    }
                    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
                        nonFinite++;
                    } else {
                        this.outOfDomainIndices.push(i);
                    }
                }
            }
        } else {
            for (let i = 0, base = 0; i < n; i++, base += 3) {
                const x = positions[base];
                const y = positions[base + 1];
                const z = positions[base + 2];

                if (
                    x >= WORLD_MIN && x <= WORLD_MAX &&
                    y >= WORLD_MIN && y <= WORLD_MAX &&
                    z >= WORLD_MIN && z <= WORLD_MAX
                ) {
                    const rSq = x * x + y * y + z * z;
                    if (rSq < minNormSqKm) {
                        if (rSq > 0) subOriginNonZero++;
                        if (identityIndices) {
                            for (let k = 0; k < inDom; k++) indices[k] = k;
                            identityIndices = false;
                        }
                        continue;
                    }

                    let cx = ((x - WORLD_MIN) * invCellSize) | 0;
                    if (WORLD_MIN + cx * CELL_SIZE_KM > x) cx--;
                    if (cx > MAX_COORD) cx = MAX_COORD;
                    let cy = ((y - WORLD_MIN) * invCellSize) | 0;
                    if (WORLD_MIN + cy * CELL_SIZE_KM > y) cy--;
                    if (cy > MAX_COORD) cy = MAX_COORD;
                    let cz = ((z - WORLD_MIN) * invCellSize) | 0;
                    if (WORLD_MIN + cz * CELL_SIZE_KM > z) cz--;
                    if (cz > MAX_COORD) cz = MAX_COORD;

                    const code = (lut[cz] << 2) | (lut[cy] << 1) | lut[cx];
                    codes[inDom] = code;
                    if (!identityIndices) indices[inDom] = i;
                    inDom++;
                    hist0[code & 0x3FF]++;
                    hist1[(code >>> 10) & 0x3FF]++;
                    hist2[code >>> 20]++;
                } else {
                    if (identityIndices) {
                        for (let k = 0; k < inDom; k++) indices[k] = k;
                        identityIndices = false;
                    }
                    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
                        nonFinite++;
                        continue;
                    }
                    const rSq = x * x + y * y + z * z;
                    if (rSq < minNormSqKm) {
                        if (rSq > 0) subOriginNonZero++;
                        continue;
                    }
                    this.outOfDomainIndices.push(i);
                }
            }
        }

        this.nonFiniteCount = nonFinite;
        this.subOriginNonZeroCount = subOriginNonZero;
        this.outOfDomainCount = this.outOfDomainIndices.length;
        this.inDomainCount = inDom;
        this.count = inDom;

        if (inDom > 1) {
            this._radixSort(identityIndices);
        } else if (inDom === 1 && identityIndices) {
            indices[0] = 0;
        }
    }

    private _radixPassIdentity(
        srcCodes: Uint32Array,
        dstCodes: Uint32Array,
        dstIndices: Uint32Array,
        histogram: Uint32Array,
        n: number,
        shift: number
    ): boolean {
        let sum = 0;
        for (let i = 0; i < 1024; i++) {
            const c = histogram[i];
            if (c === n) return false;
            histogram[i] = sum;
            sum += c;
        }
        for (let i = 0; i < n; i++) {
            const code = srcCodes[i];
            const dest = histogram[(code >>> shift) & 0x3FF]++;
            dstCodes[dest] = code;
            dstIndices[dest] = i;
        }
        return true;
    }

    private _radixPass(
        srcCodes: Uint32Array,
        srcIndices: Uint32Array,
        dstCodes: Uint32Array,
        dstIndices: Uint32Array,
        histogram: Uint32Array,
        n: number,
        shift: number
    ): boolean {
        let sum = 0;
        for (let i = 0; i < 1024; i++) {
            const c = histogram[i];
            if (c === n) return false;
            histogram[i] = sum;
            sum += c;
        }
        for (let i = 0; i < n; i++) {
            const code = srcCodes[i];
            const dest = histogram[(code >>> shift) & 0x3FF]++;
            dstCodes[dest] = code;
            dstIndices[dest] = srcIndices[i];
        }
        return true;
    }

    private _radixSort(identityIndices: boolean): void {
        const n = this.count;
        let srcCodes = this.codes;
        let srcIndices = this.indices;
        let dstCodes = this._tempCodes;
        let dstIndices = this._tempIndices;
        let isIdentity = identityIndices;

        const ran0 = isIdentity
            ? this._radixPassIdentity(srcCodes, dstCodes, dstIndices, this._hist0, n, 0)
            : this._radixPass(srcCodes, srcIndices, dstCodes, dstIndices, this._hist0, n, 0);
        if (ran0) {
            const tmpC = srcCodes; srcCodes = dstCodes; dstCodes = tmpC;
            const tmpI = srcIndices; srcIndices = dstIndices; dstIndices = tmpI;
            isIdentity = false;
        }

        const ran1 = isIdentity
            ? this._radixPassIdentity(srcCodes, dstCodes, dstIndices, this._hist1, n, 10)
            : this._radixPass(srcCodes, srcIndices, dstCodes, dstIndices, this._hist1, n, 10);
        if (ran1) {
            const tmpC = srcCodes; srcCodes = dstCodes; dstCodes = tmpC;
            const tmpI = srcIndices; srcIndices = dstIndices; dstIndices = tmpI;
            isIdentity = false;
        }

        const ran2 = isIdentity
            ? this._radixPassIdentity(srcCodes, dstCodes, dstIndices, this._hist2, n, 20)
            : this._radixPass(srcCodes, srcIndices, dstCodes, dstIndices, this._hist2, n, 20);
        if (ran2) {
            const tmpC = srcCodes; srcCodes = dstCodes; dstCodes = tmpC;
            const tmpI = srcIndices; srcIndices = dstIndices; dstIndices = tmpI;
            isIdentity = false;
        }

        if (isIdentity) {
            for (let i = 0; i < n; i++) srcIndices[i] = i;
        }

        this.codes = srcCodes;
        this.indices = srcIndices;
        this._tempCodes = dstCodes;
        this._tempIndices = dstIndices;
    }

    lowerBoundCode(targetCode: number): number {
        const codes = this.codes;
        let lo = 0;
        let hi = this.count;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (codes[mid] < targetCode) {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        return lo;
    }

    queryRange(codeMin: number, codeMax: number): number[] {
        const result: number[] = [];
        const codes = this.codes;
        const indices = this.indices;
        const lo = this.lowerBoundCode(codeMin);

        for (let i = lo; i < this.count; i++) {
            if (codes[i] > codeMax) break;
            result.push(indices[i]);
        }

        return result;
    }

    createNeighborPairCursor(
        positions: Float32Array | Float64Array,
        radiusKm: number,
        minNormSqKm: number = 0
    ): NeighborPairCursor {
        this.lastCellCount = 0;
        this.lastPairCheckCount = 0;

        const totalValid = this.inDomainCount + this.outOfDomainIndices.length;
        const cursor = makeBaseCursor(positions, radiusKm, minNormSqKm);

        if (totalValid < 2 || !Number.isFinite(radiusKm) || radiusKm <= 0) {
            this.broadPhaseCapped = false;
            return cursor;
        }

        const radiusSq = radiusKm * radiusKm;
        const rawCellStep = Math.max(1, Math.ceil(radiusKm / CELL_SIZE_KM));
        const coarseCellSize = radiusKm * COARSE_CELL_SLACK;
        this.broadPhaseCapped = rawCellStep > 8;

        const validOod: number[] = [];
        for (let i = 0; i < this.outOfDomainIndices.length; i++) {
            const idx = this.outOfDomainIndices[i];
            if (isValidPoint(positions, idx, minNormSqKm)) {
                validOod.push(idx);
            }
        }

        cursor.radiusSq = radiusSq;
        cursor.coarseCellSize = coarseCellSize;
        cursor.validOod = validOod;

        if (this.inDomainCount < 2) {
            transitionToOodOod(cursor, this.indices, this.inDomainCount);
            return cursor;
        }

        if (rawCellStep <= 8) {
            cursor.offsets = buildBranchAOffsets(rawCellStep, radiusSq);
            cursor.cellStart = 0;
            cursor.phase = 'branchA';
        } else {
            const cells = collectOccupiedCells(positions, this.codes, this.indices, this.inDomainCount);
            this.lastCellCount = cells.length;
            if (cells.length <= 256) {
                cursor.cells = cells;
                cursor.cellU = 0;
                cursor.phase = 'branchB_aabb';
            } else {
                const validInDomain: number[] = [];
                for (let k = 0; k < this.inDomainCount; k++) {
                    const idx = this.indices[k];
                    if (isValidPoint(positions, idx, minNormSqKm)) {
                        validInDomain.push(idx);
                    }
                }
                const built = buildCoarseHash(positions, validInDomain, coarseCellSize);
                cursor.inDomainHash = built.map;
                cursor.inDomainBuckets = built.buckets;
                cursor.inDomainBucketIdx = 0;
                cursor.phase = 'branchB_hash';
            }
        }

        return cursor;
    }

    stepNeighborPairs(
        cursor: NeighborPairCursor,
        budgetMs: number,
        onPair: (satA: number, satB: number, distSqKm: number) => void
    ): boolean {
        if (cursor.phase === 'done') return true;

        const useBudget = Number.isFinite(budgetMs) && budgetMs >= 0;
        const startMs = useBudget ? performance.now() : 0;
        const positions = cursor.positions;
        const radiusSq = cursor.radiusSq;
        const minNormSqKm = cursor.minNormSqKm;
        const n = this.inDomainCount;
        const budgetExceeded = (): boolean => useBudget && (performance.now() - startMs) >= budgetMs;

        while ((cursor.phase as CursorPhase) !== 'done') {
            if (cursor.phase === 'branchA') {
                const offsets = cursor.offsets;
                const codes = this.codes;
                const indices = this.indices;
                while (cursor.cellStart < n) {
                    const cellStart = cursor.cellStart;
                    const cellCode = codes[cellStart];
                    let cellEnd = cellStart + 1;
                    while (cellEnd < n && codes[cellEnd] === cellCode) {
                        cellEnd++;
                    }
                    this.lastCellCount++;

                    for (let p = cellStart; p < cellEnd; p++) {
                        const a = indices[p];
                        if (!isValidPoint(positions, a, minNormSqKm)) continue;
                        const a3 = a * 3;
                        const ax = positions[a3];
                        const ay = positions[a3 + 1];
                        const az = positions[a3 + 2];

                        for (let q = p + 1; q < cellEnd; q++) {
                            const b = indices[q];
                            if (!isValidPoint(positions, b, minNormSqKm)) continue;
                            const b3 = b * 3;
                            const dx = positions[b3] - ax;
                            const dy = positions[b3 + 1] - ay;
                            const dz = positions[b3 + 2] - az;
                            const distSq = dx * dx + dy * dy + dz * dz;
                            this.lastPairCheckCount++;
                            if (distSq <= radiusSq) {
                                onPair(a, b, distSq);
                            }
                        }
                    }

                    // Decode quantized cell coordinates directly from cellCode so Branch A
                    // matches rebuild() bit-for-bit even on float64 boundary strips.
                    const ix = compactBits(cellCode);
                    const iy = compactBits(cellCode >>> 1);
                    const iz = compactBits(cellCode >>> 2);

                    for (let k = 0; k < offsets.length; k += 3) {
                        const nx = ix + offsets[k];
                        const ny = iy + offsets[k + 1];
                        const nz = iz + offsets[k + 2];
                        if (nx < 0 || nx > MAX_COORD || ny < 0 || ny > MAX_COORD || nz < 0 || nz > MAX_COORD) {
                            continue;
                        }

                        const neighborCode = encodeQuantizedMorton(nx, ny, nz);
                        const nStart = this.lowerBoundCode(neighborCode);
                        if (nStart >= n || codes[nStart] !== neighborCode) {
                            continue;
                        }

                        let nEnd = nStart + 1;
                        while (nEnd < n && codes[nEnd] === neighborCode) {
                            nEnd++;
                        }

                        for (let p = cellStart; p < cellEnd; p++) {
                            const a = indices[p];
                            if (!isValidPoint(positions, a, minNormSqKm)) continue;
                            const a3 = a * 3;
                            const ax = positions[a3];
                            const ay = positions[a3 + 1];
                            const az = positions[a3 + 2];

                            for (let q = nStart; q < nEnd; q++) {
                                const b = indices[q];
                                if (!isValidPoint(positions, b, minNormSqKm)) continue;
                                const b3 = b * 3;
                                const dx = positions[b3] - ax;
                                const dy = positions[b3 + 1] - ay;
                                const dz = positions[b3 + 2] - az;
                                const distSq = dx * dx + dy * dy + dz * dz;
                                this.lastPairCheckCount++;
                                if (distSq <= radiusSq) {
                                    onPair(a, b, distSq);
                                }
                            }
                        }
                    }

                    cursor.cellStart = cellEnd;
                    if (budgetExceeded()) return false;
                }
                transitionToOodOod(cursor, this.indices, this.inDomainCount);
            } else {
                const res = stepBranchBAndOod(cursor, this.indices, n, budgetExceeded, onPair);
                this.lastPairCheckCount += res.pairChecks;
                if (res.yielded) return false;
            }
        }

        return true;
    }

    forEachNeighborPair(
        positions: Float32Array | Float64Array,
        radiusKm: number,
        onPair: (satA: number, satB: number, distSqKm: number) => void,
        minNormSqKm: number = 0
    ): void {
        const cursor = this.createNeighborPairCursor(positions, radiusKm, minNormSqKm);
        this.stepNeighborPairs(cursor, Infinity, onPair);
    }

    getCode(sortedPos: number): number {
        return this.codes[sortedPos];
    }

    getSortedIndex(sortedPos: number): number {
        return this.indices[sortedPos];
    }
}
