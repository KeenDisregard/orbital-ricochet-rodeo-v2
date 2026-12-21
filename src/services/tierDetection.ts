export type ExecutionTier = 'TIER_A_HARDWARE_GPU' | 'TIER_B_SOFTWARE_RASTERIZER';

const SOFTWARE_RENDERER_PATTERN = /swiftshader|llvmpipe|basic render driver|software/i;

export function detectExecutionTier(gl: WebGL2RenderingContext | WebGLRenderingContext): {
    tier: ExecutionTier;
    unmaskedRenderer: string | null;
    backgroundStride: 1 | 16;
} {
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    if (ext) {
        const rawRenderer = gl.getParameter(ext.UNMASKED_RENDERER_WEBGL);
        const unmaskedRenderer = rawRenderer === null || rawRenderer === undefined ? null : String(rawRenderer);
        if (unmaskedRenderer !== null && SOFTWARE_RENDERER_PATTERN.test(unmaskedRenderer)) {
            return {
                tier: 'TIER_B_SOFTWARE_RASTERIZER',
                unmaskedRenderer,
                backgroundStride: 16
            };
        }
        return {
            tier: 'TIER_A_HARDWARE_GPU',
            unmaskedRenderer,
            backgroundStride: 1
        };
    }

    return {
        tier: 'TIER_A_HARDWARE_GPU',
        unmaskedRenderer: null,
        backgroundStride: 1
    };
}
