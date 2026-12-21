import type { HistoricalPresetId } from '../physics/historicalPresets';
import type { SolarFluxRegime } from '../physics/atmosphericDecay';
import type { MitigationPolicyId } from '../physics/mitigationEvolution200yr';

export type WalkthroughStageId = 1 | 2 | 3 | 4 | 5;

export type CurriculumDomain =
    | 'REGIMES_AND_1M_DENSITY'
    | 'BREAKUP_AND_GABBARD_DISPERSION'
    | 'J2_PRECESSION_AND_DRAG_CLIFF'
    | 'CONJUNCTION_UNCERTAINTY_AND_DILUTION'
    | 'CASCADE_THRESHOLDS_AND_200YR_MITIGATION';

export type DiagnosticTabId = 'DENSITY' | 'GABBARD' | 'PC_DILUTION' | 'MITIGATION_200YR';

export type CheckpointChoiceId = 'MISCONCEPTION_A' | 'MISCONCEPTION_B' | 'VALID_MECHANISM';

export interface StageSyncDescriptor {
    stageId: WalkthroughStageId;
    domain: CurriculumDomain;
    /** Maps the 5 walkthrough stages onto the 4 curriculum domains (1->[1], 2->[2], 3->[2,4], 4->[3], 5->[4]): */
    domainIds: readonly (1 | 2 | 3 | 4)[];
    title: string;
    analogySummary: string;
    misconceptionQuestion: string;
    choices: ReadonlyArray<{ id: CheckpointChoiceId; label: string }>;
    cameraPose: { position: [number, number, number]; target: [number, number, number] };
    activeLayers: {
        millionField: boolean;
        presetId?: HistoricalPresetId;
        diagnosticTab: DiagnosticTabId;
    };
    targetUnoccludedViewportRatio: 0.60;
    minUnoccludedViewportRatio: 0.50;
}

export interface LiveEngineSnapshot {
    millionPopulationActive: boolean;
    brushedAltitudeBandKm: readonly [number, number] | null;
    activeHistoricalPreset: HistoricalPresetId | null;
    debrisGenerationMax: number;
    tierBFragmentCount: number;
    lastBreakupSpecificEnergyJg: number;
    solarRegime: SolarFluxRegime;
    activePresetAltitudeKm: number;
    evaluatedPresetLifetimeYr: number;
    baselineModeratePresetLifetimeYr: number;
    observedNodalPrecessionRateDegPerDay: number;
    covarianceAgeDays: number;
    activePcIsDiluted: boolean;
    mitigationPolicy: MitigationPolicyId;
    mitigationEndHorizonDensityPerKm3: number;
    mitigationBauEndHorizonDensityPerKm3: number;
}

export interface CheckpointSubmission {
    selectedChoiceId: CheckpointChoiceId;
}

export interface CheckpointEvaluation {
    passed: boolean;
    mutatedEngineObservable: string;
    measuredValue: number;
    feedbackMessage: string;
    ariaLivePoliteness: 'polite' | 'assertive';
}

export const WALKTHROUGH_STAGES: ReadonlyArray<StageSyncDescriptor> = [
    {
        stageId: 1,
        domain: 'REGIMES_AND_1M_DENSITY',
        domainIds: [1],
        title: 'Orbital Regimes & the 1M Population Field',
        analogySummary:
            'Low Earth Orbit behaves like layered highway corridors around a sphere: shell volume grows with altitude squared, yet active constellations and legacy debris concentrate sharply in the 750–1,000 km band.',
        misconceptionQuestion:
            'Why is the 750–1,000 km altitude band the highest spatial-density risk corridor in Earth orbit?',
        choices: [
            {
                id: 'MISCONCEPTION_A',
                label: 'Gravity is strongest near 850 km, pulling objects down from MEO and GEO.'
            },
            {
                id: 'MISCONCEPTION_B',
                label: 'All orbits at 850 km share the exact same inclination and velocity direction.'
            },
            {
                id: 'VALID_MECHANISM',
                label: 'High launch concentration combines with multi-decade atmospheric drag lifetimes inside a narrow spherical shell volume.'
            }
        ],
        cameraPose: { position: [15500, 3500, 12500], target: [0, 0, 0] },
        activeLayers: {
            millionField: true,
            diagnosticTab: 'DENSITY'
        },
        targetUnoccludedViewportRatio: 0.60,
        minUnoccludedViewportRatio: 0.50
    },
    {
        stageId: 2,
        domain: 'BREAKUP_AND_GABBARD_DISPERSION',
        domainIds: [2],
        title: 'Catastrophic Breakup & Gabbard Dispersion',
        analogySummary:
            'In a hypervelocity collision, fragments fan out along an X-shaped Gabbard diagram centered on the breakup altitude: retrograde Δv lowers perigee while prograde Δv raises apogee.',
        misconceptionQuestion:
            'What physical threshold separates a cratering event from a catastrophic fragmentation that completely disrupts the target spacecraft?',
        choices: [
            {
                id: 'MISCONCEPTION_A',
                label: 'Any impact above 1 km/s always vaporizes the entire spacecraft into gas.'
            },
            {
                id: 'MISCONCEPTION_B',
                label: 'Only explosions can create debris; collisions produce at most two large halves.'
            },
            {
                id: 'VALID_MECHANISM',
                label: 'When relative kinetic energy divided by target mass reaches at least 40 J/g, NASA EVOLVE 4.0 classifies the breakup as catastrophic.'
            }
        ],
        cameraPose: { position: [11200, 2600, 9800], target: [0, 0, 0] },
        activeLayers: {
            millionField: false,
            presetId: 'FY1C_2007',
            diagnosticTab: 'GABBARD'
        },
        targetUnoccludedViewportRatio: 0.60,
        minUnoccludedViewportRatio: 0.50
    },
    {
        stageId: 3,
        domain: 'J2_PRECESSION_AND_DRAG_CLIFF',
        domainIds: [2, 4],
        title: 'J2 Nodal Precession & the Solar Drag Cliff',
        analogySummary:
            'Earth’s equatorial bulge (J2) twists orbital planes at rates driven by inclination and altitude, turning a tight cloud into a global shell—while solar flux inflates the upper atmosphere and scrubs lower orbits clean.',
        misconceptionQuestion:
            'How do Earth’s J2 oblateness and elevated solar activity jointly govern a LEO debris cloud’s long-term evolution?',
        choices: [
            {
                id: 'MISCONCEPTION_A',
                label: 'J2 keeps every fragment frozen inside the parent plane while solar storms push debris higher.'
            },
            {
                id: 'MISCONCEPTION_B',
                label: 'Atmospheric drag removes debris identically at 477 km and 865 km regardless of solar cycle.'
            },
            {
                id: 'VALID_MECHANISM',
                label: 'J2 precesses orbital nodes differentially to disperse the shell, while high solar flux heats the thermosphere and sharply shortens low-altitude drag lifetimes.'
            }
        ],
        cameraPose: { position: [12000, 4800, 10200], target: [0, 0, 0] },
        activeLayers: {
            millionField: false,
            presetId: 'COSMOS1408_2021',
            diagnosticTab: 'DENSITY'
        },
        targetUnoccludedViewportRatio: 0.60,
        minUnoccludedViewportRatio: 0.50
    },
    {
        stageId: 4,
        domain: 'CONJUNCTION_UNCERTAINTY_AND_DILUTION',
        domainIds: [3],
        title: 'Conjunction Uncertainty & Probability Dilution',
        analogySummary:
            'Think of the hard-body target on the B-plane as a dartboard inside a fog bank: inflating the covariance ellipse beyond the miss distance spreads probability density across a huge area, making Pc fall even though you know less.',
        misconceptionQuestion:
            'If a TLE ages from 1 day to 7+ days and the computed collision probability Pc drops, what does that indicate?',
        choices: [
            {
                id: 'MISCONCEPTION_A',
                label: 'The conjunction is definitively safer because the numerical Pc value decreased.'
            },
            {
                id: 'MISCONCEPTION_B',
                label: 'Older TLEs have smaller uncertainty ellipsoids because errors average out over time.'
            },
            {
                id: 'VALID_MECHANISM',
                label: 'The encounter entered probability dilution (sigma > sigma*): lower Pc reflects reduced knowledge rather than proven safety, so peak Pc,max must be inspected.'
            }
        ],
        cameraPose: { position: [10800, 2200, 10800], target: [0, 0, 0] },
        activeLayers: {
            millionField: false,
            diagnosticTab: 'PC_DILUTION'
        },
        targetUnoccludedViewportRatio: 0.60,
        minUnoccludedViewportRatio: 0.50
    },
    {
        stageId: 5,
        domain: 'CASCADE_THRESHOLDS_AND_200YR_MITIGATION',
        domainIds: [4],
        title: 'Kessler Thresholds & 200-Year Mitigation Policy',
        analogySummary:
            'Even if launches halt, large derelicts in the 750–1,000 km shells keep colliding and multiplying fragments. Post-mission disposal slows new derelicts, while targeted Active Debris Removal (ADR) drains existing collision mass.',
        misconceptionQuestion:
            'Which mitigation posture most effectively drives down 200-year peak spatial density in the critical 750–1,000 km corridor?',
        choices: [
            {
                id: 'MISCONCEPTION_A',
                label: 'Business-as-usual launches without disposal, relying solely on solar drag above 800 km.'
            },
            {
                id: 'MISCONCEPTION_B',
                label: 'Raising retired satellites slightly higher so they remain inside the 850–950 km shell.'
            },
            {
                id: 'VALID_MECHANISM',
                label: 'Combining 90% 5-year post-mission disposal with targeted annual Active Debris Removal (ADR) inside 750–1,000 km reduces end-horizon density below BAU.'
            }
        ],
        cameraPose: { position: [16500, 5200, 14000], target: [0, 0, 0] },
        activeLayers: {
            millionField: true,
            diagnosticTab: 'MITIGATION_200YR'
        },
        targetUnoccludedViewportRatio: 0.60,
        minUnoccludedViewportRatio: 0.50
    }
];

export function getStageDescriptor(stageId: WalkthroughStageId): StageSyncDescriptor {
    const found = WALKTHROUGH_STAGES.find((stage) => stage.stageId === stageId);
    if (!found) {
        throw new RangeError(`Invalid walkthrough stageId: ${String(stageId)}`);
    }
    return found;
}

export function evaluateStageCheckpoint(
    stageId: WalkthroughStageId,
    submission: CheckpointSubmission,
    liveSnapshot: LiveEngineSnapshot
): CheckpointEvaluation {
    if (submission.selectedChoiceId !== 'VALID_MECHANISM') {
        const misconceptionDetail =
            stageId === 1
                ? 'That claim does not explain shell concentration: launch demand and long atmospheric drag lifetimes in 750–1,000 km drive spatial density.'
                : stageId === 2
                    ? 'That claim conflicts with EVOLVE 4.0 physics: catastrophic disruption occurs when specific impact energy reaches >= 40 J/g.'
                    : stageId === 3
                        ? 'That claim misses the coupled mechanics: J2 precesses orbital planes differentially while solar flux modulates thermospheric drag.'
                        : stageId === 4
                            ? 'That claim confuses uncertainty with safety: a falling Pc from an inflated covariance can indicate probability dilution (sigma > sigma*).'
                            : 'That claim leaves high-mass derelicts multiplying in 750–1,000 km: combine 5-year PMD with targeted ADR to lower 200-yr density.';

        return {
            passed: false,
            mutatedEngineObservable: 'selectedChoiceId',
            measuredValue: 0,
            feedbackMessage: `Not quite. ${misconceptionDetail}`,
            ariaLivePoliteness: 'assertive'
        };
    }

    switch (stageId) {
        case 1: {
            const band = liveSnapshot.brushedAltitudeBandKm;
            const bandOverlaps = band !== null && band[0] <= 1000 && band[1] >= 750;
            if (!liveSnapshot.millionPopulationActive) {
                return {
                    passed: false,
                    mutatedEngineObservable: 'millionPopulationActive',
                    measuredValue: 0,
                    feedbackMessage:
                        'Correct reasoning! Now activate the 1,000,000-object population field to observe the LEO density peak directly.',
                    ariaLivePoliteness: 'polite'
                };
            }
            if (!bandOverlaps) {
                return {
                    passed: false,
                    mutatedEngineObservable: 'brushedAltitudeBandKm',
                    measuredValue: 0,
                    feedbackMessage:
                        'Correct reasoning! Now brush the 750–1,000 km corridor on the Spatial Density plot to highlight the risk shell.',
                    ariaLivePoliteness: 'polite'
                };
            }
            return {
                passed: true,
                mutatedEngineObservable: 'millionPopulationActive && brushedAltitudeBandKm[750..1000]',
                measuredValue: 1,
                feedbackMessage:
                    `Verified! With the 1M field active and [${band[0]}–${band[1]} km] brushed, the 750–1,000 km peak is highlighted in 3D and 2D.`,
                ariaLivePoliteness: 'polite'
            };
        }

        case 2: {
            const cloudReady =
                liveSnapshot.activeHistoricalPreset === 'FY1C_2007' ||
                liveSnapshot.tierBFragmentCount >= 1000;
            const energyOk = liveSnapshot.lastBreakupSpecificEnergyJg >= 40.0;
            if (!cloudReady || !energyOk) {
                return {
                    passed: false,
                    mutatedEngineObservable: 'tierBFragmentCount / lastBreakupSpecificEnergyJg',
                    measuredValue: liveSnapshot.lastBreakupSpecificEnergyJg,
                    feedbackMessage:
                        'Correct reasoning! Now trigger the FY-1C 2007 historical breakup preset (or spawn >= 1,000 Tier (b) fragments at >= 40 J/g) to inspect its Gabbard dispersion.',
                    ariaLivePoliteness: 'polite'
                };
            }
            return {
                passed: true,
                mutatedEngineObservable: 'lastBreakupSpecificEnergyJg',
                measuredValue: liveSnapshot.lastBreakupSpecificEnergyJg,
                feedbackMessage:
                    `Verified! Catastrophic energy ${liveSnapshot.lastBreakupSpecificEnergyJg.toFixed(1)} J/g (>= 40 J/g) generated ${liveSnapshot.tierBFragmentCount.toLocaleString()} Tier (b) fragments for Gabbard inspection.`,
                ariaLivePoliteness: 'polite'
            };
        }

        case 3: {
            const presetOk =
                liveSnapshot.activeHistoricalPreset === 'COSMOS1408_2021' ||
                liveSnapshot.activeHistoricalPreset === 'IRIDIUM33_COSMOS2251_2009';
            const precOk = liveSnapshot.observedNodalPrecessionRateDegPerDay > 0.1;
            const solarDeltaYr = Math.abs(
                liveSnapshot.evaluatedPresetLifetimeYr - liveSnapshot.baselineModeratePresetLifetimeYr
            );
            const solarOk = liveSnapshot.solarRegime !== 'MODERATE' && solarDeltaYr > 0.25;
            if (!presetOk) {
                return {
                    passed: false,
                    mutatedEngineObservable: 'activeHistoricalPreset',
                    measuredValue: 0,
                    feedbackMessage:
                        'Correct reasoning! Load either Cosmos 1408 (477.5 km) or Iridium 33–Cosmos 2251 (789 km) to measure J2 precession and drag lifetime.',
                    ariaLivePoliteness: 'polite'
                };
            }
            if (!precOk) {
                return {
                    passed: false,
                    mutatedEngineObservable: 'observedNodalPrecessionRateDegPerDay',
                    measuredValue: liveSnapshot.observedNodalPrecessionRateDegPerDay,
                    feedbackMessage:
                        'Correct reasoning! Live J2 nodal precession rate must exceed 0.1 deg/day; verify the historical preset is active.',
                    ariaLivePoliteness: 'polite'
                };
            }
            if (!solarOk) {
                return {
                    passed: false,
                    mutatedEngineObservable: 'evaluatedPresetLifetimeYrDelta',
                    measuredValue: solarDeltaYr,
                    feedbackMessage:
                        'Correct reasoning! Now switch the Solar Flux Regime away from MODERATE (to LOW or HIGH) to observe the > 0.25 yr drag-lifetime shift at the preset altitude.',
                    ariaLivePoliteness: 'polite'
                };
            }
            return {
                passed: true,
                mutatedEngineObservable: 'evaluatedPresetLifetimeYrDelta',
                measuredValue: solarDeltaYr,
                feedbackMessage:
                    `Verified! J2 precession rate is ${liveSnapshot.observedNodalPrecessionRateDegPerDay.toFixed(2)} deg/day and switching to ${liveSnapshot.solarRegime} solar shifted lifetime by ${solarDeltaYr.toFixed(2)} yr.`,
                ariaLivePoliteness: 'polite'
            };
        }

        case 4: {
            const ageOk = liveSnapshot.covarianceAgeDays >= 5.0;
            const dilutedOk = liveSnapshot.activePcIsDiluted === true;
            if (!ageOk || !dilutedOk) {
                return {
                    passed: false,
                    mutatedEngineObservable: 'covarianceAgeDays / activePcIsDiluted',
                    measuredValue: liveSnapshot.covarianceAgeDays,
                    feedbackMessage:
                        'Correct reasoning! Now increase the TLE covariance age slider to >= 5.0 days until the encounter enters the DILUTED regime (sigma > sigma*).',
                    ariaLivePoliteness: 'polite'
                };
            }
            return {
                passed: true,
                mutatedEngineObservable: 'covarianceAgeDays',
                measuredValue: liveSnapshot.covarianceAgeDays,
                feedbackMessage:
                    `Verified! At ${liveSnapshot.covarianceAgeDays.toFixed(1)} days TLE age, probability dilution is active (sigma > sigma*). Always check Alfano Pc,max alongside Pc.`,
                ariaLivePoliteness: 'polite'
            };
        }

        case 5: {
            const adrSelected =
                liveSnapshot.mitigationPolicy === 'TIER3_PMD5_90_ADR5' ||
                liveSnapshot.mitigationPolicy === 'TIER4_PMD5_90_ADR15';
            const densityReduced =
                liveSnapshot.mitigationEndHorizonDensityPerKm3 <
                liveSnapshot.mitigationBauEndHorizonDensityPerKm3;
            if (!adrSelected || !densityReduced) {
                return {
                    passed: false,
                    mutatedEngineObservable: 'mitigationPolicy / mitigationEndHorizonDensityPerKm3',
                    measuredValue: liveSnapshot.mitigationEndHorizonDensityPerKm3,
                    feedbackMessage:
                        'Correct reasoning! Now select Tier 3 (PMD 5yr + 5 ADR/yr) or Tier 4 (PMD 5yr + 15 ADR/yr) on the 200-yr Mitigation plot to verify lower end-horizon density than BAU.',
                    ariaLivePoliteness: 'polite'
                };
            }
            const reductionPct =
                liveSnapshot.mitigationBauEndHorizonDensityPerKm3 > 0
                    ? (1 -
                          liveSnapshot.mitigationEndHorizonDensityPerKm3 /
                              liveSnapshot.mitigationBauEndHorizonDensityPerKm3) *
                      100
                    : 0;
            return {
                passed: true,
                mutatedEngineObservable: 'mitigationEndHorizonDensityPerKm3',
                measuredValue: liveSnapshot.mitigationEndHorizonDensityPerKm3,
                feedbackMessage:
                    `Verified! ${liveSnapshot.mitigationPolicy} reduces 200-year peak shell density by ${reductionPct.toFixed(1)}% relative to BAU.`,
                ariaLivePoliteness: 'polite'
            };
        }
    }
}
