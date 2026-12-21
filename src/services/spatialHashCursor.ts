import { CELL_SIZE_KM, WORLD_MAX, compactBits } from '../math/morton';

// IEEE-754 boundary slack widened to 1 + 1e-9 for high |coord|/radiusKm OOD safety
export const COARSE_CELL_SLACK = 1 + 1e-9;

export const FORWARD_13_OFFSETS: readonly [number, number, number][] = [
    [0, 0, 1],
    [0, 1, -1],
    [0, 1, 0],
    [0, 1, 1],
    [1, -1, -1],
    [1, -1, 0],
    [1, -1, 1],
    [1, 0, -1],
    [1, 0, 0],
    [1, 0, 1],
    [1, 1, -1],
    [1, 1, 0],
    [1, 1, 1]
];

export interface OccupiedCellRange {
    start: number;
    end: number;
    ix: number;
    iy: number;
    iz: number;
}

export interface CoarseBucket {
    bx: number;
    by: number;
    bz: number;
    items: number[];
}

export type CursorPhase =
    | 'branchA'
    | 'branchB_aabb'
    | 'branchB_hash'
    | 'ood_ood_pair'
    | 'ood_ood_hash'
    | 'ood_band_pair'
    | 'ood_band_hash'
    | 'done';

export interface NeighborPairCursor {
    phase: CursorPhase;
    positions: Float32Array | Float64Array;
    radiusKm: number;
    radiusSq: number;
    minNormSqKm: number;
    coarseCellSize: number;

    // Branch A state
    offsets: number[];
    cellStart: number;

    // Branch B (C <= 256) state
    cells: OccupiedCellRange[];
    cellU: number;

    // Branch B (C > 256) hash state
    inDomainHash: Map<string, CoarseBucket> | null;
    inDomainBuckets: CoarseBucket[];
    inDomainBucketIdx: number;

    // OOD states
    validOod: number[];
    oodI: number;
    oodHash: Map<string, CoarseBucket> | null;
    oodBuckets: CoarseBucket[];
    oodBucketIdx: number;

    // OOD x Boundary-Band states
    boundaryBand: number[];
    bandHash: Map<string, number[]> | null;
    bandOodIdx: number;
}

export function makeBaseCursor(
    positions: Float32Array | Float64Array,
    radiusKm: number,
    minNormSqKm: number
): NeighborPairCursor {
    return {
        phase: 'done',
        positions,
        radiusKm,
        radiusSq: 0,
        minNormSqKm,
        coarseCellSize: 0,
        offsets: [],
        cellStart: 0,
        cells: [],
        cellU: 0,
        inDomainHash: null,
        inDomainBuckets: [],
        inDomainBucketIdx: 0,
        validOod: [],
        oodI: 0,
        oodHash: null,
        oodBuckets: [],
        oodBucketIdx: 0,
        boundaryBand: [],
        bandHash: null,
        bandOodIdx: 0
    };
}

export function buildBranchAOffsets(rawCellStep: number, radiusSq: number): number[] {
    const offsets: number[] = [];
    for (let dx = 0; dx <= rawCellStep; dx++) {
        const minX = dx > 1 ? (dx - 1) * CELL_SIZE_KM : 0;
        for (let dy = -rawCellStep; dy <= rawCellStep; dy++) {
            if (dx === 0 && dy < 0) continue;
            const ady = dy < 0 ? -dy : dy;
            const minY = ady > 1 ? (ady - 1) * CELL_SIZE_KM : 0;
            for (let dz = -rawCellStep; dz <= rawCellStep; dz++) {
                if (dx === 0 && dy === 0 && dz <= 0) continue;
                const adz = dz < 0 ? -dz : dz;
                const minZ = adz > 1 ? (adz - 1) * CELL_SIZE_KM : 0;
                if (minX * minX + minY * minY + minZ * minZ <= radiusSq) {
                    offsets.push(dx, dy, dz);
                }
            }
        }
    }
    return offsets;
}

export function collectOccupiedCells(
    _positions: Float32Array | Float64Array,
    codes: Uint32Array,
    _indices: Uint32Array,
    inDomainCount: number
): OccupiedCellRange[] {
    const cells: OccupiedCellRange[] = [];
    let cellStart = 0;
    while (cellStart < inDomainCount) {
        const cellCode = codes[cellStart];
        let cellEnd = cellStart + 1;
        while (cellEnd < inDomainCount && codes[cellEnd] === cellCode) {
            cellEnd++;
        }
        cells.push({
            start: cellStart,
            end: cellEnd,
            ix: compactBits(cellCode),
            iy: compactBits(cellCode >>> 1),
            iz: compactBits(cellCode >>> 2)
        });
        cellStart = cellEnd;
    }
    return cells;
}

export function isValidPoint(
    positions: Float32Array | Float64Array,
    idx: number,
    minNormSqKm: number
): boolean {
    const base = idx * 3;
    const x = positions[base];
    const y = positions[base + 1];
    const z = positions[base + 2];
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
        return false;
    }
    if (minNormSqKm > 0 && x * x + y * y + z * z < minNormSqKm) {
        return false;
    }
    return true;
}

export function buildCoarseHash(
    positions: Float32Array | Float64Array,
    indices: number[],
    coarseCellSize: number
): { map: Map<string, CoarseBucket>; buckets: CoarseBucket[] } {
    const map = new Map<string, CoarseBucket>();
    for (let i = 0; i < indices.length; i++) {
        const idx = indices[i];
        const base = idx * 3;
        const bx = Math.floor(positions[base] / coarseCellSize);
        const by = Math.floor(positions[base + 1] / coarseCellSize);
        const bz = Math.floor(positions[base + 2] / coarseCellSize);
        const key = `${bx},${by},${bz}`;
        let bucket = map.get(key);
        if (!bucket) {
            bucket = { bx, by, bz, items: [] };
            map.set(key, bucket);
        }
        bucket.items.push(idx);
    }
    return { map, buckets: Array.from(map.values()) };
}

export function transitionToOodBand(
    cursor: NeighborPairCursor,
    sortedIndices: Uint32Array,
    inDomainCount: number
): void {
    if (cursor.validOod.length === 0 || inDomainCount === 0) {
        cursor.phase = 'done';
        return;
    }

    const positions = cursor.positions;
    const bandThreshold = WORLD_MAX - cursor.radiusKm;
    const boundaryBand: number[] = [];

    for (let k = 0; k < inDomainCount; k++) {
        const idx = sortedIndices[k];
        if (!isValidPoint(positions, idx, cursor.minNormSqKm)) continue;
        const base = idx * 3;
        const ax = Math.abs(positions[base]);
        const ay = Math.abs(positions[base + 1]);
        const az = Math.abs(positions[base + 2]);
        if (Math.max(ax, ay, az) >= bandThreshold) {
            boundaryBand.push(idx);
        }
    }

    cursor.boundaryBand = boundaryBand;
    if (boundaryBand.length === 0) {
        cursor.phase = 'done';
        return;
    }

    cursor.bandOodIdx = 0;
    if (cursor.validOod.length * boundaryBand.length <= 4096) {
        cursor.phase = 'ood_band_pair';
    } else {
        const bandHash = new Map<string, number[]>();
        const cs = cursor.coarseCellSize;
        for (let i = 0; i < boundaryBand.length; i++) {
            const idx = boundaryBand[i];
            const base = idx * 3;
            const bx = Math.floor(positions[base] / cs);
            const by = Math.floor(positions[base + 1] / cs);
            const bz = Math.floor(positions[base + 2] / cs);
            const key = `${bx},${by},${bz}`;
            let list = bandHash.get(key);
            if (!list) {
                list = [];
                bandHash.set(key, list);
            }
            list.push(idx);
        }
        cursor.bandHash = bandHash;
        cursor.phase = 'ood_band_hash';
    }
}

export function transitionToOodOod(
    cursor: NeighborPairCursor,
    sortedIndices: Uint32Array,
    inDomainCount: number
): void {
    if (cursor.validOod.length >= 2) {
        if (cursor.validOod.length <= 256) {
            cursor.phase = 'ood_ood_pair';
            cursor.oodI = 0;
        } else {
            const built = buildCoarseHash(cursor.positions, cursor.validOod, cursor.coarseCellSize);
            cursor.oodHash = built.map;
            cursor.oodBuckets = built.buckets;
            cursor.oodBucketIdx = 0;
            cursor.phase = 'ood_ood_hash';
        }
    } else {
        transitionToOodBand(cursor, sortedIndices, inDomainCount);
    }
}

function stepSymmetricHashBuckets(
    buckets: CoarseBucket[],
    hash: Map<string, CoarseBucket>,
    startBucketIdx: number,
    positions: Float32Array | Float64Array,
    radiusSq: number,
    budgetExceeded: () => boolean,
    onPair: (satA: number, satB: number, distSqKm: number) => void
): { nextIdx: number; yielded: boolean; checks: number } {
    let idx = startBucketIdx;
    let checks = 0;
    while (idx < buckets.length) {
        const bucket = buckets[idx];
        const items = bucket.items;

        for (let p = 0; p < items.length; p++) {
            const a = items[p];
            const a3 = a * 3;
            const ax = positions[a3];
            const ay = positions[a3 + 1];
            const az = positions[a3 + 2];
            for (let q = p + 1; q < items.length; q++) {
                const b = items[q];
                const b3 = b * 3;
                const dx = positions[b3] - ax;
                const dy = positions[b3 + 1] - ay;
                const dz = positions[b3 + 2] - az;
                const distSq = dx * dx + dy * dy + dz * dz;
                checks++;
                if (distSq <= radiusSq) {
                    onPair(a, b, distSq);
                }
            }
        }

        for (let off = 0; off < FORWARD_13_OFFSETS.length; off++) {
            const [ox, oy, oz] = FORWARD_13_OFFSETS[off];
            const neighbor = hash.get(`${bucket.bx + ox},${bucket.by + oy},${bucket.bz + oz}`);
            if (!neighbor) continue;
            const nItems = neighbor.items;
            for (let p = 0; p < items.length; p++) {
                const a = items[p];
                const a3 = a * 3;
                const ax = positions[a3];
                const ay = positions[a3 + 1];
                const az = positions[a3 + 2];
                for (let q = 0; q < nItems.length; q++) {
                    const b = nItems[q];
                    const b3 = b * 3;
                    const dx = positions[b3] - ax;
                    const dy = positions[b3 + 1] - ay;
                    const dz = positions[b3 + 2] - az;
                    const distSq = dx * dx + dy * dy + dz * dz;
                    checks++;
                    if (distSq <= radiusSq) {
                        onPair(a, b, distSq);
                    }
                }
            }
        }

        idx++;
        if (budgetExceeded()) {
            return { nextIdx: idx, yielded: true, checks };
        }
    }
    return { nextIdx: idx, yielded: false, checks };
}

/**
 * Advance Branch B (radiusKm > 781.25 km) and Out-of-Domain cross-screening phases
 * up to the caller's time budget.
 */
export function stepBranchBAndOod(
    cursor: NeighborPairCursor,
    sortedIndices: Uint32Array,
    inDomainCount: number,
    budgetExceeded: () => boolean,
    onPair: (satA: number, satB: number, distSqKm: number) => void
): { yielded: boolean; pairChecks: number } {
    const positions = cursor.positions;
    const radiusSq = cursor.radiusSq;
    const minNormSqKm = cursor.minNormSqKm;
    let pairChecks = 0;

    if (cursor.phase === 'branchB_aabb') {
        const cells = cursor.cells;
        while (cursor.cellU < cells.length) {
            const u = cursor.cellU;
            const cellU = cells[u];

            for (let p = cellU.start; p < cellU.end; p++) {
                const a = sortedIndices[p];
                if (!isValidPoint(positions, a, minNormSqKm)) continue;
                const a3 = a * 3;
                const ax = positions[a3];
                const ay = positions[a3 + 1];
                const az = positions[a3 + 2];

                for (let q = p + 1; q < cellU.end; q++) {
                    const b = sortedIndices[q];
                    if (!isValidPoint(positions, b, minNormSqKm)) continue;
                    const b3 = b * 3;
                    const dx = positions[b3] - ax;
                    const dy = positions[b3 + 1] - ay;
                    const dz = positions[b3 + 2] - az;
                    const distSq = dx * dx + dy * dy + dz * dz;
                    pairChecks++;
                    if (distSq <= radiusSq) {
                        onPair(a, b, distSq);
                    }
                }
            }

            for (let v = u + 1; v < cells.length; v++) {
                const cellV = cells[v];
                const dcx = Math.abs(cellV.ix - cellU.ix);
                const dcy = Math.abs(cellV.iy - cellU.iy);
                const dcz = Math.abs(cellV.iz - cellU.iz);
                const minX = dcx > 1 ? (dcx - 1) * CELL_SIZE_KM : 0;
                const minY = dcy > 1 ? (dcy - 1) * CELL_SIZE_KM : 0;
                const minZ = dcz > 1 ? (dcz - 1) * CELL_SIZE_KM : 0;
                if (minX * minX + minY * minY + minZ * minZ > radiusSq) {
                    continue;
                }

                for (let p = cellU.start; p < cellU.end; p++) {
                    const a = sortedIndices[p];
                    if (!isValidPoint(positions, a, minNormSqKm)) continue;
                    const a3 = a * 3;
                    const ax = positions[a3];
                    const ay = positions[a3 + 1];
                    const az = positions[a3 + 2];

                    for (let q = cellV.start; q < cellV.end; q++) {
                        const b = sortedIndices[q];
                        if (!isValidPoint(positions, b, minNormSqKm)) continue;
                        const b3 = b * 3;
                        const dx = positions[b3] - ax;
                        const dy = positions[b3 + 1] - ay;
                        const dz = positions[b3 + 2] - az;
                        const distSq = dx * dx + dy * dy + dz * dz;
                        pairChecks++;
                        if (distSq <= radiusSq) {
                            onPair(a, b, distSq);
                        }
                    }
                }
            }

            cursor.cellU++;
            if (budgetExceeded()) return { yielded: true, pairChecks };
        }
        transitionToOodOod(cursor, sortedIndices, inDomainCount);
    } else if (cursor.phase === 'branchB_hash') {
        const res = stepSymmetricHashBuckets(
            cursor.inDomainBuckets,
            cursor.inDomainHash!,
            cursor.inDomainBucketIdx,
            positions,
            radiusSq,
            budgetExceeded,
            onPair
        );
        cursor.inDomainBucketIdx = res.nextIdx;
        pairChecks += res.checks;
        if (res.yielded) return { yielded: true, pairChecks };
        transitionToOodOod(cursor, sortedIndices, inDomainCount);
    } else if (cursor.phase === 'ood_ood_pair') {
        const ood = cursor.validOod;
        while (cursor.oodI < ood.length) {
            const a = ood[cursor.oodI];
            const a3 = a * 3;
            const ax = positions[a3];
            const ay = positions[a3 + 1];
            const az = positions[a3 + 2];
            for (let j = cursor.oodI + 1; j < ood.length; j++) {
                const b = ood[j];
                const b3 = b * 3;
                const dx = positions[b3] - ax;
                const dy = positions[b3 + 1] - ay;
                const dz = positions[b3 + 2] - az;
                const distSq = dx * dx + dy * dy + dz * dz;
                pairChecks++;
                if (distSq <= radiusSq) {
                    onPair(a, b, distSq);
                }
            }
            cursor.oodI++;
            if (budgetExceeded()) return { yielded: true, pairChecks };
        }
        transitionToOodBand(cursor, sortedIndices, inDomainCount);
    } else if (cursor.phase === 'ood_ood_hash') {
        const res = stepSymmetricHashBuckets(
            cursor.oodBuckets,
            cursor.oodHash!,
            cursor.oodBucketIdx,
            positions,
            radiusSq,
            budgetExceeded,
            onPair
        );
        cursor.oodBucketIdx = res.nextIdx;
        pairChecks += res.checks;
        if (res.yielded) return { yielded: true, pairChecks };
        transitionToOodBand(cursor, sortedIndices, inDomainCount);
    } else if (cursor.phase === 'ood_band_pair') {
        const ood = cursor.validOod;
        const band = cursor.boundaryBand;
        while (cursor.bandOodIdx < ood.length) {
            const a = ood[cursor.bandOodIdx];
            const a3 = a * 3;
            const ax = positions[a3];
            const ay = positions[a3 + 1];
            const az = positions[a3 + 2];
            for (let j = 0; j < band.length; j++) {
                const b = band[j];
                const b3 = b * 3;
                const dx = positions[b3] - ax;
                const dy = positions[b3 + 1] - ay;
                const dz = positions[b3 + 2] - az;
                const distSq = dx * dx + dy * dy + dz * dz;
                pairChecks++;
                if (distSq <= radiusSq) {
                    onPair(a, b, distSq);
                }
            }
            cursor.bandOodIdx++;
            if (budgetExceeded()) return { yielded: true, pairChecks };
        }
        cursor.phase = 'done';
    } else if (cursor.phase === 'ood_band_hash') {
        const ood = cursor.validOod;
        const bandHash = cursor.bandHash!;
        const cs = cursor.coarseCellSize;
        while (cursor.bandOodIdx < ood.length) {
            const a = ood[cursor.bandOodIdx];
            const a3 = a * 3;
            const ax = positions[a3];
            const ay = positions[a3 + 1];
            const az = positions[a3 + 2];
            const bx = Math.floor(ax / cs);
            const by = Math.floor(ay / cs);
            const bz = Math.floor(az / cs);

            // Bipartite join MUST query ALL 27 neighbor buckets {-1, 0, +1}^3
            for (let dx = -1; dx <= 1; dx++) {
                for (let dy = -1; dy <= 1; dy++) {
                    for (let dz = -1; dz <= 1; dz++) {
                        const bucket = bandHash.get(`${bx + dx},${by + dy},${bz + dz}`);
                        if (!bucket) continue;
                        for (let j = 0; j < bucket.length; j++) {
                            const b = bucket[j];
                            const b3 = b * 3;
                            const px = positions[b3] - ax;
                            const py = positions[b3 + 1] - ay;
                            const pz = positions[b3 + 2] - az;
                            const distSq = px * px + py * py + pz * pz;
                            pairChecks++;
                            if (distSq <= radiusSq) {
                                onPair(a, b, distSq);
                            }
                        }
                    }
                }
            }

            cursor.bandOodIdx++;
            if (budgetExceeded()) return { yielded: true, pairChecks };
        }
        cursor.phase = 'done';
    }

    return { yielded: false, pairChecks };
}
