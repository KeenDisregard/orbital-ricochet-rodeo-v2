import { useStore } from '../../store/useStore';

const LEGACY_CONSTELLATIONS = [
    { id: 'iss', name: 'ISS', count: 1, description: 'International Space Station' },
    { id: 'gps', name: 'GPS', count: 30, description: 'Global Positioning System' },
    { id: 'starlink', name: 'STARLINK', count: 9363, description: 'SpaceX Starlink' },
    { id: 'iridium', name: 'IRIDIUM', count: 80, description: 'Iridium Communications' },
    { id: 'galileo', name: 'GALILEO', count: 32, description: 'European Navigation System' },
    { id: 'glonass', name: 'GLONASS', count: 28, description: 'Russian Navigation System' },
    { id: 'oneweb', name: 'ONEWEB', count: 651, description: 'OneWeb Constellation' },
];

export function ConstellationSelector() {
    const visibleConstellations = useStore((state) => state.visibleConstellations);
    const toggleConstellation = useStore((state) => state.toggleConstellation);
    const availableConstellations = useStore((state) => state.availableConstellations);

    // Merge legacy and dynamic (deduplicate by ID if needed)
    const allConstellations = [
        ...LEGACY_CONSTELLATIONS,
        ...(availableConstellations || []).filter(c => !LEGACY_CONSTELLATIONS.find(l => l.id === c.id))
    ];

    return (
        <section className="control-section">
            <div className="section-label">CONSTELLATIONS</div>
            <div className="preset-grid" style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(2, 1fr)',
                gap: '8px'
            }}>
                {allConstellations.map((c) => {
                    const isActive = visibleConstellations[c.id];
                    return (
                        <button
                            key={c.id}
                            className={`preset-btn ${isActive ? 'active' : ''}`}
                            onClick={() => toggleConstellation(c.id, !isActive)}
                            title={c.description}
                            style={{
                                display: 'flex',
                                justifyContent: 'space-between',
                                alignItems: 'center',
                                padding: '8px 12px',
                                background: isActive ? 'rgba(0, 255, 255, 0.2)' : 'rgba(255, 255, 255, 0.05)',
                                border: isActive ? '1px solid var(--accent-cyan)' : '1px solid rgba(255, 255, 255, 0.1)',
                                color: isActive ? 'var(--accent-cyan)' : 'var(--text-secondary)',
                                borderRadius: '4px',
                                cursor: 'pointer',
                                transition: 'all 0.2s',
                                fontSize: '12px',
                                fontFamily: 'var(--font-mono)',
                                textTransform: 'uppercase'
                            }}
                        >
                            <span>{c.name}</span>
                            <span style={{ opacity: 0.5, fontSize: '0.9em' }}>
                                {c.count > 1000 ? (c.count / 1000).toFixed(1) + 'k' : c.count}
                            </span>
                        </button>
                    );
                })}
            </div>
        </section>
    );
}
