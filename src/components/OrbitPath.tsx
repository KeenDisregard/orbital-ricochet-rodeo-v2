import { useMemo } from 'react';
import * as THREE from 'three';
import * as satellite from 'satellite.js';
import { useStore } from '../store/useStore';
import type { ExtendedSatRec, TLE } from '../types/aerospace';
import { safeTwoline2satrec } from '../utils/tleCatalog';

interface Props {
    tle: TLE;
    color?: string;
}

export function OrbitPath({ tle, color = '#ffffff' }: Props) {
    const simulationTime = useStore((state) => Math.floor(state.simulationTime / 60000) * 60000);

    const points = useMemo(() => {
        if (!tle) return [];

        let satrec: ExtendedSatRec;
        try {
            satrec = safeTwoline2satrec(tle);
        } catch {
            return [];
        }

        if (!Number.isFinite(satrec.no) || satrec.no <= 0) {
            return [];
        }

        const periodMin = (2 * Math.PI) / satrec.no;
        const periodMs = periodMin * 60 * 1000;

        const baseDate = new Date(simulationTime);
        const pts: THREE.Vector3[] = [];
        const segments = 360;

        for (let i = 0; i <= segments; i++) {
            const timeOffset = (i / segments) * periodMs;
            const pointDate = new Date(baseDate.getTime() + timeOffset);

            try {
                const pv = satellite.propagate(satrec, pointDate);
                const pos = pv.position as satellite.EciVec3;

                if (pos && typeof pos.x === 'number' && Number.isFinite(pos.x) && Number.isFinite(pos.y) && Number.isFinite(pos.z)) {
                    // TEME (Z-up) -> Three.js (Y-up): x=x, y=z, z=-y
                    pts.push(new THREE.Vector3(pos.x, pos.z, -pos.y));
                }
            } catch {
                // Ignore individual sample propagation failures
            }
        }

        return pts;
    }, [tle, simulationTime]);

    if (points.length < 2) return null;

    const pts = new Float32Array(points.flatMap((p) => [p.x, p.y, p.z]));

    return (
        <>
            {/* @ts-ignore: TS conflates R3F line with SVG line */}
            <line raycast={() => null}>
                <bufferGeometry>
                    <bufferAttribute
                        attach="attributes-position"
                        count={points.length}
                        array={pts}
                        itemSize={3}
                        args={[pts, 3]}
                    />
                </bufferGeometry>
                <lineBasicMaterial color={color} opacity={0.5} transparent />
            </line>
        </>
    );
}
