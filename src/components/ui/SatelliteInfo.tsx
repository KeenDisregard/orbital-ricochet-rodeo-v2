import { X, Satellite, Globe, Navigation } from 'lucide-react';
import { useStore } from '../../store/useStore';
import type { TLE } from '../../types/aerospace';

interface Props {
    satellites: TLE[];
}

export function SatelliteInfo({ satellites }: Props) {
    const { selectedSatId, selectSatellite } = useStore();

    if (!selectedSatId) return null;

    const sat = satellites.find(s => s.name === selectedSatId || s.line1.includes(selectedSatId));
    // Note: ID matching strategy depends on how we set selectedSatId.
    // For now assuming selectedSatId is the name.

    if (!sat) return null;

    return (
        <div className="glass-panel" style={{
            position: 'absolute',
            top: '20px',
            right: '20px',
            width: '300px',
            zIndex: 10,
            display: 'flex',
            flexDirection: 'column',
            gap: '1rem'
        }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'start' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                    <Satellite size={20} color="var(--accent-color)" />
                    <h3 style={{ margin: 0, fontSize: '1.1rem' }}>{sat.name}</h3>
                </div>
                <button
                    className="btn"
                    style={{ padding: '0.25rem', background: 'transparent', border: 'none' }}
                    onClick={() => selectSatellite(null)}
                >
                    <X size={18} />
                </button>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '1rem' }}>
                <div>
                    <span className="label">Int'l Desig</span>
                    <div className="value" style={{ fontSize: '0.9rem' }}>{sat.line1.substring(9, 17)}</div>
                </div>
                <div>
                    <span className="label">Catalog #</span>
                    <div className="value" style={{ fontSize: '0.9rem' }}>{sat.line1.substring(2, 7)}</div>
                </div>
            </div>

            {/* Placeholder for dynamic position data */}
            <div>
                <span className="label">Position (ECI)</span>
                <div style={{ display: 'flex', gap: '0.5rem', fontSize: '0.8rem', fontFamily: 'monospace', color: '#ccc' }}>
                    <div>X: ---</div>
                    <div>Y: ---</div>
                    <div>Z: ---</div>
                </div>
                <div style={{ fontSize: '0.7rem', color: '#666', marginTop: '0.2rem' }}>
                    * Real-time position updates coming in Phase 5
                </div>
            </div>

            <div style={{ display: 'flex', gap: '0.5rem' }}>
                <button className="btn" style={{ flex: 1 }}>
                    <Globe size={14} />
                    Track
                </button>
                <button className="btn" style={{ flex: 1 }}>
                    <Navigation size={14} />
                    Details
                </button>
            </div>
        </div>
    );
}
