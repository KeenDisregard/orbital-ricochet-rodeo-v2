export interface TextureEntry {
    width: number;
    height: number;
    internalformat: number;
    level0Bytes: number;
    explicitMipBytes: Map<number, number>;
    storageTotalBytes: number;
    hasGeneratedMipmaps: boolean;
}

export interface AttachedContextState {
    gl: WebGL2RenderingContext;
    detach: () => void;
    getVboBytes: () => number;
    getTextureBytes: () => number;
    getFramebufferBytes: () => number;
}

// WebGL2 constants (avoid importing DOM/browser-only global enums in Node Vitest)
export const GL_ARRAY_BUFFER = 0x8892;
export const GL_ELEMENT_ARRAY_BUFFER = 0x8893;
export const GL_TEXTURE0 = 0x84C0;
export const GL_RENDERBUFFER = 0x8D41;

const GL_ALPHA = 0x1906;
const GL_RGB = 0x1907;
const GL_RGBA = 0x1908;
const GL_LUMINANCE = 0x1909;
const GL_LUMINANCE_ALPHA = 0x190A;
const GL_RED = 0x1903;
const GL_RG = 0x8227;
const GL_DEPTH_COMPONENT = 0x1902;
const GL_DEPTH_STENCIL = 0x84F9;

const GL_UNSIGNED_SHORT = 0x1403;
const GL_UNSIGNED_INT = 0x1405;
const GL_FLOAT = 0x1406;
const GL_HALF_FLOAT = 0x140B;
const GL_UNSIGNED_SHORT_4_4_4_4 = 0x8033;
const GL_UNSIGNED_SHORT_5_5_5_1 = 0x8034;
const GL_UNSIGNED_SHORT_5_6_5 = 0x8363;

const GL_R8 = 0x8229;
const GL_RG8 = 0x822B;
const GL_RGB8 = 0x8051;
const GL_RGBA8 = 0x8058;
const GL_SRGB8 = 0x8C41;
const GL_SRGB8_ALPHA8 = 0x8C43;
const GL_R16F = 0x822D;
const GL_RG16F = 0x822F;
const GL_RGB16F = 0x881B;
const GL_RGBA16F = 0x881A;
const GL_R32F = 0x822E;
const GL_RG32F = 0x8230;
const GL_RGB32F = 0x8815;
const GL_RGBA32F = 0x8814;
const GL_RGB565 = 0x8D62;
const GL_RGBA4 = 0x8056;
const GL_RGB5_A1 = 0x8057;
const GL_RGB10_A2 = 0x8059;
const GL_R11F_G11F_B10F = 0x8C3A;
const GL_DEPTH_COMPONENT16 = 0x81A5;
const GL_DEPTH_COMPONENT24 = 0x81A6;
const GL_DEPTH_COMPONENT32F = 0x8CAC;
const GL_DEPTH24_STENCIL8 = 0x88F0;
const GL_DEPTH32F_STENCIL8 = 0x8CAD;
const GL_STENCIL_INDEX8 = 0x8D48;

export function bytesPerTexel(internalformat: number, type?: number): number {
    switch (internalformat) {
        case GL_R8:
        case GL_STENCIL_INDEX8:
            return 1;
        case GL_RG8:
        case GL_R16F:
        case GL_RGB565:
        case GL_RGBA4:
        case GL_RGB5_A1:
        case GL_DEPTH_COMPONENT16:
            return 2;
        case GL_RGB8:
        case GL_SRGB8:
            return 3;
        case GL_RGBA8:
        case GL_SRGB8_ALPHA8:
        case GL_RG16F:
        case GL_R32F:
        case GL_RGB10_A2:
        case GL_R11F_G11F_B10F:
        case GL_DEPTH_COMPONENT24:
        case GL_DEPTH_COMPONENT32F:
        case GL_DEPTH24_STENCIL8:
            return 4;
        case GL_RGB16F:
            return 6;
        case GL_RGBA16F:
        case GL_RG32F:
        case GL_DEPTH32F_STENCIL8:
            return 8;
        case GL_RGB32F:
            return 12;
        case GL_RGBA32F:
            return 16;
        case GL_ALPHA:
        case GL_LUMINANCE:
        case GL_RED:
            if (type === GL_FLOAT || type === GL_UNSIGNED_INT) return 4;
            if (type === GL_HALF_FLOAT || type === GL_UNSIGNED_SHORT) return 2;
            return 1;
        case GL_LUMINANCE_ALPHA:
        case GL_RG:
            if (type === GL_FLOAT) return 8;
            if (type === GL_HALF_FLOAT) return 4;
            return 2;
        case GL_RGB:
            if (type === GL_FLOAT) return 12;
            if (type === GL_HALF_FLOAT) return 6;
            if (type === GL_UNSIGNED_SHORT_5_6_5) return 2;
            return 3;
        case GL_RGBA:
            if (type === GL_FLOAT) return 16;
            if (type === GL_HALF_FLOAT) return 8;
            if (type === GL_UNSIGNED_SHORT_4_4_4_4 || type === GL_UNSIGNED_SHORT_5_5_5_1) return 2;
            return 4;
        case GL_DEPTH_COMPONENT:
            return type === GL_UNSIGNED_SHORT ? 2 : 4;
        case GL_DEPTH_STENCIL:
            return 4;
        default:
            return 4;
    }
}

export function sumMapValues(map: Map<number, number>): number {
    let total = 0;
    for (const v of map.values()) {
        total += v;
    }
    return total;
}

export function extractTexSourceDims(source: unknown): { width: number; height: number } {
    if (!source || typeof source !== 'object') {
        return { width: 0, height: 0 };
    }
    const obj = source as Record<string, unknown>;
    // DEF-057: guard videoWidth/videoHeight in 6-arg texImage2D overloads (e.g. HTMLVideoElement)
    const rawW =
        typeof obj.videoWidth === 'number' && obj.videoWidth > 0
            ? obj.videoWidth
            : typeof obj.naturalWidth === 'number' && obj.naturalWidth > 0
                ? obj.naturalWidth
                : typeof obj.width === 'number'
                    ? obj.width
                    : 0;
    const rawH =
        typeof obj.videoHeight === 'number' && obj.videoHeight > 0
            ? obj.videoHeight
            : typeof obj.naturalHeight === 'number' && obj.naturalHeight > 0
                ? obj.naturalHeight
                : typeof obj.height === 'number'
                    ? obj.height
                    : 0;
    return {
        width: Math.max(0, Math.floor(rawW)),
        height: Math.max(0, Math.floor(rawH))
    };
}

export function computeBufferDataBytes(args: unknown[]): number {
    const [, sizeOrData, , srcOffset, length] = args as [
        number,
        number | ArrayBufferView | ArrayBuffer | null | undefined,
        number,
        number | undefined,
        number | undefined
    ];
    if (sizeOrData === null || sizeOrData === undefined) {
        return 0;
    }
    if (typeof sizeOrData === 'number') {
        return Math.max(0, sizeOrData);
    }
    const bpe = 'BYTES_PER_ELEMENT' in sizeOrData
        ? (sizeOrData as ArrayBufferView & { BYTES_PER_ELEMENT: number }).BYTES_PER_ELEMENT
        : 1;
    if (args.length >= 4) {
        const elementCount = length !== undefined && length > 0
            ? length
            : (sizeOrData.byteLength / bpe) - (srcOffset || 0);
        return Math.max(0, elementCount * bpe);
    }
    return Math.max(0, sizeOrData.byteLength);
}
