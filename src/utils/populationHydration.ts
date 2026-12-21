import type { PopulationWorkerRequest, PopulationWorkerResponse } from '../physics/masterOrdemPopulation';
import { memoryLedger } from '../services/memoryLedger';
import { millionStateManager } from '../services/millionStateManager';
import { useStore } from '../store/useStore';

export function startPopulationHydration(onWorkerCleared: () => void): Worker | null {
    const state = useStore.getState();
    if (state.millionPopulationActive) {
        state.setMillionPopulationActive(false);
        return null;
    }
    if (millionStateManager.isBackgroundHydrated) {
        state.setMillionPopulationActive(true);
        return null;
    }
    if (typeof Worker === 'undefined') {
        state.addToast('Web Workers unavailable for 1M population synthesis', 'warning');
        return null;
    }

    state.setMillionHydrating(true);
    const worker = new Worker(new URL('../services/population.worker.ts', import.meta.url), {
        type: 'module'
    });

    worker.onmessage = (ev: MessageEvent<PopulationWorkerResponse>) => {
        const msg = ev.data;
        if (msg.type === 'GENERATE_1M_RESULT') {
            millionStateManager.hydrateFromTransfer({
                primaryOrbBuffer: msg.primaryOrbBuffer,
                phaseLoBuffer: msg.phaseLoBuffer,
                initialMCurr: msg.initialMCurr,
                anchorPhaseF64: msg.anchorPhaseF64,
                count: msg.count,
                rebaseEpochMs: msg.rebaseEpochMs
            });
            memoryLedger.reportWorkerHeapBytes('population.worker', 0);
            worker.terminate();
            onWorkerCleared();
            useStore.getState().setMillionHydrating(false);
            useStore.getState().setMillionPopulationActive(true);
            useStore.getState().addToast(`Hydrated ${msg.count.toLocaleString()} MASTER-8/ORDEM objects`, 'success', 3500);
        } else {
            memoryLedger.reportWorkerHeapBytes('population.worker', 0);
            worker.terminate();
            onWorkerCleared();
            useStore.getState().setMillionHydrating(false);
            useStore.getState().addToast(`1M synthesis failed: ${msg.message}`, 'error', 4000);
        }
    };

    worker.onerror = (err) => {
        memoryLedger.reportWorkerHeapBytes('population.worker', 0);
        worker.terminate();
        onWorkerCleared();
        useStore.getState().setMillionHydrating(false);
        useStore.getState().addToast(`Population worker error: ${err.message}`, 'error', 4000);
    };

    const req: PopulationWorkerRequest = {
        type: 'GENERATE_1M',
        requestId: 1,
        count: 1_000_000,
        rebaseEpochMs: state.simulationTime
    };
    worker.postMessage(req);
    return worker;
}
