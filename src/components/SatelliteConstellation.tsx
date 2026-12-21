import { useRef, useMemo, useEffect } from 'react';
import { useFrame } from '@react-three/fiber';
import * as THREE from 'three';
import { useStore } from '../store/useStore';
import type { OrbitClass, TLE } from '../types/aerospace';
import { simulationService } from '../services/SimulationService';
import {
    classifyOrbitType,
    getCanonicalSatKey,
    isSatelliteVisible,
    safeTwoline2satrec
} from '../utils/tleCatalog';

// Reusable objects to avoid GC
const _position = new THREE.Vector3();
const _matrix = new THREE.Matrix4();
const _scale = new THREE.Vector3(1, 1, 1);
const _quaternion = new THREE.Quaternion();
const _baseColor = new THREE.Color(0x00ffff);
const _debrisColor = new THREE.Color(0xff6633);
const _customColor = new THREE.Color(0xfacc15);
const _selectedColor = new THREE.Color(0xff00ff);

interface Props {
    data: TLE[];
}

export function SatelliteConstellation({ data }: Props) {
    const visualRef = useRef<THREE.InstancedMesh>(null);
    const visibleToDataIndexRef = useRef<Int32Array>(new Int32Array(0));
    const selectSatellite = useStore((state) => state.selectSatellite);

    // Pre-resolve orbital class and canonical identity (propagation runs in worker pool)
    const metadata = useMemo(() => {
        return data.map((item): { type: OrbitClass; canonicalKey: string } | null => {
            try {
                const type: OrbitClass = item.orbitType ?? classifyOrbitType(safeTwoline2satrec(item));
                return {
                    type,
                    canonicalKey: getCanonicalSatKey(item)
                };
            } catch {
                return null;
            }
        });
    }, [data]);

    // Initialize dynamic instanced buffers and compacted slot mapping
    useEffect(() => {
        if (visibleToDataIndexRef.current.length !== data.length) {
            visibleToDataIndexRef.current = new Int32Array(data.length);
        }
        if (!visualRef.current || data.length === 0) return;

        visualRef.current.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
        visualRef.current.setColorAt(0, _baseColor);
        if (visualRef.current.instanceColor) {
            visualRef.current.instanceColor.setUsage(THREE.DynamicDrawUsage);
            visualRef.current.instanceColor.needsUpdate = true;
        }
        visualRef.current.count = 0;
        // Keep a wide boundingSphere centered at origin so Three.js InstancedMesh
        // raycasting tests orbital instances (r ~ 6,500-45,000 km) instead of culling
        // against the default origin-centered unit sphere (r = 75 km inside Earth).
        visualRef.current.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 0, 0), 200000);
    }, [data]);

    useFrame(() => {
        if (!visualRef.current || data.length === 0) return;

        const {
            satelliteFilters,
            visibleConstellations,
            showSatellites,
            satelliteCount,
            isPlaying,
            simulationTime,
            selectedSatId
        } = useStore.getState();

        if (!showSatellites) {
            visualRef.current.count = 0;
            if (0 !== satelliteCount) {
                useStore.getState().setSatelliteCount(0);
            }
            return;
        }

        const workerData = simulationService.currentData;
        const positions = workerData.positions;
        const velocities = workerData.velocities;

        if (!positions || positions.byteLength === 0) {
            visualRef.current.count = 0;
            return;
        }

        if (visibleToDataIndexRef.current.length < data.length) {
            visibleToDataIndexRef.current = new Int32Array(data.length);
        }
        const visibleToData = visibleToDataIndexRef.current;

        const activeKeys = Object.keys(visibleConstellations).filter((k) => visibleConstellations[k] === true);
        const isAnyConstellationActive = activeKeys.length > 0;

        // Unified isPlaying-gated dtSim extrapolation (zero paused drift)
        const maxExtrapSec = Math.max(2.0, 0.25 * Math.abs(workerData.timeMultiplier));
        const rawDtSim =
            isPlaying &&
            workerData.simTime !== null &&
            Number.isFinite(workerData.simTime) &&
            Number.isFinite(simulationTime)
                ? (simulationTime - workerData.simTime) / 1000
                : 0;
        const dtSim = Math.max(-maxExtrapSec, Math.min(maxExtrapSec, rawDtSim));
        const hasVelocity = !!velocities && velocities.byteLength > 0 && dtSim !== 0;

        let visibleCount = 0;
        let slot = 0;

        for (let i = 0; i < data.length; i++) {
            const meta = metadata[i];
            if (!meta) continue;

            const sat = data[i];
            const shouldShow = isSatelliteVisible(
                sat,
                meta.type,
                visibleConstellations,
                satelliteFilters,
                isAnyConstellationActive
            );
            if (!shouldShow) continue;

            const i3 = i * 3;
            if (i3 + 2 >= positions.length) continue;

            let x = positions[i3];
            let y = positions[i3 + 1];
            let z = positions[i3 + 2];

            if (hasVelocity && velocities && i3 + 2 < velocities.length) {
                x += velocities[i3] * dtSim;
                y += velocities[i3 + 1] * dtSim;
                z += velocities[i3 + 2] * dtSim;
            }

            const rawPosSq = x * x + y * y + z * z;
            if (!Number.isFinite(rawPosSq) || rawPosSq < 1.0) {
                continue;
            }

            visibleCount++;

            // Convert TEME (Z-up) -> Three.js (Y-up): x=x, y=z, z=-y
            _position.set(x, z, -y);
            _matrix.compose(_position, _quaternion, _scale);

            let c = _baseColor;
            if (selectedSatId && meta.canonicalKey === selectedSatId) {
                c = _selectedColor;
            } else if (sat.constellationId === 'debris') {
                c = _debrisColor;
            } else if (sat.constellationId === 'custom') {
                c = _customColor;
            }

            visibleToData[slot] = i;
            visualRef.current.setMatrixAt(slot, _matrix);
            visualRef.current.setColorAt(slot, c);
            slot++;
        }

        visualRef.current.count = slot;
        if (slot > 0) {
            visualRef.current.instanceMatrix.needsUpdate = true;
            if (visualRef.current.instanceColor) {
                visualRef.current.instanceColor.needsUpdate = true;
            }
        }

        if (visibleCount !== satelliteCount) {
            useStore.getState().setSatelliteCount(visibleCount);
        }
    });

    if (data.length === 0) return null;

    return (
        <group>
            <instancedMesh
                key={data.length}
                ref={visualRef}
                args={[undefined, undefined, data.length]}
                frustumCulled={false}
                onClick={(e) => {
                    e.stopPropagation();
                    const instanceId = e.instanceId;
                    const activeCount = visualRef.current?.count ?? 0;
                    const dataIdx =
                        instanceId !== undefined &&
                        instanceId >= 0 &&
                        instanceId < activeCount &&
                        instanceId < visibleToDataIndexRef.current.length
                            ? visibleToDataIndexRef.current[instanceId]
                            : -1;
                    if (dataIdx >= 0 && data[dataIdx]) {
                        const sat = data[dataIdx];
                        selectSatellite(getCanonicalSatKey(sat));
                        simulationService.setPrioritySatellite(dataIdx);
                    }
                }}
                onPointerOver={() => { document.body.style.cursor = 'pointer'; }}
                onPointerOut={() => { document.body.style.cursor = 'auto'; }}
            >
                <sphereGeometry args={[75, 8, 8]} />
                <meshBasicMaterial color={0xffffff} toneMapped={false} />
            </instancedMesh>
        </group>
    );
}
