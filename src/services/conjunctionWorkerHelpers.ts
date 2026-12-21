import * as satellite from 'satellite.js';
import type { ExtendedSatRec, Vector3D } from '../types/aerospace';
import { normalizeCatalogKey } from '../utils/tleCatalog';
import {
    GOLDEN_INV,
    MU_WGS72,
    type ConjunctionSeverity
} from './conjunctionMath';
import {
    BRENT_TOL_SEC,
    JD_UNIX_EPOCH,
    MACRO_CHUNK_THRESHOLD_SEC,
    MACRO_WINDOW_SEC,
    MIN_PER_DAY,
    MIN_PERIGEE_KM,
    MS_PER_DAY,
    RESULT_SLAB_BYTES_PER_ALERT,
    RESULT_SLAB_STRIDE_F64,
    type AlertRecord,
    type BrentPairSample,
    type CaPackLookup,
    type ParsedCaPack,
    type RawState6
} from './conjunctionWorkerTypes';

export function severityToRank(severity: ConjunctionSeverity): 0 | 1 | 2 {
    if (severity === 'CRITICAL') return 0;
    if (severity === 'WARNING') return 1;
    return 2;
}

export function computePerigeeSpeedKmS(rec: ExtendedSatRec | null): number {
    if (!rec || !Number.isFinite(rec.no) || rec.no <= 0 || !Number.isFinite(rec.ecco)) {
        return 0;
    }
    const nRadSec = rec.no / 60;
    const a = Math.pow(MU_WGS72 / (nRadSec * nRadSec), 1 / 3);
    const e = Math.min(0.9999, Math.max(0, rec.ecco));
    const rp = Math.max(a * (1 - e), MIN_PERIGEE_KM);
    const vPerigee = Math.sqrt((MU_WGS72 * (1 + e)) / rp);
    return Number.isFinite(vPerigee) ? vPerigee : 0;
}

export function evalCaPackState(
    lookup: CaPackLookup,
    epochMs: number,
    out: RawState6
): boolean {
    const { pack, offset, count } = lookup;
    if (epochMs < pack.startTimeMs || epochMs > pack.endTimeMs) return false;
    const fIdx = (epochMs - pack.startTimeMs) / pack.intervalMs;
    const i0 = Math.floor(fIdx);
    if (i0 < 0 || i0 >= count) return false;

    const data = pack.data;
    const base0 = (offset + i0) * 6;

    if (i0 === count - 1 || fIdx - i0 < 1e-12) {
        const x = data[base0];
        const y = data[base0 + 1];
        const z = data[base0 + 2];
        const vx = data[base0 + 3];
        const vy = data[base0 + 4];
        const vz = data[base0 + 5];
        if (
            !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z) ||
            !Number.isFinite(vx) || !Number.isFinite(vy) || !Number.isFinite(vz)
        ) {
            return false;
        }
        out.x = x; out.y = y; out.z = z;
        out.vx = vx; out.vy = vy; out.vz = vz;
        return true;
    }

    const base1 = (offset + i0 + 1) * 6;
    const u = fIdx - i0;
    const u2 = u * u;
    const u3 = u2 * u;
    const h = pack.intervalSec;

    const h00 = 2 * u3 - 3 * u2 + 1;
    const h10 = (u3 - 2 * u2 + u) * h;
    const h01 = -2 * u3 + 3 * u2;
    const h11 = (u3 - u2) * h;

    const dh00 = (6 * u2 - 6 * u) / h;
    const dh10 = 3 * u2 - 4 * u + 1;
    const dh01 = (-6 * u2 + 6 * u) / h;
    const dh11 = 3 * u2 - 2 * u;

    const p0x = data[base0], p0y = data[base0 + 1], p0z = data[base0 + 2];
    const v0x = data[base0 + 3], v0y = data[base0 + 4], v0z = data[base0 + 5];
    const p1x = data[base1], p1y = data[base1 + 1], p1z = data[base1 + 2];
    const v1x = data[base1 + 3], v1y = data[base1 + 4], v1z = data[base1 + 5];

    if (
        !Number.isFinite(p0x) || !Number.isFinite(p0y) || !Number.isFinite(p0z) ||
        !Number.isFinite(v0x) || !Number.isFinite(v0y) || !Number.isFinite(v0z) ||
        !Number.isFinite(p1x) || !Number.isFinite(p1y) || !Number.isFinite(p1z) ||
        !Number.isFinite(v1x) || !Number.isFinite(v1y) || !Number.isFinite(v1z)
    ) {
        return false;
    }

    out.x = h00 * p0x + h10 * v0x + h01 * p1x + h11 * v1x;
    out.y = h00 * p0y + h10 * v0y + h01 * p1y + h11 * v1y;
    out.z = h00 * p0z + h10 * v0z + h01 * p1z + h11 * v1z;
    out.vx = dh00 * p0x + dh10 * v0x + dh01 * p1x + dh11 * v1x;
    out.vy = dh00 * p0y + dh10 * v0y + dh01 * p1y + dh11 * v1y;
    out.vz = dh00 * p0z + dh10 * v0z + dh01 * p1z + dh11 * v1z;
    return true;
}

interface SatelliteSgp4Fn {
    sgp4: (
        satrec: ExtendedSatRec,
        tsince: number
    ) => {
        position: Vector3D | boolean;
        velocity: Vector3D | boolean;
    } | null;
}

const sgp4Propagate = (satellite as unknown as SatelliteSgp4Fn).sgp4;

export function evalSgp4State(
    rec: ExtendedSatRec | null,
    epochMs: number,
    out: RawState6
): boolean {
    if (!rec) return false;
    try {
        const jd = epochMs / MS_PER_DAY + JD_UNIX_EPOCH;
        const epochFields = rec as unknown as { jdsatepoch: number; jdsatepochF?: number };
        const tsinceMin = (jd - epochFields.jdsatepoch - (epochFields.jdsatepochF ?? 0)) * MIN_PER_DAY;
        const pv = sgp4Propagate(rec, tsinceMin);
        if (!pv) return false;
        const pos = pv.position;
        const vel = pv.velocity;
        if (!pos || typeof pos === 'boolean' || !vel || typeof vel === 'boolean') {
            return false;
        }
        const x = pos.x, y = pos.y, z = pos.z;
        const vx = vel.x, vy = vel.y, vz = vel.z;
        if (
            !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z) ||
            !Number.isFinite(vx) || !Number.isFinite(vy) || !Number.isFinite(vz)
        ) {
            return false;
        }
        out.x = x; out.y = y; out.z = z;
        out.vx = vx; out.vy = vy; out.vz = vz;
        return true;
    } catch {
        return false;
    }
}

export function parseCaPackBuffer(packId: string, packVersion: number, buffer: ArrayBuffer): ParsedCaPack {
    if (buffer.byteLength < 4) {
        throw new Error(`CA pack "${packId}" truncated (${buffer.byteLength} bytes)`);
    }
    const view = new DataView(buffer);
    const headerLength = view.getUint32(0, true);
    const bodyOffset = 4 + headerLength;
    if (headerLength === 0 || bodyOffset > buffer.byteLength) {
        throw new Error(`CA pack "${packId}" invalid header length ${headerLength}`);
    }
    const headerStr = new TextDecoder('utf-8', { fatal: true }).decode(
        new Uint8Array(buffer, 4, headerLength)
    );
    const header = JSON.parse(headerStr) as {
        start_epoch?: string;
        startTime?: string;
        interval_sec?: number;
        stepSize?: number;
        precision?: string;
        stride?: number;
        satellites?: Record<string, { offset: number; count: number }>;
    };
    if (header.precision && header.precision !== 'float64') {
        throw new Error(`CA pack "${packId}" must be float64 precision, got "${header.precision}"`);
    }
    if (!header.satellites || typeof header.satellites !== 'object') {
        throw new Error(`CA pack "${packId}" missing satellites map`);
    }
    const startRaw = header.start_epoch ?? header.startTime;
    const startTimeMs = startRaw ? new Date(startRaw).getTime() : NaN;
    if (!Number.isFinite(startTimeMs)) {
        throw new Error(`CA pack "${packId}" invalid start epoch`);
    }
    const intervalSec = header.interval_sec ?? header.stepSize ?? NaN;
    if (!Number.isFinite(intervalSec) || intervalSec <= 0) {
        throw new Error(`CA pack "${packId}" invalid interval_sec`);
    }
    const bodyBytes = buffer.byteLength - bodyOffset;
    if (bodyBytes % (6 * 8) !== 0) {
        throw new Error(`CA pack "${packId}" body byte length not divisible by 48`);
    }
    const aligned =
        bodyOffset % 8 === 0
            ? new Float64Array(buffer, bodyOffset, bodyBytes / 8)
            : new Float64Array(buffer.slice(bodyOffset));

    const entries = new Map<string, { offset: number; count: number }>();
    let maxCount = 0;
    for (const [rawKey, info] of Object.entries(header.satellites)) {
        if (!info || !Number.isInteger(info.offset) || !Number.isInteger(info.count) || info.count < 1) {
            continue;
        }
        try {
            const key = normalizeCatalogKey(rawKey);
            entries.set(key, { offset: info.offset, count: info.count });
            if (info.count > maxCount) maxCount = info.count;
        } catch {
            entries.set(rawKey, { offset: info.offset, count: info.count });
            if (info.count > maxCount) maxCount = info.count;
        }
    }

    const intervalMs = intervalSec * 1000;
    const endTimeMs = startTimeMs + Math.max(0, maxCount - 1) * intervalMs;
    return {
        packId,
        packVersion,
        startTimeMs,
        endTimeMs,
        intervalMs,
        intervalSec,
        data: aligned,
        byteLength: buffer.byteLength,
        entries
    };
}

/**
 * Zero-allocation exact minimum distance of the 6-DOF cubic Hermite relative trajectory on u in [0, 1],
 * checking both endpoints u=0 and u=1 AND interior stationary roots of d/du ||p(u)||^2 = 0.
 * Writes the minimizing parameter into `outU[0]`.
 */
export function hermiteMinDistanceAndT(
    p0x: number, p0y: number, p0z: number,
    v0x: number, v0y: number, v0z: number,
    p1x: number, p1y: number, p1z: number,
    v1x: number, v1y: number, v1z: number,
    h: number,
    gateSq: number,
    outU: Float64Array
): number {
    const m0x = v0x * h, m0y = v0y * h, m0z = v0z * h;
    const m1x = v1x * h, m1y = v1y * h, m1z = v1z * h;

    // Exact cubic Bezier convex-hull AABB lower bound (provably zero false negatives):
    const third = 1 / 3;
    const b1x = p0x + m0x * third;
    const b2x = p1x - m1x * third;
    let minX = p0x < p1x ? p0x : p1x;
    let maxX = p0x > p1x ? p0x : p1x;
    if (b1x < minX) minX = b1x;
    if (b2x < minX) minX = b2x;
    if (b1x > maxX) maxX = b1x;
    if (b2x > maxX) maxX = b2x;
    const ox = minX > 0 ? minX : maxX < 0 ? -maxX : 0;
    const oxSq = ox * ox;
    if (oxSq > gateSq) return Infinity;

    const b1y = p0y + m0y * third;
    const b2y = p1y - m1y * third;
    let minY = p0y < p1y ? p0y : p1y;
    let maxY = p0y > p1y ? p0y : p1y;
    if (b1y < minY) minY = b1y;
    if (b2y < minY) minY = b2y;
    if (b1y > maxY) maxY = b1y;
    if (b2y > maxY) maxY = b2y;
    const oy = minY > 0 ? minY : maxY < 0 ? -maxY : 0;
    const oxySq = oxSq + oy * oy;
    if (oxySq > gateSq) return Infinity;

    const b1z = p0z + m0z * third;
    const b2z = p1z - m1z * third;
    let minZ = p0z < p1z ? p0z : p1z;
    let maxZ = p0z > p1z ? p0z : p1z;
    if (b1z < minZ) minZ = b1z;
    if (b2z < minZ) minZ = b2z;
    if (b1z > maxZ) maxZ = b1z;
    if (b2z > maxZ) maxZ = b2z;
    const oz = minZ > 0 ? minZ : maxZ < 0 ? -maxZ : 0;
    if (oxySq + oz * oz > gateSq) return Infinity;

    // Relative cubic coefficients: p(u) = c3*u^3 + c2*u^2 + c1*u + c0
    const c2x = -3 * p0x + 3 * p1x - 2 * m0x - m1x;
    const c2y = -3 * p0y + 3 * p1y - 2 * m0y - m1y;
    const c2z = -3 * p0z + 3 * p1z - 2 * m0z - m1z;
    const c3x = 2 * p0x - 2 * p1x + m0x + m1x;
    const c3y = 2 * p0y - 2 * p1y + m0y + m1y;
    const c3z = 2 * p0z - 2 * p1z + m0z + m1z;

    let minDistSq = p0x * p0x + p0y * p0y + p0z * p0z;
    let uMin = 0;

    const d1Sq = p1x * p1x + p1y * p1y + p1z * p1z;
    if (d1Sq < minDistSq) {
        minDistSq = d1Sq;
        uMin = 1;
    }

    let prevU = 0;
    let prevG = p0x * m0x + p0y * m0y + p0z * m0z;

    for (let s = 1; s <= 4; s++) {
        const currU = s * 0.25;
        const px = ((c3x * currU + c2x) * currU + m0x) * currU + p0x;
        const py = ((c3y * currU + c2y) * currU + m0y) * currU + p0y;
        const pz = ((c3z * currU + c2z) * currU + m0z) * currU + p0z;
        const dpx = (3 * c3x * currU + 2 * c2x) * currU + m0x;
        const dpy = (3 * c3y * currU + 2 * c2y) * currU + m0y;
        const dpz = (3 * c3z * currU + 2 * c2z) * currU + m0z;
        const currG = px * dpx + py * dpy + pz * dpz;

        if (s < 4) {
            const sampleSq = px * px + py * py + pz * pz;
            if (sampleSq < minDistSq) {
                minDistSq = sampleSq;
                uMin = currU;
            }
        }

        if (prevG < 0 && currG >= 0) {
            let lo = prevU;
            let hi = currU;
            let glo = prevG;
            for (let iter = 0; iter < 12; iter++) {
                const mid = 0.5 * (lo + hi);
                const mpx = ((c3x * mid + c2x) * mid + m0x) * mid + p0x;
                const mpy = ((c3y * mid + c2y) * mid + m0y) * mid + p0y;
                const mpz = ((c3z * mid + c2z) * mid + m0z) * mid + p0z;
                const mdpx = (3 * c3x * mid + 2 * c2x) * mid + m0x;
                const mdpy = (3 * c3y * mid + 2 * c2y) * mid + m0y;
                const mdpz = (3 * c3z * mid + 2 * c2z) * mid + m0z;
                const gmid = mpx * mdpx + mpy * mdpy + mpz * mdpz;
                if (gmid === 0) {
                    lo = mid;
                    hi = mid;
                    break;
                }
                if ((gmid < 0) === (glo < 0)) {
                    lo = mid;
                    glo = gmid;
                } else {
                    hi = mid;
                }
            }
            const uRoot = 0.5 * (lo + hi);
            const rpx = ((c3x * uRoot + c2x) * uRoot + m0x) * uRoot + p0x;
            const rpy = ((c3y * uRoot + c2y) * uRoot + m0y) * uRoot + p0y;
            const rpz = ((c3z * uRoot + c2z) * uRoot + m0z) * uRoot + p0z;
            const rootSq = rpx * rpx + rpy * rpy + rpz * rpz;
            if (rootSq < minDistSq) {
                minDistSq = rootSq;
                uMin = uRoot;
            }
        }

        prevU = currU;
        prevG = currG;
    }

    outU[0] = uMin;
    return Math.sqrt(minDistSq);
}

export function compareAlerts(a: AlertRecord, b: AlertRecord): number {
    if (a.severityRank !== b.severityRank) return a.severityRank - b.severityRank;
    if (a.missDistanceKm !== b.missDistanceKm) return a.missDistanceKm - b.missDistanceKm;
    if (a.timeToClosestSec !== b.timeToClosestSec) return a.timeToClosestSec - b.timeToClosestSec;
    if (a.primaryCatalogNo !== b.primaryCatalogNo) {
        return a.primaryCatalogNo < b.primaryCatalogNo ? -1 : 1;
    }
    if (a.secondaryCatalogNo !== b.secondaryCatalogNo) {
        return a.secondaryCatalogNo < b.secondaryCatalogNo ? -1 : 1;
    }
    return 0;
}

export function resolveMacroWindows(lookaheadSec: number): [number, number][] {
    const macroWindows: [number, number][] = [];
    if (lookaheadSec === 0) {
        macroWindows.push([0, 0]);
    } else if (lookaheadSec > MACRO_CHUNK_THRESHOLD_SEC) {
        let wStart = 0;
        while (wStart < lookaheadSec - 1e-9) {
            const wEnd = Math.min(lookaheadSec, wStart + MACRO_WINDOW_SEC);
            macroWindows.push([wStart, wEnd]);
            wStart = wEnd;
        }
    } else {
        macroWindows.push([0, lookaheadSec]);
    }
    return macroWindows;
}

export function computeHermiteMidpoints(
    knotSlab: Float64Array,
    midPosBuf: Float64Array,
    n: number,
    k0Base: number,
    k1Base: number,
    h: number
): void {
    const hScale = 0.125 * h;
    for (let i = 0; i < n; i++) {
        const a6 = k0Base + i * 6;
        const b6 = k1Base + i * 6;
        const p3 = i * 3;
        const x0 = knotSlab[a6];
        const x1 = knotSlab[b6];
        if (!Number.isFinite(x0) || !Number.isFinite(x1)) {
            midPosBuf[p3] = NaN;
            midPosBuf[p3 + 1] = NaN;
            midPosBuf[p3 + 2] = NaN;
        } else {
            midPosBuf[p3] =
                0.5 * (x0 + x1) + hScale * (knotSlab[a6 + 3] - knotSlab[b6 + 3]);
            midPosBuf[p3 + 1] =
                0.5 * (knotSlab[a6 + 1] + knotSlab[b6 + 1]) +
                hScale * (knotSlab[a6 + 4] - knotSlab[b6 + 4]);
            midPosBuf[p3 + 2] =
                0.5 * (knotSlab[a6 + 2] + knotSlab[b6 + 2]) +
                hScale * (knotSlab[a6 + 5] - knotSlab[b6 + 5]);
        }
    }
}

export function runBrentPairRefinement(
    tStartAbsSec: number,
    tEndAbsSec: number,
    tSeed: number,
    evalPair: (tAbsSec: number) => BrentPairSample | null
): { tBestSec: number; bestPt: BrentPairSample } | null {
    let a = tStartAbsSec;
    let b = tEndAbsSec;
    let x = tSeed;
    let bestPt = evalPair(x);
    if (!bestPt) return null;
    let fx = bestPt.distKm;

    let w = x;
    let v = x;
    let fw = fx;
    let fv = fx;
    let d = 0;
    let e = 0;

    for (let iter = 0; iter < 32; iter++) {
        const xm = 0.5 * (a + b);
        const tol1 = BRENT_TOL_SEC;
        const tol2 = 2 * tol1;
        if (Math.abs(x - xm) <= tol2 - 0.5 * (b - a)) break;

        let useGolden = true;
        let u = x;
        if (Math.abs(e) > tol1) {
            const r = (x - w) * (fx - fv);
            let q = (x - v) * (fx - fw);
            let p = (x - v) * q - (x - w) * r;
            q = 2 * (q - r);
            if (q > 0) p = -p;
            else q = -q;
            const etemp = e;
            e = d;
            if (
                Math.abs(p) < Math.abs(0.5 * q * etemp) &&
                p > q * (a - x) &&
                p < q * (b - x)
            ) {
                d = p / q;
                u = x + d;
                if (u - a < tol2 || b - u < tol2) {
                    d = x < xm ? tol1 : -tol1;
                }
                useGolden = false;
            }
        }

        if (useGolden) {
            e = x >= xm ? a - x : b - x;
            d = GOLDEN_INV * e;
        }

        u = Math.abs(d) >= tol1 ? x + d : x + (d >= 0 ? tol1 : -tol1);
        if (u < tStartAbsSec) u = tStartAbsSec;
        if (u > tEndAbsSec) u = tEndAbsSec;

        const uPt = evalPair(u);
        if (!uPt) break;
        const fu = uPt.distKm;

        if (fu <= fx) {
            if (u >= x) a = x;
            else b = x;
            v = w; fv = fw;
            w = x; fw = fx;
            x = u; fx = fu;
            bestPt = uPt;
        } else {
            if (u < x) a = u;
            else b = u;
            if (fu <= fw || w === x) {
                v = w; fv = fw;
                w = u; fw = fu;
            } else if (fu <= fv || v === x || v === w) {
                v = u; fv = fu;
            }
        }
    }

    return { tBestSec: x, bestPt };
}

export function packAlertsToSlab(
    bestByPair: Map<string, AlertRecord>,
    kLimit: number,
    returnSlab: ArrayBuffer
): number {
    const ranked = Array.from(bestByPair.values());
    ranked.sort(compareAlerts);

    const slabCapacity = Math.floor(returnSlab.byteLength / RESULT_SLAB_BYTES_PER_ALERT);
    const emitLimit = Math.min(
        ranked.length,
        kLimit > 0 ? kLimit : ranked.length,
        slabCapacity
    );

    const outView = new Float64Array(returnSlab);
    for (let a = 0; a < emitLimit; a++) {
        const ev = ranked[a];
        const base = a * RESULT_SLAB_STRIDE_F64;
        outView[base] = ev.primaryIndex;
        outView[base + 1] = ev.secondaryIndex;
        outView[base + 2] = ev.currentDistanceKm;
        outView[base + 3] = ev.missDistanceKm;
        outView[base + 4] = ev.timeToClosestSec;
        outView[base + 5] = ev.relativeSpeedKmS;

        outView[base + 6] = ev.pNowX;
        outView[base + 7] = ev.pNowY;
        outView[base + 8] = ev.pNowZ;
        outView[base + 9] = ev.sNowX;
        outView[base + 10] = ev.sNowY;
        outView[base + 11] = ev.sNowZ;

        outView[base + 12] = ev.pTcaX;
        outView[base + 13] = ev.pTcaY;
        outView[base + 14] = ev.pTcaZ;
        outView[base + 15] = ev.pTcaVx;
        outView[base + 16] = ev.pTcaVy;
        outView[base + 17] = ev.pTcaVz;

        outView[base + 18] = ev.sTcaX;
        outView[base + 19] = ev.sTcaY;
        outView[base + 20] = ev.sTcaZ;
        outView[base + 21] = ev.sTcaVx;
        outView[base + 22] = ev.sTcaVy;
        outView[base + 23] = ev.sTcaVz;
    }

    return emitLimit;
}
