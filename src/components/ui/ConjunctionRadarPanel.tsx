import { useMemo } from 'react';
import { Flame, Globe, Layers, Radar, ShieldAlert, Trash2, Zap } from 'lucide-react';
import { useStore } from '../../store/useStore';
import {
    generateMegaShellTLEs,
    spawnHistoricalOrLiveBreakupDualTier
} from '../../services/KesslerCascadeEngine';
import {
    HISTORICAL_BREAKUP_PRESETS,
    type HistoricalPresetId
} from '../../physics/historicalPresets';
import {
    NON_OPERATIONAL_DISCLAIMER_CLAUSES,
    estimateTleAgeRtnCovarianceKm2,
    evaluateBPlaneCollisionProbability
} from '../../physics/collisionProbabilityBPlane';
import { millionStateManager } from '../../services/millionStateManager';
import type { OrbitClass, TLE } from '../../types/aerospace';
import {
    classifyOrbitType,
    getCanonicalSatKey,
    isSatelliteVisible,
    safeTwoline2satrec
} from '../../utils/tleCatalog';

interface ConjunctionRadarPanelProps {
    data: TLE[];
    onToggle1M?: () => void;
    onTriggerPreset?: (presetId: HistoricalPresetId) => void;
}

const THRESHOLD_OPTIONS = [25, 50, 150];
const PRESET_LIST: ReadonlyArray<{ id: HistoricalPresetId; label: string }> = [
    { id: 'FY1C_2007', label: 'FY-1C' },
    { id: 'IRIDIUM33_COSMOS2251_2009', label: 'Irid-Cos' },
    { id: 'COSMOS1408_2021', label: 'C-1408' }
];

export function ConjunctionRadarPanel({ data, onToggle1M, onTriggerPreset }: ConjunctionRadarPanelProps) {
    const selectedSatId = useStore((state) => state.selectedSatId);
    const visibleConstellations = useStore((state) => state.visibleConstellations);
    const satelliteFilters = useStore((state) => state.satelliteFilters);
    const conjunctions = useStore((state) => state.conjunctions);
    const candidatePairsCount = useStore((state) => state.candidatePairsCount);
    const spatialBuildMs = useStore((state) => state.spatialBuildMs);
    const conjunctionScreenMs = useStore((state) => state.conjunctionScreenMs);
    const screeningThresholdKm = useStore((state) => state.screeningThresholdKm);
    const showConjunctions = useStore((state) => state.showConjunctions);
    const autoCascade = useStore((state) => state.autoCascade);
    const includeSiblingDebris = useStore((state) => state.includeSiblingDebris);
    const activeCapDisclosures = useStore((state) => state.activeCapDisclosures);
    const debrisSatellites = useStore((state) => state.debrisSatellites);
    const megaShellSatellites = useStore((state) => state.megaShellSatellites);
    const ricochetStats = useStore((state) => state.ricochetStats);
    const millionPopulationActive = useStore((state) => state.millionPopulationActive);
    const millionHydrating = useStore((state) => state.millionHydrating);
    const activeTierBCloudCount = useStore((state) => state.activeTierBCloudCount);
    const activeHistoricalPreset = useStore((state) => state.activeHistoricalPreset);
    const covarianceAgeDays = useStore((state) => state.covarianceAgeDays);

    const selectSatellite = useStore((state) => state.selectSatellite);
    const addDebrisSatellites = useStore((state) => state.addDebrisSatellites);
    const clearDebris = useStore((state) => state.clearDebris);
    const setMegaShellSatellites = useStore((state) => state.setMegaShellSatellites);
    const setScreeningThresholdKm = useStore((state) => state.setScreeningThresholdKm);
    const toggleConjunctions = useStore((state) => state.toggleConjunctions);
    const toggleAutoCascade = useStore((state) => state.toggleAutoCascade);
    const toggleIncludeSiblingDebris = useStore((state) => state.toggleIncludeSiblingDebris);
    const toggleSatellites = useStore((state) => state.toggleSatellites);
    const setActiveTierBCloudCount = useStore((state) => state.setActiveTierBCloudCount);
    const setActiveHistoricalPreset = useStore((state) => state.setActiveHistoricalPreset);
    const setLastBreakupSpecificEnergyJg = useStore((state) => state.setLastBreakupSpecificEnergyJg);
    const addToast = useStore((state) => state.addToast);

    const renderModeLabel = millionPopulationActive
        ? '1M GPU SPLIT-CYCLE'
        : data.length > 20000
            ? 'GL_POINTS LOD'
            : 'INSTANCED';
    const totalScreenMs = spatialBuildMs + conjunctionScreenMs;

    const handleTriggerRicochet = () => {
        if (data.length === 0) {
            addToast('No active catalog loaded for breakup', 'warning');
            return;
        }

        const selectedTarget = selectedSatId
            ? data.find((s) => getCanonicalSatKey(s) === selectedSatId)
            : undefined;

        const activeKeys = Object.keys(visibleConstellations).filter((k) => visibleConstellations[k] === true);
        const isAnyConstellationActive = activeKeys.length > 0;

        const visibleIntact = data.find((s) => {
            if (s.constellationId === 'debris') return false;
            let orbitType: OrbitClass;
            if (s.orbitType) {
                orbitType = s.orbitType;
            } else {
                try {
                    orbitType = classifyOrbitType(safeTwoline2satrec(s));
                } catch {
                    orbitType = 'LEO';
                }
            }
            return isSatelliteVisible(s, orbitType, visibleConstellations, satelliteFilters, isAnyConstellationActive);
        });

        const target = selectedTarget ?? visibleIntact ?? data[0];
        if (!target) return;

        try {
            const epochMs = useStore.getState().simulationTime;
            const dual = spawnHistoricalOrLiveBreakupDualTier({
                parentTle: target,
                epochMs,
                tierACount: 36,
                tierBSampleCount: 1000,
                generation: 1
            });

            const injected = millionStateManager.injectTierBCloud(dual.tierBOrbRecords, epochMs);
            setActiveTierBCloudCount(injected.activeTierBCount);
            setLastBreakupSpecificEnergyJg(dual.evolve4Stats.specificEnergyJg);
            setActiveHistoricalPreset(null);

            toggleSatellites(true);
            selectSatellite(getCanonicalSatKey(target));
            addDebrisSatellites(dual.tierAScreenedFragments, target.name, 1, false);
            addToast(
                `Ricochet breakup on ${target.name}: +${dual.tierAScreenedFragments.length} Tier (a) / +${injected.injectedCount} Tier (b)`,
                'warning',
                3500
            );
        } catch (err) {
            const msg = err instanceof Error ? err.message : 'Unable to fragment target object';
            addToast(`Breakup rejected for ${target.name}: ${msg}`, 'error', 4000);
        }
    };

    const handleToggleMegaShell = () => {
        if (megaShellSatellites.length > 0) {
            setMegaShellSatellites([]);
            addToast('Unloaded 25,000-object mega-shell', 'info', 2500);
            return;
        }
        const shell = generateMegaShellTLEs(25000, useStore.getState().simulationTime);
        toggleSatellites(true);
        setMegaShellSatellites(shell);
        addToast('Loaded 25,000 LEO/SSO shell -> GL_POINTS LOD active', 'success', 3500);
    };

    const leadAlert = conjunctions[0] ?? null;
    const bPlanePc = useMemo(() => {
        const cov1 = estimateTleAgeRtnCovarianceKm2('LEO', covarianceAgeDays);
        const cov2 = estimateTleAgeRtnCovarianceKm2('LEO', covarianceAgeDays);
        if (
            leadAlert &&
            leadAlert.primaryPosTcaKm &&
            leadAlert.primaryVelTcaKmS &&
            leadAlert.secondaryPosTcaKm &&
            leadAlert.secondaryVelTcaKmS
        ) {
            return evaluateBPlaneCollisionProbability({
                r1EciKm: leadAlert.primaryPosTcaKm,
                v1EciKmS: leadAlert.primaryVelTcaKmS,
                r2EciKm: leadAlert.secondaryPosTcaKm,
                v2EciKmS: leadAlert.secondaryVelTcaKmS,
                cov1Km2: cov1,
                cov2Km2: cov2,
                covFrame: 'RTN',
                hardBodyRadiusKm: 0.015
            });
        }
        // Representative canonical 0.150 km miss encounter for educational inspection
        return evaluateBPlaneCollisionProbability({
            r1EciKm: [7178.135, 0, 0],
            v1EciKmS: [0, 7.45, 0],
            r2EciKm: [7178.135 + 0.15, 0, 0],
            v2EciKmS: [0, -7.45, 0],
            cov1Km2: cov1,
            cov2Km2: cov2,
            covFrame: 'RTN',
            hardBodyRadiusKm: 0.015
        });
    }, [leadAlert, covarianceAgeDays]);

    const activePresetMeta = activeHistoricalPreset
        ? HISTORICAL_BREAKUP_PRESETS[activeHistoricalPreset]
        : null;

    const activeDisclosures: string[] = [];
    if (activeCapDisclosures.outOfDomainCount > 0) {
        activeDisclosures.push(`Morton ±50,000 km OOD (${activeCapDisclosures.outOfDomainCount} exact-screened)`);
    }
    if (activeCapDisclosures.broadPhaseCapped) {
        activeDisclosures.push('781.25 km broad-phase cap (coarse fallback)');
    }
    if (activeCapDisclosures.losCapped) {
        activeDisclosures.push('LOS 512 seg / 2,000 obj / 6,500 km cap');
    }
    if (activeCapDisclosures.bulkDriftWarning) {
        activeDisclosures.push('> 1h / non-LEO bulk drift (visual J2)');
    }
    if (activeCapDisclosures.slowHighThresholdWarning) {
        activeDisclosures.push('25k @ >50 km time-sliced screen notice');
    }
    if (activeCapDisclosures.workerDegraded) {
        activeDisclosures.push(`Worker pool degraded (${activeCapDisclosures.deadWorkerCount} shard failed)`);
    }

    return (
        <aside className="glass-panel left-panel-card" data-testid="conjunction-radar-panel">
            <div className="panel-header" style={{ justifyContent: 'space-between', padding: '8px 10px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                    <Radar size={15} />
                    <span>CONJUNCTION RADAR</span>
                </div>
                <span
                    className="badge badge-accent monospace"
                    data-testid="render-mode-badge"
                    style={{ fontSize: '9.5px', padding: '2px 5px' }}
                >
                    {renderModeLabel}
                </span>
            </div>

            <div className="panel-content" style={{ padding: '8px 0 0 0', display: 'flex', flexDirection: 'column', gap: '8px' }}>
                {/* Primary Ricochet & Clear Actions */}
                <div style={{ display: 'flex', gap: '6px' }}>
                    <button
                        type="button"
                        className="btn btn-warning"
                        data-testid="trigger-ricochet-btn"
                        style={{
                            flex: 1,
                            background: 'linear-gradient(135deg, rgba(213,94,0,0.45), rgba(230,159,0,0.35))',
                            borderColor: 'var(--accent-danger)',
                            color: 'var(--text-primary)',
                            fontWeight: 700,
                            fontSize: '10.5px',
                            padding: '6px 8px'
                        }}
                        onClick={handleTriggerRicochet}
                        disabled={data.length === 0}
                    >
                        <Flame size={13} /> TRIGGER RICOCHET
                    </button>

                    {debrisSatellites.length > 0 && (
                        <button
                            type="button"
                            className="btn"
                            data-testid="clear-debris-btn"
                            title="Clear spawned debris fragments"
                            onClick={clearDebris}
                            style={{ padding: '6px 8px' }}
                        >
                            <Trash2 size={13} />
                        </button>
                    )}
                </div>

                {/* Historical Breakup Presets */}
                <div style={{ display: 'flex', gap: '4px' }}>
                    {PRESET_LIST.map((preset) => (
                        <button
                            key={preset.id}
                            type="button"
                            className={`btn ${activeHistoricalPreset === preset.id ? 'btn-primary active' : ''}`}
                            data-testid={`preset-btn-${preset.id}`}
                            style={{ flex: 1, padding: '3px 4px', fontSize: '9.5px' }}
                            onClick={() => onTriggerPreset?.(preset.id)}
                        >
                            {preset.label}
                        </button>
                    ))}
                </div>

                {activePresetMeta && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '3px', fontSize: '9.5px' }}>
                        <div className="monospace" data-testid="preset-sbm-vs-ssn-readout" style={{ color: 'var(--accent-primary)' }}>
                            SBM {activePresetMeta.analyticalYieldGe10cm.toFixed(1)} vs SSN {activePresetMeta.empiricalCatalogedGe10cmRange[0]}–{activePresetMeta.empiricalCatalogedGe10cmRange[1]}
                        </div>
                        {activePresetMeta.kkvDefaultsIllustrativeEditable && (
                            <div data-testid="kkv-illustrative-disclosure" style={{ color: 'var(--accent-active)' }}>
                                Illustrative editable KKV mass/velocity defaults.
                            </div>
                        )}
                    </div>
                )}

                {/* 1M Population & 25K Mega-Shell Toggles */}
                <div style={{ display: 'flex', gap: '5px' }}>
                    <button
                        type="button"
                        className={`btn ${millionPopulationActive ? 'btn-primary active' : 'btn-primary'}`}
                        data-testid="toggle-1m-population-btn"
                        disabled={millionHydrating}
                        onClick={() => onToggle1M?.()}
                        style={{ flex: 1, fontSize: '9.5px', padding: '5px 6px' }}
                    >
                        <Globe size={12} />
                        {millionHydrating ? 'HYDRATING...' : millionPopulationActive ? 'HIDE 1M FIELD' : 'LOAD 1M FIELD'}
                    </button>
                    <button
                        type="button"
                        className={`btn ${megaShellSatellites.length > 0 ? 'btn-primary active' : ''}`}
                        data-testid="toggle-megashell-btn"
                        onClick={handleToggleMegaShell}
                        style={{ flex: 1, fontSize: '9.5px', padding: '5px 6px' }}
                    >
                        <Layers size={12} />
                        {megaShellSatellites.length > 0 ? 'UNLOAD 25K' : 'LOAD 25K LOD'}
                    </button>
                </div>

                {/* Screening Radius Selector */}
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px' }}>
                    <span className="section-label" style={{ margin: 0 }}>SCREEN RADIUS</span>
                    <div style={{ display: 'flex', gap: '4px' }}>
                        {THRESHOLD_OPTIONS.map((km) => (
                            <button
                                key={km}
                                type="button"
                                className={`btn ${screeningThresholdKm === km ? 'btn-primary active' : ''}`}
                                style={{ padding: '2px 7px', fontSize: '10px' }}
                                onClick={() => setScreeningThresholdKm(km)}
                            >
                                {km} km
                            </button>
                        ))}
                    </div>
                </div>

                {/* Visualization, Auto-Cascade, & Sibling Debris Toggles */}
                <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '10.5px' }}>
                    <label className="toggle-row" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '2px 0' }}>
                        <span>3D Links</span>
                        <div className="toggle-wrapper">
                            <input
                                type="checkbox"
                                checked={showConjunctions}
                                onChange={(e) => toggleConjunctions(e.target.checked)}
                            />
                            <span className="toggle-switch"></span>
                        </div>
                    </label>
                    <label className="toggle-row" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '2px 0' }}>
                        <span>Auto-Cascade</span>
                        <div className="toggle-wrapper">
                            <input
                                type="checkbox"
                                checked={autoCascade}
                                onChange={(e) => toggleAutoCascade(e.target.checked)}
                            />
                            <span className="toggle-switch"></span>
                        </div>
                    </label>
                </div>

                <label
                    className="toggle-row"
                    style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '10.5px', padding: '2px 0' }}
                >
                    <span>Sibling Debris (&lt;1.2 km/s)</span>
                    <div className="toggle-wrapper">
                        <input
                            type="checkbox"
                            data-testid="include-sibling-debris-toggle"
                            checked={includeSiblingDebris}
                            onChange={(e) => toggleIncludeSiblingDebris(e.target.checked)}
                        />
                        <span className="toggle-switch"></span>
                    </div>
                </label>

                {/* Live Kessler & Spatial Metrics */}
                <div
                    data-testid="ricochet-telemetry-grid"
                    style={{
                        display: 'grid',
                        gridTemplateColumns: '1fr 1fr',
                        gap: '3px 8px',
                        padding: '6px 8px',
                        borderRadius: '4px',
                        background: 'var(--bg-input)',
                        border: '1px solid var(--border-subtle)',
                        fontSize: '10.5px'
                    }}
                >
                    <span style={{ color: 'var(--text-secondary)' }}>DEBRIS FRAGS</span>
                    <span className="monospace" data-testid="debris-count" style={{ textAlign: 'right', color: 'var(--accent-active)' }}>
                        {debrisSatellites.length} (G{ricochetStats.cascadeWave})
                    </span>

                    <span style={{ color: 'var(--text-secondary)' }}>TIER (b) CLOUD</span>
                    <span className="monospace" data-testid="debris-tier-b-count" style={{ textAlign: 'right', color: 'var(--accent-danger)' }}>
                        {activeTierBCloudCount.toLocaleString()}
                    </span>

                    <span style={{ color: 'var(--text-secondary)' }}>2ND IMPACTS</span>
                    <span className="monospace" data-testid="secondary-impacts" style={{ textAlign: 'right', color: 'var(--accent-danger)' }}>
                        {ricochetStats.secondaryImpacts} / {ricochetStats.breakupEvents} ev
                    </span>

                    <span style={{ color: 'var(--text-secondary)' }}>MORTON SCREEN</span>
                    <span className="monospace" style={{ textAlign: 'right', color: 'var(--accent-primary)' }}>
                        {totalScreenMs.toFixed(1)} ms ({candidatePairsCount})
                    </span>
                </div>

                {/* B-Plane Pc & Alfano Dilution Readout */}
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', fontSize: '10px' }}>
                    <span className="monospace" data-testid="bplane-pc-badge" style={{ color: 'var(--text-primary)' }}>
                        Pc: {bPlanePc.pc.toExponential(2)}
                    </span>
                    <span
                        className="monospace"
                        data-testid="bplane-pcmax-dilution-badge"
                        style={{
                            padding: '1px 5px',
                            borderRadius: '3px',
                            background: bPlanePc.isDiluted ? 'rgba(213,94,0,0.28)' : 'rgba(0,158,115,0.22)',
                            border: `1px solid ${bPlanePc.isDiluted ? 'var(--accent-danger)' : 'var(--accent-success)'}`,
                            color: 'var(--text-primary)'
                        }}
                    >
                        Pc,max: {bPlanePc.pcMax.toExponential(2)} {bPlanePc.isDiluted ? 'DILUTED' : 'OK'}
                    </span>
                </div>

                {ricochetStats.cascadeWave > 0 && (
                    <div className="monospace" data-testid="cascade-lineage-badge" style={{ fontSize: '9.5px', color: 'var(--accent-selected)' }}>
                        Cascade Lineage: G1 → G{ricochetStats.cascadeWave}
                    </div>
                )}

                {/* Compact Model Ceiling & Active Cap Disclosure Strip */}
                <div
                    data-testid="cap-disclosures"
                    style={{
                        padding: '5px 7px',
                        borderRadius: '4px',
                        background: activeDisclosures.length > 0 ? 'rgba(230, 159, 0, 0.14)' : 'var(--bg-input)',
                        border: activeDisclosures.length > 0
                            ? '1px solid var(--accent-active)'
                            : '1px solid var(--border-subtle)',
                        fontSize: '9.5px',
                        lineHeight: 1.35,
                        color: 'var(--text-secondary)'
                    }}
                >
                    <div className="monospace">
                        BOUNDS: Morton ±50,000 km OOD · 781.25 km broad-phase cap · LOS 512 seg / 2,000 obj / 6,500 km
                    </div>
                    {activeDisclosures.length > 0 && (
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px', marginTop: '3px' }}>
                            {activeDisclosures.map((item) => (
                                <span
                                    key={item}
                                    className="monospace"
                                    style={{
                                        padding: '1px 4px',
                                        borderRadius: '3px',
                                        background: 'rgba(230, 159, 0, 0.22)',
                                        border: '1px solid var(--accent-active)',
                                        color: 'var(--text-primary)'
                                    }}
                                >
                                    {item}
                                </span>
                            ))}
                        </div>
                    )}
                </div>

                {/* Active Conjunction Feed */}
                <div>
                    <div className="section-label" style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '4px' }}>
                        <span>ACTIVE ALERTS ({conjunctions.length})</span>
                        <span>&lt;= {screeningThresholdKm} KM</span>
                    </div>

                    {conjunctions.length === 0 ? (
                        <div
                            data-testid="conjunction-empty"
                            style={{
                                fontSize: '10.5px',
                                color: 'var(--text-secondary)',
                                padding: '6px 8px',
                                borderRadius: '4px',
                                background: 'rgba(0, 158, 115, 0.12)',
                                border: '1px solid var(--accent-success)'
                            }}
                        >
                            CLEAR: 0 close approaches within {screeningThresholdKm} km
                        </div>
                    ) : (
                        <div
                            data-testid="conjunction-alerts-list"
                            style={{
                                maxHeight: '130px',
                                overflowY: 'auto',
                                display: 'flex',
                                flexDirection: 'column',
                                gap: '4px'
                            }}
                        >
                            {conjunctions.slice(0, 12).map((ev) => {
                                const badgeColor =
                                    ev.severity === 'CRITICAL'
                                        ? '#D55E00'
                                        : ev.severity === 'WARNING'
                                            ? '#E69F00'
                                            : '#56B4E9';
                                return (
                                    <button
                                        key={ev.id}
                                        type="button"
                                        onClick={() => selectSatellite(ev.primaryCatalogNo)}
                                        style={{
                                            textAlign: 'left',
                                            background: 'var(--bg-input)',
                                            border: `1px solid ${badgeColor}`,
                                            borderRadius: '4px',
                                            padding: '5px 7px',
                                            color: 'var(--text-primary)',
                                            cursor: 'pointer',
                                            fontSize: '10.5px'
                                        }}
                                    >
                                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '2px' }}>
                                            <span style={{ display: 'flex', alignItems: 'center', gap: '4px', fontWeight: 700, color: badgeColor }}>
                                                <ShieldAlert size={11} />
                                                {ev.severity}
                                            </span>
                                            <span className="monospace">
                                                {ev.missDistanceKm.toFixed(2)} km
                                            </span>
                                        </div>
                                        <div style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', color: 'var(--text-secondary)' }}>
                                            {ev.primaryName} &lt;-&gt; {ev.secondaryName}
                                        </div>
                                        <div className="monospace" style={{ display: 'flex', justifyContent: 'space-between', color: 'var(--text-secondary)', fontSize: '9.5px', marginTop: '2px' }}>
                                            <span><Zap size={9} style={{ display: 'inline', verticalAlign: 'middle' }} /> {ev.relativeSpeedKmS.toFixed(2)} km/s</span>
                                            <span>TCA {ev.timeToClosestSec.toFixed(1)}s</span>
                                        </div>
                                    </button>
                                );
                            })}
                        </div>
                    )}
                </div>

                {/* Persistent 4-Clause Non-Operational Disclaimer */}
                <details
                    data-testid="non-operational-disclaimer"
                    style={{
                        padding: '4px 6px',
                        borderRadius: '3px',
                        background: 'var(--bg-input)',
                        border: '1px solid var(--border-subtle)',
                        fontSize: '9px',
                        color: 'var(--text-secondary)'
                    }}
                >
                    <summary style={{ cursor: 'pointer', fontWeight: 600 }}>Non-Operational Educational Disclaimer (4 clauses)</summary>
                    <ul style={{ margin: '4px 0 0 0', paddingLeft: '14px', lineHeight: 1.3 }}>
                        {NON_OPERATIONAL_DISCLAIMER_CLAUSES.map((clause) => (
                            <li key={clause}>{clause}</li>
                        ))}
                    </ul>
                </details>
            </div>
        </aside>
    );
}
