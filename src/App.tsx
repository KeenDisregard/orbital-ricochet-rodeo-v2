import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Canvas } from '@react-three/fiber';
import { AnimationLoop } from './components/AnimationLoop';
import { FPSUpdater } from './components/FPSUpdater';
import { Scene } from './components/Scene';
import { TelemetryHeader } from './components/ui/TelemetryHeader';
import { ObjectAnalysisPanel } from './components/ui/ObjectAnalysisPanel';
import { ConjunctionRadarPanel } from './components/ui/ConjunctionRadarPanel';
import { WalkthroughOverlay } from './components/ui/WalkthroughOverlay';
import { LinkedDiagnosticPlots } from './components/ui/LinkedDiagnosticPlots';
import { Search } from './components/ui/Search';
import { Tooltip } from './components/ui/Tooltip';
import { ToastContainer } from './components/ui/Toast';
import { ConstellationSelector } from './components/ui/ConstellationSelector';
import { DensitySlider } from './components/ui/DensitySlider';
import { TimeControls } from './components/ui/TimeControls';
import { LayerToggles } from './components/ui/LayerToggles';
import { FilterPanel } from './components/ui/FilterPanel';
import { AddTLEModal } from './components/ui/AddTLEModal';
import { AboutModal } from './components/ui/AboutModal';
import type { ExtendedSatRec, OrbitClass, TLE, Vector3D } from './types/aerospace';
import { useStore } from './store/useStore';
import { conjunctionService, type ScreeningResult } from './services/ConjunctionService';
import { ConjunctionWorkerClient } from './services/ConjunctionWorkerClient';
import {
    shouldTriggerSecondaryAutoCascade,
    spawnHistoricalOrLiveBreakupDualTier
} from './services/KesslerCascadeEngine';
import { simulationService } from './services/SimulationService';
import { millionStateManager } from './services/millionStateManager';
import { memoryLedger } from './services/memoryLedger';
import type { HistoricalPresetId } from './physics/historicalPresets';
import {
    classifyOrbitType,
    getCanonicalSatKey,
    isSatelliteVisible,
    safeTwoline2satrec
} from './utils/tleCatalog';
import {
    computeBulkDriftWarning,
    evaluatePrecisionState,
    loadDeduplicatedCatalog,
    populatePrecisionBuffers,
    selectCascadeVictim
} from './utils/catalogIngestion';
import { startPopulationHydration } from './utils/populationHydration';

const CASCADE_COOLDOWN_MS = 2500;
const DEFAULT_NOW_MONOTONIC_MS = (): number => performance.now();

export interface AppProps {
    nowMonotonicMs?: () => number;
}

export default function App({ nowMonotonicMs = DEFAULT_NOW_MONOTONIC_MS }: AppProps = {}) {
    const [realSatellites, setRealSatellites] = useState<TLE[]>([]);
    const [syntheticPool, setSyntheticPool] = useState<TLE[]>([]);
    const [namedPool, setNamedPool] = useState<TLE[]>([]);
    const [syntheticCount, setSyntheticCount] = useState<number>(0);
    const [aboutOpen, setAboutOpen] = useState<boolean>(false);

    const visibleConstellations = useStore((state) => state.visibleConstellations);
    const availableConstellations = useStore((state) => state.availableConstellations);
    const customSatellites = useStore((state) => state.customSatellites);
    const debrisSatellites = useStore((state) => state.debrisSatellites);
    const megaShellSatellites = useStore((state) => state.megaShellSatellites);
    const selectedSatId = useStore((state) => state.selectedSatId);
    const epochRevision = useStore((state) => state.epochRevision);
    const satelliteFilters = useStore((state) => state.satelliteFilters);
    const screeningThresholdKm = useStore((state) => state.screeningThresholdKm);
    const includeSiblingDebris = useStore((state) => state.includeSiblingDebris);
    const showSatellites = useStore((state) => state.showSatellites);
    const walkthroughOpen = useStore((state) => state.walkthroughOpen);
    const diagnosticRailOpen = useStore((state) => state.diagnosticRailOpen);
    const setDiagnosticRailOpen = useStore((state) => state.setDiagnosticRailOpen);

    const [loadedGroups, setLoadedGroups] = useState<Set<string>>(new Set());
    const loadingGroupsRef = useRef<Set<string>>(new Set());
    const impactedTargetsRef = useRef<Set<string>>(new Set());
    const lastCascadeAtRef = useRef<number>(-Infinity);
    const syncedDataRef = useRef<TLE[]>([]);
    const screenTokenRef = useRef<number>(0);
    const satrecCacheRef = useRef<WeakMap<TLE, ExtendedSatRec | null>>(new WeakMap());
    const precisionPosRef = useRef<Float64Array>(new Float64Array(0));
    const precisionVelRef = useRef<Float64Array>(new Float64Array(0));
    const workerClientRef = useRef<ConjunctionWorkerClient | null>(null);
    const visibilityBitsetRef = useRef<Uint8Array>(new Uint8Array(0));
    const populationWorkerRef = useRef<Worker | null>(null);

    // Place customSatellites strictly at the tail so terminal addSatellite never shifts debris indices
    const data = useMemo(() => {
        const visibleSynthetic = syntheticPool.slice(0, syntheticCount);
        return [
            ...realSatellites,
            ...visibleSynthetic,
            ...namedPool,
            ...megaShellSatellites,
            ...debrisSatellites,
            ...customSatellites
        ];
    }, [
        realSatellites,
        syntheticPool,
        syntheticCount,
        namedPool,
        megaShellSatellites,
        debrisSatellites,
        customSatellites
    ]);

    const getCachedSatRec = useCallback((sat: TLE): ExtendedSatRec | null => {
        const cache = satrecCacheRef.current;
        if (cache.has(sat)) {
            return cache.get(sat) ?? null;
        }
        try {
            const rec = safeTwoline2satrec(sat);
            cache.set(sat, rec);
            return rec;
        } catch {
            cache.set(sat, null);
            return null;
        }
    }, []);

    const getOrbitType = useCallback((sat: TLE): OrbitClass => {
        if (sat.orbitType) {
            return sat.orbitType;
        }
        const rec = getCachedSatRec(sat);
        return rec ? classifyOrbitType(rec) : 'LEO';
    }, [getCachedSatRec]);

    const getPrecisionState = useCallback(
        (sat: TLE, _index: number, epochMs: number): { position: Vector3D; velocity: Vector3D | null } | null => {
            return evaluatePrecisionState(sat, epochMs, getCachedSatRec);
        },
        [getCachedSatRec]
    );

    // Create / terminate off-thread ConjunctionWorkerClient lifecycle
    useEffect(() => {
        if (typeof Worker !== 'undefined') {
            try {
                workerClientRef.current = new ConjunctionWorkerClient({ maxShardWorkers: 2 });
            } catch {
                workerClientRef.current = null;
            }
        }
        return () => {
            workerClientRef.current?.terminate();
            workerClientRef.current = null;
            if (populationWorkerRef.current) {
                populationWorkerRef.current.terminate();
                populationWorkerRef.current = null;
                memoryLedger.reportWorkerHeapBytes('population.worker', 0);
            }
        };
    }, []);

    // Load Real TLE Catalog with deterministic multi-preset deduplication
    useEffect(() => {
        loadDeduplicatedCatalog()
            .then((allTles) => {
                if (allTles.length > 0) {
                    setRealSatellites(allTles);
                    useStore.getState().toggleConstellation('gps', true);
                }
            })
            .catch((err) => {
                console.warn('Failed to load catalog', err);
            });
    }, []);

    // Dynamic TLE Loading based on visibility
    useEffect(() => {
        const activeGroups = Object.entries(visibleConstellations)
            .filter(([_id, visible]) => visible)
            .map(([id]) => id)
            .filter((id) => availableConstellations.find((c) => c.id === id));

        activeGroups.forEach((groupId) => {
            if (!loadedGroups.has(groupId) && !loadingGroupsRef.current.has(groupId)) {
                loadingGroupsRef.current.add(groupId);
                import('./services/TLELoader')
                    .then(({ tleLoader }) => tleLoader.loadGroup(groupId))
                    .then((tles) => {
                        if (tles.length > 0) {
                            if (groupId === 'synthetic') {
                                setSyntheticPool((prev) => [...prev, ...tles]);
                            } else {
                                setNamedPool((prev) => [...prev, ...tles]);
                            }
                            setLoadedGroups((prev) => new Set(prev).add(groupId));
                        }
                    })
                    .catch((err) => {
                        loadingGroupsRef.current.delete(groupId);
                        console.warn(`Failed to load TLE group "${groupId}"`, err);
                    });
            }
        });
    }, [visibleConstellations, availableConstellations, loadedGroups]);

    // Surface degraded/failed propagation worker shards
    useEffect(() => {
        simulationService.onError((info) => {
            const state = useStore.getState();
            state.setCapDisclosures({
                workerDegraded: true,
                deadWorkerCount: simulationService.deadWorkerCount
            });
            if (info.allWorkersFailed) {
                state.addToast(
                    'All propagation workers failed; live orbit updates halted until catalog reload.',
                    'error',
                    6000
                );
            } else {
                state.addToast(
                    `Propagation worker #${info.workerIdx} failed (${info.activeWorkersRemaining} active remaining).`,
                    'warning',
                    5000
                );
            }
        });
        return () => {
            simulationService.onError(null);
        };
    }, []);

    // Initialize/Update Simulation Service & ConjunctionWorkerClient catalog sync
    useEffect(() => {
        if (data.length === 0) {
            syncedDataRef.current = data;
            return;
        }

        const prev = syncedDataRef.current;
        const isTerminalCustomAppend =
            prev.length > 0 &&
            data.length > prev.length &&
            prev.every((item, idx) => data[idx] === item) &&
            data.slice(prev.length).every((item) => item.constellationId === 'custom');

        if (!isTerminalCustomAppend) {
            const state = useStore.getState();
            simulationService.init(data, state.simulationTime);
            state.setCapDisclosures({ workerDegraded: false, deadWorkerCount: 0 });
            const selectedIdx = state.selectedSatId
                ? data.findIndex((s) => getCanonicalSatKey(s) === state.selectedSatId)
                : -1;
            simulationService.setPrioritySatellite(selectedIdx >= 0 ? selectedIdx : null);
            simulationService.setPaused(!state.isPlaying);
        } else {
            simulationService.syncCatalogRef(data);
        }

        workerClientRef.current?.syncCatalog(data, getOrbitType);
        syncedDataRef.current = data;
    }, [data, getOrbitType]);

    // Keep priority SGP4 satellite synced with canonical selection
    useEffect(() => {
        const idx = selectedSatId
            ? data.findIndex((s) => getCanonicalSatKey(s) === selectedSatId)
            : -1;
        simulationService.setPrioritySatellite(idx >= 0 ? idx : null);
    }, [selectedSatId, data]);

    // Clear impacted target history when debris is cleared
    useEffect(() => {
        if (debrisSatellites.length === 0) {
            impactedTargetsRef.current.clear();
        }
    }, [debrisSatellites.length]);

    // Off-thread ConjunctionWorkerClient Screening (<= 3.0 s, 0 main-thread >50 ms tasks) & G1->G2->G3 Auto-Cascade
    useEffect(() => {
        const token = ++screenTokenRef.current;
        let cancelled = false;
        let timeoutId: number | null = null;

        const clearScreening = () => {
            const current = useStore.getState();
            current.setConjunctionScreening({
                events: [],
                candidatePairs: 0,
                indexBuildMs: 0,
                screenMs: 0
            });
            current.setCapDisclosures({
                broadPhaseCapped: false,
                outOfDomainCount: 0,
                bulkDriftWarning: false,
                slowHighThresholdWarning: false
            });
        };

        if (!showSatellites || data.length < 2) {
            clearScreening();
            return () => {
                cancelled = true;
                screenTokenRef.current += 1;
            };
        }

        const runPass = async () => {
            if (cancelled || token !== screenTokenRef.current) return;

            const state = useStore.getState();
            if (!state.showSatellites) {
                clearScreening();
                return;
            }

            const activeKeys = Object.keys(state.visibleConstellations).filter(
                (k) => state.visibleConstellations[k] === true
            );
            const isAnyConstellationActive = activeKeys.length > 0;
            const isVisible = (sat: TLE): boolean =>
                isSatelliteVisible(
                    sat,
                    getOrbitType(sat),
                    state.visibleConstellations,
                    state.satelliteFilters,
                    isAnyConstellationActive
                );

            const simTimeMs = state.simulationTime;
            const bulkDriftWarning = computeBulkDriftWarning(
                data,
                simTimeMs,
                isVisible,
                getOrbitType,
                getCachedSatRec
            );
            const slowHighThresholdWarning = data.length > 20000 && state.screeningThresholdKm > 50;

            let result: ScreeningResult | null = null;
            try {
                if (workerClientRef.current && data.length > 1000) {
                    if (visibilityBitsetRef.current.length < data.length) {
                        visibilityBitsetRef.current = new Uint8Array(data.length);
                    }
                    const bitset = visibilityBitsetRef.current;
                    for (let i = 0; i < data.length; i++) {
                        bitset[i] = isVisible(data[i]) ? 1 : 0;
                    }
                    result = await workerClientRef.current.requestScreenPass(
                        {
                            simTimeMs,
                            thresholdKm: state.screeningThresholdKm,
                            lookaheadSec: 180,
                            maxAlerts: 25,
                            includeSiblingDebris: state.includeSiblingDebris,
                            visibilityBitset: bitset
                        },
                        data
                    );
                } else if (data.length <= 1000) {
                    const neededLen = data.length * 3;
                    if (precisionPosRef.current.length !== neededLen) {
                        precisionPosRef.current = new Float64Array(neededLen);
                        precisionVelRef.current = new Float64Array(neededLen);
                    }
                    const posBuf = precisionPosRef.current;
                    const velBuf = precisionVelRef.current;
                    populatePrecisionBuffers(data, posBuf, velBuf, simTimeMs, isVisible, getPrecisionState);

                    result = conjunctionService.screen(data, posBuf, velBuf, {
                        thresholdKm: state.screeningThresholdKm,
                        lookaheadSec: 20,
                        maxAlerts: 25,
                        refineWithSgp4: true,
                        simTimeMs,
                        includeSiblingDebris: state.includeSiblingDebris,
                        isVisible,
                        getPrecisionState
                    });
                } else {
                    result = await conjunctionService.screenAsync(data, {
                        thresholdKm: state.screeningThresholdKm,
                        lookaheadSec: 20,
                        maxAlerts: 25,
                        refineWithSgp4: true,
                        simTimeMs,
                        includeSiblingDebris: state.includeSiblingDebris,
                        isVisible,
                        getPrecisionState,
                        frameBudgetMs: 8,
                        shouldAbort: () => cancelled || token !== screenTokenRef.current
                    });
                }
            } catch (err) {
                console.warn('Conjunction screening pass failed', err);
                return;
            }

            if (!result || cancelled || token !== screenTokenRef.current || result.aborted) {
                return;
            }

            const freshState = useStore.getState();
            freshState.setConjunctionScreening(result);
            freshState.setCapDisclosures({
                broadPhaseCapped: result.broadPhaseCapped,
                outOfDomainCount: result.outOfDomainCount,
                bulkDriftWarning,
                slowHighThresholdWarning
            });

            // Cross-lineage G1->G2->G3 auto-cascade delegated to pure gate in KesslerCascadeEngine
            const nowMono = nowMonotonicMs();
            if (
                shouldTriggerSecondaryAutoCascade({
                    autoCascade: freshState.autoCascade,
                    debrisCount: freshState.debrisSatellites.length,
                    nowMonoMs: nowMono,
                    lastCascadeAtMonoMs: lastCascadeAtRef.current,
                    cooldownMs: CASCADE_COOLDOWN_MS
                })
            ) {
                const selectedVictim = selectCascadeVictim(result.events, data, impactedTargetsRef.current);
                if (selectedVictim) {
                    const { hitDistanceKm, victimTle, victimKey, nextGen } = selectedVictim;
                    try {
                        const dual = spawnHistoricalOrLiveBreakupDualTier({
                            parentTle: victimTle,
                            epochMs: freshState.simulationTime,
                            tierACount: 18,
                            tierBSampleCount: 1000,
                            generation: nextGen as 1 | 2 | 3
                        });
                        const injected = millionStateManager.injectTierBCloud(
                            dual.tierBOrbRecords,
                            freshState.simulationTime
                        );
                        freshState.setActiveTierBCloudCount(injected.activeTierBCount);
                        impactedTargetsRef.current.add(victimKey);
                        lastCascadeAtRef.current = nowMono;
                        freshState.addDebrisSatellites(dual.tierAScreenedFragments, victimTle.name, nextGen, true);
                        freshState.addToast(
                            `Secondary impact G${nextGen}: debris struck ${victimTle.name} (${hitDistanceKm.toFixed(2)} km)!`,
                            'error',
                            4000
                        );
                    } catch (err) {
                        lastCascadeAtRef.current = nowMono;
                        const message = err instanceof Error ? err.message : 'Secondary fragmentation rejected';
                        freshState.addToast(
                            `Cascade breakup skipped for ${victimTle.name}: ${message}`,
                            'warning',
                            3500
                        );
                    }
                }
            }

            if (!cancelled && token === screenTokenRef.current) {
                const delay = data.length > 20000 ? 900 : 500;
                timeoutId = window.setTimeout(() => {
                    void runPass();
                }, delay);
            }
        };

        timeoutId = window.setTimeout(() => {
            void runPass();
        }, 0);

        return () => {
            cancelled = true;
            screenTokenRef.current += 1;
            if (timeoutId !== null) {
                window.clearTimeout(timeoutId);
            }
        };
    }, [
        data,
        epochRevision,
        visibleConstellations,
        satelliteFilters,
        screeningThresholdKm,
        includeSiblingDebris,
        showSatellites,
        getOrbitType,
        getCachedSatRec,
        getPrecisionState,
        nowMonotonicMs
    ]);

    const handleToggle1M = useCallback(() => {
        const worker = startPopulationHydration(() => {
            populationWorkerRef.current = null;
        });
        if (worker) {
            populationWorkerRef.current = worker;
        }
    }, []);

    const handleTriggerPreset = useCallback((presetId: HistoricalPresetId) => {
        const state = useStore.getState();
        try {
            const epochMs = state.simulationTime;
            const dual = spawnHistoricalOrLiveBreakupDualTier({
                presetId,
                epochMs,
                generation: 1
            });
            const injected = millionStateManager.injectTierBCloud(dual.tierBOrbRecords, epochMs);
            state.setActiveTierBCloudCount(injected.activeTierBCount);
            state.setActiveHistoricalPreset(presetId);
            state.setLastBreakupSpecificEnergyJg(dual.evolve4Stats.specificEnergyJg);
            state.toggleSatellites(true);
            state.addDebrisSatellites(dual.tierAScreenedFragments, presetId, 1, false);
            state.addToast(
                `Loaded ${presetId}: ${dual.tierAScreenedFragments.length} Tier (a) / ${injected.injectedCount} Tier (b)`,
                'warning',
                3500
            );
        } catch (err) {
            const msg = err instanceof Error ? err.message : 'Historical preset failed';
            state.addToast(`Preset ${presetId} rejected: ${msg}`, 'error', 4000);
        }
    }, []);

    const handleDensityChange = (count: number) => {
        setSyntheticCount(count);
        useStore.getState().toggleConstellation('synthetic', count > 0);
    };

    return (
        <div style={{ width: '100vw', height: '100vh', background: 'var(--bg-deep)', position: 'relative' }}>
            {/* Educational Work-in-Progress Banner */}
            <div className="wip-banner" role="note" data-testid="wip-educational-banner">
                <span>
                    <strong>EDUCATIONAL WORK IN PROGRESS</strong> — Non-operational orbital debris &amp; Kessler cascade simulator (not for flight safety).
                </span>
                <button
                    type="button"
                    className="wip-banner-link"
                    onClick={() => setAboutOpen(true)}
                >
                    About &amp; Architecture
                </button>
            </div>

            {/* Top Bar - Center */}
            <TelemetryHeader onOpenAbout={() => setAboutOpen(true)} />

            {/* Left HUD Column - Hide Conjunction Radar cleanly while Walkthrough is open (zero clipping) */}
            <div className="left-hud-column">
                <ObjectAnalysisPanel data={data} />
                {!walkthroughOpen && (
                    <ConjunctionRadarPanel
                        data={data}
                        onToggle1M={handleToggle1M}
                        onTriggerPreset={handleTriggerPreset}
                    />
                )}
            </div>

            {/* Center - 3D View (antialias: false keeps 1920x1080 backbuffer at 15.82 MiB) */}
            <div style={{ position: 'absolute', top: 0, left: 0, width: '100%', height: '100%', zIndex: 0 }}>
                <Canvas
                    gl={{ antialias: false }}
                    camera={{ position: [15000, 0, 0], fov: 45, far: 200000, near: 100 }}
                >
                    <Suspense fallback={null}>
                        <AnimationLoop />
                        <Scene data={data} />
                        <FPSUpdater />
                    </Suspense>
                </Canvas>
            </div>

            {/* Right Sidebar */}
            <aside className="hud-panel hud-right">
                <TimeControls />
                <LayerToggles />
                <FilterPanel />
                <section className="control-section">
                    <ConstellationSelector />
                    <DensitySlider onChange={handleDensityChange} max={Math.min(syntheticPool.length, 15000) || 1000} />
                </section>

                {/* Collapsible 2D Canvas Diagnostic Plots */}
                <section className="control-section" style={{ padding: '6px 8px' }}>
                    <button
                        type="button"
                        className={`btn btn-block ${diagnosticRailOpen ? 'btn-primary active' : ''}`}
                        style={{ fontSize: '10px', marginBottom: diagnosticRailOpen ? '6px' : '0' }}
                        onClick={() => setDiagnosticRailOpen(!diagnosticRailOpen)}
                    >
                        {diagnosticRailOpen ? 'HIDE DIAGNOSTIC PLOTS' : 'SHOW DIAGNOSTIC PLOTS'}
                    </button>
                    {diagnosticRailOpen && <LinkedDiagnosticPlots />}
                </section>

                {/* Footer Actions */}
                <Search data={data} />
                <section className="control-section" style={{ paddingTop: 0 }}>
                    <AddTLEModal data={data} />
                </section>

                <div style={{ height: '20px' }}></div>
            </aside>

            {/* 5-Stage ADEPT Walkthrough Overlay */}
            <WalkthroughOverlay onActivate1M={handleToggle1M} onTriggerPreset={handleTriggerPreset} />

            {/* Ground-Truth Architecture & Disclaimer Modal */}
            <AboutModal open={aboutOpen} onClose={() => setAboutOpen(false)} />

            {/* Overlays */}
            <Tooltip />
            <ToastContainer />
        </div>
    );
}
