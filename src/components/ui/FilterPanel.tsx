import { useStore } from '../../store/useStore';

const FILTERS = [
    { id: 'LEO', color: '#00ffff', label: 'LEO' },
    { id: 'MEO', color: '#ffff00', label: 'MEO' },
    { id: 'GEO', color: '#ff00ff', label: 'GEO' },
    { id: 'HEO', color: '#ff4444', label: 'HEO' },
] as const;

export function FilterPanel() {
    const satelliteFilters = useStore((state) => state.satelliteFilters);
    const setSatelliteFilter = useStore((state) => state.setSatelliteFilter);

    return (
        <section className="control-section">
            <div className="section-label">ORBIT CLASS</div>
            <div className="filter-list">
                {FILTERS.map(f => (
                    <label key={f.id} className="filter-row">
                        <input
                            type="checkbox"
                            checked={satelliteFilters[f.id]}
                            onChange={(e) => setSatelliteFilter(f.id, e.target.checked)}
                        />
                        <span className="check-mark"></span>
                        <span className="color-tag" style={{ ['--tag-color' as any]: f.color }}></span>
                        <span>{f.label}</span>
                    </label>
                ))}
            </div>
        </section>
    );
}
