/**
 * WebGL2 GLSL ES 3.00 vertex shader for the 1M+100k split-cycle secular-J2 propagator.
 *
 * Numerical precision notes (DEF-055, DEF-056, DEF-057):
 * - Uses explicit `precision highp float; precision highp int;` qualifiers.
 * - Uses incremental split-cycle folding via IEEE-754 ties-to-even `roundEven(x)` so
 *   fractional-product sum growth is bounded per term (DEF-056 LOW-01).
 * - Uses identical small sub-term summation order as `src/physics/secularJ2GpuMirror.ts`.
 * - Sampled empirical max residual across the verification grid:
 *     <= 0.0216-0.0255 km (1-orbit) and <= 0.0381 km (multi-year),
 *   compared to theoretical 6-step binary32 adversarial ULP upper bounds of
 *     ~0.0675 km (GEO) / ~0.0857 km (Tundra apogee) (DEF-057 MED-01).
 * - Uses symmetric centered 4-iteration Halley solver with E_0 = (e > 0.5) ? ((M < 0) ? -PI : PI) : M
 *   (DEF-055 MED-02) and half-angle / Sterbenz perifocal projection (DEF-055 MED-01).
 */
export const SECULAR_J2_POINTS_VERT = `#version 300 es
precision highp float;
precision highp int;

layout(location = 0) in vec4 aOrb0;        // [a_km, e, inc_rad, raan0_rad]
layout(location = 1) in vec3 aOrb1;        // [argp0_rad, M0_cyc_hi, fM_cyc_hi]
layout(location = 2) in vec2 aPhaseLo;     // [fM_cyc_lo, M0_cyc_lo]
layout(location = 3) in uint aPackedFlags; // bit-packed flags

layout(std140) uniform CameraUBO {
    mat4 uViewProj;
};

layout(std140) uniform SecularJ2Uniforms {
    vec4 uDtSplit;          // (uDtA, uDtB, uDtC, uDtD) seconds relative to rebaseEpochMs
    vec4 uRenderParams;     // (uPixelScale, uPointSizeMin, uPointSizeMax, uBaseAlpha)
    uvec4 uFilterAndStride; // (uFilterMask, uBackgroundStride, uSelectedIndex, uColorEncodingMode)
    vec4 uViewportAndTime;  // (viewportWidthPx, viewportHeightPx, devicePixelRatio, rebaseGeneration)
};

out vec3 vColor;
out float vNeedsHalo;
out float vPointDiameterPx;
out float vIsSelected;
out float vIsBrushed;

vec3 encodeColor(uint orbitClass, uint generation, uint sourcePool, uint altBin50km, uint colorMode) {
    if (colorMode == 2u) {
        // GENERATION_LINEAGE
        if (generation == 0u) return vec3(86.0 / 255.0, 180.0 / 255.0, 233.0 / 255.0);  // G0 #56B4E9
        if (generation == 1u) return vec3(230.0 / 255.0, 159.0 / 255.0, 0.0 / 255.0);   // G1 #E69F00
        if (generation == 2u) return vec3(213.0 / 255.0, 94.0 / 255.0, 0.0 / 255.0);    // G2 #D55E00
        return vec3(204.0 / 255.0, 121.0 / 255.0, 167.0 / 255.0);                       // G3 #CC79A7
    }
    if (colorMode == 1u) {
        // ALTITUDE_DENSITY_CIVIDIS (approx ramp over altBin50km 0..797)
        float t = clamp(float(altBin50km) / 797.0, 0.0, 1.0);
        vec3 c0 = vec3(0.00, 0.13, 0.31);
        vec3 c1 = vec3(0.49, 0.48, 0.47);
        vec3 c2 = vec3(0.99, 0.91, 0.22);
        return (t < 0.5) ? mix(c0, c1, t * 2.0) : mix(c1, c2, (t - 0.5) * 2.0);
    }
    // 0u: ORBIT_CLASS_OKABE_ITO
    if (sourcePool == 1u) return vec3(213.0 / 255.0, 94.0 / 255.0, 0.0 / 255.0);        // Tier (b) debris #D55E00
    if (orbitClass == 0u) return vec3(86.0 / 255.0, 180.0 / 255.0, 233.0 / 255.0);      // LEO #56B4E9
    if (orbitClass == 1u) return vec3(0.0 / 255.0, 158.0 / 255.0, 115.0 / 255.0);       // MEO #009E73
    if (orbitClass == 2u) return vec3(204.0 / 255.0, 121.0 / 255.0, 167.0 / 255.0);     // GEO #CC79A7
    return vec3(230.0 / 255.0, 159.0 / 255.0, 0.0 / 255.0);                             // HEO #E69F00
}

void main() {
    uint uFilterMask = uFilterAndStride.x;
    uint uBackgroundStride = uFilterAndStride.y;
    uint uSelectedIndex = uFilterAndStride.z;
    uint uColorEncodingMode = uFilterAndStride.w;

    // 0. Visibility, Tier B background stride-16, & Stage 1 [750, 1000] km brush decode:
    uint orbitClass = aPackedFlags & 3u;
    uint generation = (aPackedFlags >> 2u) & 7u;
    uint sourcePool = (aPackedFlags >> 5u) & 7u;
    uint altBin50km = (aPackedFlags >> 8u) & 1023u;
    bool poolVisible = (sourcePool == 0u) ? (((uFilterMask >> 4u) & 1u) != 0u) : (((uFilterMask >> 5u) & 1u) != 0u);
    bool genVisible = ((uFilterMask >> (6u + generation)) & 1u) != 0u;
    bool classVisible = ((uFilterMask >> orbitClass) & 1u) != 0u;
    bool strideCulled = (sourcePool == 0u && uBackgroundStride > 1u && (uint(gl_VertexID) % uBackgroundStride) != 0u && uint(gl_VertexID) != uSelectedIndex);
    if (!poolVisible || !genVisible || !classVisible || strideCulled) {
        gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
        gl_PointSize = 0.0;
        vColor = vec3(0.0);
        vNeedsHalo = 0.0;
        vPointDiameterPx = 0.0;
        vIsSelected = 0.0;
        vIsBrushed = 0.0;
        return;
    }

    float a = aOrb0.x;
    float e = aOrb0.y;
    float inc = aOrb0.z;
    float raan0 = aOrb0.w;
    float argp0 = aOrb1.x;
    float M0_hi = aOrb1.y;
    float fM_hi = aOrb1.z;
    float fM_lo = aPhaseLo.x;
    float M0_lo = aPhaseLo.y;

    // 1. Secular node & perigee drift (dt = ((uDtSplit.x + uDtSplit.y) + uDtSplit.z) + uDtSplit.w):
    float dt = ((uDtSplit.x + uDtSplit.y) + uDtSplit.z) + uDtSplit.w;
    float invA = 1.0 / a;
    float n0 = sqrt(398600.8 * invA * invA * invA);
    float oneMinusE2 = (1.0 - e) * (1.0 + e);
    float p = a * oneMinusE2;
    float reOverP = 6378.135 / p;
    float cosI = cos(inc);
    float sinI = sin(inc);
    float kJ2 = 0.001082616 * (reOverP * reOverP) * n0;
    float raan = raan0 - (1.5 * kJ2 * cosI) * dt;
    float argp = argp0 + (0.75 * kJ2 * (5.0 * cosI * cosI - 1.0)) * dt;

    // 2. Incremental Veltkamp split-cycle folding via IEEE-754 ties-to-even roundEven (DEF-056 LOW-01):
    float pA = fM_hi * uDtSplit.x; float c = pA - roundEven(pA);
    float pB = fM_hi * uDtSplit.y; c = c + (pB - roundEven(pB)); c = c - roundEven(c);
    float pC = fM_hi * uDtSplit.z; c = c + (pC - roundEven(pC)); c = c - roundEven(c);
    float pD = fM_hi * uDtSplit.w; c = c + (pD - roundEven(pD)); c = c - roundEven(c);
    float pLo = fM_lo * dt;        c = c + (pLo - roundEven(pLo)); c = c - roundEven(c);
    c = c + M0_hi;                 c = c - roundEven(c);
    c = c + M0_lo;                 c = c - roundEven(c);
    float M = c * 6.2831854820251465 + c * (-1.7484555315695208e-7);

    // 3. Symmetric centered 4-iteration third-order Halley solver (DEF-055 MED-02):
    float E = (e > 0.5) ? ((M < 0.0) ? -3.141592653589793 : 3.141592653589793) : M;
    for (int iter = 0; iter < 4; ++iter) {
        float sE = sin(E);
        float cE = cos(E);
        float f = (E - M) - e * sE;
        float fp = 1.0 - e * cE;
        float fpp = e * sE;
        E = E - (2.0 * f * fp) / (2.0 * fp * fp - f * fpp);
    }

    // 4. Cancellation-free half-angle + Sterbenz perifocal projection (DEF-055 MED-01):
    float sh = sin(0.5 * E);
    float ce = (abs(E) < 1.0) ? ((1.0 - e) - 2.0 * sh * sh) : (cos(E) - e);
    float xp = a * ce;
    float yp = a * sqrt(oneMinusE2) * sin(E);

    // 5. Perifocal -> TEME ECI -> Three.js right-handed (x, z, -y):
    float cosO = cos(raan); float sinO = sin(raan);
    float cosW = cos(argp); float sinW = sin(argp);
    float px = cosO * cosW - sinO * sinW * cosI;
    float qx = -cosO * sinW - sinO * cosW * cosI;
    float py = sinO * cosW + cosO * sinW * cosI;
    float qy = -sinO * sinW + cosO * cosW * cosI;
    float pz = sinW * sinI;
    float qz = cosW * sinI;
    vec3 teme = vec3(px * xp + qx * yp, py * xp + qy * yp, pz * xp + qz * yp);
    vec3 scenePos = vec3(teme.x, teme.z, -teme.y);
    gl_Position = uViewProj * vec4(scenePos, 1.0);

    uint brushedMin = (uFilterMask >> 10u) & 1023u;
    uint brushedMax = (uFilterMask >> 20u) & 1023u;
    bool isBrushed = (((uFilterMask >> 30u) & 1u) != 0u) && (altBin50km >= brushedMin) && (altBin50km <= brushedMax);
    bool isSelected = (uint(gl_VertexID) == uSelectedIndex);
    float basePtPx = clamp(uRenderParams.x / max(1.0, gl_Position.w), uRenderParams.y, uRenderParams.z);
    vPointDiameterPx = isSelected ? max(8.0, basePtPx * 2.0) : ((isBrushed || sourcePool == 1u) ? max(5.5, basePtPx * 1.4) : basePtPx);
    gl_PointSize = vPointDiameterPx;
    vNeedsHalo = (isSelected || sourcePool == 1u || isBrushed) ? 1.0 : 0.0;
    vIsSelected = isSelected ? 1.0 : 0.0;
    vIsBrushed = isBrushed ? 1.0 : 0.0;
    vColor = encodeColor(orbitClass, generation, sourcePool, altBin50km, uColorEncodingMode);
}
`;
