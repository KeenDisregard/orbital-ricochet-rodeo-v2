import { DEFAULT_POPULATION_1M_SEED, createMulberry32 } from '../math/prng';
import {
    ORB_MAX_CAPACITY,
    type OrbRecordInput,
    writeOrbRecord
} from './secularJ2GpuMirror';

const EARTH_RADIUS_KM = 6378.135;
const MIN_PERIGEE_KM = 6528.135;
const TWO_PI = Math.PI * 2;
const DEG_TO_RAD = Math.PI / 180;
const ALT_BIN_COUNT = 798; // [0] = <200 km, [1..796] = 200..40000 km (50 km), [797] = >40000 km
const INC_BIN_COUNT = 36;  // [0..35] = 0..180 deg (5 deg)

export const MASTER_ORDEM_ALT_BANDS_KM = [
    [200, 650], [650, 1100], [1100, 1600], [1600, 2000],
    [2000, 18000], [18000, 25000], [25000, 35000], [35000, 40000]
] as const;

export const MASTER_ORDEM_INC_BANDS_DEG = [
    [0, 20], [20, 40], [40, 60], [60, 80], [80, 100],
    [100, 120], [120, 140], [140, 160], [160, 180]
] as const;

// Canonical 10 physical regime component weights w_1..w_10 (sum === 1.000000 exact;
// Component 10 w_10 = 0.0365 = 0.0270 B5[0,80) + 0.0020 B5[80,100) + 0.0010 B5[100,120)
// + 0.0010 B6[80,100) + 0.0055 B7[0,80), folding the 0.0040 B5/B6 >= 80 deg crossing tail).
export const MASTER_ORDEM_10_COMPONENT_WEIGHTS = [
    0.0500, 0.5500, 0.0750, 0.0650, 0.0800,
    0.0405, 0.0200, 0.0380, 0.0450, 0.0365
] as const;

// Exact 8 x 9 = 72-cell joint (h_a_mean, inclination) probability matrix P_{r,s} (sum === 1.000000 exact).
export const MASTER_ORDEM_8X9_MATRIX = [
    [0.0010, 0.0030, 0.0290, 0.0090, 0.0210, 0.0015, 0.0005, 0.0000, 0.0000], // B1 [200, 650)    sum=0.0650
    [0.0020, 0.0050, 0.0180, 0.1550, 0.3650, 0.0300, 0.0030, 0.0015, 0.0005], // B2 [650, 1100)   sum=0.5800
    [0.0010, 0.0030, 0.0380, 0.0310, 0.0760, 0.0045, 0.0010, 0.0005, 0.0000], // B3 [1100, 1600)  sum=0.1550
    [0.0005, 0.0015, 0.0040, 0.0050, 0.0070, 0.0015, 0.0005, 0.0000, 0.0000], // B4 [1600, 2000)  sum=0.0200
    [0.0080, 0.0160, 0.0140, 0.0090, 0.0020, 0.0010, 0.0000, 0.0000, 0.0000], // B5 [2000, 18000) sum=0.0500
    [0.0075, 0.0105, 0.0320, 0.0490, 0.0010, 0.0000, 0.0000, 0.0000, 0.0000], // B6 [18000,25000) sum=0.1000
    [0.0015, 0.0015, 0.0015, 0.0010, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000], // B7 [25000,35000) sum=0.0055
    [0.0200, 0.0000, 0.0000, 0.0045, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000]  // B8 [35000,40000] sum=0.0245
] as const;

export interface MasterOrdemSynthesisResult {
    primaryOrbBuffer: Float32Array;
    phaseLoBuffer: Float32Array;
    initialMCurr: Float32Array;
    anchorPhaseF64: Float64Array;
    count: number;
    rebaseEpochMs: number;
    histAlt50km: Float64Array;
    histInc5deg: Float64Array;
    matrix72Cell: Float64Array;
    refHistAlt50km: Float64Array;
    refHistInc5deg: Float64Array;
}

export type PopulationWorkerRequest = {
    type: 'GENERATE_1M';
    requestId: number;
    count?: number;
    seed?: number;
    rebaseEpochMs: number;
};

export type PopulationWorkerResponse =
    | {
          type: 'GENERATE_1M_RESULT';
          requestId: number;
          count: number;
          rebaseEpochMs: number;
          primaryOrbBuffer: ArrayBuffer;
          phaseLoBuffer: ArrayBuffer;
          initialMCurr: ArrayBuffer;
          anchorPhaseF64: ArrayBuffer;
          histAlt50km: Float64Array;
          histInc5deg: Float64Array;
          matrix72Cell: Float64Array;
          refHistAlt50km: Float64Array;
          refHistInc5deg: Float64Array;
          workerHeapEstimateBytes: number;
      }
    | {
          type: 'GENERATE_1M_ERROR';
          requestId: number;
          message: string;
      };

const INC_SUB_WEIGHTS: ReadonlyArray<readonly [number, number, number, number]> = [
    [0.55, 0.25, 0.12, 0.08], // s=0 [0,20)
    [0.20, 0.45, 0.20, 0.15], // s=1 [20,40)
    [0.18, 0.17, 0.40, 0.25], // s=2 [40,60)
    [0.32, 0.14, 0.34, 0.20], // s=3 [60,80)
    [0.22, 0.24, 0.09, 0.45], // s=4 [80,100)
    [0.45, 0.25, 0.18, 0.12], // s=5 [100,120)
    [0.45, 0.25, 0.18, 0.12], // s=6 [120,140)
    [0.45, 0.25, 0.18, 0.12], // s=7 [140,160)
    [0.45, 0.25, 0.18, 0.12]  // s=8 [160,180]
];

function gaussian(h: number, mu: number, sigma: number): number {
    const z = (h - mu) / sigma;
    return Math.exp(-0.5 * z * z);
}

function altFineScore(row: number, hMidKm: number): number {
    switch (row) {
        case 0:
            return 0.15 + 0.35 * gaussian(hMidKm, 360, 45) + 0.85 * gaussian(hMidKm, 540, 40);
        case 1:
            return 0.10 + 1.00 * gaussian(hMidKm, 815, 65) + 0.55 * gaussian(hMidKm, 965, 55);
        case 2:
            return 0.12 + 0.80 * gaussian(hMidKm, 1185, 45) + 0.70 * gaussian(hMidKm, 1425, 55);
        case 3:
            return 1.0;
        case 4:
            return 0.35 + 0.65 * gaussian(hMidKm, 16800, 1200);
        case 5:
            return 0.10 + 0.90 * gaussian(hMidKm, 20200, 850) + 0.45 * gaussian(hMidKm, 23200, 700);
        case 6:
            return 1.0;
        case 7:
        default:
            return 0.02 + 1.00 * gaussian(hMidKm, 35850, 220);
    }
}

interface AltitudeRowMeta {
    binLo: number;
    binHi: number; // inclusive
    weights: Float64Array;
    cdf: Float64Array;
}

interface InclinationColMeta {
    binLo: number;
    weights: Float64Array;
    cdf: Float64Array;
}

const ALT_ROWS_META: AltitudeRowMeta[] = (() => {
    const metas: AltitudeRowMeta[] = [];
    for (let r = 0; r < MASTER_ORDEM_ALT_BANDS_KM.length; r++) {
        const [hMin, hMax] = MASTER_ORDEM_ALT_BANDS_KM[r];
        const binLo = Math.round((hMin - 200) / 50) + 1;
        const binHi = Math.round((hMax - 200) / 50); // inclusive (for 40000 -> bin 796)
        const len = binHi - binLo + 1;
        const weights = new Float64Array(len);
        const cdf = new Float64Array(len);
        let sum = 0;
        for (let k = 0; k < len; k++) {
            const m = binLo + k;
            const hMid = 200 + (m - 0.5) * 50;
            const s = altFineScore(r, hMid);
            weights[k] = s;
            sum += s;
        }
        let running = 0;
        for (let k = 0; k < len; k++) {
            weights[k] /= sum;
            running += weights[k];
            cdf[k] = running;
        }
        cdf[len - 1] = 1.0;
        metas.push({ binLo, binHi, weights, cdf });
    }
    return metas;
})();

const INC_COLS_META: InclinationColMeta[] = (() => {
    const metas: InclinationColMeta[] = [];
    for (let s = 0; s < MASTER_ORDEM_INC_BANDS_DEG.length; s++) {
        const raw = INC_SUB_WEIGHTS[s];
        const sum = raw[0] + raw[1] + raw[2] + raw[3];
        const weights = new Float64Array(4);
        const cdf = new Float64Array(4);
        let running = 0;
        for (let k = 0; k < 4; k++) {
            weights[k] = raw[k] / sum;
            running += weights[k];
            cdf[k] = running;
        }
        cdf[3] = 1.0;
        metas.push({ binLo: s * 4, weights, cdf });
    }
    return metas;
})();

const CELL_CDF: Float64Array = (() => {
    const cdf = new Float64Array(72);
    let running = 0;
    for (let r = 0; r < 8; r++) {
        for (let s = 0; s < 9; s++) {
            running += MASTER_ORDEM_8X9_MATRIX[r][s];
            cdf[r * 9 + s] = running;
        }
    }
    cdf[71] = 1.0;
    return cdf;
})();

function sampleCdfIndex(cdf: Float64Array, u: number): number {
    let lo = 0;
    let hi = cdf.length - 1;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (cdf[mid] <= u) {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    return lo;
}

/**
 * Exact analytical 1D marginal reference histograms for the 72-cell MASTER-8 / ORDEM 3.2
 * mixture and closed-form fine sub-bin kernels. Both sum to exact 1.000000.
 */
export function computeMasterOrdemReferenceMarginals(): {
    refHistAlt50km: Float64Array;
    refHistInc5deg: Float64Array;
} {
    const refHistAlt50km = new Float64Array(ALT_BIN_COUNT);
    const refHistInc5deg = new Float64Array(INC_BIN_COUNT);

    for (let r = 0; r < 8; r++) {
        let rowProb = 0;
        for (let s = 0; s < 9; s++) {
            rowProb += MASTER_ORDEM_8X9_MATRIX[r][s];
        }
        const meta = ALT_ROWS_META[r];
        for (let k = 0; k < meta.weights.length; k++) {
            refHistAlt50km[meta.binLo + k] = rowProb * meta.weights[k];
        }
    }

    for (let s = 0; s < 9; s++) {
        let colProb = 0;
        for (let r = 0; r < 8; r++) {
            colProb += MASTER_ORDEM_8X9_MATRIX[r][s];
        }
        const meta = INC_COLS_META[s];
        for (let k = 0; k < 4; k++) {
            refHistInc5deg[meta.binLo + k] = colProb * meta.weights[k];
        }
    }

    return { refHistAlt50km, refHistInc5deg };
}

function classifyOrbOrbitClass(row: number, ecc: number): 0 | 1 | 2 | 3 {
    if (ecc > 0.25) return 3; // HEO
    if (row <= 3) return 0;   // LEO
    if (row === 7) return 2;  // GEO
    return 1;                 // MEO
}

/**
 * Synthesize deterministic 1,000,000-object MASTER-8 / ORDEM 3.2 background orbital population
 * directly into WebGL2-ready 40 B/obj split-cycle .orb buffers + 6-float64 anchorPhaseF64.
 */
export function synthesizeMasterOrdem1M(options: {
    count?: number;
    seed?: number;
    rebaseEpochMs: number;
}): MasterOrdemSynthesisResult {
    const count = options.count ?? 1_000_000;
    const seed = options.seed ?? DEFAULT_POPULATION_1M_SEED;
    const rebaseEpochMs = options.rebaseEpochMs;

    if (!Number.isInteger(count) || count < 0 || count > 1_000_000) {
        throw new RangeError(`synthesizeMasterOrdem1M count must be an integer in [0, 1000000], got ${String(count)}`);
    }
    if (!Number.isFinite(rebaseEpochMs)) {
        throw new RangeError(`synthesizeMasterOrdem1M requires finite rebaseEpochMs, got ${String(rebaseEpochMs)}`);
    }

    const primaryOrbBuffer = new Float32Array(ORB_MAX_CAPACITY * 8);
    const primaryU32 = new Uint32Array(primaryOrbBuffer.buffer);
    const phaseLoBuffer = new Float32Array(ORB_MAX_CAPACITY * 2);
    const initialMCurr = new Float32Array(ORB_MAX_CAPACITY);
    const anchorPhaseF64 = new Float64Array(ORB_MAX_CAPACITY * 6);

    const histAlt50km = new Float64Array(ALT_BIN_COUNT);
    const histInc5deg = new Float64Array(INC_BIN_COUNT);
    const matrix72Cell = new Float64Array(72);

    const { refHistAlt50km, refHistInc5deg } = computeMasterOrdemReferenceMarginals();
    const rng = createMulberry32(seed);
    const invCount = count > 0 ? 1.0 / count : 0.0;

    const record: OrbRecordInput = {
        aKm: 7000,
        ecc: 0,
        incRad: 0,
        raan0Rad: 0,
        argp0Rad: 0,
        meanAnomaly0Rad: 0,
        orbitClass: 0,
        generation: 0,
        sourcePool: 0,
        altBin50km: 0,
        log10AreaToMass: -1.5
    };

    for (let i = 0; i < count; i++) {
        const cellIdx = sampleCdfIndex(CELL_CDF, rng.nextFloat64());
        const r = Math.floor(cellIdx / 9);
        const s = cellIdx - r * 9;

        const altMeta = ALT_ROWS_META[r];
        const altSubIdx = sampleCdfIndex(altMeta.cdf, rng.nextFloat64());
        const mAlt = altMeta.binLo + altSubIdx;
        const hLo = 200 + (mAlt - 1) * 50;
        const hKm = hLo + rng.nextFloat64() * 50.0;
        const aKm = EARTH_RADIUS_KM + hKm;

        const incMeta = INC_COLS_META[s];
        const incSubIdx = sampleCdfIndex(incMeta.cdf, rng.nextFloat64());
        const nInc = incMeta.binLo + incSubIdx;
        const incDeg = nInc * 5.0 + rng.nextFloat64() * 5.0;
        const incRad = incDeg * DEG_TO_RAD;

        const eMax = Math.max(0.0, Math.min(0.75, 1.0 - MIN_PERIGEE_KM / aKm));
        let ecc: number;
        if (r <= 3) {
            ecc = rng.nextFloat64() * Math.min(0.05, eMax);
        } else if (r === 4 && hKm >= 15800) {
            const eLo = Math.min(eMax, Math.max(0.68, 1.0 - 6828.135 / aKm));
            ecc = eLo + rng.nextFloat64() * Math.max(0, eMax - eLo);
        } else if (r === 5 && s === 3) {
            if (rng.nextFloat64() < 0.5) {
                ecc = Math.min(0.72, eMax);
            } else {
                ecc = rng.nextFloat64() * Math.min(0.02, eMax);
            }
        } else if (r === 7 && s === 3) {
            ecc = Math.min(0.27, eMax);
        } else {
            ecc = rng.nextFloat64() * Math.min(0.15, eMax);
        }

        const raan0Rad = rng.nextFloat64() * TWO_PI;
        const argp0Rad = rng.nextFloat64() * TWO_PI;
        const meanAnomaly0Rad = rng.nextFloat64() * TWO_PI;
        const log10AreaToMass = -2.2 + rng.nextFloat64() * 2.4;

        record.aKm = aKm;
        record.ecc = ecc;
        record.incRad = incRad;
        record.raan0Rad = raan0Rad;
        record.argp0Rad = argp0Rad;
        record.meanAnomaly0Rad = meanAnomaly0Rad;
        record.orbitClass = classifyOrbOrbitClass(r, ecc);
        record.generation = 0;
        record.sourcePool = 0;
        record.altBin50km = mAlt;
        record.log10AreaToMass = log10AreaToMass;

        writeOrbRecord(primaryOrbBuffer, primaryU32, phaseLoBuffer, i, record, anchorPhaseF64);
        const mCyc = meanAnomaly0Rad / TWO_PI;
        initialMCurr[i] = Math.fround(mCyc - Math.round(mCyc));

        histAlt50km[mAlt] += invCount;
        histInc5deg[nInc] += invCount;
        matrix72Cell[cellIdx] += invCount;
    }

    return {
        primaryOrbBuffer,
        phaseLoBuffer,
        initialMCurr,
        anchorPhaseF64,
        count,
        rebaseEpochMs,
        histAlt50km,
        histInc5deg,
        matrix72Cell,
        refHistAlt50km,
        refHistInc5deg
    };
}
