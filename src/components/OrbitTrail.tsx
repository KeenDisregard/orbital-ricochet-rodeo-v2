import { useRef, useMemo, useEffect } from 'react';
import { useFrame } from '@react-three/fiber';
import * as THREE from 'three';
import * as satellite from 'satellite.js';
import { useStore } from '../store/useStore';
import type { TLE } from '../types/aerospace';
import { safeTwoline2satrec } from '../utils/tleCatalog';

interface Props {
    tle: TLE;
    color?: string;
    maxPoints?: number;
    updateInterval?: number; // ms
}

export function OrbitTrail({
    tle,
    color = '#00ffff',
    maxPoints = 200,
    updateInterval = 50
}: Props) {
    const lineRef = useRef<unknown>(null);
    const geometryRef = useRef<THREE.BufferGeometry>(null);

    const pointsRef = useRef<THREE.Vector3[]>([]);
    const lastUpdateRef = useRef<number>(0);
    const lastSimTimeRef = useRef<number>(0);

    // Reset trail when satellite changes
    useEffect(() => {
        pointsRef.current = [];
        if (geometryRef.current) {
            geometryRef.current.setDrawRange(0, 0);
        }
    }, [tle]);

    const trailColor = useMemo(() => new THREE.Color(color), [color]);

    const [positions, colors] = useMemo(() => {
        const pos = new Float32Array(maxPoints * 3);
        const col = new Float32Array(maxPoints * 3);
        return [pos, col];
    }, [maxPoints]);

    useFrame(() => {
        const now = performance.now();
        const simulationTime = useStore.getState().simulationTime;

        const simDelta = Math.abs(simulationTime - lastSimTimeRef.current);
        const wallDelta = now - lastUpdateRef.current;

        if (simDelta > 1000 * 60 * 5) {
            pointsRef.current = [];
        }
        lastSimTimeRef.current = simulationTime;

        if (wallDelta < updateInterval) return;
        lastUpdateRef.current = now;

        const date = new Date(simulationTime);

        try {
            const satrec = safeTwoline2satrec(tle);
            const pv = satellite.propagate(satrec, date);
            const pos = pv.position as satellite.EciVec3;

            if (pos && typeof pos.x === 'number' && Number.isFinite(pos.x) && Number.isFinite(pos.y) && Number.isFinite(pos.z)) {
                const vec = new THREE.Vector3(pos.x, pos.z, -pos.y);

                pointsRef.current.push(vec);

                if (pointsRef.current.length > maxPoints) {
                    pointsRef.current.shift();
                }

                if (geometryRef.current) {
                    const count = pointsRef.current.length;
                    const posAttr = geometryRef.current.attributes.position;
                    const colAttr = geometryRef.current.attributes.color;

                    for (let i = 0; i < count; i++) {
                        const p = pointsRef.current[i];
                        posAttr.setXYZ(i, p.x, p.y, p.z);

                        const alpha = i / (count - 1 || 1);
                        colAttr.setXYZ(i, trailColor.r * alpha, trailColor.g * alpha, trailColor.b * alpha);
                    }

                    posAttr.needsUpdate = true;
                    colAttr.needsUpdate = true;
                    geometryRef.current.setDrawRange(0, count);
                }
            }
        } catch {
            // Gracefully ignore malformed TLE or propagation errors
        }
    });

    return (
        <>
            {/* @ts-ignore: TS conflates R3F line with SVG line */}
            <line ref={lineRef} raycast={() => null}>
                <bufferGeometry ref={geometryRef}>
                    <bufferAttribute
                        attach="attributes-position"
                        count={maxPoints}
                        array={positions}
                        itemSize={3}
                        args={[positions, 3]}
                    />
                    <bufferAttribute
                        attach="attributes-color"
                        count={maxPoints}
                        array={colors}
                        itemSize={3}
                        args={[colors, 3]}
                    />
                </bufferGeometry>
                <lineBasicMaterial
                    vertexColors
                    transparent
                    opacity={0.8}
                    linewidth={2}
                    depthWrite={false}
                />
            </line>
        </>
    );
}
