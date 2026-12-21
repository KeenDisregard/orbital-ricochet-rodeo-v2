import { create } from 'zustand';
import { timeService } from '../services/TimeService';
import { simulationService } from '../services/SimulationService';
import { millionStateManager } from '../services/millionStateManager';
import type { Epoch, OrbitClass, TLE } from '../types/aerospace';
import type { ConjunctionEvent } from '../services/ConjunctionService';
import type { ExecutionTier } from '../services/tierDetection';
import type { HistoricalPresetId } from '../physics/historicalPresets';
import type { SolarFluxRegime } from '../physics/atmosphericDecay';
import type { MitigationPolicyId } from '../physics/mitigationEvolution200yr';
import type { DiagnosticTabId, WalkthroughStageId } from '../walkthrough/walkthroughEngine';
import type { OrbColorEncodingMode } from '../physics/secularJ2GpuMirror';

export interface CapDisclosureState {
    broadPhaseCapped: boolean;
    outOfDomainCount: number;
    losCapped: boolean;
    bulkDriftWarning: boolean;
    slowHighThresholdWarning: boolean;
    workerDegraded: boolean;
    deadWorkerCount: number;
}

export interface RicochetStats {
    breakupEvents: number;
    fragmentsSpawned: number;
    cascadeWave: number;
    secondaryImpacts: number;
    lastTargetName: string | null;
}

export interface ToastMessage {
    id: string;
    message: string;
    type: 'info' | 'success' | 'warning' | 'error';
    duration?: number;
}

export interface ConstellationMetadata {
    id: string;
    name: string;
    count: number;
    description?: string;
}

const GENERATION_QUOTAS = {
    1: 1500,
    2: 600,
    3: 400
} as const;
const MAX_DEBRIS = 2500;

let nextToastSeq = 0;

function trimDebrisByGenerationQuota(combined: TLE[]): TLE[] {
    const g1: TLE[] = [];
    const g2: TLE[] = [];
    const g3: TLE[] = [];
    for (let i = 0; i < combined.length; i++) {
        const frag = combined[i];
        const gen = frag.generation ?? 1;
        if (gen >= 3) {
            g3.push(frag);
        } else if (gen === 2) {
            g2.push(frag);
        } else {
            g1.push(frag);
        }
    }
    const trim = (arr: TLE[], cap: number) => (arr.length > cap ? arr.slice(arr.length - cap) : arr);
    const trimmed = [
        ...trim(g1, GENERATION_QUOTAS[1]),
        ...trim(g2, GENERATION_QUOTAS[2]),
        ...trim(g3, GENERATION_QUOTAS[3])
    ];
    return trimmed.length > MAX_DEBRIS ? trimmed.slice(trimmed.length - MAX_DEBRIS) : trimmed;
}

export interface AppState {
    // Simulation State
    simulationTime: Epoch;
    epochRevision: number;
    timeSpeed: number; // 0 = paused, 1 = realtime, >1 = fast forward
    isPlaying: boolean;

    // Selection State
    selectedSatId: string | null;
    hoveredSatId: string | null;

    // Data State
    satelliteCount: number;
    customSatellites: TLE[];
    debrisSatellites: TLE[];
    megaShellSatellites: TLE[];

    // Conjunction & Ricochet State
    conjunctions: ConjunctionEvent[];
    candidatePairsCount: number;
    spatialBuildMs: number;
    conjunctionScreenMs: number;
    screeningThresholdKm: number;
    showConjunctions: boolean;
    autoCascade: boolean;
    includeSiblingDebris: boolean;
    activeCapDisclosures: CapDisclosureState;
    ricochetStats: RicochetStats;

    // v2.0 State Fields
    millionPopulationActive: boolean;
    millionHydrating: boolean;
    activeTierBCloudCount: number;
    executionTier: ExecutionTier;
    activeHistoricalPreset: HistoricalPresetId | null;
    lastBreakupSpecificEnergyJg: number;
    solarRegime: SolarFluxRegime;
    mitigationPolicy: MitigationPolicyId;
    covarianceAgeDays: number;
    brushedAltitudeBandKm: readonly [number, number] | null;
    walkthroughOpen: boolean;
    walkthroughGuidedMode: boolean;
    walkthroughStageId: WalkthroughStageId;
    activeDiagnosticTab: DiagnosticTabId;
    colorEncodingMode: OrbColorEncodingMode;
    tierBScreenedCount: number;
    tierBBulkCloudCount: number;
    diagnosticRailOpen: boolean;

    // UI State
    showSatellites: boolean;
    showGroundStations: boolean;
    showOrbits: boolean; // For selected
    showOrbitPath: boolean; // For selected
    showGroundTrack: boolean; // For selected
    showLineOfSight: boolean; // For selected

    // Camera State
    followMode: boolean;

    // Filters
    satelliteFilters: {
        LEO: boolean;
        MEO: boolean;
        GEO: boolean;
        HEO: boolean;
    };
    visibleConstellations: Record<string, boolean>;
    availableConstellations: ConstellationMetadata[];

    // Toast State
    toasts: ToastMessage[];

    // Actions
    setSimulationTime: (time: Epoch) => void;
    setTimeSpeed: (speed: number) => void;
    togglePlay: () => void;
    advanceTime: (deltaMs: number) => void;
    resetToRealtime: () => void;
    syncWithServer: () => Promise<void>;

    selectSatellite: (id: string | null) => void;
    setHoveredSatId: (id: string | null) => void;
    setSatelliteCount: (count: number) => void;
    addCustomSatellite: (satellite: TLE) => void;
    addDebrisSatellites: (
        fragments: TLE[],
        targetName: string,
        generation?: number,
        isSecondaryImpact?: boolean
    ) => void;
    clearDebris: () => void;
    setMegaShellSatellites: (satellites: TLE[]) => void;
    setConjunctionScreening: (result: {
        events: ConjunctionEvent[];
        candidatePairs: number;
        indexBuildMs: number;
        screenMs: number;
    }) => void;
    setScreeningThresholdKm: (km: number) => void;
    toggleConjunctions: (show: boolean) => void;
    toggleAutoCascade: (enabled: boolean) => void;
    toggleIncludeSiblingDebris: (include: boolean) => void;
    setCapDisclosures: (partial: Partial<CapDisclosureState>) => void;

    // v2.0 Actions
    setMillionPopulationActive: (active: boolean) => void;
    setMillionHydrating: (hydrating: boolean) => void;
    setActiveTierBCloudCount: (count: number) => void;
    setExecutionTier: (tier: ExecutionTier) => void;
    setActiveHistoricalPreset: (presetId: HistoricalPresetId | null) => void;
    setLastBreakupSpecificEnergyJg: (energyJg: number) => void;
    setSolarRegime: (regime: SolarFluxRegime) => void;
    setMitigationPolicy: (policy: MitigationPolicyId) => void;
    setCovarianceAgeDays: (days: number) => void;
    setBrushedAltitudeBandKm: (band: readonly [number, number] | null) => void;
    setWalkthroughOpen: (open: boolean) => void;
    setWalkthroughGuidedMode: (guided: boolean) => void;
    setWalkthroughStageId: (stageId: WalkthroughStageId) => void;
    setActiveDiagnosticTab: (tab: DiagnosticTabId) => void;
    setColorEncodingMode: (mode: OrbColorEncodingMode) => void;
    setTierBScreenedCount: (count: number) => void;
    setTierBBulkCloudCount: (count: number) => void;
    setDiagnosticRailOpen: (open: boolean) => void;

    // UI Actions
    toggleSatellites: (show: boolean) => void;
    toggleGroundStations: (show: boolean) => void;
    toggleOrbits: (show: boolean) => void;
    toggleOrbitPath: (show: boolean) => void;
    toggleGroundTrack: (show: boolean) => void;
    toggleLineOfSight: (show: boolean) => void;
    toggleFollowMode: (enabled: boolean) => void;
    setSatelliteFilter: (type: OrbitClass, enabled: boolean) => void;
    toggleConstellation: (id: string, enabled: boolean) => void;
    setVisibleConstellations: (map: Record<string, boolean>) => void;
    setAvailableConstellations: (list: ConstellationMetadata[]) => void;

    // Toast Actions
    addToast: (message: string, type?: ToastMessage['type'], duration?: number) => void;
    removeToast: (id: string) => void;
}

export const useStore = create<AppState>((set) => ({
    simulationTime: timeService.now(),
    epochRevision: 0,
    timeSpeed: 1,
    isPlaying: true,

    selectedSatId: null,
    hoveredSatId: null,

    satelliteCount: 0,
    customSatellites: [],
    debrisSatellites: [],
    megaShellSatellites: [],

    conjunctions: [],
    candidatePairsCount: 0,
    spatialBuildMs: 0,
    conjunctionScreenMs: 0,
    screeningThresholdKm: 50,
    showConjunctions: true,
    autoCascade: true,
    includeSiblingDebris: false,
    activeCapDisclosures: {
        broadPhaseCapped: false,
        outOfDomainCount: 0,
        losCapped: false,
        bulkDriftWarning: false,
        slowHighThresholdWarning: false,
        workerDegraded: false,
        deadWorkerCount: 0
    },
    ricochetStats: {
        breakupEvents: 0,
        fragmentsSpawned: 0,
        cascadeWave: 0,
        secondaryImpacts: 0,
        lastTargetName: null
    },

    // v2.0 defaults
    millionPopulationActive: false,
    millionHydrating: false,
    activeTierBCloudCount: 0,
    executionTier: 'TIER_A_HARDWARE_GPU',
    activeHistoricalPreset: null,
    lastBreakupSpecificEnergyJg: 0,
    solarRegime: 'MODERATE',
    mitigationPolicy: 'TIER0_BAU',
    covarianceAgeDays: 1.0,
    brushedAltitudeBandKm: null,
    walkthroughOpen: false,
    walkthroughGuidedMode: true,
    walkthroughStageId: 1,
    activeDiagnosticTab: 'DENSITY',
    colorEncodingMode: 0,
    tierBScreenedCount: 0,
    tierBBulkCloudCount: 0,
    diagnosticRailOpen: false,

    // Defaults matching legacy
    showSatellites: true,
    showGroundStations: true,
    showOrbits: false,
    showOrbitPath: true,
    showGroundTrack: true,
    showLineOfSight: false,
    followMode: false,

    satelliteFilters: {
        LEO: true,
        MEO: true,
        GEO: true,
        HEO: true
    },
    visibleConstellations: {},
    availableConstellations: [],

    toasts: [],

    setSimulationTime: (time) => {
        simulationService.setTime(time);
        set((state) => ({
            simulationTime: time,
            epochRevision: state.epochRevision + 1
        }));
    },
    setTimeSpeed: (speed) => set({ timeSpeed: speed }),
    togglePlay: () => set((state) => ({ isPlaying: !state.isPlaying })),

    advanceTime: (deltaMs) => set((state) => {
        if (!state.isPlaying) return state;
        return { simulationTime: state.simulationTime + (deltaMs * state.timeSpeed) };
    }),

    resetToRealtime: () => {
        const nextTime = timeService.now();
        simulationService.setTime(nextTime);
        simulationService.setMultiplier(1);
        set((state) => ({
            simulationTime: nextTime,
            timeSpeed: 1,
            epochRevision: state.epochRevision + 1
        }));
    },

    syncWithServer: async () => {
        await timeService.ready;
        const nextTime = timeService.now();
        simulationService.setTime(nextTime);
        set((state) => ({
            simulationTime: nextTime,
            epochRevision: state.epochRevision + 1
        }));
    },

    selectSatellite: (id) => set({ selectedSatId: id }),
    setHoveredSatId: (id) => set({ hoveredSatId: id }),
    setSatelliteCount: (count) => set({ satelliteCount: count }),
    addCustomSatellite: (satellite) => set((state) => ({
        customSatellites: [...state.customSatellites, satellite],
        visibleConstellations: { ...state.visibleConstellations, custom: true }
    })),

    addDebrisSatellites: (fragments, targetName, generation = 1, isSecondaryImpact = false) => set((state) => {
        const combined = [...state.debrisSatellites, ...fragments];
        const trimmed = trimDebrisByGenerationQuota(combined);
        return {
            debrisSatellites: trimmed,
            tierBScreenedCount: trimmed.length,
            visibleConstellations: { ...state.visibleConstellations, debris: true },
            ricochetStats: {
                breakupEvents: state.ricochetStats.breakupEvents + 1,
                fragmentsSpawned: state.ricochetStats.fragmentsSpawned + fragments.length,
                cascadeWave: Math.max(state.ricochetStats.cascadeWave, generation),
                secondaryImpacts: state.ricochetStats.secondaryImpacts + (isSecondaryImpact ? 1 : 0),
                lastTargetName: targetName
            }
        };
    }),

    clearDebris: () => {
        millionStateManager.clearTierBCloud();
        set((state) => ({
            debrisSatellites: [],
            activeTierBCloudCount: 0,
            tierBScreenedCount: 0,
            tierBBulkCloudCount: 0,
            lastBreakupSpecificEnergyJg: 0,
            activeHistoricalPreset: null,
            ricochetStats: {
                breakupEvents: 0,
                fragmentsSpawned: 0,
                cascadeWave: 0,
                secondaryImpacts: 0,
                lastTargetName: null
            },
            visibleConstellations: { ...state.visibleConstellations, debris: false }
        }));
    },

    setMegaShellSatellites: (satellites) => set((state) => ({
        megaShellSatellites: satellites,
        visibleConstellations: {
            ...state.visibleConstellations,
            'mega-shell': satellites.length > 0
        }
    })),

    setConjunctionScreening: ({ events, candidatePairs, indexBuildMs, screenMs }) => set({
        conjunctions: events,
        candidatePairsCount: candidatePairs,
        spatialBuildMs: indexBuildMs,
        conjunctionScreenMs: screenMs
    }),

    setScreeningThresholdKm: (km) => set({ screeningThresholdKm: km }),
    toggleConjunctions: (show) => set({ showConjunctions: show }),
    toggleAutoCascade: (enabled) => set({ autoCascade: enabled }),
    toggleIncludeSiblingDebris: (include) => set({ includeSiblingDebris: include }),
    setCapDisclosures: (partial) => set((state) => {
        const curr = state.activeCapDisclosures;
        let changed = false;
        const next: CapDisclosureState = { ...curr };
        if (partial.broadPhaseCapped !== undefined && partial.broadPhaseCapped !== curr.broadPhaseCapped) {
            next.broadPhaseCapped = partial.broadPhaseCapped;
            changed = true;
        }
        if (partial.outOfDomainCount !== undefined && partial.outOfDomainCount !== curr.outOfDomainCount) {
            next.outOfDomainCount = partial.outOfDomainCount;
            changed = true;
        }
        if (partial.losCapped !== undefined && partial.losCapped !== curr.losCapped) {
            next.losCapped = partial.losCapped;
            changed = true;
        }
        if (partial.bulkDriftWarning !== undefined && partial.bulkDriftWarning !== curr.bulkDriftWarning) {
            next.bulkDriftWarning = partial.bulkDriftWarning;
            changed = true;
        }
        if (partial.slowHighThresholdWarning !== undefined && partial.slowHighThresholdWarning !== curr.slowHighThresholdWarning) {
            next.slowHighThresholdWarning = partial.slowHighThresholdWarning;
            changed = true;
        }
        if (partial.workerDegraded !== undefined && partial.workerDegraded !== curr.workerDegraded) {
            next.workerDegraded = partial.workerDegraded;
            changed = true;
        }
        if (partial.deadWorkerCount !== undefined && partial.deadWorkerCount !== curr.deadWorkerCount) {
            next.deadWorkerCount = partial.deadWorkerCount;
            changed = true;
        }
        return changed ? { activeCapDisclosures: next } : state;
    }),

    // v2.0 Actions
    setMillionPopulationActive: (active) => set({ millionPopulationActive: active }),
    setMillionHydrating: (hydrating) => set({ millionHydrating: hydrating }),
    setActiveTierBCloudCount: (count) => set({ activeTierBCloudCount: count, tierBBulkCloudCount: count }),
    setExecutionTier: (tier) => set({ executionTier: tier }),
    setActiveHistoricalPreset: (presetId) => set({ activeHistoricalPreset: presetId }),
    setLastBreakupSpecificEnergyJg: (energyJg) => set({ lastBreakupSpecificEnergyJg: energyJg }),
    setSolarRegime: (regime) => set({ solarRegime: regime }),
    setMitigationPolicy: (policy) => set({ mitigationPolicy: policy }),
    setCovarianceAgeDays: (days) => set({ covarianceAgeDays: days }),
    setBrushedAltitudeBandKm: (band) => set({ brushedAltitudeBandKm: band }),
    setWalkthroughOpen: (open) => set({ walkthroughOpen: open }),
    setWalkthroughGuidedMode: (guided) => set({ walkthroughGuidedMode: guided }),
    setWalkthroughStageId: (stageId) => set({ walkthroughStageId: stageId }),
    setActiveDiagnosticTab: (tab) => set({ activeDiagnosticTab: tab }),
    setColorEncodingMode: (mode) => set({ colorEncodingMode: mode }),
    setTierBScreenedCount: (count) => set({ tierBScreenedCount: count }),
    setTierBBulkCloudCount: (count) => set({ tierBBulkCloudCount: count }),
    setDiagnosticRailOpen: (open) => set({ diagnosticRailOpen: open }),

    toggleSatellites: (show) => set({ showSatellites: show }),
    toggleGroundStations: (show) => set({ showGroundStations: show }),
    toggleOrbits: (show) => set({ showOrbits: show }),
    toggleOrbitPath: (show) => set({ showOrbitPath: show }),
    toggleGroundTrack: (show) => set({ showGroundTrack: show }),
    toggleLineOfSight: (show) => set({ showLineOfSight: show }),
    toggleFollowMode: (enabled) => set({ followMode: enabled }),
    setSatelliteFilter: (type, enabled) => set((state) => ({
        satelliteFilters: { ...state.satelliteFilters, [type]: enabled }
    })),
    toggleConstellation: (id, enabled) => set((state) => ({
        visibleConstellations: { ...state.visibleConstellations, [id]: enabled }
    })),
    setVisibleConstellations: (map) => set({ visibleConstellations: map }),
    setAvailableConstellations: (list) => set({ availableConstellations: list }),

    addToast: (message, type = 'info', duration = 3000) => set((state) => {
        const id = `toast-${++nextToastSeq}`;
        return { toasts: [...state.toasts, { id, message, type, duration }] };
    }),

    removeToast: (id) => set((state) => ({
        toasts: state.toasts.filter((t) => t.id !== id)
    }))
}));
