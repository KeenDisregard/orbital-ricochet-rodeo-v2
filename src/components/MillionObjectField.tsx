import { useEffect, useRef } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import { Matrix4 } from 'three';
import { SECULAR_J2_POINTS_VERT } from '../shaders/secularJ2Points.vert';
import { SECULAR_J2_POINTS_FRAG } from '../shaders/secularJ2Points.frag';
import {
    ORB_BACKGROUND_1M_COUNT,
    ORB_TIER_B_RESERVE_OFFSET,
    UNSELECTED_ORB_INDEX
} from '../physics/secularJ2GpuMirror';
import {
    millionStateManager,
    REBASE_SOFT_HORIZON_SEC
} from '../services/millionStateManager';
import { detectExecutionTier } from '../services/tierDetection';
import { memoryLedger } from '../services/memoryLedger';
import { splitElapsedSeconds4 } from '../services/TimeService';
import { useStore } from '../store/useStore';

function compileShader(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
    const shader = gl.createShader(type);
    if (!shader) {
        throw new Error('Failed to allocate WebGL2 shader object');
    }
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        const log = gl.getShaderInfoLog(shader) ?? 'unknown shader compile error';
        gl.deleteShader(shader);
        throw new Error(`SecularJ2 shader compile failed: ${log}`);
    }
    return shader;
}

function createProgram(gl: WebGL2RenderingContext): WebGLProgram {
    const vert = compileShader(gl, gl.VERTEX_SHADER, SECULAR_J2_POINTS_VERT);
    const frag = compileShader(gl, gl.FRAGMENT_SHADER, SECULAR_J2_POINTS_FRAG);
    const program = gl.createProgram();
    if (!program) {
        gl.deleteShader(vert);
        gl.deleteShader(frag);
        throw new Error('Failed to allocate WebGL2 program object');
    }
    gl.attachShader(program, vert);
    gl.attachShader(program, frag);
    gl.linkProgram(program);
    gl.deleteShader(vert);
    gl.deleteShader(frag);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        const log = gl.getProgramInfoLog(program) ?? 'unknown program link error';
        gl.deleteProgram(program);
        throw new Error(`SecularJ2 program link failed: ${log}`);
    }
    return program;
}

export function MillionObjectField() {
    const { gl: renderer, scene, camera, size } = useThree();
    const viewProjRef = useRef<Matrix4>(new Matrix4());
    const cameraUboDataRef = useRef<Float32Array>(new Float32Array(16));
    const uniformDataRef = useRef<ArrayBuffer>(new ArrayBuffer(64));
    const uniformF32Ref = useRef<Float32Array>(new Float32Array(uniformDataRef.current));
    const uniformU32Ref = useRef<Uint32Array>(new Uint32Array(uniformDataRef.current));

    const glStateRef = useRef<{
        gl: WebGL2RenderingContext;
        program: WebGLProgram;
        vao: WebGLVertexArrayObject;
        vboPrimary: WebGLBuffer;
        vboPhaseLo: WebGLBuffer;
        cameraUbo: WebGLBuffer;
        paramsUbo: WebGLBuffer;
        uploadedHydrated: boolean;
        uploadedPrimaryBytes: number;
        uploadedPhaseLoBytes: number;
        uploadedTierBCount: number;
        uploadedRebaseEpochMs: number;
        backgroundStride: 1 | 16;
        detachLedger: () => void;
    } | null>(null);

    useEffect(() => {
        const rawGl = renderer.getContext();
        if (typeof WebGL2RenderingContext === 'undefined' || !(rawGl instanceof WebGL2RenderingContext)) {
            console.warn('MillionObjectField requires WebGL2RenderingContext');
            return;
        }
        const gl = rawGl;
        const detachLedger = memoryLedger.attachWebGL2Context(gl);

        const tierInfo = detectExecutionTier(gl);
        useStore.getState().setExecutionTier(tierInfo.tier);

        const program = createProgram(gl);
        const cameraBlockIdx = gl.getUniformBlockIndex(program, 'CameraUBO');
        const paramsBlockIdx = gl.getUniformBlockIndex(program, 'SecularJ2Uniforms');
        if (cameraBlockIdx !== gl.INVALID_INDEX) {
            gl.uniformBlockBinding(program, cameraBlockIdx, 0);
        }
        if (paramsBlockIdx !== gl.INVALID_INDEX) {
            gl.uniformBlockBinding(program, paramsBlockIdx, 1);
        }

        const vao = gl.createVertexArray();
        const vboPrimary = gl.createBuffer();
        const vboPhaseLo = gl.createBuffer();
        const cameraUbo = gl.createBuffer();
        const paramsUbo = gl.createBuffer();

        if (!vao || !vboPrimary || !vboPhaseLo || !cameraUbo || !paramsUbo) {
            detachLedger();
            gl.deleteProgram(program);
            if (vao) gl.deleteVertexArray(vao);
            if (vboPrimary) gl.deleteBuffer(vboPrimary);
            if (vboPhaseLo) gl.deleteBuffer(vboPhaseLo);
            if (cameraUbo) gl.deleteBuffer(cameraUbo);
            if (paramsUbo) gl.deleteBuffer(paramsUbo);
            return;
        }

        gl.bindVertexArray(vao);

        gl.bindBuffer(gl.ARRAY_BUFFER, vboPrimary);
        // location 0: vec4 aOrb0 [a_km, e, inc_rad, raan0_rad], stride 32, offset 0
        gl.enableVertexAttribArray(0);
        gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 32, 0);
        // location 1: vec3 aOrb1 [argp0_rad, M0_cyc_hi, fM_cyc_hi], stride 32, offset 16
        gl.enableVertexAttribArray(1);
        gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 32, 16);
        // location 3: uint aPackedFlags, stride 32, offset 28 (exact integer attrib pointer!)
        gl.enableVertexAttribArray(3);
        gl.vertexAttribIPointer(3, 1, gl.UNSIGNED_INT, 32, 28);

        gl.bindBuffer(gl.ARRAY_BUFFER, vboPhaseLo);
        // location 2: vec2 aPhaseLo [fM_cyc_lo, M0_cyc_lo], stride 8, offset 0
        gl.enableVertexAttribArray(2);
        gl.vertexAttribPointer(2, 2, gl.FLOAT, false, 8, 0);

        gl.bindVertexArray(null);

        gl.bindBuffer(gl.UNIFORM_BUFFER, cameraUbo);
        gl.bufferData(gl.UNIFORM_BUFFER, 64, gl.DYNAMIC_DRAW);

        gl.bindBuffer(gl.UNIFORM_BUFFER, paramsUbo);
        gl.bufferData(gl.UNIFORM_BUFFER, 64, gl.DYNAMIC_DRAW);

        gl.bindBuffer(gl.UNIFORM_BUFFER, null);
        gl.bindBuffer(gl.ARRAY_BUFFER, null);

        glStateRef.current = {
            gl,
            program,
            vao,
            vboPrimary,
            vboPhaseLo,
            cameraUbo,
            paramsUbo,
            uploadedHydrated: false,
            uploadedPrimaryBytes: 0,
            uploadedPhaseLoBytes: 0,
            uploadedTierBCount: 0,
            uploadedRebaseEpochMs: -1,
            backgroundStride: tierInfo.backgroundStride,
            detachLedger
        };

        return () => {
            const st = glStateRef.current;
            glStateRef.current = null;
            if (!st) return;
            st.gl.deleteVertexArray(st.vao);
            st.gl.deleteBuffer(st.vboPrimary);
            st.gl.deleteBuffer(st.vboPhaseLo);
            st.gl.deleteBuffer(st.cameraUbo);
            st.gl.deleteBuffer(st.paramsUbo);
            st.gl.deleteProgram(st.program);
            st.detachLedger();
        };
    }, [renderer]);

    useFrame(() => {
        const st = glStateRef.current;
        if (!st) return;

        // Render the base Three.js scene first (R3F disables auto-render whenever
        // a mounted component registers useFrame with priority > 0).
        renderer.render(scene, camera);

        const storeState = useStore.getState();
        const isHydrated = millionStateManager.isBackgroundHydrated;
        const activeBg = isHydrated && storeState.millionPopulationActive
            ? millionStateManager.activeBackgroundCount
            : 0;
        const activeTierB = millionStateManager.activeTierBCloudCount;

        if (activeBg === 0 && activeTierB === 0) {
            return;
        }

        const { gl } = st;
        const primaryBytes = millionStateManager.primaryOrbArrayBuffer.byteLength;
        const phaseLoBytes = millionStateManager.phaseLoF32.byteLength;
        if (primaryBytes === 0 || phaseLoBytes === 0) {
            return;
        }

        // Upload static VBOs when hydrated, resized, or rebased
        const needsFullUpload =
            st.uploadedHydrated !== isHydrated ||
            st.uploadedPrimaryBytes !== primaryBytes ||
            st.uploadedPhaseLoBytes !== phaseLoBytes ||
            st.uploadedRebaseEpochMs !== millionStateManager.rebaseEpochMs;

        if (needsFullUpload) {
            gl.bindBuffer(gl.ARRAY_BUFFER, st.vboPrimary);
            gl.bufferData(gl.ARRAY_BUFFER, millionStateManager.primaryOrbArrayBuffer, gl.STATIC_DRAW);

            gl.bindBuffer(gl.ARRAY_BUFFER, st.vboPhaseLo);
            gl.bufferData(gl.ARRAY_BUFFER, millionStateManager.phaseLoF32, gl.STATIC_DRAW);

            gl.bindBuffer(gl.ARRAY_BUFFER, null);
            st.uploadedHydrated = isHydrated;
            st.uploadedPrimaryBytes = primaryBytes;
            st.uploadedPhaseLoBytes = phaseLoBytes;
            st.uploadedTierBCount = activeTierB;
            st.uploadedRebaseEpochMs = millionStateManager.rebaseEpochMs;
        } else if (activeTierB !== st.uploadedTierBCount && activeTierB > 0) {
            // Incremental Tier (b) cloud sub-range upload
            const slotStart = isHydrated ? ORB_TIER_B_RESERVE_OFFSET : 0;
            const pSub = millionStateManager.primaryF32.subarray(
                slotStart * 8,
                (slotStart + activeTierB) * 8
            );
            const loSub = millionStateManager.phaseLoF32.subarray(
                slotStart * 2,
                (slotStart + activeTierB) * 2
            );
            gl.bindBuffer(gl.ARRAY_BUFFER, st.vboPrimary);
            gl.bufferSubData(gl.ARRAY_BUFFER, slotStart * 32, pSub);
            gl.bindBuffer(gl.ARRAY_BUFFER, st.vboPhaseLo);
            gl.bufferSubData(gl.ARRAY_BUFFER, slotStart * 8, loSub);
            gl.bindBuffer(gl.ARRAY_BUFFER, null);
            st.uploadedTierBCount = activeTierB;
        }

        // Check soft rebase horizon (24 h)
        const simTimeMs = storeState.simulationTime;
        const dtSec = (simTimeMs - millionStateManager.rebaseEpochMs) / 1000.0;
        if (Math.abs(dtSec) > REBASE_SOFT_HORIZON_SEC) {
            millionStateManager.rebaseEpochFloat64(simTimeMs);
        }
        const dtSplit = splitElapsedSeconds4((simTimeMs - millionStateManager.rebaseEpochMs) / 1000.0);

        // Build uFilterMask per DSDS-4-01 §4.1
        let filterMask = 0;
        if (storeState.satelliteFilters.LEO) filterMask |= 1 << 0;
        if (storeState.satelliteFilters.MEO) filterMask |= 1 << 1;
        if (storeState.satelliteFilters.GEO) filterMask |= 1 << 2;
        if (storeState.satelliteFilters.HEO) filterMask |= 1 << 3;
        if (storeState.millionPopulationActive && isHydrated) filterMask |= 1 << 4;
        if (activeTierB > 0) filterMask |= 1 << 5;
        filterMask |= 0xF << 6; // Generations 0..3 enabled

        const brushBand = storeState.brushedAltitudeBandKm;
        if (brushBand) {
            const minBin = Math.max(0, Math.min(797, Math.floor((brushBand[0] - 200) / 50) + 1));
            const maxBin = Math.max(0, Math.min(797, Math.floor((brushBand[1] - 200) / 50) + 1));
            filterMask |= (minBin & 0x3FF) << 10;
            filterMask |= (maxBin & 0x3FF) << 20;
            filterMask |= 1 << 30;
        }
        filterMask = filterMask >>> 0;

        // Translate uSelectedIndex for compact pre-hydration Tier (b) reserve (DEF-057!)
        let selectedOrbIndex = UNSELECTED_ORB_INDEX;
        if (storeState.selectedSatId) {
            const parsedId = Number(storeState.selectedSatId);
            if (Number.isInteger(parsedId) && parsedId >= 1_000_000 && parsedId < 2_100_000) {
                const externalSlot = parsedId - 1_000_000;
                if (isHydrated) {
                    selectedOrbIndex = externalSlot;
                } else {
                    const compactIndex = externalSlot - ORB_TIER_B_RESERVE_OFFSET;
                    selectedOrbIndex =
                        compactIndex >= 0 && compactIndex < activeTierB
                            ? compactIndex
                            : UNSELECTED_ORB_INDEX;
                }
            }
        }

        // Update CameraUBO (binding 0)
        viewProjRef.current.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
        cameraUboDataRef.current.set(viewProjRef.current.elements);

        // Update SecularJ2Uniforms (binding 1, 64 B)
        const f32 = uniformF32Ref.current;
        const u32 = uniformU32Ref.current;
        f32[0] = dtSplit[0];
        f32[1] = dtSplit[1];
        f32[2] = dtSplit[2];
        f32[3] = dtSplit[3];

        const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
        f32[4] = 22000.0 * dpr; // uPixelScale
        f32[5] = 1.5;           // uPointSizeMin
        f32[6] = 10.0;          // uPointSizeMax
        f32[7] = storeState.millionPopulationActive ? 0.18 : 0.72; // uBaseAlpha

        u32[8] = filterMask;
        u32[9] = st.backgroundStride;
        u32[10] = selectedOrbIndex >>> 0;
        u32[11] = storeState.colorEncodingMode >>> 0;

        f32[12] = size.width;
        f32[13] = size.height;
        f32[14] = dpr;
        f32[15] = 0.0;

        // Bind and draw with premultiplied alpha blending (ONE, ONE_MINUS_SRC_ALPHA)
        gl.useProgram(st.program);
        gl.bindBufferBase(gl.UNIFORM_BUFFER, 0, st.cameraUbo);
        gl.bindBuffer(gl.UNIFORM_BUFFER, st.cameraUbo);
        gl.bufferSubData(gl.UNIFORM_BUFFER, 0, cameraUboDataRef.current);

        gl.bindBufferBase(gl.UNIFORM_BUFFER, 1, st.paramsUbo);
        gl.bindBuffer(gl.UNIFORM_BUFFER, st.paramsUbo);
        gl.bufferSubData(gl.UNIFORM_BUFFER, 0, uniformDataRef.current);

        gl.bindVertexArray(st.vao);
        // Draw with depth testing enabled so Earth cleanly occludes far-side objects,
        // and premultiplied alpha blending (ONE, ONE_MINUS_SRC_ALPHA) with depth writes off.
        gl.enable(gl.DEPTH_TEST);
        gl.depthFunc(gl.LEQUAL);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        gl.depthMask(false);

        if (isHydrated) {
            if (storeState.millionPopulationActive && activeBg > 0) {
                gl.drawArrays(gl.POINTS, 0, Math.min(activeBg, ORB_BACKGROUND_1M_COUNT));
            }
            if (activeTierB > 0) {
                gl.drawArrays(gl.POINTS, ORB_TIER_B_RESERVE_OFFSET, activeTierB);
            }
        } else if (activeTierB > 0) {
            gl.drawArrays(gl.POINTS, 0, activeTierB);
        }

        gl.depthMask(true);
        gl.bindVertexArray(null);
        gl.useProgram(null);

        // Restore Three.js renderer state cleanly
        renderer.resetState();
    }, 1);

    return null;
}
