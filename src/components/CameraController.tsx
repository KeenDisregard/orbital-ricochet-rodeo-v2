import { useEffect, useMemo, useRef } from 'react';
import { useThree, useFrame } from '@react-three/fiber';
import { useStore } from '../store/useStore';
import * as THREE from 'three';
import * as satellite from 'satellite.js';
import type { OrbitControls } from 'three-stdlib';
import type { TLE } from '../types/aerospace';
import { getCanonicalSatKey, safeTwoline2satrec } from '../utils/tleCatalog';

const MIN_CAMERA_EARTH_RADIUS_KM = 6650; // Safely above Earth (6,371 km) + clouds (6,392 km) + halo (6,560 km)

interface Props {
    data: TLE[];
}

export function CameraController({ data }: Props) {
    const { camera, controls } = useThree();
    const selectedSatId = useStore((state) => state.selectedSatId);
    const followMode = useStore((state) => state.followMode);

    const lastTargetPos = useRef<THREE.Vector3 | null>(null);
    const isFirstFollowFrame = useRef(true);

    const selectedSat = useMemo(() => {
        if (!selectedSatId) return null;
        return data.find((s) => getCanonicalSatKey(s) === selectedSatId) ?? null;
    }, [selectedSatId, data]);

    const isTracking = followMode && !!selectedSatId;
    const wasTracking = useRef(false);

    useEffect(() => {
        // Detect stop tracking (transition from True -> False)
        if (wasTracking.current && !isTracking && controls) {
            const orbitControls = controls as unknown as OrbitControls;

            // Reset view
            orbitControls.target.set(0, 0, 0);
            camera.position.set(15000, 0, 0);
            camera.lookAt(0, 0, 0);
            orbitControls.update();
        }

        wasTracking.current = isTracking;

        if (isTracking) {
            isFirstFollowFrame.current = true;
            lastTargetPos.current = null;
        }
    }, [isTracking, selectedSatId, camera, controls]);

    useFrame(() => {
        if (!followMode || !selectedSat || !controls) return;

        const orbitControls = controls as unknown as OrbitControls;
        const date = new Date(useStore.getState().simulationTime);

        try {
            const satrec = safeTwoline2satrec(selectedSat);
            const pv = satellite.propagate(satrec, date);
            const pos = pv.position as satellite.EciVec3;

            if (pos && typeof pos.x === 'number' && Number.isFinite(pos.x) && Number.isFinite(pos.y) && Number.isFinite(pos.z)) {
                // Convert TEME -> Three.js coords (x, z, -y)
                const currentTargetPos = new THREE.Vector3(pos.x, pos.z, -pos.y);

                if (isFirstFollowFrame.current || !lastTargetPos.current) {
                    const dirFromEarth = currentTargetPos.clone().normalize();
                    const offset = dirFromEarth.multiplyScalar(6000);

                    orbitControls.target.copy(currentTargetPos);
                    camera.position.copy(currentTargetPos).add(offset);

                    lastTargetPos.current = currentTargetPos.clone();
                    isFirstFollowFrame.current = false;
                } else {
                    const delta = currentTargetPos.clone().sub(lastTargetPos.current);

                    camera.position.add(delta);
                    orbitControls.target.copy(currentTargetPos);

                    lastTargetPos.current = currentTargetPos.clone();
                }

                orbitControls.update();

                // Prevent curved-orbit tracking or manual zooming from pulling the camera inside Earth.
                const earthDist = camera.position.length();
                if (earthDist > 0 && earthDist < MIN_CAMERA_EARTH_RADIUS_KM) {
                    camera.position.multiplyScalar(MIN_CAMERA_EARTH_RADIUS_KM / earthDist);
                    orbitControls.update();
                }
            }
        } catch {
            // Gracefully ignore malformed TLE or propagation errors
        }
    });

    return null;
}
