import { useStore } from '../../store/useStore';
import { Layers, RadioTower } from 'lucide-react';

export function LayerToggles() {
    const showSatellites = useStore((state) => state.showSatellites);
    const toggleSatellites = useStore((state) => state.toggleSatellites);
    const showGroundStations = useStore((state) => state.showGroundStations);
    const toggleGroundStations = useStore((state) => state.toggleGroundStations);

    return (
        <section className="control-section">
            <div className="section-label">DATA LAYERS</div>
            <div className="toggle-grid">
                <label className="toggle-box" onClick={() => toggleSatellites(!showSatellites)}>
                    <input type="checkbox" checked={showSatellites} readOnly />
                    <div className="box-content">
                        <Layers size={20} />
                        <span>SATS</span>
                    </div>
                </label>

                <label className="toggle-box" onClick={() => toggleGroundStations(!showGroundStations)}>
                    <input type="checkbox" checked={showGroundStations} readOnly />
                    <div className="box-content">
                        <RadioTower size={20} />
                        <span>GND</span>
                    </div>
                </label>
            </div>
        </section>
    );
}
