import { useMemo } from 'react';
import { Flame, Scan, Target, RotateCcw, X } from 'lucide-react';
import { useStore } from '../../store/useStore';
import { generateBreakupFragments } from '../../services/KesslerCascadeEngine';
import * as satellite from 'satellite.js';
import type { TLE } from '../../types/aerospace';
import { classifyOrbitType, getCanonicalSatKey, safeTwoline2satrec } from '../../utils/tleCatalog';

const TLE_STATUS_STYLES = {
    fresh: {
        background: 'rgba(46, 204, 113, 0.1)',
        border: '1px solid rgba(46, 204, 113, 0.3)',
        color: '#2ecc71'
    },
    aged: {
        background: 'rgba(245, 158, 11, 0.12)',
        border: '1px solid rgba(245, 158, 11, 0.35)',
        color: '#f59e0b'
    },
    error: {
        background: 'rgba(239, 68, 68, 0.12)',
        border: '1px solid rgba(239, 68, 68, 0.4)',
        color: '#f87171'
    }
} as const;

interface Props {
    data: TLE[];
}

export function ObjectAnalysisPanel({ data }: Props) {
    const selectedSatId = useStore((state) => state.selectedSatId);
    const selectSatellite = useStore((state) => state.selectSatellite);
    const followMode = useStore((state) => state.followMode);
    const toggleFollowMode = useStore((state) => state.toggleFollowMode);
    const statsTick = useStore((state) => (state.selectedSatId ? Math.floor(state.simulationTime / 1000) : 0));
    const showOrbits = useStore((state) => state.showOrbits);
    const toggleOrbits = useStore((state) => state.toggleOrbits);
    const showOrbitPath = useStore((state) => state.showOrbitPath);
    const toggleOrbitPath = useStore((state) => state.toggleOrbitPath);
    const showGroundTrack = useStore((state) => state.showGroundTrack);
    const toggleGroundTrack = useStore((state) => state.toggleGroundTrack);
    const showLineOfSight = useStore((state) => state.showLineOfSight);
    const toggleLineOfSight = useStore((state) => state.toggleLineOfSight);
    const addDebrisSatellites = useStore((state) => state.addDebrisSatellites);
    const toggleSatellites = useStore((state) => state.toggleSatellites);
    const addToast = useStore((state) => state.addToast);

    // Canonical Lookup
    const satelliteData = useMemo(() => {
        if (!selectedSatId) return null;
        return data.find((s) => getCanonicalSatKey(s) === selectedSatId) || null;
    }, [selectedSatId, data]);

    // Calculate Dynamic Stats
    const stats = useMemo(() => {
        if (!satelliteData) return null;
        try {
            const rec = safeTwoline2satrec(satelliteData);

            // Stats from TLE (rec.no is Brouwer mean motion in rad/min)
            const meanMotion = (rec.no * 1440) / (2 * Math.PI); // rev/day
            const periodMin = 1440 / meanMotion;
            const inc = (rec.inclo || 0) * (180 / Math.PI);
            const ecc = rec.ecco;

            // Calculate Live Altitude (throttled to 1 Hz via statsTick only while selected)
            void statsTick;
            const simTime = useStore.getState().simulationTime;
            const date = new Date(simTime);
            const positionAndVelocity = satellite.propagate(rec, date);
            const gmst = satellite.gstime(date);

            let altitude = 0;
            const propagationOk = Boolean(
                positionAndVelocity &&
                positionAndVelocity.position &&
                typeof positionAndVelocity.position !== 'boolean'
            );
            if (propagationOk) {
                const posGd = satellite.eciToGeodetic(positionAndVelocity.position as satellite.EciVec3, gmst);
                altitude = posGd.height; // km
            } else {
                // WGS-72 fallback estimate using rad/s mean motion
                const nRadSec = rec.no / 60;
                const semiMajorAxis = Math.pow(398600.8 / (nRadSec * nRadSec), 1 / 3); // km
                altitude = semiMajorAxis - 6378.135;
            }

            const jdsatepoch = (rec as typeof rec & { jdsatepoch?: number }).jdsatepoch;
            let tleStatusLabel = 'TLE: SGP4 Decay/Error';
            let tleStatusTone: 'fresh' | 'aged' | 'error' = 'error';
            if (propagationOk && typeof jdsatepoch === 'number' && Number.isFinite(jdsatepoch)) {
                const epochAgeDays =
                    Math.abs(simTime - (jdsatepoch - 2440587.5) * 86400_000) / 86400_000;
                if (Number.isFinite(epochAgeDays)) {
                    if (epochAgeDays <= 14) {
                        tleStatusLabel = `TLE: Fresh (${epochAgeDays.toFixed(1)}d)`;
                        tleStatusTone = 'fresh';
                    } else {
                        tleStatusLabel = `TLE: Aged (${Math.round(epochAgeDays)}d)`;
                        tleStatusTone = 'aged';
                    }
                }
            }

            return {
                period: periodMin.toFixed(2) + ' min',
                inclination: inc.toFixed(2) + '°',
                eccentricity: ecc.toFixed(4),
                altitude: altitude.toFixed(0) + ' km',
                type: classifyOrbitType(rec),
                tleStatusLabel,
                tleStatusTone
            };
        } catch {
            return {
                period: 'N/A',
                inclination: 'N/A',
                eccentricity: 'N/A',
                altitude: 'N/A',
                type: 'UNK',
                tleStatusLabel: 'TLE: SGP4 Decay/Error',
                tleStatusTone: 'error' as const
            };
        }
    }, [satelliteData, statsTick]);

    if (!selectedSatId) {
        return (
            <aside className="glass-panel left-panel-card" style={{
                minHeight: '110px',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center'
            }}>
                <div className="no-selection">
                    <Target size={28} />
                    <p>SELECT TARGET</p>
                </div>
            </aside>
        );
    }

    const canonicalId = satelliteData ? getCanonicalSatKey(satelliteData) : selectedSatId;
    const displayName = satelliteData ? satelliteData.name : selectedSatId;

    const handleBreakupSelected = () => {
        if (!satelliteData) return;
        try {
            const fragments = generateBreakupFragments(satelliteData, useStore.getState().simulationTime, {
                count: 36,
                spreadKmS: 0.42,
                generation: 1,
                originTag: satelliteData.name
            });
            toggleSatellites(true);
            addDebrisSatellites(fragments, satelliteData.name, 1, false);
            addToast(`Ricochet breakup on ${satelliteData.name}: +${fragments.length} fragments`, 'warning', 3500);
        } catch (err) {
            const msg = err instanceof Error ? err.message : 'Unable to fragment selected object';
            addToast(`Breakup rejected for ${satelliteData.name}: ${msg}`, 'error', 4000);
        }
    };

    const objectCategory = satelliteData?.constellationId === 'debris' ? 'DEBRIS' : 'SATELLITE';
    const tleStatusStyle = TLE_STATUS_STYLES[stats?.tleStatusTone ?? 'error'];
    const tleStatusLabel = stats?.tleStatusLabel ?? 'TLE: SGP4 Decay/Error';

    return (
        <aside className="glass-panel left-panel-card" style={{
            display: 'flex',
            flexDirection: 'column'
        }}>
            <div className="panel-header">
                <Scan size={16} />
                <span>OBJECT ANALYSIS</span>
            </div>

            <div className="panel-content">
                <h2 style={{ fontSize: '16px', fontWeight: 'bold', margin: '0 0 4px 0', color: '#fff' }}>
                    {displayName}
                </h2>
                <div
                    className="monospace"
                    data-testid="selected-canonical-id"
                    style={{ fontSize: '11px', color: 'var(--text-secondary)', marginBottom: '8px' }}
                >
                    NORAD / ID: {canonicalId}
                </div>
                <div className="badge-row" style={{ display: 'flex', gap: '8px', marginBottom: '16px' }}>
                    <span className="badge badge-accent">{objectCategory} • {stats?.type}</span>
                </div>

                {/* TLE Age */}
                <div style={{
                    ...tleStatusStyle,
                    padding: '6px 10px',
                    borderRadius: '4px',
                    fontSize: '12px',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '6px',
                    marginBottom: '16px',
                    whiteSpace: 'nowrap'
                }}>
                    <RotateCcw size={12} style={{ flexShrink: 0 }} />
                    <span>{tleStatusLabel}</span>
                </div>

                {/* Stats Grid */}
                <div className="stats-grid" style={{
                    display: 'grid',
                    gridTemplateColumns: '1fr 1fr',
                    gap: '8px 16px',
                    marginBottom: '20px',
                    fontSize: '12px'
                }}>
                    <div className="stat-label" style={{ color: 'var(--text-muted)' }}>PERIOD</div>
                    <div className="stat-value monospace" style={{ textAlign: 'right' }}>{stats?.period}</div>

                    <div className="stat-label" style={{ color: 'var(--text-muted)' }}>ALTITUDE</div>
                    <div className="stat-value monospace" style={{ textAlign: 'right' }}>{stats?.altitude}</div>

                    <div className="stat-label" style={{ color: 'var(--text-muted)' }}>INCLINATION</div>
                    <div className="stat-value monospace" style={{ textAlign: 'right' }}>{stats?.inclination}</div>

                    <div className="stat-label" style={{ color: 'var(--text-muted)' }}>ECCENTRICITY</div>
                    <div className="stat-value monospace" style={{ textAlign: 'right' }}>{stats?.eccentricity}</div>
                </div>

                {/* Actions */}
                <div className="panel-actions" style={{ display: 'flex', gap: '6px', marginBottom: '16px', flexWrap: 'wrap' }}>
                    <button
                        className={`btn ${followMode ? 'btn-primary active' : 'btn-primary'}`}
                        style={{ flex: 1 }}
                        onClick={() => toggleFollowMode(!followMode)}
                    >
                        <Target size={14} /> {followMode ? 'TRACKING' : 'TRACK'}
                    </button>
                    <button
                        type="button"
                        className="btn"
                        data-testid="selected-ricochet-btn"
                        style={{
                            flex: 1,
                            borderColor: 'rgba(249,115,22,0.7)',
                            background: 'rgba(249,115,22,0.2)',
                            color: '#ffedd5'
                        }}
                        onClick={handleBreakupSelected}
                        disabled={!satelliteData}
                    >
                        <Flame size={14} /> RICOCHET
                    </button>
                    <button className="btn btn-danger" style={{ padding: '6px 10px' }} onClick={() => selectSatellite(null)}>
                        <X size={14} />
                    </button>
                </div>

                {/* Toggles */}
                <div className="section-label" style={{ marginBottom: '10px' }}>VISUALIZATION</div>

                <div className="toggles-list" style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                    <label className="toggle-row" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <span>Orbit Line</span>
                        <div className="toggle-wrapper">
                            <input type="checkbox" checked={showOrbits} onChange={(e) => toggleOrbits(e.target.checked)} />
                            <span className="toggle-switch"></span>
                        </div>
                    </label>

                    <label className="toggle-row" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <span>Orbital Trail</span>
                        <div className="toggle-wrapper">
                            <input type="checkbox" checked={showOrbitPath} onChange={(e) => toggleOrbitPath(e.target.checked)} />
                            <span className="toggle-switch"></span>
                        </div>
                    </label>

                    <label className="toggle-row" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <span>Ground Track</span>
                        <div className="toggle-wrapper">
                            <input type="checkbox" checked={showGroundTrack} onChange={(e) => toggleGroundTrack(e.target.checked)} />
                            <span className="toggle-switch"></span>
                        </div>
                    </label>

                    <label className="toggle-row" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <span>Line of Sight</span>
                        <div className="toggle-wrapper">
                            <input type="checkbox" checked={showLineOfSight} onChange={(e) => toggleLineOfSight(e.target.checked)} />
                            <span className="toggle-switch"></span>
                        </div>
                    </label>
                </div>
            </div>
        </aside>
    );
}
