import { useEffect, useMemo } from 'react';
import { OrbitControls, Stars } from '@react-three/drei';
import { Earth } from './Earth';
import { MillionObjectField } from './MillionObjectField';
import { SatelliteConstellation } from './SatelliteConstellation';
import { SatellitePoints } from './SatellitePoints';
import { LineOfSight } from './LineOfSight';
import { ConjunctionOverlay } from './ConjunctionOverlay';
import { OrbitPath } from './OrbitPath';
import { OrbitTrail } from './OrbitTrail';
import { CameraController } from './CameraController';
import { GroundTrack } from './GroundTrack';
import { GroundStations, type StationData } from './GroundStations';
import type { TLE } from '../types/aerospace';
import { useStore } from '../store/useStore';
import { ephemerisLoader } from '../services/ephemeris';
import { getCanonicalSatKey } from '../utils/tleCatalog';

export const DEFAULT_STATIONS: StationData[] = [
    { name: 'Kennedy Space Center', lat: 28.5, lon: -80.6 },
    { name: 'Baikonur Cosmodrome', lat: 45.6, lon: 63.3 },
    { name: 'ESA Kourou', lat: 5.2, lon: -52.8 },
    { name: 'JAXA Tanegashima', lat: 30.4, lon: 130.9 }
];

export interface SceneProps {
    data: TLE[];
}

export function Scene({ data }: SceneProps) {
    const selectedSatId = useStore((state) => state.selectedSatId);
    const showOrbits = useStore((state) => state.showOrbits);
    const showOrbitPath = useStore((state) => state.showOrbitPath);
    const showGroundTrack = useStore((state) => state.showGroundTrack);
    const millionPopulationActive = useStore((state) => state.millionPopulationActive);
    const activeTierBCloudCount = useStore((state) => state.activeTierBCloudCount);

    const selectedSat = useMemo(() => {
        if (!selectedSatId) return null;
        return data.find((s) => getCanonicalSatKey(s) === selectedSatId) ?? null;
    }, [selectedSatId, data]);

    // Load ephemeris manifest and sync authoritative time once on mount
    useEffect(() => {
        ephemerisLoader.loadManifest().catch(console.error);
        useStore.getState().syncWithServer().catch(console.warn);
    }, []);

    return (
        <>
            <ambientLight intensity={0.55} />
            <hemisphereLight args={['#8fbaff', '#0f2442', 0.45]} />
            <directionalLight position={[10, 0, 5]} intensity={1.75} />
            <Stars radius={30000} depth={50} count={5000} factor={4} saturation={0} fade speed={1} />

            <Earth>
                <GroundStations stations={DEFAULT_STATIONS} />
                {selectedSat && showGroundTrack && <GroundTrack tle={selectedSat} color="#009E73" />}
            </Earth>

            {(millionPopulationActive || activeTierBCloudCount > 0) && <MillionObjectField />}

            {data.length > 20000 ? (
                <SatellitePoints data={data} key="points" />
            ) : (
                <SatelliteConstellation data={data} key="mesh" />
            )}

            {/* Orbit Line (Full Ellipse) */}
            {selectedSat && showOrbits && <OrbitPath tle={selectedSat} color="#56B4E9" />}

            {/* Orbital Trail */}
            {selectedSat && showOrbitPath && <OrbitTrail tle={selectedSat} color="#56B4E9" />}

            {/* Ground Station Line of Sight Links */}
            <LineOfSight data={data} stations={DEFAULT_STATIONS} />

            {/* Live Conjunction Alerts Overlay */}
            <ConjunctionOverlay />

            <CameraController data={data} />
            <OrbitControls makeDefault minDistance={7000} maxDistance={40000} />
        </>
    );
}
