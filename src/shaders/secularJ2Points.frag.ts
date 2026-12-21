/**
 * WebGL2 GLSL ES 3.00 fragment shader for the 1M+100k split-cycle secular-J2 propagator.
 *
 * Emits premultiplied alpha (rgb * alpha, alpha) for ONE, ONE_MINUS_SRC_ALPHA blending.
 * Selected, brushed, and Tier (b) breakup markers receive an unfeathered #02040A outer
 * halo (alpha = 0.92 >= 0.90, radial width >= 1.5 px) for >= 6.39:1 linear-light contrast
 * over sunlit Earth clouds (#DCE4EC).
 */
export const SECULAR_J2_POINTS_FRAG = `#version 300 es
precision highp float;
precision highp int;

layout(std140) uniform SecularJ2Uniforms {
    vec4 uDtSplit;          // (uDtA, uDtB, uDtC, uDtD)
    vec4 uRenderParams;     // (uPixelScale, uPointSizeMin, uPointSizeMax, uBaseAlpha)
    uvec4 uFilterAndStride; // (uFilterMask, uBackgroundStride, uSelectedIndex, uColorEncodingMode)
    vec4 uViewportAndTime;  // (viewportWidthPx, viewportHeightPx, devicePixelRatio, rebaseGeneration)
};

in vec3 vColor;
in float vNeedsHalo;
in float vPointDiameterPx;
in float vIsSelected;
in float vIsBrushed;

out vec4 fragColor;

void main() {
    float r = length(gl_PointCoord - vec2(0.5)) * 2.0;
    if (r > 1.0) {
        discard;
    }

    if (vNeedsHalo > 0.5 && vPointDiameterPx >= 5.0) {
        vec3 haloRgb = vec3(2.0 / 255.0, 4.0 / 255.0, 10.0 / 255.0);
        float coreRadius = max(0.25, 1.0 - (3.0 / vPointDiameterPx));
        if (r > coreRadius) {
            fragColor = vec4(haloRgb * 0.92, 0.92);
        } else {
            fragColor = vec4(vColor * 0.95, 0.95);
        }
        return;
    }

    float alpha = uRenderParams.w * smoothstep(1.0, 0.25, r);
    fragColor = vec4(vColor * alpha, alpha);
}
`;
