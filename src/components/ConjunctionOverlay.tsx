import { useMemo, useRef } from 'react';
import { useFrame } from '@react-three/fiber';
import * as THREE from 'three';
import { useStore } from '../store/useStore';

const MAX_CONJUNCTION_MARKERS = 64;

export function ConjunctionOverlay() {
    const lineGeomRef = useRef<THREE.BufferGeometry>(null);
    const pointGeomRef = useRef<THREE.BufferGeometry>(null);

    const [linePositions, lineColors, markerPositions, markerColors] = useMemo(() => {
        return [
            new Float32Array(MAX_CONJUNCTION_MARKERS * 2 * 3),
            new Float32Array(MAX_CONJUNCTION_MARKERS * 2 * 3),
            new Float32Array(MAX_CONJUNCTION_MARKERS * 3),
            new Float32Array(MAX_CONJUNCTION_MARKERS * 3)
        ];
    }, []);

    useFrame(() => {
        const lineGeom = lineGeomRef.current;
        const pointGeom = pointGeomRef.current;
        if (!lineGeom || !pointGeom) return;

        const { conjunctions, showConjunctions, showSatellites } = useStore.getState();
        if (!showConjunctions || !showSatellites || conjunctions.length === 0) {
            lineGeom.setDrawRange(0, 0);
            pointGeom.setDrawRange(0, 0);
            return;
        }

        const count = Math.min(conjunctions.length, MAX_CONJUNCTION_MARKERS);
        let drawCount = 0;

        for (let i = 0; i < count; i++) {
            const ev = conjunctions[i];
            const ax = ev.primaryPosEci[0];
            const ay = ev.primaryPosEci[1];
            const az = ev.primaryPosEci[2];
            const bx = ev.secondaryPosEci[0];
            const by = ev.secondaryPosEci[1];
            const bz = ev.secondaryPosEci[2];

            if (
                !Number.isFinite(ax) || !Number.isFinite(ay) || !Number.isFinite(az) ||
                !Number.isFinite(bx) || !Number.isFinite(by) || !Number.isFinite(bz)
            ) {
                continue;
            }

            // TEME / ECI (x, y, z) -> Three.js (x, z, -y)
            const waxT = ax, wayT = az, wazT = -ay;
            const wbxT = bx, wbyT = bz, wbzT = -by;

            const lBase = drawCount * 6;
            linePositions[lBase] = waxT;
            linePositions[lBase + 1] = wayT;
            linePositions[lBase + 2] = wazT;
            linePositions[lBase + 3] = wbxT;
            linePositions[lBase + 4] = wbyT;
            linePositions[lBase + 5] = wbzT;

            const mBase = drawCount * 3;
            markerPositions[mBase] = (waxT + wbxT) * 0.5;
            markerPositions[mBase + 1] = (wayT + wbyT) * 0.5;
            markerPositions[mBase + 2] = (wazT + wbzT) * 0.5;

            const r = ev.severity === 'CRITICAL' ? 1.0 : ev.severity === 'WARNING' ? 0.98 : 0.99;
            const g = ev.severity === 'CRITICAL' ? 0.18 : ev.severity === 'WARNING' ? 0.62 : 0.88;
            const b = ev.severity === 'CRITICAL' ? 0.32 : ev.severity === 'WARNING' ? 0.08 : 0.25;

            lineColors[lBase] = r; lineColors[lBase + 1] = g; lineColors[lBase + 2] = b;
            lineColors[lBase + 3] = r; lineColors[lBase + 4] = g; lineColors[lBase + 5] = b;
            markerColors[mBase] = r; markerColors[mBase + 1] = g; markerColors[mBase + 2] = b;
            drawCount++;
        }

        (lineGeom.attributes.position as THREE.BufferAttribute).needsUpdate = true;
        (lineGeom.attributes.color as THREE.BufferAttribute).needsUpdate = true;
        (pointGeom.attributes.position as THREE.BufferAttribute).needsUpdate = true;
        (pointGeom.attributes.color as THREE.BufferAttribute).needsUpdate = true;

        lineGeom.setDrawRange(0, drawCount * 2);
        pointGeom.setDrawRange(0, drawCount);
    });

    return (
        <group>
            <lineSegments frustumCulled={false}>
                <bufferGeometry ref={lineGeomRef}>
                    <bufferAttribute
                        attach="attributes-position"
                        args={[linePositions, 3]}
                        usage={THREE.DynamicDrawUsage}
                    />
                    <bufferAttribute
                        attach="attributes-color"
                        args={[lineColors, 3]}
                        usage={THREE.DynamicDrawUsage}
                    />
                </bufferGeometry>
                <lineBasicMaterial vertexColors transparent opacity={0.9} depthWrite={false} />
            </lineSegments>

            <points frustumCulled={false}>
                <bufferGeometry ref={pointGeomRef}>
                    <bufferAttribute
                        attach="attributes-position"
                        args={[markerPositions, 3]}
                        usage={THREE.DynamicDrawUsage}
                    />
                    <bufferAttribute
                        attach="attributes-color"
                        args={[markerColors, 3]}
                        usage={THREE.DynamicDrawUsage}
                    />
                </bufferGeometry>
                <pointsMaterial
                    vertexColors
                    size={260}
                    sizeAttenuation
                    transparent
                    opacity={0.95}
                    depthWrite={false}
                />
            </points>
        </group>
    );
}
