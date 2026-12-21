import { Activity } from 'lucide-react';
import { useStore } from '../../store/useStore';

export function HUD() {
    const {
        simulationTime,
        satelliteCount
    } = useStore();

    // Format date: "YYYY-MM-DD HH:mm:ss UTC"
    const dateStr = new Date(simulationTime).toISOString().replace('T', ' ').split('.')[0] + ' UTC';

    return (
        <div className="glass-panel" style={{
            position: 'absolute',
            top: '20px',
            left: '20px',
            width: '300px',
            zIndex: 200,
            display: 'flex',
            flexDirection: 'column',
            gap: '1rem'
        }}>
            {/* Header / Title */}
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <h2 style={{ margin: 0, fontSize: '1.2rem', fontWeight: 600 }}>ORBITAL VIEW</h2>
                <div style={{ display: 'flex', alignItems: 'center', gap: '1rem' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.3rem', fontSize: '0.8rem', color: '#00ffff' }}>
                        <span id="fps-display" style={{ fontFamily: 'monospace', fontWeight: 'bold' }}>-- FPS</span>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.3rem', fontSize: '0.8rem', color: '#00ffff' }}>
                        <Activity size={14} />
                        <span>{satelliteCount.toLocaleString()} SAT</span>
                    </div>
                </div>
            </div>

            {/* Time Display */}
            <div>
                <span className="label">Simulation Time</span>
                <div className="value">{dateStr}</div>
            </div>

            {/* Controls moved to Right Sidebar (TimeControls) */}
        </div>
    );
}
