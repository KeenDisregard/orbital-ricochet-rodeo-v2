import type { Vector3D } from '../types/aerospace';
import {
    ORB_BACKGROUND_1M_COUNT,
    ORB_MAX_CAPACITY,
    ORB_TIER_B_RESERVE_CAPACITY,
    ORB_TIER_B_RESERVE_OFFSET,
    evaluateSecularJ2GpuMirror,
    roundEvenF32,
    veltkampSplit12F32,
    writeOrbRecord,
    type OrbRecordInput
} from '../physics/secularJ2GpuMirror';
import { memoryLedger } from './memoryLedger';
import { splitElapsedSeconds4 } from './TimeService';

export const REBASE_SOFT_HORIZON_SEC = 86_400;   // 24 h automatic background re-base trigger
export const REBASE_HARD_CEILING_SEC = 172_800;  // 48 h hard |Delta t| invariant

const TWO_PI_F64 = 2.0 * Math.PI;
const TWO_PI_HI_F32 = Math.fround(6.2831854820251465);
const TWO_PI_LO_F32 = Math.fround(-1.7484555315695208e-7);

function modTwoPiF64(rad: number): number {
    return ((rad % TWO_PI_F64) + TWO_PI_F64) % TWO_PI_F64;
}

function foldHalfF64(cyc: number): number {
    return cyc - Math.round(cyc);
}

function extractArrayBuffer(input: ArrayBuffer | ArrayBufferView): ArrayBuffer {
    if (input instanceof ArrayBuffer) {
        return input;
    }
    return input.buffer as ArrayBuffer;
}

export interface MillionHydrationPayload {
    primaryOrbBuffer: Float32Array | ArrayBuffer;
    phaseLoBuffer: Float32Array | ArrayBuffer;
    initialMCurr: Float32Array | ArrayBuffer;
    anchorPhaseF64: Float64Array | ArrayBuffer;
    count: number;
    rebaseEpochMs: number;
}

export class MillionStateManager {
    private _isBackgroundHydrated = false;
    private _primaryOrbBuffer: ArrayBuffer = new ArrayBuffer(0);
    private _primaryF32: Float32Array = new Float32Array(this._primaryOrbBuffer);
    private _primaryU32: Uint32Array = new Uint32Array(this._primaryOrbBuffer);
    private _phaseLoF32: Float32Array = new Float32Array(0);
    private _mCurr: Float32Array = new Float32Array(0);
    private _anchorPhaseF64: Float64Array = new Float64Array(0);

    // Compact 100,000-slot pre-hydration Tier (b) reserve (9,200,000 B = 8.77 MiB)
    private _preHydrationReserveAllocated = false;
    private _reservePrimaryBuffer: ArrayBuffer | null = null;
    private _reservePrimaryF32: Float32Array | null = null;
    private _reservePrimaryU32: Uint32Array | null = null;
    private _reservePhaseLoF32: Float32Array | null = null;
    private _reserveMCurr: Float32Array | null = null;
    private _reserveAnchorPhaseF64: Float64Array | null = null;

    // Per-slot injection epochMs for Tier (b) reserve slots 0..99,999 (800,000 B = 0.76 MiB)
    public readonly tierBAnchorEpochMs: Float64Array = new Float64Array(ORB_TIER_B_RESERVE_CAPACITY);

    private _anchorEpochMs = 0;
    private _rebaseEpochMs = 0;
    private _activeBackgroundCount = 0;
    private _activeTierBCloudCount = 0;
    private _latchedSimTimeMs = 0;
    private _latchedDtSplit: [number, number, number, number] = [0, 0, 0, 0];
    private _isMCurrMaterializedAtLatchedTime = true;
    private _rebaseGeneration = 0;

    constructor() {
        memoryLedger.registerHostBuffer('million:tierBAnchorEpochMs', this.tierBAnchorEpochMs.byteLength);
    }

    public get isBackgroundHydrated(): boolean {
        return this._isBackgroundHydrated;
    }

    public get primaryOrbArrayBuffer(): ArrayBuffer {
        if (this._isBackgroundHydrated) {
            return this._primaryOrbBuffer;
        }
        if (this._reservePrimaryBuffer) {
            return this._reservePrimaryBuffer;
        }
        return this._primaryOrbBuffer;
    }

    public get primaryF32(): Float32Array {
        return this._isBackgroundHydrated
            ? this._primaryF32
            : (this._reservePrimaryF32 ?? this._primaryF32);
    }

    public get primaryU32(): Uint32Array {
        return this._isBackgroundHydrated
            ? this._primaryU32
            : (this._reservePrimaryU32 ?? this._primaryU32);
    }

    public get phaseLoF32(): Float32Array {
        return this._isBackgroundHydrated
            ? this._phaseLoF32
            : (this._reservePhaseLoF32 ?? this._phaseLoF32);
    }

    public get mCurr(): Float32Array {
        return this._isBackgroundHydrated
            ? this._mCurr
            : (this._reserveMCurr ?? this._mCurr);
    }

    public get anchorPhaseF64(): Float64Array {
        return this._isBackgroundHydrated
            ? this._anchorPhaseF64
            : (this._reserveAnchorPhaseF64 ?? this._anchorPhaseF64);
    }

    public get anchorEpochMs(): number {
        return this._anchorEpochMs;
    }

    public get rebaseEpochMs(): number {
        return this._rebaseEpochMs;
    }

    public get activeBackgroundCount(): number {
        return this._activeBackgroundCount;
    }

    public get activeTierBCloudCount(): number {
        return this._activeTierBCloudCount;
    }

    public get latchedSimTimeMs(): number {
        return this._latchedSimTimeMs;
    }

    public get latchedDtSplit(): readonly [number, number, number, number] {
        return this._latchedDtSplit;
    }

    public get isMCurrMaterializedAtLatchedTime(): boolean {
        return this._isMCurrMaterializedAtLatchedTime;
    }

    public get rebaseGeneration(): number {
        return this._rebaseGeneration;
    }

    private ensurePreHydrationReserve(): void {
        if (this._isBackgroundHydrated || this._preHydrationReserveAllocated) {
            return;
        }
        const pBuf = new ArrayBuffer(ORB_TIER_B_RESERVE_CAPACITY * 8 * 4); // 3,200,000 B
        const phaseLo = new Float32Array(ORB_TIER_B_RESERVE_CAPACITY * 2); // 800,000 B
        const mCurr = new Float32Array(ORB_TIER_B_RESERVE_CAPACITY);       // 400,000 B
        const anchorF64 = new Float64Array(ORB_TIER_B_RESERVE_CAPACITY * 6); // 4,800,000 B

        this._reservePrimaryBuffer = pBuf;
        this._reservePrimaryF32 = new Float32Array(pBuf);
        this._reservePrimaryU32 = new Uint32Array(pBuf);
        this._reservePhaseLoF32 = phaseLo;
        this._reserveMCurr = mCurr;
        this._reserveAnchorPhaseF64 = anchorF64;
        this._preHydrationReserveAllocated = true;

        memoryLedger.registerHostBuffer(
            'million:preHydrationTierBReserve',
            pBuf.byteLength + phaseLo.byteLength + mCurr.byteLength + anchorF64.byteLength
        );
    }

    private resolveSlot(externalIndex: number): {
        primaryF32: Float32Array;
        phaseLoF32: Float32Array;
        mCurr: Float32Array;
        localIndex: number;
    } {
        if (!Number.isInteger(externalIndex) || externalIndex < 0) {
            throw new RangeError(`Invalid .orb index: ${String(externalIndex)}`);
        }
        if (this._isBackgroundHydrated) {
            if (externalIndex >= ORB_MAX_CAPACITY) {
                throw new RangeError(`.orb index ${externalIndex} out of bounds (capacity ${ORB_MAX_CAPACITY})`);
            }
            return {
                primaryF32: this._primaryF32,
                phaseLoF32: this._phaseLoF32,
                mCurr: this._mCurr,
                localIndex: externalIndex
            };
        }
        if (
            externalIndex >= ORB_TIER_B_RESERVE_OFFSET &&
            externalIndex < ORB_TIER_B_RESERVE_OFFSET + ORB_TIER_B_RESERVE_CAPACITY &&
            this._reservePrimaryF32 &&
            this._reservePhaseLoF32 &&
            this._reserveMCurr
        ) {
            return {
                primaryF32: this._reservePrimaryF32,
                phaseLoF32: this._reservePhaseLoF32,
                mCurr: this._reserveMCurr,
                localIndex: externalIndex - ORB_TIER_B_RESERVE_OFFSET
            };
        }
        throw new RangeError(`Index ${externalIndex} unavailable before background hydration`);
    }

    private projectSlotToRebaseEpoch(
        primaryF32: Float32Array,
        phaseLoF32: Float32Array,
        anchorPhaseF64: Float64Array,
        localIndex: number,
        slotAnchorEpochMs: number,
        targetRebaseEpochMs: number
    ): void {
        const dtAnchorSec = (targetRebaseEpochMs - slotAnchorEpochMs) / 1000.0;
        const b6 = localIndex * 6;
        const raan0Anchor = anchorPhaseF64[b6];
        const argp0Anchor = anchorPhaseF64[b6 + 1];
        const m0CycAnchor = anchorPhaseF64[b6 + 2];
        const raanDotF64 = anchorPhaseF64[b6 + 3];
        const argpDotF64 = anchorPhaseF64[b6 + 4];
        const fMCycF64 = anchorPhaseF64[b6 + 5];

        const raanNew = modTwoPiF64(raan0Anchor + raanDotF64 * dtAnchorSec);
        const argpNew = modTwoPiF64(argp0Anchor + argpDotF64 * dtAnchorSec);
        const mCycNew = foldHalfF64(m0CycAnchor + fMCycF64 * dtAnchorSec);
        const [mHi, mLo] = veltkampSplit12F32(mCycNew);

        const b8 = localIndex * 8;
        primaryF32[b8 + 3] = Math.fround(raanNew);
        primaryF32[b8 + 4] = Math.fround(argpNew);
        primaryF32[b8 + 5] = mHi;

        const b2 = localIndex * 2;
        phaseLoF32[b2 + 1] = mLo;
    }

    /**
     * Direct zero-copy adoption of transferred 1,100,000-capacity ArrayBuffers.
     * Preserves any pre-hydration Tier (b) breakup cloud records and captures
     * PEAK_HYDRATION snapshot before releasing the compact 8.77 MiB reserve.
     */
    public hydrateFromTransfer(payload: MillionHydrationPayload): void {
        const pBuf = extractArrayBuffer(payload.primaryOrbBuffer);
        const loBuf = extractArrayBuffer(payload.phaseLoBuffer);
        const mBuf = extractArrayBuffer(payload.initialMCurr);
        const anchorBuf = extractArrayBuffer(payload.anchorPhaseF64);

        this._primaryOrbBuffer = pBuf;
        this._primaryF32 = new Float32Array(pBuf);
        this._primaryU32 = new Uint32Array(pBuf);
        this._phaseLoF32 = new Float32Array(loBuf);
        this._mCurr = new Float32Array(mBuf);
        this._anchorPhaseF64 = new Float64Array(anchorBuf);

        this._isBackgroundHydrated = true;
        this._activeBackgroundCount = Math.max(0, Math.min(ORB_BACKGROUND_1M_COUNT, payload.count));
        this._anchorEpochMs = payload.rebaseEpochMs;
        this._rebaseEpochMs = payload.rebaseEpochMs;
        this._latchedSimTimeMs = payload.rebaseEpochMs;
        this._latchedDtSplit = [0, 0, 0, 0];
        this._isMCurrMaterializedAtLatchedTime = true;

        memoryLedger.registerHostBuffer('million:primaryOrb', pBuf.byteLength);
        memoryLedger.registerHostBuffer('million:phaseLo', loBuf.byteLength);
        memoryLedger.registerHostBuffer('million:mCurr', mBuf.byteLength);
        memoryLedger.registerHostBuffer('million:anchorPhaseF64', anchorBuf.byteLength);

        // Migrate any pre-hydration Tier (b) cloud records into ORB_TIER_B_RESERVE_OFFSET
        if (
            this._preHydrationReserveAllocated &&
            this._activeTierBCloudCount > 0 &&
            this._reservePrimaryF32 &&
            this._reservePrimaryU32 &&
            this._reservePhaseLoF32 &&
            this._reserveMCurr &&
            this._reserveAnchorPhaseF64
        ) {
            const count = this._activeTierBCloudCount;
            const dstOffset8 = ORB_TIER_B_RESERVE_OFFSET * 8;
            const dstOffset2 = ORB_TIER_B_RESERVE_OFFSET * 2;
            const dstOffset6 = ORB_TIER_B_RESERVE_OFFSET * 6;

            this._primaryF32.set(this._reservePrimaryF32.subarray(0, count * 8), dstOffset8);
            this._primaryU32.set(this._reservePrimaryU32.subarray(0, count * 8), dstOffset8);
            this._phaseLoF32.set(this._reservePhaseLoF32.subarray(0, count * 2), dstOffset2);
            this._mCurr.set(this._reserveMCurr.subarray(0, count), ORB_TIER_B_RESERVE_OFFSET);
            this._anchorPhaseF64.set(this._reserveAnchorPhaseF64.subarray(0, count * 6), dstOffset6);

            for (let k = 0; k < count; k++) {
                this.projectSlotToRebaseEpoch(
                    this._primaryF32,
                    this._phaseLoF32,
                    this._anchorPhaseF64,
                    ORB_TIER_B_RESERVE_OFFSET + k,
                    this.tierBAnchorEpochMs[k],
                    this._rebaseEpochMs
                );
            }
        }

        // Capture PEAK_HYDRATION snapshot while pre-hydration reserve (if allocated) is still live
        memoryLedger.snapshot('PEAK_HYDRATION');

        if (this._preHydrationReserveAllocated) {
            this._reservePrimaryBuffer = null;
            this._reservePrimaryF32 = null;
            this._reservePrimaryU32 = null;
            this._reservePhaseLoF32 = null;
            this._reserveMCurr = null;
            this._reserveAnchorPhaseF64 = null;
            this._preHydrationReserveAllocated = false;
            memoryLedger.unregisterHostBuffer('million:preHydrationTierBReserve');
        }
    }

    public injectTierBCloud(
        records: readonly OrbRecordInput[],
        cloudEpochMs: number = this._latchedSimTimeMs
    ): { startSlot: number; injectedCount: number; activeTierBCount: number } {
        if (!this._isBackgroundHydrated) {
            this.ensurePreHydrationReserve();
            if (this._activeTierBCloudCount === 0 && this._rebaseEpochMs === 0) {
                this._rebaseEpochMs = cloudEpochMs;
                this._anchorEpochMs = cloudEpochMs;
                this._latchedSimTimeMs = cloudEpochMs;
                this._latchedDtSplit = [0, 0, 0, 0];
            }
        }

        const primaryF32 = this.primaryF32;
        const primaryU32 = this.primaryU32;
        const phaseLoF32 = this.phaseLoF32;
        const anchorPhaseF64 = this.anchorPhaseF64;

        const baseReserveK = this._activeTierBCloudCount;
        const available = Math.max(0, ORB_TIER_B_RESERVE_CAPACITY - baseReserveK);
        const injectedCount = Math.min(records.length, available);

        for (let i = 0; i < injectedCount; i++) {
            const k = baseReserveK + i;
            const localIndex = this._isBackgroundHydrated ? ORB_TIER_B_RESERVE_OFFSET + k : k;
            this.tierBAnchorEpochMs[k] = cloudEpochMs;
            writeOrbRecord(primaryF32, primaryU32, phaseLoF32, localIndex, records[i], anchorPhaseF64);
            // Immediately project (raan0, argp0, M0_cyc) to current rebaseEpochMs for 0.0 s sync
            this.projectSlotToRebaseEpoch(
                primaryF32,
                phaseLoF32,
                anchorPhaseF64,
                localIndex,
                cloudEpochMs,
                this._rebaseEpochMs
            );
        }

        this._activeTierBCloudCount = baseReserveK + injectedCount;
        this.materializeMCurr();

        return {
            startSlot: ORB_TIER_B_RESERVE_OFFSET + baseReserveK,
            injectedCount,
            activeTierBCount: this._activeTierBCloudCount
        };
    }

    public clearTierBCloud(): void {
        if (this._activeTierBCloudCount > 0) {
            this.tierBAnchorEpochMs.fill(0, 0, this._activeTierBCloudCount);
        }
        this._activeTierBCloudCount = 0;
        this.materializeMCurr();
    }

    public latchSimulationTick(
        simTimeMs: number,
        options?: { isDiscreteScrub?: boolean; isPauseTransition?: boolean }
    ): boolean {
        if (!Number.isFinite(simTimeMs)) {
            return false;
        }
        this._latchedSimTimeMs = simTimeMs;
        let rebased = false;

        if (this._isBackgroundHydrated || this._activeTierBCloudCount > 0) {
            const dtSec = (simTimeMs - this._rebaseEpochMs) / 1000.0;
            if (Math.abs(dtSec) >= REBASE_SOFT_HORIZON_SEC) {
                this.rebaseEpochFloat64(simTimeMs);
                rebased = true;
            } else {
                this._latchedDtSplit = splitElapsedSeconds4(dtSec);
                this._isMCurrMaterializedAtLatchedTime = false;
            }
        } else {
            this._latchedDtSplit = splitElapsedSeconds4((simTimeMs - this._rebaseEpochMs) / 1000.0);
        }

        if (options?.isDiscreteScrub || options?.isPauseTransition) {
            this.materializeMCurr();
        }

        return rebased;
    }

    private materializeRange(
        primaryF32: Float32Array,
        phaseLoF32: Float32Array,
        mCurr: Float32Array,
        startIdx: number,
        count: number,
        dtSplit: readonly [number, number, number, number]
    ): void {
        const f = Math.fround;
        const dtA = f(dtSplit[0]);
        const dtB = f(dtSplit[1]);
        const dtC = f(dtSplit[2]);
        const dtD = f(dtSplit[3]);
        const dt = f(f(f(dtA + dtB) + dtC) + dtD);

        const end = startIdx + count;
        for (let i = startIdx; i < end; i++) {
            const b8 = i * 8;
            const b2 = i * 2;
            const M0_hi = f(primaryF32[b8 + 5]);
            const fM_hi = f(primaryF32[b8 + 6]);
            const fM_lo = f(phaseLoF32[b2]);
            const M0_lo = f(phaseLoF32[b2 + 1]);

            const pA = f(fM_hi * dtA); let c = f(pA - roundEvenF32(pA));
            const pB = f(fM_hi * dtB); c = f(c + f(pB - roundEvenF32(pB))); c = f(c - roundEvenF32(c));
            const pC = f(fM_hi * dtC); c = f(c + f(pC - roundEvenF32(pC))); c = f(c - roundEvenF32(c));
            const pD = f(fM_hi * dtD); c = f(c + f(pD - roundEvenF32(pD))); c = f(c - roundEvenF32(c));
            const pLo = f(fM_lo * dt); c = f(c + f(pLo - roundEvenF32(pLo))); c = f(c - roundEvenF32(c));
            c = f(c + M0_hi);          c = f(c - roundEvenF32(c));
            c = f(c + M0_lo);          c = f(c - roundEvenF32(c));
            mCurr[i] = f(f(c * TWO_PI_HI_F32) + f(c * TWO_PI_LO_F32));
        }
    }

    public materializeMCurr(): Float32Array {
        if (this._isBackgroundHydrated) {
            if (this._activeBackgroundCount > 0) {
                this.materializeRange(
                    this._primaryF32,
                    this._phaseLoF32,
                    this._mCurr,
                    0,
                    this._activeBackgroundCount,
                    this._latchedDtSplit
                );
            }
            if (this._activeTierBCloudCount > 0) {
                this.materializeRange(
                    this._primaryF32,
                    this._phaseLoF32,
                    this._mCurr,
                    ORB_TIER_B_RESERVE_OFFSET,
                    this._activeTierBCloudCount,
                    this._latchedDtSplit
                );
            }
        } else if (
            this._activeTierBCloudCount > 0 &&
            this._reservePrimaryF32 &&
            this._reservePhaseLoF32 &&
            this._reserveMCurr
        ) {
            this.materializeRange(
                this._reservePrimaryF32,
                this._reservePhaseLoF32,
                this._reserveMCurr,
                0,
                this._activeTierBCloudCount,
                this._latchedDtSplit
            );
        }

        this._isMCurrMaterializedAtLatchedTime = true;
        return this.mCurr;
    }

    /**
     * Throws Error if `!isMCurrMaterializedAtLatchedTime` (forbidding mid-playback
     * direct `mCurr` reads per DEF-056 LOW-02).
     */
    public readLatchedMCurr(index: number): number {
        if (!this._isMCurrMaterializedAtLatchedTime) {
            throw new Error(
                'Cannot read M_curr[i] while playback is unmaterialized; use getCurrentSimPosition(i) or call materializeMCurr() first.'
            );
        }
        const resolved = this.resolveSlot(index);
        return resolved.mCurr[resolved.localIndex];
    }

    /**
     * Single-rounding float64 re-base directly from immutable anchorEpochMs + 6-float64
     * anchorPhaseF64 (0 cumulative float32 drift, 100% reversible).
     */
    public rebaseEpochFloat64(newRebaseEpochMs: number): void {
        if (!Number.isFinite(newRebaseEpochMs)) {
            throw new RangeError('rebaseEpochFloat64 requires a finite epoch timestamp');
        }

        if (this._isBackgroundHydrated) {
            for (let i = 0; i < this._activeBackgroundCount; i++) {
                this.projectSlotToRebaseEpoch(
                    this._primaryF32,
                    this._phaseLoF32,
                    this._anchorPhaseF64,
                    i,
                    this._anchorEpochMs,
                    newRebaseEpochMs
                );
            }
            for (let k = 0; k < this._activeTierBCloudCount; k++) {
                this.projectSlotToRebaseEpoch(
                    this._primaryF32,
                    this._phaseLoF32,
                    this._anchorPhaseF64,
                    ORB_TIER_B_RESERVE_OFFSET + k,
                    this.tierBAnchorEpochMs[k],
                    newRebaseEpochMs
                );
            }
        } else if (
            this._activeTierBCloudCount > 0 &&
            this._reservePrimaryF32 &&
            this._reservePhaseLoF32 &&
            this._reserveAnchorPhaseF64
        ) {
            for (let k = 0; k < this._activeTierBCloudCount; k++) {
                this.projectSlotToRebaseEpoch(
                    this._reservePrimaryF32,
                    this._reservePhaseLoF32,
                    this._reserveAnchorPhaseF64,
                    k,
                    this.tierBAnchorEpochMs[k],
                    newRebaseEpochMs
                );
            }
        }

        this._rebaseEpochMs = newRebaseEpochMs;
        this._rebaseGeneration += 1;
        this._latchedDtSplit = splitElapsedSeconds4((this._latchedSimTimeMs - newRebaseEpochMs) / 1000.0);
        this.materializeMCurr();
    }

    /**
     * Returns TEME ECI position in km (evaluateSecularJ2GpuMirror(...).temeKm).
     */
    public getCurrentSimPosition(index: number): Vector3D {
        const resolved = this.resolveSlot(index);
        return evaluateSecularJ2GpuMirror(
            resolved.primaryF32,
            resolved.phaseLoF32,
            resolved.localIndex,
            this._latchedDtSplit
        ).temeKm;
    }

    /**
     * Returns Three.js right-handed (teme.x, teme.z, -teme.y) scene position in km.
     */
    public getCurrentSimScenePosition(index: number): Vector3D {
        const resolved = this.resolveSlot(index);
        return evaluateSecularJ2GpuMirror(
            resolved.primaryF32,
            resolved.phaseLoF32,
            resolved.localIndex,
            this._latchedDtSplit
        ).sceneXzyKm;
    }
}

export const millionStateManager = new MillionStateManager();
