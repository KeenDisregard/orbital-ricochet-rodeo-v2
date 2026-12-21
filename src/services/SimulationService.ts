import { workerPool, type WorkerPoolErrorInfo } from './WorkerPool';
import { ephemerisLoader } from './ephemeris';
import type { TLE } from '../types/aerospace';
import { getCanonicalSatKey } from '../utils/tleCatalog';

export type { WorkerPoolErrorInfo };

export interface WorkerData {
    catalog: TLE[] | null;
    positions: Float32Array | null;
    velocities: Float32Array | null;
    receiveTime: number;
    simTime: number | null;
    timeMultiplier: number;
    physicsInterval: number;
    isPaused: boolean;
}

class SimulationService {
    private workerData: WorkerData = {
        catalog: null,
        positions: null,
        velocities: null,
        receiveTime: 0,
        simTime: null,
        timeMultiplier: 1,
        physicsInterval: 100,
        isPaused: true
    };
    private catalogKeys: (string | null)[] = [];
    private subscribers: Set<() => void> = new Set();
    public readonly instanceId = Math.random().toString(36).substring(7);

    constructor() {
        console.log('[SimulationService] INSTANCE CREATED:', this.instanceId);

        workerPool.onUpdate((positions, velocities, simTime) => {
            this.workerData.positions = positions;
            this.workerData.velocities = velocities;
            this.workerData.simTime = simTime;
            this.workerData.receiveTime = performance.now();
            this.notifySubscribers();
        });
    }

    public init(tles: TLE[], initialTime?: number): void {
        this.workerData.catalog = tles;
        this.workerData.simTime = null;
        this.workerData.receiveTime = 0;
        this.workerData.isPaused = true;
        this.catalogKeys = tles.map((tle) => {
            try {
                return getCanonicalSatKey(tle);
            } catch {
                return null;
            }
        });
        workerPool.init(tles, initialTime);
        this.workerData.positions = workerPool.interpolatedPositions;
        this.workerData.velocities = workerPool.interpolatedVelocities;
        console.log('[SimulationService] Initialized with', tles.length, 'satellites (WorkerPool)');
    }

    public get currentData(): WorkerData {
        return this.workerData;
    }

    public subscribe(callback: () => void): () => void {
        this.subscribers.add(callback);
        return () => this.subscribers.delete(callback);
    }

    private notifySubscribers(): void {
        this.subscribers.forEach((cb) => cb());
    }

    public start(): void {
        this.workerData.isPaused = false;
        workerPool.setPaused(false);
    }

    public stop(): void {
        this.workerData.isPaused = true;
        workerPool.setPaused(true);
    }

    public updateAuthoritativeTime(time: number): void {
        workerPool.updateAuthoritativeTime(time);
    }

    public setTime(time: number): void {
        workerPool.setTime(time);
    }

    public setMultiplier(multiplier: number): void {
        this.workerData.timeMultiplier = multiplier;
        workerPool.setTimeMultiplier(multiplier);
    }

    public setPaused(paused: boolean): void {
        this.workerData.isPaused = paused;
        workerPool.setPaused(paused);
    }

    public syncCatalogRef(tles: TLE[]): void {
        this.workerData.catalog = tles;
    }

    public onError(cb: ((info: WorkerPoolErrorInfo) => void) | null): void {
        workerPool.onError(cb);
    }

    public get deadWorkerCount(): number {
        return workerPool.deadWorkerCount;
    }

    public addSatellite(tle: TLE): number {
        const index = workerPool.addSatellite(tle);
        if (index < 0) {
            return -1;
        }
        try {
            this.catalogKeys[index] = getCanonicalSatKey(tle);
        } catch {
            this.catalogKeys[index] = null;
        }
        this.workerData.positions = workerPool.interpolatedPositions;
        this.workerData.velocities = workerPool.interpolatedVelocities;
        this.notifySubscribers();
        return index;
    }

    public setPrioritySatellite(index: number | null): void {
        workerPool.setPrioritySatellite(index);
    }

    public getInterpolatedPosition(index: number, simTime: number): { x: number; y: number; z: number } | null {
        if (index < 0 || !Number.isInteger(index)) return null;

        // Optional precomputed visual .eph playback path when loaded
        const key = index < this.catalogKeys.length ? this.catalogKeys[index] : null;
        if (key !== null && Number.isFinite(simTime)) {
            const ephPos = ephemerisLoader.getPosition(key, simTime);
            if (ephPos) {
                return ephPos;
            }
        }

        const wd = this.workerData;
        if (!wd.positions || wd.positions.length === 0) return null;

        const i3 = index * 3;
        if (i3 + 2 >= wd.positions.length) return null;

        let x = wd.positions[i3];
        let y = wd.positions[i3 + 1];
        let z = wd.positions[i3 + 2];

        const isPlaying = !wd.isPaused;
        if (
            isPlaying &&
            wd.velocities &&
            i3 + 2 < wd.velocities.length &&
            wd.simTime !== null &&
            Number.isFinite(wd.simTime) &&
            Number.isFinite(simTime)
        ) {
            const maxExtrapSec = Math.max(2.0, 0.25 * Math.abs(wd.timeMultiplier));
            const rawDtSec = (simTime - wd.simTime) / 1000;
            const dtSimSec = rawDtSec < -maxExtrapSec ? -maxExtrapSec : rawDtSec > maxExtrapSec ? maxExtrapSec : rawDtSec;
            if (Number.isFinite(dtSimSec) && dtSimSec !== 0) {
                x += wd.velocities[i3] * dtSimSec;
                y += wd.velocities[i3 + 1] * dtSimSec;
                z += wd.velocities[i3 + 2] * dtSimSec;
            }
        }

        return { x, y, z };
    }
}

export const simulationService = new SimulationService();
