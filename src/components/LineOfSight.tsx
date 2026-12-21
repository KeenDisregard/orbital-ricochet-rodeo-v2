import { useMemo, useRef } from 'react';
import { useFrame } from '@react-three/fiber';
import * as THREE from 'three';
import { useStore } from '../store/useStore';
import { simulationService } from '../services/SimulationService';
import { calculateGMST, degreesToRadians, latLonToVector3 } from '../math/coordinate-transforms';
import { timeService } from '../services/TimeService';
import type { OrbitClass, TLE } from '../types/aerospace';
import type { StationData } from './GroundStations';
import {
    classifyOrbitType,
    getCanonicalSatKey,
    isSatelliteVisible,
    safeTwoline2satrec
} from '../utils/tleCatalog';

interface LineOfSightProps {
    data: TLE[];
    stations: StationData[];
}

const MAX_LOS_SEGMENTS = 512;
const MAX_LOS_OBJECTS = 2000;
const EARTH_RADIUS_KM = 6371;
const MAX_GENERAL_LOS_RANGE_SQ = 6500 * 6500;
const Y_AXIS = new THREE.Vector3(0, 1, 0);
const _tmpVec = new THREE.Vector3();

export function LineOfSight({ data, stations }: LineOfSightProps) {
    const geometryRef = useRef<THREE.BufferGeometry>(null);

    const [positions, colors] = useMemo(() => {
        return [
            new Float32Array(MAX_LOS_SEGMENTS * 2 * 3),
            new Float32Array(MAX_LOS_SEGMENTS * 2 * 3)
        ];
    }, []);

    const orbitTypes = useMemo<OrbitClass[]>(() => {
        return data.map((sat): OrbitClass => {
            if (sat.orbitType) {
                return sat.orbitType;
            }
            try {
                return classifyOrbitType(safeTwoline2satrec(sat));
            } catch {
                return 'LEO';
            }
        });
    }, [data]);

    const localStationPositions = useMemo(() => {
        return stations.map((s) => {
            const p = latLonToVector3(
                degreesToRadians(s.lat),
                degreesToRadians(s.lon),
                EARTH_RADIUS_KM
            );
            return new THREE.Vector3(p.x, p.y, p.z);
        });
    }, [stations]);

    useFrame(() => {
        const geom = geometryRef.current;
        if (!geom) return;

        const {
            showLineOfSight,
            showSatellites,
            showGroundStations,
            selectedSatId,
            simulationTime,
            visibleConstellations,
            satelliteFilters,
            isPlaying,
            setCapDisclosures
        } = useStore.getState();

        const workerData = simulationService.currentData;
        const satPos = workerData.positions;

        if (!showLineOfSight || !showSatellites || !showGroundStations || !satPos || satPos.byteLength === 0 || data.length === 0) {
            geom.setDrawRange(0, 0);
            setCapDisclosures({ losCapped: false });
            return;
        }

        const ctx = timeService.getContext(simulationTime);
        const gmst = calculateGMST(new Date(ctx.ut1));

        // Rotate Earth-fixed station vectors into Three.js ECI world frame
        const worldStations = localStationPositions.map((lp) => {
            _tmpVec.copy(lp).applyAxisAngle(Y_AXIS, gmst);
            return { x: _tmpVec.x, y: _tmpVec.y, z: _tmpVec.z };
        });

        let segCount = 0;
        const satVel = workerData.velocities;
        const maxExtrapSec = Math.max(2.0, 0.25 * Math.abs(workerData.timeMultiplier));
        const rawDtSim =
            isPlaying &&
            workerData.simTime !== null &&
            Number.isFinite(workerData.simTime) &&
            Number.isFinite(simulationTime)
                ? (simulationTime - workerData.simTime) / 1000
                : 0;
        const dtSim = Math.max(-maxExtrapSec, Math.min(maxExtrapSec, rawDtSim));
        const hasVelocity = !!satVel && satVel.byteLength > 0 && dtSim !== 0;

        const selectedIdx = selectedSatId
            ? data.findIndex((s) => getCanonicalSatKey(s) === selectedSatId)
            : -1;

        if (selectedIdx >= 0) {
            const i3 = selectedIdx * 3;
            if (i3 + 2 < satPos.length) {
                let ex = satPos[i3];
                let ey = satPos[i3 + 1];
                let ez = satPos[i3 + 2];
                if (hasVelocity && satVel && i3 + 2 < satVel.length) {
                    ex += satVel[i3] * dtSim;
                    ey += satVel[i3 + 1] * dtSim;
                    ez += satVel[i3 + 2] * dtSim;
                }
                if (Number.isFinite(ex) && Number.isFinite(ey) && Number.isFinite(ez) && (ex !== 0 || ey !== 0 || ez !== 0)) {
                    // TEME -> Three.js (x, z, -y)
                    const wx = ex;
                    const wy = ez;
                    const wz = -ey;

                    for (let s = 0; s < worldStations.length && segCount < MAX_LOS_SEGMENTS; s++) {
                        const st = worldStations[s];
                        const dx = wx - st.x;
                        const dy = wy - st.y;
                        const dz = wz - st.z;
                        // Above station local horizon <=> dot(st, P - st) > 0
                        if (st.x * dx + st.y * dy + st.z * dz > 0) {
                            const base = segCount * 6;
                            positions[base] = st.x;
                            positions[base + 1] = st.y;
                            positions[base + 2] = st.z;
                            positions[base + 3] = wx;
                            positions[base + 4] = wy;
                            positions[base + 5] = wz;

                            // Bright green primary target link
                            colors[base] = 0.13; colors[base + 1] = 0.94; colors[base + 2] = 0.45;
                            colors[base + 3] = 0.13; colors[base + 4] = 0.94; colors[base + 5] = 0.45;
                            segCount++;
                        }
                    }
                }
            }
        }

        // Connect visible ground stations to close-overhead constellation satellites
        const activeKeys = Object.keys(visibleConstellations).filter((k) => visibleConstellations[k] === true);
        const isAnyConstellationActive = activeKeys.length > 0;
        const maxChecks = Math.min(data.length, Math.floor(satPos.length / 3));
        const stride = maxChecks > MAX_LOS_OBJECTS ? Math.ceil(maxChecks / MAX_LOS_OBJECTS) : 1;

        for (let i = 0; i < maxChecks && segCount < MAX_LOS_SEGMENTS; i += stride) {
            if (i === selectedIdx) continue;
            const sat = data[i];
            if (!isSatelliteVisible(sat, orbitTypes[i], visibleConstellations, satelliteFilters, isAnyConstellationActive)) {
                continue;
            }

            const i3 = i * 3;
            let ex = satPos[i3];
            let ey = satPos[i3 + 1];
            let ez = satPos[i3 + 2];
            if (hasVelocity && satVel && i3 + 2 < satVel.length) {
                ex += satVel[i3] * dtSim;
                ey += satVel[i3 + 1] * dtSim;
                ez += satVel[i3 + 2] * dtSim;
            }
            if (!Number.isFinite(ex) || !Number.isFinite(ey) || !Number.isFinite(ez) || (ex === 0 && ey === 0 && ez === 0)) {
                continue;
            }

            const wx = ex;
            const wy = ez;
            const wz = -ey;

            for (let s = 0; s < worldStations.length && segCount < MAX_LOS_SEGMENTS; s++) {
                const st = worldStations[s];
                const dx = wx - st.x;
                const dy = wy - st.y;
                const dz = wz - st.z;
                const distSq = dx * dx + dy * dy + dz * dz;
                if (distSq <= MAX_GENERAL_LOS_RANGE_SQ && st.x * dx + st.y * dy + st.z * dz > 0) {
                    const base = segCount * 6;
                    positions[base] = st.x;
                    positions[base + 1] = st.y;
                    positions[base + 2] = st.z;
                    positions[base + 3] = wx;
                    positions[base + 4] = wy;
                    positions[base + 5] = wz;

                    // Soft emerald-cyan downlink
                    colors[base] = 0.0; colors[base + 1] = 0.72; colors[base + 2] = 0.58;
                    colors[base + 3] = 0.0; colors[base + 4] = 0.92; colors[base + 5] = 0.78;
                    segCount++;
                }
            }
        }

        const posAttr = geom.attributes.position as THREE.BufferAttribute;
        const colAttr = geom.attributes.color as THREE.BufferAttribute;
        posAttr.needsUpdate = true;
        colAttr.needsUpdate = true;
        geom.setDrawRange(0, segCount * 2);

        const losCapped = segCount >= MAX_LOS_SEGMENTS || maxChecks > MAX_LOS_OBJECTS;
        setCapDisclosures({ losCapped });
    });

    return (
        <lineSegments frustumCulled={false}>
            <bufferGeometry ref={geometryRef}>
                <bufferAttribute
                    attach="attributes-position"
                    args={[positions, 3]}
                    usage={THREE.DynamicDrawUsage}
                />
                <bufferAttribute
                    attach="attributes-color"
                    args={[colors, 3]}
                    usage={THREE.DynamicDrawUsage}
                />
            </bufferGeometry>
            <lineBasicMaterial
                vertexColors
                transparent
                opacity={0.75}
                depthWrite={false}
            />
        </lineSegments>
    );
}
