import * as satellite from 'satellite.js';
import type { TLE } from '../types/aerospace';
import { normalizeTleForSgp4, safeTwoline2satrec } from '../utils/tleCatalog';
import { timeService } from './TimeService';
import { memoryLedger } from './memoryLedger';

interface WorkerEntry {
    worker: Worker;
    start: number;
    end: number;
}

type UpdateCallback = (
    positions: Float32Array,
    velocities: Float32Array | null,
    simTime: number
) => void;

export interface WorkerPoolErrorInfo {
    workerIdx: number;
    kind: 'error' | 'messageerror';
    detail: unknown;
    allWorkersFailed: boolean;
    activeWorkersRemaining: number;
    completedWorkersInRequest: number;
}

type ErrorCallback = (info: WorkerPoolErrorInfo) => void;

export function toFloat32Payload(raw: unknown, label: string = 'payload'): Float32Array {
    if (!raw || typeof raw !== 'object') {
        throw new TypeError(`Malformed worker ${label} payload`);
    }
    if (raw instanceof Float32Array) {
        return raw;
    }
    if (ArrayBuffer.isView(raw)) {
        if (raw.byteLength % 4 !== 0) {
            throw new RangeError(`Unaligned worker ${label} byteLength: ${raw.byteLength}`);
        }
        return new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
    }
    if (raw instanceof ArrayBuffer || Object.prototype.toString.call(raw) === '[object ArrayBuffer]') {
        const ab = raw as ArrayBuffer;
        if (ab.byteLength % 4 !== 0) {
            throw new RangeError(`Unaligned worker ${label} byteLength: ${ab.byteLength}`);
        }
        return new Float32Array(ab);
    }
    throw new TypeError(`Invalid worker ${label} payload type`);
}

function getDefaultWorkerConcurrency(): number {
    if (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) {
        return Math.min(4, Math.max(2, Math.floor(navigator.hardwareConcurrency / 2)));
    }
    return 4;
}

export class WorkerPool {
    private workers: Worker[] = [];
    private workerEntries: WorkerEntry[] = [];
    private workerCount: number;

    // Aggregated buffers
    public interpolatedPositions: Float32Array | null = null;
    public interpolatedVelocities: Float32Array | null = null;

    // Single-clock & requestId-fenced synchronization state
    private activeRequestId = 0;
    private awaitingWorkers = new Set<number>();
    private deadWorkerIndices = new Set<number>();
    private completedWorkersInRequest = 0;
    private pendingResponses = 0;
    private currentStepTime: number;
    private lastStepTime: number | null = null;
    private timer: ReturnType<typeof setInterval> | null = null;
    private isPaused = true;

    // Callbacks
    private onUpdateCallback: UpdateCallback | null = null;
    private onErrorCallback: ErrorCallback | null = null;

    constructor(concurrency = getDefaultWorkerConcurrency()) {
        this.workerCount = Math.max(2, concurrency);
        this.currentStepTime = timeService.now();
        console.log(`[WorkerPool] Initializing with ${this.workerCount} workers`);
    }

    public init(tles: TLE[], initialTime: number = timeService.now()): void {
        this.terminate();
        this.activeRequestId += 1;
        this.awaitingWorkers.clear();
        this.deadWorkerIndices.clear();
        this.completedWorkersInRequest = 0;
        this.pendingResponses = 0;
        this.currentStepTime = initialTime;
        this.lastStepTime = null;

        const totalCount = tles.length;
        this.interpolatedPositions = new Float32Array(totalCount * 3);
        this.interpolatedVelocities = new Float32Array(totalCount * 3);
        memoryLedger.registerHostBuffer('workerpool:interpolatedPositions', this.interpolatedPositions.byteLength);
        memoryLedger.registerHostBuffer('workerpool:interpolatedVelocities', this.interpolatedVelocities.byteLength);

        if (totalCount === 0) {
            return;
        }

        const chunkSize = Math.ceil(totalCount / this.workerCount);
        const requestId = this.activeRequestId;
        const initPayloads: Array<{ worker: Worker; chunk: TLE[] }> = [];

        for (let i = 0; i < this.workerCount; i++) {
            const start = i * chunkSize;
            const end = Math.min(start + chunkSize, totalCount);
            const chunk = tles.slice(start, end);
            if (chunk.length === 0) continue;

            const worker = new Worker(
                new URL('./propagator.worker.ts', import.meta.url),
                { type: 'module' }
            );

            const workerIdx = this.workerEntries.length;
            worker.onmessage = (e) => {
                if (this.workers[workerIdx] !== worker) return;
                this.handleMessage(workerIdx, start, end, e);
            };
            worker.onerror = (e) => {
                if (this.workers[workerIdx] !== worker) return;
                this.handleWorkerError(workerIdx, 'error', e);
            };
            worker.onmessageerror = (e) => {
                if (this.workers[workerIdx] !== worker) return;
                this.handleWorkerError(workerIdx, 'messageerror', e);
            };

            this.workers.push(worker);
            this.workerEntries.push({ worker, start, end });
            this.awaitingWorkers.add(workerIdx);
            initPayloads.push({ worker, chunk });
        }

        this.completedWorkersInRequest = 0;
        this.pendingResponses = this.awaitingWorkers.size;

        for (const { worker, chunk } of initPayloads) {
            worker.postMessage({
                type: 'init',
                data: {
                    satellites: chunk,
                    time: initialTime,
                    requestId
                }
            });
        }
    }

    /**
     * Update authoritative simulation epoch read by tick() without broadcasting
     * or invalidating in-flight worker replies.
     */
    public updateAuthoritativeTime(time: number): void {
        if (Number.isFinite(time)) {
            this.currentStepTime = time;
        }
    }

    /**
     * Broadcast a discrete epoch jump fenced by activeRequestId.
     */
    public setTime(time: number): void {
        if (!Number.isFinite(time)) return;
        this.currentStepTime = time;
        if (this.workers.length === 0 || this.deadWorkerIndices.size >= this.workers.length) return;

        this.activeRequestId += 1;
        this.resetAwaitingWorkers();
        if (this.pendingResponses === 0) return;
        this.broadcast({
            type: 'setTime',
            data: { time, requestId: this.activeRequestId }
        });
    }

    private resetAwaitingWorkers(): void {
        this.awaitingWorkers.clear();
        for (let i = 0; i < this.workers.length; i++) {
            if (!this.deadWorkerIndices.has(i)) {
                this.awaitingWorkers.add(i);
            }
        }
        this.completedWorkersInRequest = 0;
        this.pendingResponses = this.awaitingWorkers.size;
    }

    private tick(): void {
        if (
            this.isPaused ||
            this.pendingResponses > 0 ||
            this.workers.length === 0 ||
            this.deadWorkerIndices.size >= this.workers.length
        ) {
            return;
        }

        this.activeRequestId += 1;
        this.resetAwaitingWorkers();
        if (this.pendingResponses === 0) {
            return;
        }
        this.broadcast({
            type: 'step',
            data: { time: this.currentStepTime, requestId: this.activeRequestId }
        });
    }

    private handleMessage(workerIdx: number, offset: number, _limit: number, e: MessageEvent): void {
        if (this.deadWorkerIndices.has(workerIdx)) {
            return;
        }
        if (!e.data || typeof e.data !== 'object') {
            return;
        }
        const { type, ...data } = e.data;

        if (type === 'positions') {
            // Drop stale replies superseded by a newer init/setTime/step requestId
            if (data.requestId !== this.activeRequestId) {
                return;
            }
            if (!this.awaitingWorkers.has(workerIdx)) {
                return;
            }

            let posBuffer: Float32Array;
            let velBuffer: Float32Array;
            try {
                posBuffer = toFloat32Payload(data.positions, 'positions');
                velBuffer = toFloat32Payload(data.velocities, 'velocities');
            } catch (err) {
                this.handleWorkerError(
                    workerIdx,
                    'messageerror',
                    { message: err instanceof Error ? err.message : String(err) } as unknown as MessageEvent
                );
                return;
            }

            if (this.interpolatedPositions && offset * 3 + posBuffer.length <= this.interpolatedPositions.length) {
                this.interpolatedPositions.set(posBuffer, offset * 3);
            }
            if (this.interpolatedVelocities && offset * 3 + velBuffer.length <= this.interpolatedVelocities.length) {
                this.interpolatedVelocities.set(velBuffer, offset * 3);
            }
            if (typeof data.time === 'number' && Number.isFinite(data.time)) {
                this.lastStepTime = data.time;
            }

            this.awaitingWorkers.delete(workerIdx);
            this.completedWorkersInRequest += 1;
            this.pendingResponses = this.awaitingWorkers.size;

            if (this.pendingResponses === 0) {
                if (this.onUpdateCallback && this.interpolatedPositions) {
                    const simTime = this.lastStepTime ?? this.currentStepTime;
                    this.onUpdateCallback(this.interpolatedPositions, this.interpolatedVelocities, simTime);
                }
            }
        }
    }

    private handleWorkerError(
        workerIdx: number,
        kind: 'error' | 'messageerror',
        event: ErrorEvent | MessageEvent
    ): void {
        if (this.deadWorkerIndices.has(workerIdx)) {
            return;
        }

        const detail =
            event && 'message' in event && typeof event.message === 'string' && event.message
                ? event.message
                : event;
        console.error(`[WorkerPool] Worker ${workerIdx} ${kind}:`, detail);

        this.deadWorkerIndices.add(workerIdx);
        const faultedWorker = this.workers[workerIdx];
        if (faultedWorker) {
            faultedWorker.onmessage = null;
            faultedWorker.onerror = null;
            faultedWorker.onmessageerror = null;
            try {
                faultedWorker.terminate();
            } catch {
                // Ignore termination errors on an already-faulted worker
            }
        }

        const wasAwaiting = this.awaitingWorkers.delete(workerIdx);
        this.pendingResponses = this.awaitingWorkers.size;

        const activeWorkersRemaining = Math.max(0, this.workers.length - this.deadWorkerIndices.size);
        const allWorkersFailed = activeWorkersRemaining === 0;
        if (allWorkersFailed && this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
        if (this.onErrorCallback) {
            this.onErrorCallback({
                workerIdx,
                kind,
                detail,
                allWorkersFailed,
                activeWorkersRemaining,
                completedWorkersInRequest: this.completedWorkersInRequest
            });
        }

        if (wasAwaiting && this.pendingResponses === 0) {
            if (this.completedWorkersInRequest > 0 && this.onUpdateCallback && this.interpolatedPositions) {
                const simTime = this.lastStepTime ?? this.currentStepTime;
                this.onUpdateCallback(this.interpolatedPositions, this.interpolatedVelocities, simTime);
            }
        }
    }

    /**
     * Synchronously validate TLE & SGP4 propagation on main thread BEFORE mutating
     * buffers or worker shards; appends cleanly to terminal shard (or initializes pool).
     */
    public addSatellite(tle: TLE): number {
        let norm: ReturnType<typeof normalizeTleForSgp4>;
        let pv: satellite.PositionAndVelocity;
        try {
            norm = normalizeTleForSgp4(tle.line1, tle.line2);
            const satrec = safeTwoline2satrec(norm);
            pv = satellite.propagate(satrec, new Date(this.currentStepTime));
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            throw new Error(`Invalid TLE for addSatellite("${tle.name}"): ${msg}`);
        }

        if (
            !pv.position || typeof pv.position === 'boolean' ||
            !pv.velocity || typeof pv.velocity === 'boolean' ||
            !Number.isFinite(pv.position.x) || !Number.isFinite(pv.position.y) || !Number.isFinite(pv.position.z) ||
            !Number.isFinite(pv.velocity.x) || !Number.isFinite(pv.velocity.y) || !Number.isFinite(pv.velocity.z)
        ) {
            throw new Error(`SGP4 propagation failed for addSatellite("${tle.name}") at epoch ${this.currentStepTime}`);
        }

        const normalizedTle: TLE = {
            ...tle,
            line1: norm.line1,
            line2: norm.line2
        };

        if (this.workerEntries.length === 0) {
            const wasPaused = this.isPaused;
            this.init([normalizedTle], this.currentStepTime);
            if (!wasPaused) {
                this.setPaused(false);
            }
            if (this.interpolatedPositions && this.interpolatedPositions.length >= 3) {
                this.interpolatedPositions[0] = pv.position.x;
                this.interpolatedPositions[1] = pv.position.y;
                this.interpolatedPositions[2] = pv.position.z;
            }
            if (this.interpolatedVelocities && this.interpolatedVelocities.length >= 3) {
                this.interpolatedVelocities[0] = pv.velocity.x;
                this.interpolatedVelocities[1] = pv.velocity.y;
                this.interpolatedVelocities[2] = pv.velocity.z;
            }
            return 0;
        }

        const targetIdx = this.workerEntries.length - 1;
        if (
            this.workers.length === 0 ||
            this.deadWorkerIndices.size >= this.workers.length ||
            this.deadWorkerIndices.has(targetIdx)
        ) {
            console.error(
                `[WorkerPool] Rejected addSatellite("${tle.name}"): terminal worker shard ${targetIdx} is dead or unavailable.`
            );
            return -1;
        }

        const prevCount = this.interpolatedPositions
            ? Math.floor(this.interpolatedPositions.length / 3)
            : this.workerEntries[targetIdx].end;

        const nextPos = new Float32Array((prevCount + 1) * 3);
        if (this.interpolatedPositions) {
            nextPos.set(this.interpolatedPositions);
        }
        nextPos[prevCount * 3] = pv.position.x;
        nextPos[prevCount * 3 + 1] = pv.position.y;
        nextPos[prevCount * 3 + 2] = pv.position.z;
        this.interpolatedPositions = nextPos;

        const nextVel = new Float32Array((prevCount + 1) * 3);
        if (this.interpolatedVelocities) {
            nextVel.set(this.interpolatedVelocities);
        }
        nextVel[prevCount * 3] = pv.velocity.x;
        nextVel[prevCount * 3 + 1] = pv.velocity.y;
        nextVel[prevCount * 3 + 2] = pv.velocity.z;
        this.interpolatedVelocities = nextVel;
        memoryLedger.registerHostBuffer('workerpool:interpolatedPositions', this.interpolatedPositions.byteLength);
        memoryLedger.registerHostBuffer('workerpool:interpolatedVelocities', this.interpolatedVelocities.byteLength);

        const target = this.workerEntries[targetIdx];
        target.end += 1;
        target.worker.postMessage({ type: 'addSatellite', data: { satellite: normalizedTle } });

        return prevCount;
    }

    public setPrioritySatellite(globalIndex: number | null): void {
        for (let i = 0; i < this.workerEntries.length; i++) {
            if (this.deadWorkerIndices.has(i)) continue;
            const entry = this.workerEntries[i];
            const localIndex =
                globalIndex !== null && globalIndex >= entry.start && globalIndex < entry.end
                    ? globalIndex - entry.start
                    : -1;
            entry.worker.postMessage({
                type: 'setSGP4Priority',
                data: { index: localIndex }
            });
        }
    }

    public setTimeMultiplier(multiplier: number): void {
        if (this.workers.length > 0) {
            this.broadcast({
                type: 'setTimeMultiplier',
                data: { multiplier }
            });
        }
    }

    public setPaused(paused: boolean): void {
        this.isPaused = paused;
        if (!paused) {
            if (this.workers.length > 0 && this.deadWorkerIndices.size >= this.workers.length) {
                return;
            }
            if (!this.timer) {
                this.timer = setInterval(() => this.tick(), 100);
            }
        } else {
            if (this.timer) {
                clearInterval(this.timer);
                this.timer = null;
            }
        }
    }

    private broadcast(msg: unknown): void {
        for (let i = 0; i < this.workers.length; i++) {
            if (!this.deadWorkerIndices.has(i)) {
                this.workers[i].postMessage(msg);
            }
        }
    }

    public terminate(): void {
        this.setPaused(true);
        this.workers.forEach((w) => {
            w.onmessage = null;
            w.onerror = null;
            w.onmessageerror = null;
            w.terminate();
        });
        this.workers = [];
        this.workerEntries = [];
        this.awaitingWorkers.clear();
        this.deadWorkerIndices.clear();
        this.completedWorkersInRequest = 0;
        this.pendingResponses = 0;
        memoryLedger.unregisterHostBuffer('workerpool:interpolatedPositions');
        memoryLedger.unregisterHostBuffer('workerpool:interpolatedVelocities');
    }

    public onUpdate(cb: UpdateCallback): void {
        this.onUpdateCallback = cb;
    }

    public onError(cb: ErrorCallback | null): void {
        this.onErrorCallback = cb;
    }

    public get deadWorkerCount(): number {
        return this.deadWorkerIndices.size;
    }
}

export const workerPool = new WorkerPool();
