export const MAX_MEMORY_BUDGET_BYTES = 536_870_912; // 512.00 MiB exact

export interface MemoryLedgerSnapshot {
    phase: 'PEAK_HYDRATION' | 'CONCURRENT_STEADY_STATE';
    jsHeapDeltaBytes: number;
    hostArrayBuffersBytes: number;
    gpuVboBytes: number;
    gpuTextureBytes: number;
    gpuFramebufferBytes: number;
    totalAllocatedBytes: number;
    cdpBaselineSubtractedBytes: number | null;
}

import {
    GL_ARRAY_BUFFER,
    GL_ELEMENT_ARRAY_BUFFER,
    GL_RENDERBUFFER,
    GL_TEXTURE0,
    bytesPerTexel,
    computeBufferDataBytes,
    extractTexSourceDims,
    sumMapValues,
    type AttachedContextState,
    type TextureEntry
} from './memoryLedgerWebGL';

/**
 * Process-wide host + WebGL2 memory byte ledger targeting <= 512.00 MiB (536,870,912 B).
 *
 * Accounting note (DEF-057): default canvas backbuffer bytes are accounted at 1x
 * `drawingBufferWidth * drawingBufferHeight` (RGBA8 + hardware-padded D24S8/D24X8 when
 * depth/stencil enabled, scaled by 4x only when `antialias: true`), rather than attempting
 * to estimate OS/compositor double- or triple-buffered swap-chain allocations.
 */
export class MemoryLedger {
    private hostBuffers = new Map<string, number>();
    private workerHeapBytes = new Map<string, number>();
    private cdpBaselineSubtractedBytes: number | null = null;
    private attachedContexts: AttachedContextState[] = [];

    public attachWebGL2Context(gl: WebGL2RenderingContext): () => void {
        const bufferBytes = new Map<WebGLBuffer, number>();
        const boundBuffers = new Map<number, WebGLBuffer | null>();
        const vaoElementBuffers = new Map<WebGLVertexArrayObject | null, WebGLBuffer | null>();
        let activeVao: WebGLVertexArrayObject | null = null;

        const textureEntries = new Map<WebGLTexture, TextureEntry>();
        const boundTextures = new Map<string, WebGLTexture | null>();
        let activeTextureUnit = GL_TEXTURE0;

        const renderbufferBytes = new Map<WebGLRenderbuffer, number>();
        const boundRenderbuffers = new Map<number, WebGLRenderbuffer | null>();

        const origBindBuffer = gl.bindBuffer?.bind(gl);
        const origBufferData = gl.bufferData?.bind(gl);
        const origDeleteBuffer = gl.deleteBuffer?.bind(gl);
        const origBindVertexArray = gl.bindVertexArray?.bind(gl);
        const origDeleteVertexArray = gl.deleteVertexArray?.bind(gl);
        const origActiveTexture = gl.activeTexture?.bind(gl);
        const origBindTexture = gl.bindTexture?.bind(gl);
        const origTexImage2D = gl.texImage2D?.bind(gl);
        const origTexStorage2D = gl.texStorage2D?.bind(gl);
        const origGenerateMipmap = gl.generateMipmap?.bind(gl);
        const origDeleteTexture = gl.deleteTexture?.bind(gl);
        const origBindRenderbuffer = gl.bindRenderbuffer?.bind(gl);
        const origRenderbufferStorage = gl.renderbufferStorage?.bind(gl);
        const origRenderbufferStorageMultisample = gl.renderbufferStorageMultisample?.bind(gl);
        const origDeleteRenderbuffer = gl.deleteRenderbuffer?.bind(gl);

        const getBoundBuffer = (target: number): WebGLBuffer | null => {
            if (target === GL_ELEMENT_ARRAY_BUFFER) {
                return vaoElementBuffers.get(activeVao) ?? boundBuffers.get(target) ?? null;
            }
            return boundBuffers.get(target) ?? null;
        };

        const texKey = (unit: number, target: number): string => `${unit}:${target}`;

        const getBoundTexture = (target: number): WebGLTexture | null => {
            return boundTextures.get(texKey(activeTextureUnit, target)) ?? null;
        };

        const glAny = gl as unknown as Record<string, (...args: unknown[]) => unknown>;
        const restoreList: Array<{ name: string; fn: unknown }> = [];
        const wrap = (name: string, replacement: (...args: unknown[]) => unknown): void => {
            if (typeof glAny[name] === 'function') {
                restoreList.push({ name, fn: glAny[name] });
                glAny[name] = replacement;
            }
        };

        wrap('bindVertexArray', (...args: unknown[]) => {
            const vao = (args[0] as WebGLVertexArrayObject | null) ?? null;
            activeVao = vao;
            if (!vaoElementBuffers.has(vao)) {
                vaoElementBuffers.set(vao, null);
            }
            return origBindVertexArray ? origBindVertexArray(vao) : undefined;
        });

        wrap('deleteVertexArray', (...args: unknown[]) => {
            const vao = (args[0] as WebGLVertexArrayObject | null) ?? null;
            if (vao !== null) {
                vaoElementBuffers.delete(vao);
                if (activeVao === vao) {
                    activeVao = null;
                }
            }
            return origDeleteVertexArray ? origDeleteVertexArray(vao) : undefined;
        });

        wrap('bindBuffer', (...args: unknown[]) => {
            const target = args[0] as number;
            const buffer = (args[1] as WebGLBuffer | null) ?? null;
            if (target === GL_ELEMENT_ARRAY_BUFFER) {
                vaoElementBuffers.set(activeVao, buffer);
            }
            boundBuffers.set(target, buffer);
            return origBindBuffer ? origBindBuffer(target, buffer) : undefined;
        });

        wrap('bufferData', (...args: unknown[]) => {
            const target = args[0] as number;
            const buf = getBoundBuffer(target);
            if (buf) {
                bufferBytes.set(buf, computeBufferDataBytes(args));
            }
            return origBufferData
                ? (origBufferData as (...a: unknown[]) => unknown)(...args)
                : undefined;
        });

        wrap('deleteBuffer', (...args: unknown[]) => {
            const buffer = (args[0] as WebGLBuffer | null) ?? null;
            if (buffer) {
                bufferBytes.delete(buffer);
                for (const [k, v] of boundBuffers.entries()) {
                    if (v === buffer) boundBuffers.set(k, null);
                }
                for (const [k, v] of vaoElementBuffers.entries()) {
                    if (v === buffer) vaoElementBuffers.set(k, null);
                }
            }
            return origDeleteBuffer ? origDeleteBuffer(buffer) : undefined;
        });

        wrap('activeTexture', (...args: unknown[]) => {
            activeTextureUnit = args[0] as number;
            return origActiveTexture ? origActiveTexture(activeTextureUnit) : undefined;
        });

        wrap('bindTexture', (...args: unknown[]) => {
            const target = args[0] as number;
            const texture = (args[1] as WebGLTexture | null) ?? null;
            boundTextures.set(texKey(activeTextureUnit, target), texture);
            return origBindTexture ? origBindTexture(target, texture) : undefined;
        });

        wrap('texImage2D', (...args: unknown[]) => {
            const target = args[0] as number;
            const level = args[1] as number;
            const internalformat = args[2] as number;
            let width = 0;
            let height = 0;
            let type: number | undefined;

            if (args.length === 6) {
                // 6-arg overload: (target, level, internalformat, format, type, source)
                type = args[4] as number;
                const dims = extractTexSourceDims(args[5]);
                width = dims.width;
                height = dims.height;
            } else {
                // 9/10-arg overload: (target, level, internalformat, width, height, border, format, type, pixels/offset)
                width = Math.max(0, Math.floor((args[3] as number) || 0));
                height = Math.max(0, Math.floor((args[4] as number) || 0));
                type = args[7] as number;
            }

            const tex = getBoundTexture(target);
            if (tex) {
                const levelBytes = width * height * bytesPerTexel(internalformat, type);
                let entry = textureEntries.get(tex);
                if (!entry) {
                    entry = {
                        width,
                        height,
                        internalformat,
                        level0Bytes: 0,
                        explicitMipBytes: new Map<number, number>(),
                        storageTotalBytes: 0,
                        hasGeneratedMipmaps: false
                    };
                    textureEntries.set(tex, entry);
                }
                if (level === 0) {
                    if (
                        entry.width !== width ||
                        entry.height !== height ||
                        entry.internalformat !== internalformat
                    ) {
                        entry.explicitMipBytes.clear();
                        entry.storageTotalBytes = 0;
                        entry.hasGeneratedMipmaps = false;
                    }
                    entry.width = width;
                    entry.height = height;
                    entry.internalformat = internalformat;
                    entry.level0Bytes = levelBytes;
                } else if (level > 0) {
                    entry.explicitMipBytes.set(level, levelBytes);
                }
            }

            return origTexImage2D
                ? (origTexImage2D as (...a: unknown[]) => unknown)(...args)
                : undefined;
        });

        wrap('texStorage2D', (...args: unknown[]) => {
            const target = args[0] as number;
            const levels = Math.max(1, Math.floor((args[1] as number) || 1));
            const internalformat = args[2] as number;
            const width = Math.max(0, Math.floor((args[3] as number) || 0));
            const height = Math.max(0, Math.floor((args[4] as number) || 0));

            const tex = getBoundTexture(target);
            if (tex) {
                const bpp = bytesPerTexel(internalformat);
                let total = 0;
                let level0 = 0;
                for (let lv = 0; lv < levels; lv++) {
                    const lw = Math.max(1, Math.floor(width / (1 << lv)));
                    const lh = Math.max(1, Math.floor(height / (1 << lv)));
                    const lb = lw * lh * bpp;
                    if (lv === 0) level0 = lb;
                    total += lb;
                }
                textureEntries.set(tex, {
                    width,
                    height,
                    internalformat,
                    level0Bytes: level0,
                    explicitMipBytes: new Map<number, number>(),
                    storageTotalBytes: total,
                    hasGeneratedMipmaps: false
                });
            }

            return origTexStorage2D
                ? origTexStorage2D(target, levels, internalformat, width, height)
                : undefined;
        });

        wrap('generateMipmap', (...args: unknown[]) => {
            const target = args[0] as number;
            const tex = getBoundTexture(target);
            if (tex) {
                const entry = textureEntries.get(tex);
                if (entry) {
                    entry.hasGeneratedMipmaps = true;
                }
            }
            return origGenerateMipmap ? origGenerateMipmap(target) : undefined;
        });

        wrap('deleteTexture', (...args: unknown[]) => {
            const texture = (args[0] as WebGLTexture | null) ?? null;
            if (texture) {
                textureEntries.delete(texture);
                for (const [k, v] of boundTextures.entries()) {
                    if (v === texture) boundTextures.set(k, null);
                }
            }
            return origDeleteTexture ? origDeleteTexture(texture) : undefined;
        });

        wrap('bindRenderbuffer', (...args: unknown[]) => {
            const target = args[0] as number;
            const rb = (args[1] as WebGLRenderbuffer | null) ?? null;
            boundRenderbuffers.set(target, rb);
            return origBindRenderbuffer ? origBindRenderbuffer(target, rb) : undefined;
        });

        wrap('renderbufferStorage', (...args: unknown[]) => {
            const target = args[0] as number;
            const internalformat = args[1] as number;
            const width = Math.max(0, Math.floor((args[2] as number) || 0));
            const height = Math.max(0, Math.floor((args[3] as number) || 0));
            const rb = boundRenderbuffers.get(target) ?? boundRenderbuffers.get(GL_RENDERBUFFER) ?? null;
            if (rb) {
                renderbufferBytes.set(rb, width * height * bytesPerTexel(internalformat));
            }
            return origRenderbufferStorage
                ? origRenderbufferStorage(target, internalformat, width, height)
                : undefined;
        });

        wrap('renderbufferStorageMultisample', (...args: unknown[]) => {
            const target = args[0] as number;
            const samples = Math.max(1, Math.floor((args[1] as number) || 1));
            const internalformat = args[2] as number;
            const width = Math.max(0, Math.floor((args[3] as number) || 0));
            const height = Math.max(0, Math.floor((args[4] as number) || 0));
            const rb = boundRenderbuffers.get(target) ?? boundRenderbuffers.get(GL_RENDERBUFFER) ?? null;
            if (rb) {
                renderbufferBytes.set(rb, width * height * bytesPerTexel(internalformat) * samples);
            }
            return origRenderbufferStorageMultisample
                ? origRenderbufferStorageMultisample(target, samples, internalformat, width, height)
                : undefined;
        });

        wrap('deleteRenderbuffer', (...args: unknown[]) => {
            const rb = (args[0] as WebGLRenderbuffer | null) ?? null;
            if (rb) {
                renderbufferBytes.delete(rb);
                for (const [k, v] of boundRenderbuffers.entries()) {
                    if (v === rb) boundRenderbuffers.set(k, null);
                }
            }
            return origDeleteRenderbuffer ? origDeleteRenderbuffer(rb) : undefined;
        });

        // Also keep GL_ARRAY_BUFFER reference explicit for linting clarity
        void GL_ARRAY_BUFFER;

        const getVboBytes = (): number => {
            let total = 0;
            for (const b of bufferBytes.values()) {
                total += b;
            }
            return total;
        };

        const getTextureBytes = (): number => {
            let total = 0;
            for (const entry of textureEntries.values()) {
                if (entry.storageTotalBytes > 0) {
                    total += entry.storageTotalBytes;
                } else if (entry.hasGeneratedMipmaps) {
                    total += Math.ceil((entry.level0Bytes * 4) / 3);
                } else {
                    total += entry.level0Bytes + sumMapValues(entry.explicitMipBytes);
                }
            }
            return total;
        };

        const getFramebufferBytes = (): number => {
            let total = 0;
            for (const b of renderbufferBytes.values()) {
                total += b;
            }
            const width = Math.max(0, gl.drawingBufferWidth || 0);
            const height = Math.max(0, gl.drawingBufferHeight || 0);
            const attrs = (typeof gl.getContextAttributes === 'function'
                ? gl.getContextAttributes()
                : null) ?? { antialias: false, depth: true, stencil: false };
            const bpp = 4 + ((attrs.depth || attrs.stencil) ? 4 : 0);
            const sampleScale = attrs.antialias ? 4 : 1;
            total += width * height * bpp * sampleScale;
            return total;
        };

        let detached = false;
        const detach = (): void => {
            if (detached) return;
            detached = true;
            for (let i = restoreList.length - 1; i >= 0; i--) {
                const item = restoreList[i];
                glAny[item.name] = item.fn as (...args: unknown[]) => unknown;
            }
            const idx = this.attachedContexts.indexOf(state);
            if (idx >= 0) {
                this.attachedContexts.splice(idx, 1);
            }
        };

        const state: AttachedContextState = {
            gl,
            detach,
            getVboBytes,
            getTextureBytes,
            getFramebufferBytes
        };
        this.attachedContexts.push(state);
        return detach;
    }

    public registerHostBuffer(tag: string, byteLength: number): void {
        if (!Number.isFinite(byteLength) || byteLength < 0) {
            this.hostBuffers.set(tag, 0);
            return;
        }
        this.hostBuffers.set(tag, Math.floor(byteLength));
    }

    public unregisterHostBuffer(tag: string): void {
        this.hostBuffers.delete(tag);
    }

    public reportWorkerHeapBytes(workerId: string, heapAndStructBytes: number): void {
        if (!Number.isFinite(heapAndStructBytes) || heapAndStructBytes < 0) {
            this.workerHeapBytes.set(workerId, 0);
            return;
        }
        this.workerHeapBytes.set(workerId, Math.floor(heapAndStructBytes));
    }

    public setCdpBaselineSubtractedBytes(bytes: number | null): void {
        if (bytes === null) {
            this.cdpBaselineSubtractedBytes = null;
            return;
        }
        this.cdpBaselineSubtractedBytes = Number.isFinite(bytes) ? Math.max(0, Math.floor(bytes)) : null;
    }

    public snapshot(phase: MemoryLedgerSnapshot['phase']): MemoryLedgerSnapshot {
        let hostArrayBuffersBytes = 0;
        for (const b of this.hostBuffers.values()) {
            hostArrayBuffersBytes += b;
        }

        let gpuVboBytes = 0;
        let gpuTextureBytes = 0;
        let gpuFramebufferBytes = 0;
        for (const ctx of this.attachedContexts) {
            gpuVboBytes += ctx.getVboBytes();
            gpuTextureBytes += ctx.getTextureBytes();
            gpuFramebufferBytes += ctx.getFramebufferBytes();
        }

        let workerHeapTotal = 0;
        for (const b of this.workerHeapBytes.values()) {
            workerHeapTotal += b;
        }

        let mainHeapBytes = 0;
        const perf = typeof performance !== 'undefined'
            ? (performance as Performance & { memory?: { usedJSHeapSize?: number } })
            : undefined;
        if (perf?.memory && typeof perf.memory.usedJSHeapSize === 'number') {
            mainHeapBytes = Math.max(0, Math.floor(perf.memory.usedJSHeapSize));
        }

        const jsHeapDeltaBytes = this.cdpBaselineSubtractedBytes !== null
            ? this.cdpBaselineSubtractedBytes
            : mainHeapBytes + workerHeapTotal;

        const totalAllocatedBytes =
            hostArrayBuffersBytes +
            gpuVboBytes +
            gpuTextureBytes +
            gpuFramebufferBytes +
            jsHeapDeltaBytes;

        return {
            phase,
            jsHeapDeltaBytes,
            hostArrayBuffersBytes,
            gpuVboBytes,
            gpuTextureBytes,
            gpuFramebufferBytes,
            totalAllocatedBytes,
            cdpBaselineSubtractedBytes: this.cdpBaselineSubtractedBytes
        };
    }
}

export const memoryLedger = new MemoryLedger();

if (typeof window !== 'undefined') {
    (window as unknown as { __ORR_MEMORY_LEDGER__?: MemoryLedger }).__ORR_MEMORY_LEDGER__ = memoryLedger;
}
