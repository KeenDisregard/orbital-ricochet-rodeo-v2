import { useMemo } from 'react';
import * as THREE from 'three';

export interface StationData {
    name: string;
    lat: number;
    lon: number;
}

interface Props {
    stations: StationData[];
}

const EARTH_RADIUS = 6371;

function latLonToVector3(lat: number, lon: number, r: number): THREE.Vector3 {
    const phi = (90 - lat) * (Math.PI / 180);
    const theta = (lon + 180) * (Math.PI / 180);
    const x = -r * Math.sin(phi) * Math.cos(theta);
    const y = r * Math.cos(phi);
    const z = r * Math.sin(phi) * Math.sin(theta);
    return new THREE.Vector3(x, y, z);
}

import { useStore } from '../store/useStore';

export function GroundStations({ stations }: Props) {
    const showGroundStations = useStore((state) => state.showGroundStations);

    const stationTransforms = useMemo(() => {
        return stations.map((s) => {
            const pos = latLonToVector3(s.lat, s.lon, EARTH_RADIUS);
            const dummy = new THREE.Object3D();
            dummy.position.copy(pos);
            dummy.lookAt(0, 0, 0);
            dummy.rotateX(Math.PI / 2);
            return { name: s.name, pos, quaternion: dummy.quaternion.clone() };
        });
    }, [stations]);

    return (
        <group visible={showGroundStations}>
            {stationTransforms.map((s, i) => (
                <mesh key={`${s.name}-${i}`} position={s.pos} quaternion={s.quaternion}>
                    <cylinderGeometry args={[5, 15, 40, 8]} />
                    <meshBasicMaterial color="#00ff00" />
                </mesh>
            ))}
        </group>
    );
}
