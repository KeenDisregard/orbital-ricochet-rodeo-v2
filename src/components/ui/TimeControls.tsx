import { useStore } from '../../store/useStore';
import { Play, Pause, RotateCcw, Clock } from 'lucide-react';

export function TimeControls() {
    const togglePlay = useStore((state) => state.togglePlay);
    const resetToRealtime = useStore((state) => state.resetToRealtime);
    const setTimeSpeed = useStore((state) => state.setTimeSpeed);
    const timeSpeed = useStore((state) => state.timeSpeed);
    const isPlaying = useStore((state) => state.isPlaying);

    const speeds = [-10, -1, 1, 10, 100, 1000];

    return (
        <section className="control-section">
            <div className="panel-header">
                <Clock size={16} />
                <span>TIME CONTROL</span>
            </div>

            <div className="time-controls">
                <button id="time-play-pause" className="btn btn-icon-lg" title="Play/Pause" onClick={togglePlay}>
                    {isPlaying ? <Pause size={24} fill="currentColor" /> : <Play size={24} fill="currentColor" />}
                </button>
                <button id="time-reset" className="btn btn-icon" title="Reset to Now" onClick={resetToRealtime}>
                    <RotateCcw size={18} />
                </button>
                <div className="time-readout">
                    <div className="hud-label">WARP</div>
                    <div id="time-speed-display" className="hud-value monospace">{timeSpeed}x</div>
                </div>
            </div>

            <div className="speed-grid">
                {speeds.map((s) => (
                    <button
                        key={s}
                        className={`time-speed-btn ${timeSpeed === s ? 'active' : ''}`}
                        data-speed={s}
                        onClick={() => setTimeSpeed(s)}
                    >
                        {`${s}x`}
                    </button>
                ))}
            </div>
        </section>
    );
}
