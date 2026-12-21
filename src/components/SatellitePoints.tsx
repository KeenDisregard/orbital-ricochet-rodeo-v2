import { useMemo, useRef, useEffect } from 'react';
import { useFrame } from '@react-three/fiber';
import * as THREE from 'three';
import { useStore } from '../store/useStore';
import { simulationService } from '../services/SimulationService';
import type { OrbitClass, TLE } from '../types/aerospace';
import {
    classifyOrbitType,
    getCanonicalSatKey,
    isSatelliteVisible,
    safeTwoline2satrec
} from '../utils/tleCatalog';

// Shader for interpolation
const vertexShader = `
  uniform float size;
  uniform float interpolation;
  
  attribute vec3 positionNext;
  attribute float visible; // 0.0 or 1.0
  attribute vec3 color;
  
  varying vec3 vColor;
  
  void main() {
    vColor = color;
    
    // Interpolate between current position (position) and next (positionNext)
    vec3 rawPos = mix(position, positionNext, interpolation);
    
    // Convert Coordinate System: TEME (Z-up) -> Three.js (Y-up)
    // Matches logic in SatelliteConstellation.tsx: x=x, y=z, z=-y
    vec3 pos = vec3(rawPos.x, rawPos.z, -rawPos.y);
    
    vec4 mvPosition = modelViewMatrix * vec4(pos, 1.0);
    
    // Scale size by distance for perspective with safe pixel bounds
    gl_PointSize = clamp(size * (8000.0 / max(1.0, -mvPosition.z)), 2.0, 5.0);
    
    // Hide unpropagated origin placeholders or hidden satellites
    if (visible < 0.5 || dot(rawPos, rawPos) < 1.0) {
        gl_Position = vec4(0.0, 0.0, 2.0, 1.0); // Clip
    } else {
        gl_Position = projectionMatrix * mvPosition;
    }
  }
`;

const fragmentShader = `
  varying vec3 vColor;
  
  void main() {
    // Circle shape
    vec2 cxy = 2.0 * gl_PointCoord - 1.0;
    if (dot(cxy, cxy) > 1.0) discard;
    
    gl_FragColor = vec4(vColor, 1.0);
  }
`;

interface Props {
    data: TLE[];
}

// Reusable scratch math objects for custom Points.raycast (zero per-point allocations)
const _inverseMatrix = new THREE.Matrix4();
const _localRay = new THREE.Ray();
const _pt = new THREE.Vector3();
const _worldPt = new THREE.Vector3();
const _scale = new THREE.Vector3();
const _toPoint = new THREE.Vector3();

const MIN_PICK_THRESHOLD_KM = 120;

export function SatellitePoints({ data }: Props) {
    const pointsRef = useRef<THREE.Points>(null);
    const geometryRef = useRef<THREE.BufferGeometry>(null);
    const materialRef = useRef<THREE.ShaderMaterial>(null);
    const versionCounterRef = useRef<number>(0);

    // Monotonic catalog version ensures <bufferGeometry> remounts cleanly even on equal-length catalog replacement
    const catalogVersion = useMemo(() => {
        versionCounterRef.current += 1;
        return versionCounterRef.current;
    }, [data]);

    const selectSatellite = useStore((state) => state.selectSatellite);
    const showSatellites = useStore((state) => state.showSatellites);
    const visibleConstellations = useStore((state) => state.visibleConstellations);
    const satelliteFilters = useStore((state) => state.satelliteFilters);
    const selectedSatId = useStore((state) => state.selectedSatId);

    const uniforms = useMemo(
        () => ({
            size: { value: 3.5 },
            interpolation: { value: 0.0 }
        }),
        []
    );

    // Precompute orbital class once per catalog change (O(1) when orbitType is pre-populated)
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

    // Initialize Geometry (separate pos and posNext buffers so copyArray never aliases itself)
    const [
        initialPositions,
        initialPositionsNext,
        initialColors,
        initialVisible,
        hasInitialPositions
    ] = useMemo(() => {
        const count = data.length;
        const pos = new Float32Array(count * 3);
        const posNext = new Float32Array(count * 3);
        const col = new Float32Array(count * 3);
        const vis = new Float32Array(count);

        const baseColor = new THREE.Color(0x00ffff);

        for (let i = 0; i < count; i++) {
            col[i * 3] = baseColor.r;
            col[i * 3 + 1] = baseColor.g;
            col[i * 3 + 2] = baseColor.b;
            vis[i] = 1.0;
        }

        const currentData = simulationService.currentData;
        const existing = currentData.positions;
        const hasExisting = Boolean(
            currentData.catalog === data &&
            currentData.simTime !== null &&
            Number.isFinite(currentData.simTime) &&
            existing &&
            existing.byteLength > 0 &&
            existing.length === pos.length
        );
        if (hasExisting && existing) {
            pos.set(existing);
            posNext.set(existing);
        }

        return [pos, posNext, col, vis, hasExisting];
    }, [data]);

    // Track whether the current BufferGeometry has received non-zero initial positions
    useEffect(() => {
        if (!geometryRef.current) return;
        geometryRef.current.userData.hasInitializedPositions = hasInitialPositions;
        geometryRef.current.userData.lastUpdateTime = hasInitialPositions
            ? simulationService.currentData.receiveTime
            : undefined;
    }, [data, catalogVersion, hasInitialPositions]);

    // Custom raycast mirroring vertex shader interpolation, TEME -> Y-up swizzle, and visibility clipping
    useEffect(() => {
        const points = pointsRef.current;
        if (!points) return;

        const defaultRaycast = THREE.Points.prototype.raycast;
        points.raycast = (raycaster: THREE.Raycaster, intersects: THREE.Intersection[]) => {
            if (!points.visible) return;

            const geometry = geometryRef.current ?? (points.geometry as THREE.BufferGeometry | undefined);
            if (!geometry) return;

            const posAttr = geometry.attributes.position as THREE.BufferAttribute | undefined;
            const nextAttr = geometry.attributes.positionNext as THREE.BufferAttribute | undefined;
            const visAttr = geometry.attributes.visible as THREE.BufferAttribute | undefined;
            if (!posAttr || !nextAttr || !visAttr) return;

            const posArray = posAttr.array as Float32Array;
            const nextArray = nextAttr.array as Float32Array;
            const visArray = visAttr.array as Float32Array;

            const count = Math.min(
                visArray.length,
                Math.floor(posArray.length / 3),
                Math.floor(nextArray.length / 3)
            );
            if (count === 0) return;

            if (points.matrixWorld.determinant() === 0) return;
            _inverseMatrix.copy(points.matrixWorld).invert();
            _localRay.copy(raycaster.ray).applyMatrix4(_inverseMatrix);

            _scale.setFromMatrixScale(points.matrixWorld);
            const avgScale = (_scale.x + _scale.y + _scale.z) / 3;
            if (!Number.isFinite(avgScale) || avgScale <= 0) return;

            const threshold = Math.max(raycaster.params.Points?.threshold ?? 1, MIN_PICK_THRESHOLD_KM);
            const localThreshold = threshold / avgScale;
            const localThresholdSq = localThreshold * localThreshold;

            const rawAlpha = materialRef.current?.uniforms.interpolation?.value;
            const alpha = typeof rawAlpha === 'number' && Number.isFinite(rawAlpha) ? rawAlpha : 1.0;

            for (let i = 0; i < count; i++) {
                if (visArray[i] < 0.5) continue;

                const i3 = i * 3;
                const px = posArray[i3];
                const py = posArray[i3 + 1];
                const pz = posArray[i3 + 2];

                const rx = px + (nextArray[i3] - px) * alpha;
                const ry = py + (nextArray[i3 + 1] - py) * alpha;
                const rz = pz + (nextArray[i3 + 2] - pz) * alpha;

                if (
                    !Number.isFinite(rx) ||
                    !Number.isFinite(ry) ||
                    !Number.isFinite(rz) ||
                    rx * rx + ry * ry + rz * rz < 1.0
                ) {
                    continue;
                }

                // Convert TEME (Z-up) -> Three.js (Y-up): vec3(rawPos.x, rawPos.z, -rawPos.y)
                _pt.set(rx, rz, -ry);

                if (_toPoint.subVectors(_pt, _localRay.origin).dot(_localRay.direction) < 0) {
                    continue;
                }

                const rayPointDistSq = _localRay.distanceSqToPoint(_pt);
                if (rayPointDistSq < localThresholdSq) {
                    _worldPt.copy(_pt).applyMatrix4(points.matrixWorld);
                    const dist = raycaster.ray.origin.distanceTo(_worldPt);
                    if (dist >= raycaster.near && dist <= raycaster.far) {
                        intersects.push({
                            distance: dist,
                            distanceToRay: Math.sqrt(rayPointDistSq),
                            point: _worldPt.clone(),
                            index: i,
                            face: null,
                            object: points
                        });
                    }
                }
            }
        };

        return () => {
            points.raycast = defaultRaycast;
        };
    }, [data]);

    // Update Visibility & Colors on filter/selection changes
    useEffect(() => {
        if (!geometryRef.current) return;

        const colors = geometryRef.current.attributes.color.array as Float32Array;
        const visible = geometryRef.current.attributes.visible.array as Float32Array;

        const activeKeys = Object.keys(visibleConstellations).filter((k) => visibleConstellations[k] === true);
        const isAnyConstellationActive = activeKeys.length > 0;

        const baseColor = new THREE.Color(0x00ffff);
        const debrisColor = new THREE.Color(0xff6633);
        const shellColor = new THREE.Color(0x38bdf8);
        const customColor = new THREE.Color(0xfacc15);
        const selectedColor = new THREE.Color(0xff00ff);

        let visibleCount = 0;

        for (let i = 0; i < data.length; i++) {
            const sat = data[i];
            const shouldShow =
                showSatellites &&
                isSatelliteVisible(
                    sat,
                    orbitTypes[i],
                    visibleConstellations,
                    satelliteFilters,
                    isAnyConstellationActive
                );

            if (shouldShow) visibleCount++;
            visible[i] = shouldShow ? 1.0 : 0.0;

            let c = baseColor;
            if (selectedSatId && getCanonicalSatKey(sat) === selectedSatId) {
                c = selectedColor;
            } else if (sat.constellationId === 'debris') {
                c = debrisColor;
            } else if (sat.constellationId === 'mega-shell') {
                c = shellColor;
            } else if (sat.constellationId === 'custom') {
                c = customColor;
            }

            colors[i * 3] = c.r;
            colors[i * 3 + 1] = c.g;
            colors[i * 3 + 2] = c.b;
        }

        geometryRef.current.attributes.color.needsUpdate = true;
        geometryRef.current.attributes.visible.needsUpdate = true;

        useStore.getState().setSatelliteCount(visibleCount);
    }, [data, orbitTypes, visibleConstellations, satelliteFilters, showSatellites, selectedSatId]);

    // Animation Loop
    useFrame(() => {
        if (!materialRef.current || !geometryRef.current) return;

        const workerData = simulationService.currentData;
        if (
            workerData.catalog !== data ||
            workerData.simTime === null ||
            !Number.isFinite(workerData.simTime) ||
            !workerData.positions ||
            workerData.positions.byteLength === 0
        ) {
            return;
        }

        const { isPlaying } = useStore.getState();
        const interval = workerData.physicsInterval > 0 ? workerData.physicsInterval : 100;
        const timeSinceUpdate = Math.max(0, performance.now() - workerData.receiveTime);
        const alpha = isPlaying ? Math.min(1.0, timeSinceUpdate / interval) : 1.0;

        materialRef.current.uniforms.interpolation.value = alpha;

        if (geometryRef.current.userData.lastUpdateTime !== workerData.receiveTime) {
            const posAttr = geometryRef.current.attributes.position as THREE.BufferAttribute | undefined;
            const nextAttr = geometryRef.current.attributes.positionNext as THREE.BufferAttribute | undefined;
            const nextArray = nextAttr?.array as Float32Array | undefined;

            if (
                !posAttr ||
                !nextAttr ||
                !nextArray ||
                workerData.positions.byteLength === 0 ||
                workerData.positions.length !== nextArray.length
            ) {
                return;
            }

            geometryRef.current.userData.lastUpdateTime = workerData.receiveTime;
            if (!geometryRef.current.userData.hasInitializedPositions) {
                posAttr.set(workerData.positions);
                nextAttr.set(workerData.positions);
                geometryRef.current.userData.hasInitializedPositions = true;
            } else {
                posAttr.set(nextArray);
                nextAttr.set(workerData.positions);
            }
            posAttr.needsUpdate = true;
            nextAttr.needsUpdate = true;
        }
    });

    return (
        <points
            ref={pointsRef}
            frustumCulled={false}
            onClick={(e) => {
                e.stopPropagation();
                const index = e.index;
                if (index !== undefined && data[index]) {
                    selectSatellite(getCanonicalSatKey(data[index]));
                    simulationService.setPrioritySatellite(index);
                }
            }}
            onPointerOver={() => { document.body.style.cursor = 'pointer'; }}
            onPointerOut={() => { document.body.style.cursor = 'auto'; }}
        >
            <bufferGeometry key={catalogVersion} ref={geometryRef}>
                <bufferAttribute
                    attach="attributes-position"
                    args={[initialPositions, 3]}
                    usage={THREE.DynamicDrawUsage}
                />
                <bufferAttribute
                    attach="attributes-positionNext"
                    args={[initialPositionsNext, 3]}
                    usage={THREE.DynamicDrawUsage}
                />
                <bufferAttribute
                    attach="attributes-color"
                    args={[initialColors, 3]}
                    usage={THREE.DynamicDrawUsage}
                />
                <bufferAttribute
                    attach="attributes-visible"
                    args={[initialVisible, 1]}
                    usage={THREE.DynamicDrawUsage}
                />
            </bufferGeometry>
            <shaderMaterial
                ref={materialRef}
                vertexShader={vertexShader}
                fragmentShader={fragmentShader}
                uniforms={uniforms}
                transparent
                depthWrite={false}
            />
        </points>
    );
}
