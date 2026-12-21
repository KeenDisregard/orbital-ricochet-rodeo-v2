import type { SolarFluxRegime } from '../physics/atmosphericDecay';
import type { MitigationPolicyId } from '../physics/mitigationEvolution200yr';

export interface DiagnosticBrushState {
    hoverAltitudeBandKm: readonly [number, number] | null;
    selectedFragmentIndex: number | null;
    covarianceAgeDays: number;
    solarRegime: SolarFluxRegime;
    mitigationPolicy: MitigationPolicyId;
}

const DEFAULT_BRUSH_STATE: DiagnosticBrushState = {
    hoverAltitudeBandKm: null,
    selectedFragmentIndex: null,
    covarianceAgeDays: 1.0,
    solarRegime: 'MODERATE',
    mitigationPolicy: 'TIER0_BAU'
};

const MIN_NOTIFY_INTERVAL_MS = 100; // <= 10 Hz React-decoupled imperative bus

function getMonotonicMs(): number {
    if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
        return performance.now();
    }
    return Date.now();
}

export class DiagnosticBrushBus {
    private state: DiagnosticBrushState = { ...DEFAULT_BRUSH_STATE };
    private listeners: Set<(state: DiagnosticBrushState) => void> = new Set();
    private lastNotifyMs = -Infinity;
    private trailingTimer: ReturnType<typeof setTimeout> | null = null;
    private hasPendingNotification = false;

    public getState(): DiagnosticBrushState {
        return this.state;
    }

    public publish(partial: Partial<DiagnosticBrushState>): void {
        this.state = {
            ...this.state,
            ...partial
        };

        const now = getMonotonicMs();
        const elapsed = now - this.lastNotifyMs;

        if (elapsed >= MIN_NOTIFY_INTERVAL_MS) {
            this.flush();
        } else {
            this.hasPendingNotification = true;
            if (this.trailingTimer === null) {
                const delayMs = Math.max(0, MIN_NOTIFY_INTERVAL_MS - elapsed);
                this.trailingTimer = setTimeout(() => {
                    this.trailingTimer = null;
                    if (this.hasPendingNotification) {
                        this.flush();
                    }
                }, delayMs);
            }
        }
    }

    public subscribe(listener: (state: DiagnosticBrushState) => void): () => void {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    }

    public reset(): void {
        if (this.trailingTimer !== null) {
            clearTimeout(this.trailingTimer);
            this.trailingTimer = null;
        }
        this.hasPendingNotification = false;
        this.lastNotifyMs = -Infinity;
        this.state = { ...DEFAULT_BRUSH_STATE };
        const snapshot = this.state;
        for (const listener of this.listeners) {
            listener(snapshot);
        }
    }

    private flush(): void {
        this.hasPendingNotification = false;
        this.lastNotifyMs = getMonotonicMs();
        const snapshot = this.state;
        for (const listener of this.listeners) {
            listener(snapshot);
        }
    }
}

export const diagnosticBrushBus = new DiagnosticBrushBus();
