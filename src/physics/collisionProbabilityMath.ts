import type { Matrix3x3, Vec3Tuple } from '../types/aerospace';

export const SQRT_2 = Math.SQRT2;
export const SQRT_PI = Math.sqrt(Math.PI);
export const INV_SQRT_8PI = 1.0 / Math.sqrt(8.0 * Math.PI);
export const INV_SQRT_2PI = 1.0 / Math.sqrt(2.0 * Math.PI);
export const MIN_EIGENVALUE_KM2 = 1e-12;
export const GOLDEN_RATIO_INV = (Math.sqrt(5) - 1) * 0.5;

// =============================================================================
// Dedicated Double-Precision Cody (1969) erf64 / erfc64 (<= 1e-15 rel error)
// Deliberately standalone: never imports prng.ts's 1.5e-7 erfApprox.
// =============================================================================
const CODY_A = [
    3.16112374387056560e00, 1.13864154151050156e02,
    3.77485237685302021e02, 3.20937758913846947e03,
    1.85777706184603153e-1
];
const CODY_B = [
    2.36012909523441209e01, 2.44024637934444173e02,
    1.28261652607737228e03, 2.84423683343917062e03
];
const CODY_C = [
    5.64188496988670089e-1, 8.88314979438837594e00,
    6.61191906371416295e01, 2.98635138197400131e02,
    8.81952221241769090e02, 1.71204761263407058e03,
    2.05107837782607147e03, 1.23033935479799725e03,
    2.15311535474403846e-8
];
const CODY_D = [
    1.57449261107098347e01, 1.17693950891312499e02,
    5.37181101862009858e02, 1.62138957456669019e03,
    3.29079923573345963e03, 4.36261909014324716e03,
    3.43936767414372164e03, 1.23033935480374942e03
];
const CODY_P = [
    3.05326634961232344e-1, 3.60344899949804439e-1,
    1.25781726111229246e-1, 1.60837851487422766e-2,
    6.58749161529837803e-4, 1.63153871373020978e-2
];
const CODY_Q = [
    2.56852019228982242e00, 1.87295284992346047e00,
    5.27905102951428412e-1, 6.05183413124413191e-2,
    2.33520497626869185e-3
];
const SQRPI = 5.6418958354775628695e-1; // 1 / sqrt(pi)
const XBIG = 26.543;
const THRESH = 0.46875;

function calerf(x: number, jint: 0 | 1): number {
    const y = Math.abs(x);
    let result: number;

    if (y <= THRESH) {
        const ysq = y > 1.11e-16 ? y * y : 0.0;
        let xnum = CODY_A[4] * ysq;
        let xden = ysq;
        for (let i = 0; i < 3; i++) {
            xnum = (xnum + CODY_A[i]) * ysq;
            xden = (xden + CODY_B[i]) * ysq;
        }
        result = x * (xnum + CODY_A[3]) / (xden + CODY_B[3]);
        if (jint !== 0) {
            result = 1.0 - result;
        }
    } else if (y <= 4.0) {
        let xnum = CODY_C[8] * y;
        let xden = y;
        for (let i = 0; i < 7; i++) {
            xnum = (xnum + CODY_C[i]) * y;
            xden = (xden + CODY_D[i]) * y;
        }
        result = (xnum + CODY_C[7]) / (xden + CODY_D[7]);
        const ysq = Math.trunc(y * 16.0) / 16.0;
        const del = (y - ysq) * (y + ysq);
        result = Math.exp(-ysq * ysq) * Math.exp(-del) * result;
        if (jint === 0) {
            result = 0.5 - result + 0.5;
            if (x < 0.0) result = -result;
        } else if (x < 0.0) {
            result = 2.0 - result;
        }
    } else {
        if (y >= XBIG && jint !== 0) {
            return x < 0.0 ? 2.0 : 0.0;
        }
        if (y >= XBIG) {
            return x < 0.0 ? -1.0 : 1.0;
        }
        const ysq = 1.0 / (y * y);
        let xnum = CODY_P[5] * ysq;
        let xden = ysq;
        for (let i = 0; i < 4; i++) {
            xnum = (xnum + CODY_P[i]) * ysq;
            xden = (xden + CODY_Q[i]) * ysq;
        }
        result = ysq * (xnum + CODY_P[4]) / (xden + CODY_Q[4]);
        result = (SQRPI - result) / y;
        const ys = Math.trunc(y * 16.0) / 16.0;
        const del = (y - ys) * (y + ys);
        result = Math.exp(-ys * ys) * Math.exp(-del) * result;
        if (jint === 0) {
            result = 0.5 - result + 0.5;
            if (x < 0.0) result = -result;
        } else if (x < 0.0) {
            result = 2.0 - result;
        }
    }

    return result;
}

export function erf64(x: number): number {
    if (Number.isNaN(x)) return Number.NaN;
    return calerf(x, 0);
}

export function erfc64(x: number): number {
    if (Number.isNaN(x)) return Number.NaN;
    return calerf(x, 1);
}

// =============================================================================
// Cached Gauss-Legendre Nodes & Weights on [-1, +1]
// =============================================================================
export interface GlRule {
    nodes: Float64Array;
    weights: Float64Array;
}

function buildGaussLegendre(n: number): GlRule {
    const nodes = new Float64Array(n);
    const weights = new Float64Array(n);
    const m = (n + 1) >> 1;

    for (let i = 0; i < m; i++) {
        let z = Math.cos((Math.PI * (i + 0.75)) / (n + 0.5));
        let pp = 1.0;
        for (let iter = 0; iter < 50; iter++) {
            let p1 = 1.0;
            let p2 = 0.0;
            for (let j = 1; j <= n; j++) {
                const p3 = p2;
                p2 = p1;
                p1 = ((2 * j - 1) * z * p2 - (j - 1) * p3) / j;
            }
            pp = (n * (z * p1 - p2)) / (z * z - 1.0);
            const zNext = z - p1 / pp;
            if (Math.abs(zNext - z) < 1e-15) {
                z = zNext;
                break;
            }
            z = zNext;
        }
        const w = 2.0 / ((1.0 - z * z) * pp * pp);
        nodes[i] = -z;
        nodes[n - 1 - i] = z;
        weights[i] = w;
        weights[n - 1 - i] = w;
    }
    return { nodes, weights };
}

export const GL_64 = buildGaussLegendre(64);
export const GL_128 = buildGaussLegendre(128);
export const GL_256 = buildGaussLegendre(256);

// =============================================================================
// Linear Algebra & Frame Helpers
// =============================================================================
export function cross3(a: Vec3Tuple, b: Vec3Tuple): Vec3Tuple {
    return [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0]
    ];
}

export function symmetrize3x3(m: Matrix3x3): Matrix3x3 {
    return [
        [m[0][0], 0.5 * (m[0][1] + m[1][0]), 0.5 * (m[0][2] + m[2][0])],
        [0.5 * (m[0][1] + m[1][0]), m[1][1], 0.5 * (m[1][2] + m[2][1])],
        [0.5 * (m[0][2] + m[2][0]), 0.5 * (m[1][2] + m[2][1]), m[2][2]]
    ];
}

/**
 * Symmetric 3x3 eigenvalues via cyclic Jacobi iteration.
 */
export function eigenvaluesSymmetric3x3(mat: Matrix3x3): [number, number, number] {
    const a: number[][] = [
        [mat[0][0], mat[0][1], mat[0][2]],
        [mat[1][0], mat[1][1], mat[1][2]],
        [mat[2][0], mat[2][1], mat[2][2]]
    ];

    for (let sweep = 0; sweep < 25; sweep++) {
        let p = 0;
        let q = 1;
        let maxOff = Math.abs(a[0][1]);
        if (Math.abs(a[0][2]) > maxOff) {
            p = 0;
            q = 2;
            maxOff = Math.abs(a[0][2]);
        }
        if (Math.abs(a[1][2]) > maxOff) {
            p = 1;
            q = 2;
            maxOff = Math.abs(a[1][2]);
        }
        if (maxOff < 1e-15) {
            break;
        }
        const app = a[p][p];
        const aqq = a[q][q];
        const apq = a[p][q];
        const phi = 0.5 * Math.atan2(2.0 * apq, aqq - app);
        const c = Math.cos(phi);
        const s = Math.sin(phi);

        for (let k = 0; k < 3; k++) {
            if (k !== p && k !== q) {
                const akp = a[k][p];
                const akq = a[k][q];
                a[k][p] = c * akp - s * akq;
                a[p][k] = a[k][p];
                a[k][q] = s * akp + c * akq;
                a[q][k] = a[k][q];
            }
        }
        a[p][p] = c * c * app - 2.0 * s * c * apq + s * s * aqq;
        a[q][q] = s * s * app + 2.0 * s * c * apq + c * c * aqq;
        a[p][q] = 0.0;
        a[q][p] = 0.0;
    }

    const eigs: [number, number, number] = [a[0][0], a[1][1], a[2][2]];
    eigs.sort((x, y) => y - x);
    return eigs;
}
