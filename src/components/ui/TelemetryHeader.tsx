import { BookOpen, Info } from 'lucide-react';
import { useStore } from '../../store/useStore';
import { millionStateManager } from '../../services/millionStateManager';
import { memoryLedger } from '../../services/memoryLedger';

export interface TelemetryHeaderProps {
    onOpenAbout?: () => void;
}

export function TelemetryHeader({ onOpenAbout }: TelemetryHeaderProps = {}) {
    const simulationSecondMs = useStore((state) => Math.floor(state.simulationTime / 1000) * 1000);
    const satelliteCount = useStore((state) => state.satelliteCount);
    const millionPopulationActive = useStore((state) => state.millionPopulationActive);
    const activeTierBCloudCount = useStore((state) => state.activeTierBCloudCount);
    const executionTier = useStore((state) => state.executionTier);
    const walkthroughOpen = useStore((state) => state.walkthroughOpen);
    const setWalkthroughOpen = useStore((state) => state.setWalkthroughOpen);

    // Format date: "YYYY-MM-DD HH:mm:ss UTC" (updates at 1 Hz rather than 60 Hz)
    const date = new Date(simulationSecondMs);
    const dateStr = date.toISOString().replace('T', ' ').split('.')[0] + ' UTC';

    const bgLoaded = millionPopulationActive ? millionStateManager.activeBackgroundCount : 0;
    const bgDrawn =
        millionPopulationActive && executionTier === 'TIER_B_SOFTWARE_RASTERIZER'
            ? Math.ceil(bgLoaded / 16)
            : bgLoaded;
    const totalLoaded = satelliteCount + bgLoaded + activeTierBCloudCount;
    const totalDrawn = satelliteCount + bgDrawn + activeTierBCloudCount;
    const memMiB = (memoryLedger.snapshot('CONCURRENT_STEADY_STATE').totalAllocatedBytes / (1024 * 1024)).toFixed(1);

    return (
        <header className="hud-header" style={{ gap: '12px', padding: '6px 14px' }}>
            {/* Group 1: Time */}
            <div className="hud-group">
                <span className="hud-label">SIMULATION TIME</span>
                <span className="hud-value" style={{ minWidth: '170px', textAlign: 'center', fontSize: '12px' }}>
                    {dateStr}
                </span>
            </div>

            <div className="hud-separator"></div>

            {/* Group 2: FPS & Tier */}
            <div className="hud-group">
                <span className="hud-label">PERFORMANCE</span>
                <div className="hud-value" style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px' }}>
                    <span id="fps-display">-- FPS</span>
                    <span
                        data-testid="tier-badge"
                        className="monospace"
                        style={{
                            fontSize: '9.5px',
                            padding: '1px 5px',
                            borderRadius: '3px',
                            background: executionTier === 'TIER_B_SOFTWARE_RASTERIZER' ? 'rgba(230,159,0,0.22)' : 'rgba(0,158,115,0.22)',
                            border: `1px solid ${executionTier === 'TIER_B_SOFTWARE_RASTERIZER' ? 'var(--accent-active)' : 'var(--accent-success)'}`,
                            color: 'var(--text-primary)'
                        }}
                    >
                        {executionTier === 'TIER_B_SOFTWARE_RASTERIZER' ? 'TIER B SW STRIDE-16' : 'TIER A GPU'}
                    </span>
                </div>
            </div>

            <div className="hud-separator"></div>

            {/* Group 3: Objects & Memory */}
            <div className="hud-group">
                <span className="hud-label">OBJECTS / MEM</span>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <span className="hud-value" data-testid="loaded-drawn-telemetry" style={{ fontSize: '11.5px', whiteSpace: 'nowrap' }}>
                        {totalLoaded.toLocaleString()} / {totalDrawn.toLocaleString()}
                    </span>
                    <span className="monospace" data-testid="memory-ledger-readout" style={{ fontSize: '10px', color: 'var(--text-secondary)', whiteSpace: 'nowrap' }}>
                        {memMiB} MiB
                    </span>
                </div>
            </div>

            <div className="hud-separator"></div>

            {/* Group 4: Walkthrough & About Toggles */}
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                <button
                    type="button"
                    className={`btn ${walkthroughOpen ? 'btn-primary active' : 'btn-primary'}`}
                    data-testid="walkthrough-toggle-btn"
                    onClick={() => setWalkthroughOpen(!walkthroughOpen)}
                    style={{ padding: '4px 8px', fontSize: '10.5px' }}
                >
                    <BookOpen size={13} />
                    GUIDE
                </button>
                <button
                    type="button"
                    className="btn"
                    data-testid="about-modal-open-btn"
                    onClick={() => onOpenAbout?.()}
                    style={{ padding: '4px 8px', fontSize: '10.5px' }}
                >
                    <Info size={13} />
                    ABOUT
                </button>
            </div>
        </header>
    );
}
