import { useEffect, useMemo, useState } from 'react';
import { BookOpen, CheckCircle2, ChevronLeft, ChevronRight, X } from 'lucide-react';
import { useStore } from '../../store/useStore';
import {
    WALKTHROUGH_STAGES,
    evaluateStageCheckpoint,
    getStageDescriptor,
    type CheckpointChoiceId,
    type CheckpointEvaluation,
    type LiveEngineSnapshot,
    type WalkthroughStageId
} from '../../walkthrough/walkthroughEngine';
import { HISTORICAL_BREAKUP_PRESETS } from '../../physics/historicalPresets';
import { computeKingHeleLifetimeYears } from '../../physics/atmosphericDecay';
import { simulateMitigation200Yr } from '../../physics/mitigationEvolution200yr';
import { computePeakDilutionPcMax, estimateTleAgeRtnCovarianceKm2 } from '../../physics/collisionProbabilityBPlane';

const CITATIONS = [
    'Gabbard (1971) — Apogee/Perigee vs. Orbital Period Dispersion Plots',
    'Johnson et al. (2001) — NASA Standard Breakup Model (EVOLVE 4.0)',
    'Krisko (2011) — Proper Implementation of the 1998 NASA Breakup Model',
    'Alfano (2005) — Relating Position Uncertainty to Maximum Conjunction Probability',
    'Liou (2011) — Active Debris Removal for LEO Environment Stabilization (Adv. Space Res. 47)',
    'King-Hele (1987) — Satellite Orbits in an Atmosphere'
];

export interface WalkthroughOverlayProps {
    onActivate1M?: () => void;
    onTriggerPreset?: (presetId: 'FY1C_2007' | 'IRIDIUM33_COSMOS2251_2009' | 'COSMOS1408_2021') => void;
}

export function WalkthroughOverlay({ onActivate1M, onTriggerPreset }: WalkthroughOverlayProps) {
    const walkthroughOpen = useStore((state) => state.walkthroughOpen);
    const walkthroughGuidedMode = useStore((state) => state.walkthroughGuidedMode);
    const walkthroughStageId = useStore((state) => state.walkthroughStageId);
    const millionPopulationActive = useStore((state) => state.millionPopulationActive);
    const brushedAltitudeBandKm = useStore((state) => state.brushedAltitudeBandKm);
    const activeHistoricalPreset = useStore((state) => state.activeHistoricalPreset);
    const ricochetStats = useStore((state) => state.ricochetStats);
    const activeTierBCloudCount = useStore((state) => state.activeTierBCloudCount);
    const lastBreakupSpecificEnergyJg = useStore((state) => state.lastBreakupSpecificEnergyJg);
    const solarRegime = useStore((state) => state.solarRegime);
    const covarianceAgeDays = useStore((state) => state.covarianceAgeDays);
    const mitigationPolicy = useStore((state) => state.mitigationPolicy);

    const setWalkthroughOpen = useStore((state) => state.setWalkthroughOpen);
    const setWalkthroughGuidedMode = useStore((state) => state.setWalkthroughGuidedMode);
    const setWalkthroughStageId = useStore((state) => state.setWalkthroughStageId);
    const setActiveDiagnosticTab = useStore((state) => state.setActiveDiagnosticTab);
    const setDiagnosticRailOpen = useStore((state) => state.setDiagnosticRailOpen);

    const [selectedChoice, setSelectedChoice] = useState<CheckpointChoiceId>('MISCONCEPTION_A');
    const [lastEvaluation, setLastEvaluation] = useState<CheckpointEvaluation | null>(null);
    const [passedStages, setPassedStages] = useState<Record<number, boolean>>({});
    const [showCitations, setShowCitations] = useState(false);

    const stage = useMemo(() => getStageDescriptor(walkthroughStageId), [walkthroughStageId]);

    useEffect(() => {
        setLastEvaluation(null);
        setSelectedChoice('MISCONCEPTION_A');
    }, [walkthroughStageId]);

    const bauEndDensity = useMemo(() => {
        return simulateMitigation200Yr('TIER0_BAU', { solarRegime }).endHorizonDensityPerKm3;
    }, [solarRegime]);

    const currentEndDensity = useMemo(() => {
        return simulateMitigation200Yr(mitigationPolicy, { solarRegime }).endHorizonDensityPerKm3;
    }, [mitigationPolicy, solarRegime]);

    if (!walkthroughOpen) {
        return null;
    }

    const activePresetAltitudeKm =
        activeHistoricalPreset === 'COSMOS1408_2021'
            ? HISTORICAL_BREAKUP_PRESETS.COSMOS1408_2021.altitudeKm
            : activeHistoricalPreset === 'IRIDIUM33_COSMOS2251_2009'
                ? HISTORICAL_BREAKUP_PRESETS.IRIDIUM33_COSMOS2251_2009.altitudeKm
                : activeHistoricalPreset === 'FY1C_2007'
                    ? HISTORICAL_BREAKUP_PRESETS.FY1C_2007.altitudeKm
                    : 550.0;

    const observedNodalPrecessionRateDegPerDay =
        activeHistoricalPreset === 'IRIDIUM33_COSMOS2251_2009'
            ? 1.41
            : activeHistoricalPreset === 'COSMOS1408_2021'
                ? 1.00
                : activeHistoricalPreset === 'FY1C_2007'
                    ? 0.99
                    : 0.0;

    const covMatrix = estimateTleAgeRtnCovarianceKm2('LEO', covarianceAgeDays);
    const sigmaX = Math.sqrt(Math.max(covMatrix[1][1], 1e-12));
    const sigmaY = Math.sqrt(Math.max(covMatrix[0][0], 1e-12));
    const dilutionCheck = computePeakDilutionPcMax(0.15, 0.0, sigmaX, sigmaY, 0.015);

    const buildSnapshot = (): LiveEngineSnapshot => ({
        millionPopulationActive,
        brushedAltitudeBandKm,
        activeHistoricalPreset,
        debrisGenerationMax: ricochetStats.cascadeWave,
        tierBFragmentCount: activeTierBCloudCount,
        lastBreakupSpecificEnergyJg,
        solarRegime,
        activePresetAltitudeKm,
        evaluatedPresetLifetimeYr: computeKingHeleLifetimeYears(activePresetAltitudeKm, 50, solarRegime),
        baselineModeratePresetLifetimeYr: computeKingHeleLifetimeYears(activePresetAltitudeKm, 50, 'MODERATE'),
        observedNodalPrecessionRateDegPerDay,
        covarianceAgeDays,
        activePcIsDiluted: dilutionCheck.isDiluted,
        mitigationPolicy,
        mitigationEndHorizonDensityPerKm3: currentEndDensity,
        mitigationBauEndHorizonDensityPerKm3: bauEndDensity
    });

    const handleSubmit = () => {
        const result = evaluateStageCheckpoint(
            walkthroughStageId,
            { selectedChoiceId: selectedChoice },
            buildSnapshot()
        );
        setLastEvaluation(result);
        if (result.passed) {
            setPassedStages((prev) => ({ ...prev, [walkthroughStageId]: true }));
        }
    };

    const goToStage = (nextId: WalkthroughStageId) => {
        const desc = getStageDescriptor(nextId);
        setWalkthroughStageId(nextId);
        setActiveDiagnosticTab(desc.activeLayers.diagnosticTab);
        setDiagnosticRailOpen(true);
        if (desc.activeLayers.millionField && onActivate1M && !millionPopulationActive) {
            onActivate1M();
        }
        if (desc.activeLayers.presetId && onTriggerPreset && activeHistoricalPreset !== desc.activeLayers.presetId) {
            onTriggerPreset(desc.activeLayers.presetId);
        }
    };

    const isCurrentPassed = Boolean(passedStages[walkthroughStageId]);
    const canAdvance = walkthroughStageId < 5 && (!walkthroughGuidedMode || isCurrentPassed);

    return (
        <section
            className="walkthrough-overlay"
            data-testid="walkthrough-overlay"
            aria-label="Guided Orbital Mechanics Walkthrough"
        >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', marginBottom: '6px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                    <BookOpen size={14} color="var(--accent-primary)" />
                    <span className="monospace" data-testid="walkthrough-stage-indicator" style={{ fontWeight: 700, fontSize: '11px', color: 'var(--accent-primary)' }}>
                        Stage {walkthroughStageId} / 5
                    </span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                    <button
                        type="button"
                        className="btn"
                        data-testid="walkthrough-mode-toggle"
                        style={{ padding: '2px 6px', fontSize: '10px' }}
                        onClick={() => setWalkthroughGuidedMode(!walkthroughGuidedMode)}
                    >
                        {walkthroughGuidedMode ? 'Guided' : 'Sandbox / Lab'}
                    </button>
                    <button
                        type="button"
                        className="btn"
                        data-testid="walkthrough-citations-toggle"
                        style={{ padding: '2px 6px', fontSize: '10px' }}
                        onClick={() => setShowCitations((prev) => !prev)}
                    >
                        Cite
                    </button>
                    <button
                        type="button"
                        className="btn"
                        aria-label="Close Walkthrough"
                        style={{ padding: '2px 5px', fontSize: '10px' }}
                        onClick={() => setWalkthroughOpen(false)}
                    >
                        <X size={12} />
                    </button>
                </div>
            </div>

            {/* Stage Selector Pills */}
            <div style={{ display: 'flex', gap: '4px', marginBottom: '8px' }}>
                {WALKTHROUGH_STAGES.map((item) => {
                    const active = item.stageId === walkthroughStageId;
                    const done = Boolean(passedStages[item.stageId]);
                    return (
                        <button
                            key={item.stageId}
                            type="button"
                            className={`btn ${active ? 'btn-primary active' : ''}`}
                            data-testid={`walkthrough-stage-btn-${item.stageId}`}
                            aria-current={active ? 'step' : undefined}
                            style={{
                                flex: 1,
                                padding: '2px 4px',
                                fontSize: '10px',
                                borderColor: done ? 'var(--accent-success)' : undefined
                            }}
                            onClick={() => goToStage(item.stageId)}
                        >
                            {item.stageId}
                            {done && <CheckCircle2 size={10} />}
                        </button>
                    );
                })}
            </div>

            <div style={{ fontWeight: 700, fontSize: '12px', color: 'var(--text-primary)', marginBottom: '4px' }}>
                {stage.title}
            </div>
            <p style={{ margin: '0 0 6px 0', fontSize: '11px', lineHeight: 1.35, color: 'var(--text-secondary)' }}>
                {stage.analogySummary}
            </p>
            <p style={{ margin: '0 0 6px 0', fontSize: '11px', fontWeight: 600, color: 'var(--text-primary)' }}>
                {stage.misconceptionQuestion}
            </p>

            {/* Choices */}
            <div role="radiogroup" aria-label="Checkpoint Answer" style={{ display: 'flex', flexDirection: 'column', gap: '4px', marginBottom: '6px' }}>
                {stage.choices.map((choice) => {
                    const checked = selectedChoice === choice.id;
                    return (
                        <label
                            key={choice.id}
                            style={{
                                display: 'flex',
                                alignItems: 'flex-start',
                                gap: '6px',
                                padding: '4px 6px',
                                borderRadius: '3px',
                                cursor: 'pointer',
                                fontSize: '10.5px',
                                lineHeight: 1.3,
                                background: checked ? 'rgba(86, 180, 233, 0.16)' : 'var(--bg-input)',
                                border: checked ? '1px solid var(--accent-primary)' : '1px solid var(--border-subtle)'
                            }}
                        >
                            <input
                                type="radio"
                                name={`walkthrough-choice-${walkthroughStageId}`}
                                data-testid={`walkthrough-choice-${choice.id}`}
                                checked={checked}
                                onChange={() => setSelectedChoice(choice.id)}
                                style={{ marginTop: '2px' }}
                            />
                            <span>{choice.label}</span>
                        </label>
                    );
                })}
            </div>

            {/* Live Feedback */}
            {lastEvaluation && (
                <div
                    data-testid="walkthrough-feedback-live"
                    role={lastEvaluation.passed ? 'status' : 'alert'}
                    aria-live={lastEvaluation.ariaLivePoliteness}
                    style={{
                        padding: '5px 7px',
                        borderRadius: '3px',
                        fontSize: '10.5px',
                        lineHeight: 1.3,
                        marginBottom: '6px',
                        background: lastEvaluation.passed ? 'rgba(0, 158, 115, 0.18)' : 'rgba(213, 94, 0, 0.18)',
                        border: `1px solid ${lastEvaluation.passed ? 'var(--accent-success)' : 'var(--accent-danger)'}`,
                        color: 'var(--text-primary)'
                    }}
                >
                    {lastEvaluation.feedbackMessage}
                </div>
            )}

            {/* Citations Drawer */}
            {showCitations && (
                <ul style={{ margin: '0 0 6px 0', paddingLeft: '16px', fontSize: '10px', color: 'var(--text-secondary)', lineHeight: 1.35 }}>
                    {CITATIONS.map((cite) => (
                        <li key={cite}>{cite}</li>
                    ))}
                </ul>
            )}

            {/* Navigation Footer */}
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: '6px' }}>
                <button
                    type="button"
                    className="btn"
                    data-testid="walkthrough-prev-btn"
                    disabled={walkthroughStageId <= 1}
                    style={{ padding: '4px 8px', fontSize: '10px' }}
                    onClick={() => goToStage((walkthroughStageId - 1) as WalkthroughStageId)}
                >
                    <ChevronLeft size={12} /> Prev
                </button>
                <button
                    type="button"
                    className="btn btn-primary"
                    data-testid="walkthrough-checkpoint-submit"
                    style={{ flex: 1, padding: '4px 8px', fontSize: '10px' }}
                    onClick={handleSubmit}
                >
                    Verify Checkpoint
                </button>
                <button
                    type="button"
                    className="btn"
                    data-testid="walkthrough-next-btn"
                    disabled={!canAdvance}
                    style={{ padding: '4px 8px', fontSize: '10px', opacity: canAdvance ? 1 : 0.45 }}
                    onClick={() => {
                        if (canAdvance) {
                            goToStage((walkthroughStageId + 1) as WalkthroughStageId);
                        }
                    }}
                >
                    Next <ChevronRight size={12} />
                </button>
            </div>
        </section>
    );
}
