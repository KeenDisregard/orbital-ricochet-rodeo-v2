import { useMemo } from 'react';
import * as THREE from 'three';
import * as satellite from 'satellite.js';
import { useStore } from '../store/useStore';
import { calculateGMST } from '../math/coordinate-transforms';
import type { ExtendedSatRec, TLE } from '../types/aerospace';
import { safeTwoline2satrec } from '../utils/tleCatalog';

interface Props {
    tle: TLE;
    color?: string;
}

const EARTH_RADIUS = 6371;
const TRACK_HEIGHT = 50; // km
const RADIUS = EARTH_RADIUS + TRACK_HEIGHT;

function latLonToVector3(latDeg: number, lonDeg: number): THREE.Vector3 {
    const phi = (90 - latDeg) * (Math.PI / 180);
    const theta = (lonDeg + 180) * (Math.PI / 180);

    const x = -RADIUS * Math.sin(phi) * Math.cos(theta);
    const y = RADIUS * Math.cos(phi);
    const z = RADIUS * Math.sin(phi) * Math.sin(theta);

    return new THREE.Vector3(x, y, z);
}

interface TrackSample {
    pos: THREE.Vector3;
    lat: number;
    lon: number;
    velocity: number;
}

export function GroundTrack({ tle, color = '#00ff00' }: Props) {
    const UPDATE_INTERVAL = 2000;
    const updateTime = useStore((state) => Math.floor(state.simulationTime / UPDATE_INTERVAL) * UPDATE_INTERVAL);

    const segments = useMemo(() => {
        if (!tle) return { past: [] as THREE.Vector3[][], future: [] as THREE.Vector3[][] };

        let satrec: ExtendedSatRec;
        try {
            satrec = safeTwoline2satrec(tle);
        } catch {
            return { past: [] as THREE.Vector3[][], future: [] as THREE.Vector3[][] };
        }

        const getPoint = (time: Date): TrackSample | null => {
            try {
                const pv = satellite.propagate(satrec, time);
                if (!pv.position || !pv.velocity || typeof pv.position === 'boolean' || typeof pv.velocity === 'boolean') {
                    return null;
                }
                const posEci = pv.position as satellite.EciVec3;
                const vel = pv.velocity as satellite.EciVec3;
                const vMag = Math.sqrt(vel.x * vel.x + vel.y * vel.y + vel.z * vel.z);

                const gmst = calculateGMST(time);
                const geodetic = satellite.eciToGeodetic(posEci, gmst);

                const lat = satellite.degreesLat(geodetic.latitude);
                const lon = satellite.degreesLong(geodetic.longitude);

                return {
                    pos: latLonToVector3(lat, lon),
                    lat,
                    lon,
                    velocity: vMag
                };
            } catch {
                return null;
            }
        };

        const sampleTrack = (startOffset: number, endOffset: number): TrackSample[] => {
            const points: TrackSample[] = [];
            const baseTime = new Date(updateTime);

            const targetArcLength = 100; // km
            const minDtMs = 10 * 1000;
            const maxDtMs = 120 * 1000;
            const maxPoints = 200;

            const direction = startOffset < endOffset ? 1 : -1;
            let currentOffset = startOffset;

            while (
                (direction > 0 && currentOffset <= endOffset) ||
                (direction < 0 && currentOffset >= endOffset)
            ) {
                if (points.length >= maxPoints) break;

                const t = new Date(baseTime.getTime() + currentOffset);
                const pt = getPoint(t);

                if (pt) {
                    points.push(pt);
                    const v = pt.velocity || 7.8;
                    let dt = (targetArcLength / v) * 1000;
                    dt = Math.max(minDtMs, Math.min(maxDtMs, dt));
                    currentOffset += direction * dt;
                } else {
                    currentOffset += direction * 60000;
                }
            }
            return direction > 0 ? points : points.reverse();
        };

        const past = sampleTrack(-45 * 60000, 0);
        const future = sampleTrack(0, 45 * 60000);

        const createSegs = (pts: TrackSample[]): THREE.Vector3[][] => {
            const lines: THREE.Vector3[][] = [];
            let currentLine: THREE.Vector3[] = [];

            for (let i = 0; i < pts.length; i++) {
                currentLine.push(pts[i].pos);

                if (i < pts.length - 1) {
                    const lonDiff = Math.abs(pts[i].lon - pts[i + 1].lon);
                    if (lonDiff > 180) {
                        if (currentLine.length > 1) lines.push(currentLine);
                        currentLine = [];
                    }
                }
            }
            if (currentLine.length > 1) lines.push(currentLine);
            return lines;
        };

        return {
            past: createSegs(past),
            future: createSegs(future)
        };
    }, [tle, updateTime]);

    return (
        <group>
            {/* Past Track - Solid */}
            {segments.past.map((linePts: THREE.Vector3[], i: number) => {
                const points = new Float32Array(linePts.flatMap((p: THREE.Vector3) => [p.x, p.y, p.z]));
                return (
                    <line key={`past-${i}`}>
                        <bufferGeometry>
                            <bufferAttribute
                                attach="attributes-position"
                                count={linePts.length}
                                array={points}
                                itemSize={3}
                                args={[points, 3]}
                            />
                        </bufferGeometry>
                        <lineBasicMaterial color={color} opacity={0.7} transparent />
                    </line>
                );
            })}

            {/* Future Track - Dashed */}
            {segments.future.map((linePts: THREE.Vector3[], i: number) => {
                const points = new Float32Array(linePts.flatMap((p: THREE.Vector3) => [p.x, p.y, p.z]));
                return (
                    <line key={`future-${i}`}>
                        <bufferGeometry>
                            <bufferAttribute
                                attach="attributes-position"
                                count={linePts.length}
                                array={points}
                                itemSize={3}
                                args={[points, 3]}
                            />
                        </bufferGeometry>
                        <lineBasicMaterial color={color} opacity={0.3} transparent />
                    </line>
                );
            })}
        </group>
    );
}
