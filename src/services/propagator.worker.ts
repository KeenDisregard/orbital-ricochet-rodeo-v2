/**
 * Orbit Propagator Web Worker
 *
 * Externally driven by WorkerPool (zero autonomous timers on init):
 * - WGS-72 Brouwer secular Keplerian propagation for bulk satellites
 * - Full SGP4 for selected priority satellite and VLEO/high-drag orbits
 */

import * as satellite from 'satellite.js';
import { extractOrbitalElements, propagateKeplerian, type KeplerianElements } from './keplerian-propagator';
import type { ExtendedSatRec, TLE } from '../types/aerospace';
import { safeTwoline2satrec } from '../utils/tleCatalog';

export interface PropagatorWorkerScope {
    onmessage: ((ev: MessageEvent) => void) | null;
    postMessage: (message: unknown, transfer?: Transferable[]) => void;
}

let activeCtx: PropagatorWorkerScope | null = null;

interface WorkerSatRecord {
    satrec: ExtendedSatRec | null;
    name: string;
    valid: boolean;
}

interface TransferBuffer {
    positions: Float32Array | null;
    velocities: Float32Array | null;
}

let satrecs: WorkerSatRecord[] = [];
let orbitalElements: (KeplerianElements | null)[] = [];
let sgp4PriorityIndex = -1;

let positions: Float32Array | null = null;
let velocities: Float32Array | null = null;

let transferBufferA: TransferBuffer = { positions: null, velocities: null };
let transferBufferB: TransferBuffer = { positions: null, velocities: null };
let useBufferA = true;

const BASE_PHYSICS_INTERVAL = 100;
let physicsTimer: ReturnType<typeof setInterval> | null = null;
let simulationTime = 0;
let timeMultiplier = 1;

function stopPhysics(): void {
    if (physicsTimer !== null) {
        clearInterval(physicsTimer);
        physicsTimer = null;
    }
}

function initSatellites(tleDataArray: TLE[], requestId?: number): void {
    satrecs = [];
    orbitalElements = [];

    for (const tle of tleDataArray) {
        try {
            const satrec = safeTwoline2satrec(tle);
            satrecs.push({
                satrec,
                name: tle.name,
                valid: true
            });
            orbitalElements.push(extractOrbitalElements(satrec));
        } catch {
            satrecs.push({
                satrec: null,
                name: tle.name,
                valid: false
            });
            orbitalElements.push(null);
        }
    }

    const bufferSize = satrecs.length * 3;
    positions = new Float32Array(bufferSize);
    velocities = new Float32Array(bufferSize);

    transferBufferA = {
        positions: new Float32Array(bufferSize),
        velocities: new Float32Array(bufferSize)
    };
    transferBufferB = {
        positions: new Float32Array(bufferSize),
        velocities: new Float32Array(bufferSize)
    };
    useBufferA = true;

    propagateAll(simulationTime);

    activeCtx?.postMessage({
        type: 'initialized',
        count: satrecs.length,
        requestId
    });

    sendPositionUpdate(requestId);
}

function addSatellite(tle: TLE): void {
    let newElements: KeplerianElements | null = null;
    try {
        const satrec = safeTwoline2satrec(tle);
        satrecs.push({
            satrec,
            name: tle.name,
            valid: true
        });
        newElements = extractOrbitalElements(satrec);
    } catch {
        satrecs.push({
            satrec: null,
            name: tle.name,
            valid: false
        });
    }
    orbitalElements.push(newElements);

    const newSize = satrecs.length * 3;
    const newPos = new Float32Array(newSize);
    const newVel = new Float32Array(newSize);

    if (positions) newPos.set(positions);
    if (velocities) newVel.set(velocities);

    positions = newPos;
    velocities = newVel;

    transferBufferA = { positions: null, velocities: null };
    transferBufferB = { positions: null, velocities: null };

    const idx = satrecs.length - 1;
    const i3 = idx * 3;
    const { satrec, valid } = satrecs[idx];
    if (valid && satrec) {
        try {
            const ipv = satellite.propagate(satrec, new Date(simulationTime));
            if (
                ipv.position && typeof ipv.position !== 'boolean' &&
                ipv.velocity && typeof ipv.velocity !== 'boolean' &&
                Number.isFinite(ipv.position.x) && Number.isFinite(ipv.position.y) && Number.isFinite(ipv.position.z) &&
                Number.isFinite(ipv.velocity.x) && Number.isFinite(ipv.velocity.y) && Number.isFinite(ipv.velocity.z)
            ) {
                positions[i3] = ipv.position.x;
                positions[i3 + 1] = ipv.position.y;
                positions[i3 + 2] = ipv.position.z;
                velocities[i3] = ipv.velocity.x;
                velocities[i3 + 1] = ipv.velocity.y;
                velocities[i3 + 2] = ipv.velocity.z;
            }
        } catch {
            positions[i3] = 0;
            positions[i3 + 1] = 0;
            positions[i3 + 2] = 0;
            velocities[i3] = 0;
            velocities[i3 + 1] = 0;
            velocities[i3 + 2] = 0;
        }
    }

    activeCtx?.postMessage({
        type: 'satelliteAdded',
        index: idx,
        name: tle.name
    });
}

function propagateAll(time: number): void {
    if (!positions || !velocities) return;

    const date = new Date(time);

    for (let i = 0; i < satrecs.length; i++) {
        const i3 = i * 3;
        const { satrec, valid } = satrecs[i];
        const elements = orbitalElements[i];

        if (!valid || !satrec) {
            positions[i3] = 0;
            positions[i3 + 1] = 0;
            positions[i3 + 2] = 0;
            velocities[i3] = 0;
            velocities[i3 + 1] = 0;
            velocities[i3 + 2] = 0;
            continue;
        }

        try {
            let pos: { x: number; y: number; z: number } | undefined;
            let vel: { x: number; y: number; z: number } | undefined;

            if (i === sgp4PriorityIndex || elements === null) {
                const ipv = satellite.propagate(satrec, date);
                if (
                    ipv.position && typeof ipv.position !== 'boolean' &&
                    ipv.velocity && typeof ipv.velocity !== 'boolean'
                ) {
                    pos = ipv.position;
                    vel = ipv.velocity;
                }
            } else {
                const result = propagateKeplerian(elements, time);
                pos = result.position;
                vel = result.velocity;
            }

            if (
                pos && vel &&
                Number.isFinite(pos.x) && Number.isFinite(pos.y) && Number.isFinite(pos.z) &&
                Number.isFinite(vel.x) && Number.isFinite(vel.y) && Number.isFinite(vel.z)
            ) {
                positions[i3] = pos.x;
                positions[i3 + 1] = pos.y;
                positions[i3 + 2] = pos.z;
                velocities[i3] = vel.x;
                velocities[i3 + 1] = vel.y;
                velocities[i3 + 2] = vel.z;
            } else {
                positions[i3] = 0;
                positions[i3 + 1] = 0;
                positions[i3 + 2] = 0;
                velocities[i3] = 0;
                velocities[i3 + 1] = 0;
                velocities[i3 + 2] = 0;
            }
        } catch {
            positions[i3] = 0;
            positions[i3 + 1] = 0;
            positions[i3 + 2] = 0;
            velocities[i3] = 0;
            velocities[i3 + 1] = 0;
            velocities[i3 + 2] = 0;
        }
    }
}

function sendPositionUpdate(requestId?: number): void {
    const buffer = useBufferA ? transferBufferA : transferBufferB;
    if (!positions || !velocities) return;

    if (
        !buffer.positions ||
        !buffer.velocities ||
        buffer.positions.byteLength === 0 ||
        buffer.positions.length !== positions.length
    ) {
        const size = positions.length;
        buffer.positions = new Float32Array(size);
        buffer.velocities = new Float32Array(size);
    }

    buffer.positions.set(positions);
    buffer.velocities.set(velocities);

    activeCtx?.postMessage(
        {
            type: 'positions',
            positions: buffer.positions.buffer,
            velocities: buffer.velocities.buffer,
            time: simulationTime,
            timeMultiplier,
            requestId
        },
        [buffer.positions.buffer, buffer.velocities.buffer]
    );

    useBufferA = !useBufferA;
}

export function attachPropagatorWorkerScope(scope: PropagatorWorkerScope): void {
    activeCtx = scope;

    scope.onmessage = (e: MessageEvent) => {
        const { type, data } = e.data;

        switch (type) {
            case 'init':
                stopPhysics();
                sgp4PriorityIndex = -1;
                simulationTime = typeof data?.time === 'number' && Number.isFinite(data.time) ? data.time : 0;
                initSatellites(data?.satellites ?? [], data?.requestId);
                break;
            case 'setTime':
                simulationTime = data.time;
                propagateAll(simulationTime);
                sendPositionUpdate(data.requestId);
                break;
            case 'setTimeMultiplier':
                timeMultiplier = data.multiplier;
                break;
            case 'pause':
            case 'stop':
                stopPhysics();
                break;
            case 'resume':
                break;
            case 'step':
                simulationTime = data.time;
                propagateAll(simulationTime);
                sendPositionUpdate(data.requestId);
                break;
            case 'setSGP4Priority':
                sgp4PriorityIndex = data.index;
                break;
            case 'addSatellite':
                if (data && data.satellite) {
                    addSatellite(data.satellite);
                }
                break;
        }
    };

    scope.postMessage({ type: 'config', physicsInterval: BASE_PHYSICS_INTERVAL });
}

if (typeof self !== 'undefined' && typeof (self as unknown as { postMessage?: unknown }).postMessage === 'function') {
    attachPropagatorWorkerScope(self as unknown as PropagatorWorkerScope);
}
