import { useState, useMemo } from 'react';
import { useStore } from '../../store/useStore';
import { simulationService } from '../../services/SimulationService';
import { Search as SearchIcon, X } from 'lucide-react';
import type { TLE } from '../../types/aerospace';
import { getCanonicalSatKey } from '../../utils/tleCatalog';

interface Props {
    data: TLE[];
}

export function Search({ data }: Props) {
    const [isOpen, setIsOpen] = useState(false);
    const [query, setQuery] = useState('');
    const selectSatellite = useStore((state) => state.selectSatellite);

    const results = useMemo(() => {
        const trimmed = query.trim();
        if (!trimmed) return [];
        if (trimmed.length < 2 && !/^[0-9]+$/.test(trimmed)) return [];
        const q = trimmed.toLowerCase();

        const matches: { sat: TLE; index: number; canonicalKey: string }[] = [];
        for (let i = 0; i < data.length && matches.length < 50; i++) {
            const sat = data[i];
            const canonicalKey = getCanonicalSatKey(sat);
            if (
                sat.name.toLowerCase().includes(q) ||
                canonicalKey.toLowerCase().includes(q)
            ) {
                matches.push({ sat, index: i, canonicalKey });
            }
        }
        return matches;
    }, [query, data]);

    const handleSelect = (canonicalKey: string, idx: number) => {
        selectSatellite(canonicalKey);
        simulationService.setPrioritySatellite(idx);
        setIsOpen(false);
    };

    return (
        <>
            <div className="control-section" style={{ borderBottom: 'none', paddingBottom: 0 }}>
                <button className="btn btn-primary btn-block" onClick={() => setIsOpen(true)}>
                    <SearchIcon size={16} /> SEARCH DATABASE
                </button>
            </div>

            <div className={`search-overlay ${isOpen ? 'open' : ''}`}>
                <div className="overlay-header">
                    <div className="panel-header" style={{ justifyContent: 'space-between' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                            <SearchIcon size={18} />
                            <span>SYSTEM SEARCH</span>
                        </div>
                        <button className="btn btn-icon" onClick={() => setIsOpen(false)}>
                            <X size={18} />
                        </button>
                    </div>
                </div>

                <div className="overlay-content">
                    <div className="search-field">
                        <SearchIcon />
                        <input
                            type="text"
                            placeholder="ENTER DESIGNATOR OR NORAD ID..."
                            value={query}
                            onChange={(e) => setQuery(e.target.value)}
                            autoFocus={isOpen}
                        />
                    </div>

                    <div className="search-meta">
                        RESULTS: <span className="monospace">{results.length}</span>
                    </div>

                    <div className="results-list">
                        {results.length === 0 && query.trim().length > 0 && (
                            <div className="no-results">NO SATELLITES FOUND</div>
                        )}
                        {results.map(({ sat, index, canonicalKey }) => (
                            <div
                                key={`${canonicalKey}-${index}`}
                                className="search-result"
                                onClick={() => handleSelect(canonicalKey, index)}
                            >
                                <span className="search-result-name">{sat.name}</span>
                                <span className="monospace" style={{ fontSize: '10px', color: 'var(--text-muted)' }}>
                                    #{canonicalKey}
                                </span>
                            </div>
                        ))}
                    </div>
                </div>
            </div>
        </>
    );
}
