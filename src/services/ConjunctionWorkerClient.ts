/**
 * Main-thread client managing off-thread conjunction worker(s) with:
 * - Zero-COOP/COEP transferable ping-pong slabs (500 x 192 B = 96,000 B default)
 * - Detached-buffer recovery on SCREEN_ERROR / worker.onerror (zero deadlock)
 * - Version fencing by (catalogRevision, requestId)
 * - Multi-shard support (maxShardWorkers: 1 | 2 | 3) with Shard-0 posNow backfill (DEF-057)
 * - Direct 6-DOF TCA vector hydration from resultSlab[base + 12..23]
 */

import type { OrbitClass, TLE } from '../types/aerospace';
import {
    safeCatalogKey,
    type ScreeningResult
} from './conjunctionMath';
import {
    RESULT_SLAB_BYTES_PER_ALERT,
    RESULT_SLAB_STRIDE_F64,
    type ConjunctionWorkerRequest,
    type ConjunctionWorkerResponse,
    type WorkerCatalogEntry
} from './conjunctionWorkerCore';
import {
    mergeShardResults,
    type ConjunctionWorkerPassOptions,
    type PendingPass,
    type PingPongSlot,
    type ShardResultEntry
} from './conjunctionWorkerClientHelpers';

export type { ConjunctionWorkerPassOptions };

const DEFAULT_MAX_SLOTS_ALERTS = 500;
const DEFAULT_BITSET_CAPACITY = 40_000;
const MAX_SHARD_INTERVALS = 9; // 180 s / 20 s

export class ConjunctionWorkerClient {
    private readonly maxShardWorkers: 1 | 2 | 3;
    private workers: Worker[] = [];
    private slabByteCapacity = DEFAULT_MAX_SLOTS_ALERTS * RESULT_SLAB_BYTES_PER_ALERT;
    private bitsetByteCapacity = DEFAULT_BITSET_CAPACITY;

    private _catalogRevision = 0;
    private latestIssuedRequestId = 0;
    private terminated = false;

    // Ping-pong slots per worker
    private slotsPerWorker: [PingPongSlot, PingPongSlot][] = [];
    private inFlightByRequest = new Map<
        number,
        {
            pending: PendingPass;
            expectedShards: number;
            receivedShards: number;
            shardResults: ShardResultEntry[];
            failed: boolean;
            aborted: boolean;
        }
    >();
    private coalescedPending: PendingPass | null = null;
    private activeSlotMap = new Map<string, number>(); // `${requestId}:${shardIdx}` -> slotIdx

    constructor(options?: { maxShardWorkers?: 1 | 2 | 3 }) {
        this.maxShardWorkers = options?.maxShardWorkers ?? 1;
        this.spawnWorkers();
    }

    get catalogRevision(): number {
        return this._catalogRevision;
    }

    private spawnWorkers(): void {
        if (typeof Worker === 'undefined') {
            return;
        }
        for (let i = 0; i < this.maxShardWorkers; i++) {
            const worker = new Worker(new URL('./conjunction.worker.ts', import.meta.url), {
                type: 'module'
            });
            const slots: [PingPongSlot, PingPongSlot] = [
                {
                    state: 'MAIN_READY',
                    slab: new ArrayBuffer(this.slabByteCapacity),
                    bitset: new Uint8Array(this.bitsetByteCapacity)
                },
                {
                    state: 'MAIN_READY',
                    slab: new ArrayBuffer(this.slabByteCapacity),
                    bitset: new Uint8Array(this.bitsetByteCapacity)
                }
            ];
            this.slotsPerWorker.push(slots);

            const shardIdx = i;
            worker.onmessage = (ev: MessageEvent<ConjunctionWorkerResponse>) => {
                this.handleWorkerResponse(shardIdx, ev.data);
            };
            worker.onerror = (err: ErrorEvent) => {
                this.handleWorkerCrash(shardIdx, err.message || 'Conjunction worker error');
            };
            this.workers.push(worker);
        }
    }

    private ensureSlotCapacity(minAlerts: number, minBitsetBytes: number): void {
        const neededSlabBytes = Math.max(DEFAULT_MAX_SLOTS_ALERTS, minAlerts) * RESULT_SLAB_BYTES_PER_ALERT;
        if (neededSlabBytes > this.slabByteCapacity) {
            this.slabByteCapacity = neededSlabBytes;
            for (const slots of this.slotsPerWorker) {
                for (const slot of slots) {
                    if (slot.state === 'MAIN_READY') {
                        slot.slab = new ArrayBuffer(this.slabByteCapacity);
                    }
                }
            }
        }
        if (minBitsetBytes > this.bitsetByteCapacity) {
            this.bitsetByteCapacity = Math.max(DEFAULT_BITSET_CAPACITY, Math.ceil(minBitsetBytes * 1.25));
            for (const slots of this.slotsPerWorker) {
                for (const slot of slots) {
                    if (slot.state === 'MAIN_READY') {
                        slot.bitset = new Uint8Array(this.bitsetByteCapacity);
                    }
                }
            }
        }
    }

    private reclaimSlot(
        shardIdx: number,
        slotIdx: number,
        returnedSlab?: ArrayBuffer,
        returnedBitset?: ArrayBuffer
    ): void {
        const slots = this.slotsPerWorker[shardIdx];
        if (!slots) return;
        const slot = slots[slotIdx];
        if (!slot) return;

        if (returnedSlab && returnedSlab.byteLength >= this.slabByteCapacity) {
            slot.slab = returnedSlab;
        } else {
            slot.slab = new ArrayBuffer(this.slabByteCapacity);
        }

        if (returnedBitset && returnedBitset.byteLength >= this.bitsetByteCapacity) {
            slot.bitset = new Uint8Array(returnedBitset);
        } else {
            slot.bitset = new Uint8Array(this.bitsetByteCapacity);
        }

        slot.state = 'MAIN_READY';
    }

    private handleWorkerCrash(shardIdx: number, message: string): void {
        const slots = this.slotsPerWorker[shardIdx];
        if (slots) {
            for (let s = 0; s < 2; s++) {
                if (slots[s].state === 'TRANSFERRED_TO_WORKER') {
                    this.reclaimSlot(shardIdx, s);
                }
            }
        }
        for (const [reqId, state] of Array.from(this.inFlightByRequest.entries())) {
            state.failed = true;
            this.inFlightByRequest.delete(reqId);
            state.pending.reject(new Error(message));
        }
        this.flushCoalesced();
    }

    private handleWorkerResponse(shardIdx: number, msg: ConjunctionWorkerResponse): void {
        const slotKey = `${msg.requestId}:${shardIdx}`;
        const slotIdx = this.activeSlotMap.get(slotKey);
        this.activeSlotMap.delete(slotKey);

        if (slotIdx !== undefined) {
            this.reclaimSlot(shardIdx, slotIdx, msg.resultSlab, msg.returnedVisibilityBitset);
        }

        if (msg.requestId < 0) {
            this.flushCoalesced();
            return;
        }

        const flight = this.inFlightByRequest.get(msg.requestId);
        if (!flight) {
            this.flushCoalesced();
            return;
        }

        // Fence stale revisions / superseded requests
        const isStale =
            msg.catalogRevision !== this._catalogRevision ||
            msg.requestId < this.latestIssuedRequestId;

        if (msg.type === 'SCREEN_ERROR') {
            flight.failed = true;
            if (flight.receivedShards + 1 >= flight.expectedShards || isStale) {
                this.inFlightByRequest.delete(msg.requestId);
                if (isStale) {
                    flight.pending.resolve(null);
                } else {
                    flight.pending.reject(new Error(msg.message));
                }
            } else {
                flight.receivedShards++;
            }
            this.flushCoalesced();
            return;
        }

        flight.receivedShards++;
        if (msg.aborted || isStale) {
            flight.aborted = true;
        } else if (!flight.failed && msg.alertCount > 0 && msg.resultSlab.byteLength > 0) {
            const view = new Float64Array(
                msg.resultSlab,
                0,
                Math.min(msg.alertCount * RESULT_SLAB_STRIDE_F64, Math.floor(msg.resultSlab.byteLength / 8))
            );
            const copySlab = new Float64Array(view.length);
            copySlab.set(view);
            flight.shardResults.push({ shardIdx, res: msg, copySlab });
        } else if (!flight.failed) {
            flight.shardResults.push({ shardIdx, res: msg, copySlab: new Float64Array(0) });
        }

        if (flight.receivedShards >= flight.expectedShards) {
            this.inFlightByRequest.delete(msg.requestId);
            if (flight.aborted || isStale || flight.failed) {
                flight.pending.resolve(null);
            } else {
                flight.pending.resolve(mergeShardResults(flight.pending, flight.shardResults));
            }
        }

        this.flushCoalesced();
    }

    private findReadySlotIndex(shardIdx: number): number {
        const slots = this.slotsPerWorker[shardIdx];
        if (!slots) return -1;
        if (slots[0].state === 'MAIN_READY') return 0;
        if (slots[1].state === 'MAIN_READY') return 1;
        return -1;
    }

    private dispatchPass(pending: PendingPass): boolean {
        const workerCount = this.workers.length;
        if (workerCount === 0) return false;

        const lookaheadSec = pending.options.lookaheadSec ?? 180;
        const useShards =
            workerCount > 1 && lookaheadSec > 20 && lookaheadSec <= 200 ? workerCount : 1;

        for (let i = 0; i < useShards; i++) {
            if (this.findReadySlotIndex(i) < 0) return false;
        }

        this.ensureSlotCapacity(
            pending.options.maxAlerts ?? 25,
            pending.options.visibilityBitset.byteLength
        );

        const flight = {
            pending,
            expectedShards: useShards,
            receivedShards: 0,
            shardResults: [],
            failed: false,
            aborted: false
        };
        this.inFlightByRequest.set(pending.requestId, flight);

        const intervalsPerShard = Math.ceil(MAX_SHARD_INTERVALS / useShards);

        for (let i = 0; i < useShards; i++) {
            const slotIdx = this.findReadySlotIndex(i);
            const slot = this.slotsPerWorker[i][slotIdx];
            slot.bitset.fill(0);
            slot.bitset.set(
                pending.options.visibilityBitset.subarray(
                    0,
                    Math.min(pending.options.visibilityBitset.length, slot.bitset.length)
                )
            );
            slot.state = 'TRANSFERRED_TO_WORKER';
            this.activeSlotMap.set(`${pending.requestId}:${i}`, slotIdx);

            const sliceRange: [number, number] | undefined =
                useShards > 1
                    ? [i * intervalsPerShard, Math.min(MAX_SHARD_INTERVALS, (i + 1) * intervalsPerShard)]
                    : undefined;

            const msg: ConjunctionWorkerRequest = {
                type: 'SCREEN_PASS',
                requestId: pending.requestId,
                catalogRevision: pending.catalogRevision,
                simTimeMs: pending.options.simTimeMs,
                thresholdKm: pending.options.thresholdKm,
                lookaheadSec,
                maxAlerts: pending.options.maxAlerts ?? 25,
                includeSiblingDebris: pending.options.includeSiblingDebris ?? false,
                visibilityBitset: slot.bitset,
                returnSlab: slot.slab,
                ...(sliceRange ? { sliceRange } : {})
            };

            this.workers[i].postMessage(msg, [slot.slab, slot.bitset.buffer]);
        }

        return true;
    }

    private flushCoalesced(): void {
        if (!this.coalescedPending || this.terminated) return;
        const next = this.coalescedPending;
        if (this.dispatchPass(next)) {
            this.coalescedPending = null;
        }
    }

    syncCatalog(data: readonly TLE[], getOrbitType: (sat: TLE) => OrbitClass): number {
        this._catalogRevision++;
        const entries: WorkerCatalogEntry[] = new Array(data.length);
        for (let i = 0; i < data.length; i++) {
            const sat = data[i];
            entries[i] = {
                index: i,
                name: sat.name,
                catalogNo: safeCatalogKey(sat),
                line1: sat.line1,
                line2: sat.line2,
                constellationId: sat.constellationId,
                constellationIds: sat.constellationIds,
                orbitType: getOrbitType(sat),
                breakupId: sat.breakupId,
                originParentId: sat.originParentId,
                breakupEpochMs: sat.breakupEpochMs,
                generation: sat.generation
            };
        }
        this.ensureSlotCapacity(DEFAULT_MAX_SLOTS_ALERTS, entries.length);

        const msg: ConjunctionWorkerRequest = {
            type: 'SYNC_CATALOG',
            catalogRevision: this._catalogRevision,
            entries
        };
        for (const worker of this.workers) {
            worker.postMessage(msg);
        }
        return this._catalogRevision;
    }

    setCaPack(packId: string, packVersion: number, cloneBuffer: ArrayBuffer): void {
        for (let i = 0; i < this.workers.length; i++) {
            const buf = i === this.workers.length - 1 ? cloneBuffer : cloneBuffer.slice(0);
            const msg: ConjunctionWorkerRequest = {
                type: 'SET_CA_PACK',
                packId,
                packVersion,
                buffer: buf
            };
            this.workers[i].postMessage(msg, [buf]);
        }
    }

    evictCaPack(packId: string, packVersion: number): void {
        const msg: ConjunctionWorkerRequest = {
            type: 'EVICT_CA_PACK',
            packId,
            packVersion
        };
        for (const worker of this.workers) {
            worker.postMessage(msg);
        }
    }

    clearCaPacks(packVersion: number): void {
        const msg: ConjunctionWorkerRequest = {
            type: 'CLEAR_CA_PACKS',
            packVersion
        };
        for (const worker of this.workers) {
            worker.postMessage(msg);
        }
    }

    requestScreenPass(
        options: ConjunctionWorkerPassOptions,
        catalogSnapshot: readonly TLE[]
    ): Promise<(ScreeningResult & { knotPrepropMs: number; narrowPhaseMs: number }) | null> {
        if (this.terminated || this.workers.length === 0) {
            return Promise.resolve(null);
        }

        const requestId = ++this.latestIssuedRequestId;
        const catalogRevision = this._catalogRevision;

        return new Promise((resolve, reject) => {
            const pending: PendingPass = {
                options,
                catalogSnapshot,
                requestId,
                catalogRevision,
                resolve,
                reject
            };

            if (!this.dispatchPass(pending)) {
                this.abortInFlight();
                if (this.coalescedPending) {
                    this.coalescedPending.resolve(null);
                }
                this.coalescedPending = pending;
            }
        });
    }

    abortInFlight(): void {
        const msg: ConjunctionWorkerRequest = {
            type: 'ABORT',
            upToRequestId: this.latestIssuedRequestId,
            catalogRevision: this._catalogRevision
        };
        for (const worker of this.workers) {
            worker.postMessage(msg);
        }
    }

    terminate(): void {
        this.terminated = true;
        if (this.coalescedPending) {
            this.coalescedPending.resolve(null);
            this.coalescedPending = null;
        }
        for (const flight of this.inFlightByRequest.values()) {
            flight.pending.resolve(null);
        }
        this.inFlightByRequest.clear();
        this.activeSlotMap.clear();
        for (const worker of this.workers) {
            worker.terminate();
        }
        this.workers = [];
        this.slotsPerWorker = [];
    }
}
