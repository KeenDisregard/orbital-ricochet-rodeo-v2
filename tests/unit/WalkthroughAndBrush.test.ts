import { describe, it, expect, vi, afterEach } from 'vitest';
import {
    WALKTHROUGH_STAGES,
    getStageDescriptor,
    evaluateStageCheckpoint,
    type LiveEngineSnapshot,
} from '../../src/walkthrough/walkthroughEngine';
import { diagnosticBrushBus } from '../../src/walkthrough/diagnosticBrushBus';

function baseSnapshot(): LiveEngineSnapshot {
    return {
        millionPopulationActive: false,
        brushedAltitudeBandKm: null,
        activeHistoricalPreset: null,
        debrisGenerationMax: 0,
        tierBFragmentCount: 0,
        lastBreakupSpecificEnergyJg: 0,
        solarRegime: 'MODERATE',
        activePresetAltitudeKm: 550.0,
        evaluatedPresetLifetimeYr: 5.0,
        baselineModeratePresetLifetimeYr: 5.0,
        observedNodalPrecessionRateDegPerDay: 0.0,
        covarianceAgeDays: 1.0,
        activePcIsDiluted: false,
        mitigationPolicy: 'TIER0_BAU',
        mitigationEndHorizonDensityPerKm3: 1e-8,
        mitigationBauEndHorizonDensityPerKm3: 1e-8,
    };
}

describe('5-Stage ADEPT Walkthrough & diagnosticBrushBus (DSDS-4-01 §7.1)', () => {
    afterEach(() => {
        diagnosticBrushBus.reset();
        vi.restoreAllMocks();
    });

    it('defines 5 curriculum stages covering all 4 domains with >= 50% unoccluded viewport floor', () => {
        expect(WALKTHROUGH_STAGES.length).toBe(5);
        const domains = new Set<number>();
        for (const s of WALKTHROUGH_STAGES) {
            expect(s.minUnoccludedViewportRatio).toBeGreaterThanOrEqual(0.5);
            expect(s.targetUnoccludedViewportRatio).toBeGreaterThanOrEqual(0.6);
            expect(s.choices.length).toBe(3);
            for (const d of s.domainIds) domains.add(d);
        }
        expect([...domains].sort()).toEqual([1, 2, 3, 4]);
        expect(getStageDescriptor(1).domain).toBe('REGIMES_AND_1M_DENSITY');
        expect(getStageDescriptor(5).domain).toBe('CASCADE_THRESHOLDS_AND_200YR_MITIGATION');
    });

    it('rejects misconceptions and unmutated live snapshots, passes all 5 live-mutation checkpoints', () => {
        const unmutated = baseSnapshot();

        // Assistive rejection on misconception choices
        const mis = evaluateStageCheckpoint(1, { selectedChoiceId: 'MISCONCEPTION_A' }, unmutated);
        expect(mis.passed).toBe(false);
        expect(mis.feedbackMessage.length).toBeGreaterThan(10);

        // Right choice WITHOUT live mutation must still fail
        const noMut = evaluateStageCheckpoint(1, { selectedChoiceId: 'VALID_MECHANISM' }, unmutated);
        expect(noMut.passed).toBe(false);

        // Stage 1 pass
        const s1 = evaluateStageCheckpoint(
            1,
            { selectedChoiceId: 'VALID_MECHANISM' },
            { ...unmutated, millionPopulationActive: true, brushedAltitudeBandKm: [750, 1000] },
        );
        expect(s1.passed).toBe(true);

        // Stage 2 pass
        const s2 = evaluateStageCheckpoint(
            2,
            { selectedChoiceId: 'VALID_MECHANISM' },
            { ...unmutated, activeHistoricalPreset: 'FY1C_2007', tierBFragmentCount: 1000, lastBreakupSpecificEnergyJg: 2004.2 },
        );
        expect(s2.passed).toBe(true);

        // Stage 3 pass
        const s3 = evaluateStageCheckpoint(
            3,
            { selectedChoiceId: 'VALID_MECHANISM' },
            {
                ...unmutated,
                activeHistoricalPreset: 'COSMOS1408_2021',
                observedNodalPrecessionRateDegPerDay: 1.41,
                solarRegime: 'HIGH',
                evaluatedPresetLifetimeYr: 1.2,
                baselineModeratePresetLifetimeYr: 2.5,
            },
        );
        expect(s3.passed).toBe(true);

        // Stage 4 pass
        const s4 = evaluateStageCheckpoint(
            4,
            { selectedChoiceId: 'VALID_MECHANISM' },
            { ...unmutated, covarianceAgeDays: 7.0, activePcIsDiluted: true },
        );
        expect(s4.passed).toBe(true);

        // Stage 5 pass
        const s5 = evaluateStageCheckpoint(
            5,
            { selectedChoiceId: 'VALID_MECHANISM' },
            {
                ...unmutated,
                mitigationPolicy: 'TIER4_PMD5_90_ADR15',
                mitigationEndHorizonDensityPerKm3: 4e-9,
                mitigationBauEndHorizonDensityPerKm3: 1e-8,
            },
        );
        expect(s5.passed).toBe(true);
    });

    it('diagnosticBrushBus supports pub/sub, state updates, unsubscribe, and reset', async () => {
        const events: Array<{ band: readonly [number, number] | null; policy: string }> = [];
        const unsub = diagnosticBrushBus.subscribe((state) => {
            events.push({ band: state.hoverAltitudeBandKm, policy: state.mitigationPolicy });
        });

        diagnosticBrushBus.publish({ hoverAltitudeBandKm: [750, 1000], mitigationPolicy: 'TIER3_PMD5_90_ADR5' });
        expect(diagnosticBrushBus.getState().hoverAltitudeBandKm).toEqual([750, 1000]);
        expect(diagnosticBrushBus.getState().mitigationPolicy).toBe('TIER3_PMD5_90_ADR5');
        expect(events.length).toBeGreaterThanOrEqual(1);

        // Wait past 10 Hz throttle window and publish distinct bands
        await new Promise((r) => setTimeout(r, 120));
        const countBeforeDiff = events.length;
        diagnosticBrushBus.publish({ hoverAltitudeBandKm: [750, 1100] });
        expect(diagnosticBrushBus.getState().hoverAltitudeBandKm).toEqual([750, 1100]);
        expect(events.length).toBeGreaterThan(countBeforeDiff);

        await new Promise((r) => setTimeout(r, 120));
        const countBeforeLower = events.length;
        diagnosticBrushBus.publish({ hoverAltitudeBandKm: [400, 1100] });
        expect(diagnosticBrushBus.getState().hoverAltitudeBandKm).toEqual([400, 1100]);
        expect(events.length).toBeGreaterThan(countBeforeLower);

        await new Promise((r) => setTimeout(r, 120));
        const countBeforeNull = events.length;
        diagnosticBrushBus.publish({ hoverAltitudeBandKm: null });
        expect(diagnosticBrushBus.getState().hoverAltitudeBandKm).toBeNull();
        expect(events.length).toBeGreaterThan(countBeforeNull);

        unsub();
        const countAfterUnsub = events.length;
        diagnosticBrushBus.publish({ covarianceAgeDays: 12 });
        expect(events.length).toBe(countAfterUnsub);

        diagnosticBrushBus.reset();
        expect(diagnosticBrushBus.getState().hoverAltitudeBandKm).toBeNull();
    });

    it('diagnosticBrushBus.publish prefers performance.now() and falls back to Date.now() when performance is undefined (kills #106, #107, #108)', () => {
        const perfNowSpy = vi.spyOn(performance, 'now').mockReturnValue(1000);
        const dateNowSpy = vi.spyOn(Date, 'now').mockReturnValue(2000);

        diagnosticBrushBus.publish({ hoverAltitudeBandKm: [500, 600] });
        expect(perfNowSpy).toHaveBeenCalled();
        expect(dateNowSpy).not.toHaveBeenCalled();

        perfNowSpy.mockRestore();
        dateNowSpy.mockClear();

        const origPerf = globalThis.performance;
        Object.defineProperty(globalThis, 'performance', { value: undefined, configurable: true, writable: true });
        try {
            expect(() => diagnosticBrushBus.publish({ hoverAltitudeBandKm: [600, 700] })).not.toThrow();
            expect(dateNowSpy).toHaveBeenCalled();
        } finally {
            Object.defineProperty(globalThis, 'performance', { value: origPerf, configurable: true, writable: true });
        }
    });

    it('rejects partial mutations and misconception choices across all 5 walkthrough stages and handles multi-subscriber brush bus cleanly', () => {
        const snap = baseSnapshot();

        // All 5 stage descriptors exist with distinct domains and valid choice/viewport contracts
        const seenDomains = new Set<string>();
        for (const id of [1, 2, 3, 4, 5] as const) {
            const desc = getStageDescriptor(id);
            expect(desc.choices.length).toBe(3);
            expect(desc.minUnoccludedViewportRatio).toBeGreaterThanOrEqual(0.5);
            seenDomains.add(desc.domain);
        }
        expect(seenDomains.size).toBe(5);

        // Partial mutations must still fail checkpoint validation
        expect(
            evaluateStageCheckpoint(
                1,
                { selectedChoiceId: 'VALID_MECHANISM' },
                { ...snap, millionPopulationActive: true, brushedAltitudeBandKm: null },
            ).passed,
        ).toBe(false);
        expect(
            evaluateStageCheckpoint(
                1,
                { selectedChoiceId: 'VALID_MECHANISM' },
                { ...snap, millionPopulationActive: false, brushedAltitudeBandKm: [750, 1000] },
            ).passed,
        ).toBe(false);
        expect(
            evaluateStageCheckpoint(
                2,
                { selectedChoiceId: 'VALID_MECHANISM' },
                { ...snap, activeHistoricalPreset: 'FY1C_2007', tierBFragmentCount: 0, lastBreakupSpecificEnergyJg: 0 },
            ).passed,
        ).toBe(false);
        expect(
            evaluateStageCheckpoint(
                3,
                { selectedChoiceId: 'VALID_MECHANISM' },
                {
                    ...snap,
                    activeHistoricalPreset: 'COSMOS1408_2021',
                    observedNodalPrecessionRateDegPerDay: 1.41,
                    solarRegime: 'MODERATE',
                    evaluatedPresetLifetimeYr: 2.5,
                    baselineModeratePresetLifetimeYr: 2.5,
                },
            ).passed,
        ).toBe(false);
        expect(
            evaluateStageCheckpoint(
                4,
                { selectedChoiceId: 'VALID_MECHANISM' },
                { ...snap, covarianceAgeDays: 7.0, activePcIsDiluted: false },
            ).passed,
        ).toBe(false);
        expect(
            evaluateStageCheckpoint(
                5,
                { selectedChoiceId: 'VALID_MECHANISM' },
                {
                    ...snap,
                    mitigationPolicy: 'TIER0_BAU',
                    mitigationEndHorizonDensityPerKm3: 1e-8,
                    mitigationBauEndHorizonDensityPerKm3: 1e-8,
                },
            ).passed,
        ).toBe(false);

        // Misconception choice fails even when live snapshot satisfies mutation criteria
        expect(
            evaluateStageCheckpoint(
                5,
                { selectedChoiceId: 'MISCONCEPTION_A' },
                {
                    ...snap,
                    mitigationPolicy: 'TIER4_PMD5_90_ADR15',
                    mitigationEndHorizonDensityPerKm3: 4e-9,
                    mitigationBauEndHorizonDensityPerKm3: 1e-8,
                },
            ).passed,
        ).toBe(false);

        // Multi-subscriber brush bus with idempotent unsubscribe
        let hitsA = 0;
        let hitsB = 0;
        const unsubA = diagnosticBrushBus.subscribe(() => { hitsA++; });
        const unsubB = diagnosticBrushBus.subscribe(() => { hitsB++; });

        diagnosticBrushBus.publish({ covarianceAgeDays: 5 });
        expect(diagnosticBrushBus.getState().covarianceAgeDays).toBe(5);
        expect(hitsA).toBe(1);
        expect(hitsB).toBe(1);

        // Double unsubscribe is safe and does not affect sibling subscriber
        unsubA();
        unsubA();
        expect(diagnosticBrushBus.getState().covarianceAgeDays).toBe(5);
        unsubB();

        diagnosticBrushBus.reset();
        expect(diagnosticBrushBus.getState().hoverAltitudeBandKm).toBeNull();
    });

    it('diagnosticBrushBus throttles strictly at elapsed >= 100 ms boundary (kills #127)', () => {
        let nowMs = 1000;
        vi.spyOn(performance, 'now').mockImplementation(() => nowMs);
        const seen: Array<number> = [];
        const unsub = diagnosticBrushBus.subscribe((state) => {
            seen.push(state.covarianceAgeDays);
        });

        try {
            // Initial publish emits immediately (lastNotifyMs = 1000)
            diagnosticBrushBus.publish({ covarianceAgeDays: 2 });
            expect(seen).toEqual([2]);

            // 99 ms later: strictly inside throttle window -> must NOT notify, but state updates
            nowMs = 1099;
            diagnosticBrushBus.publish({ covarianceAgeDays: 3 });
            expect(diagnosticBrushBus.getState().covarianceAgeDays).toBe(3);
            expect(seen).toEqual([2]);

            // Exact 100 ms boundary: MUST notify (>= 100, NOT > 100)
            nowMs = 1100;
            diagnosticBrushBus.publish({ covarianceAgeDays: 4 });
            expect(diagnosticBrushBus.getState().covarianceAgeDays).toBe(4);
            expect(seen).toEqual([2, 4]);

            // 50 ms later: throttled again
            nowMs = 1150;
            diagnosticBrushBus.publish({ covarianceAgeDays: 5 });
            expect(seen).toEqual([2, 4]);

            // Exact 100 ms after 1100 -> MUST notify again
            nowMs = 1200;
            diagnosticBrushBus.publish({ covarianceAgeDays: 6 });
            expect(seen).toEqual([2, 4, 6]);
        } finally {
            unsub();
        }
    });

    it('evaluateStageCheckpoint reports exact Stage 5 density reduction ratio/percentage and polite/assertive aria-live (kills #131)', () => {
        const snap = baseSnapshot();

        const s5Pass = evaluateStageCheckpoint(
            5,
            { selectedChoiceId: 'VALID_MECHANISM' },
            {
                ...snap,
                mitigationPolicy: 'TIER4_PMD5_90_ADR15',
                mitigationEndHorizonDensityPerKm3: 4e-9,
                mitigationBauEndHorizonDensityPerKm3: 1e-8,
            },
        );
        expect(s5Pass.passed).toBe(true);
        expect(s5Pass.ariaLivePoliteness).toBe('polite');
        expect(s5Pass.measuredValue).toBeCloseTo(4e-9, 12);
        // 4e-9 vs 1e-8 is a 60.0% reduction (rejecting end * bau ~ 4e-17)
        expect(s5Pass.feedbackMessage).toMatch(/60(\.0)?%/);

        const s5Mis = evaluateStageCheckpoint(
            5,
            { selectedChoiceId: 'MISCONCEPTION_B' },
            {
                ...snap,
                mitigationPolicy: 'TIER4_PMD5_90_ADR15',
                mitigationEndHorizonDensityPerKm3: 4e-9,
                mitigationBauEndHorizonDensityPerKm3: 1e-8,
            },
        );
        expect(s5Mis.passed).toBe(false);
        expect(s5Mis.ariaLivePoliteness).toBe('assertive');

        // Different ratio: 2.5e-9 vs 1e-8 = 75.0% reduction
        const s5Tier3 = evaluateStageCheckpoint(
            5,
            { selectedChoiceId: 'VALID_MECHANISM' },
            {
                ...snap,
                mitigationPolicy: 'TIER3_PMD5_90_ADR5',
                mitigationEndHorizonDensityPerKm3: 2.5e-9,
                mitigationBauEndHorizonDensityPerKm3: 1e-8,
            },
        );
        expect(s5Tier3.passed).toBe(true);
        expect(s5Tier3.measuredValue).toBeCloseTo(2.5e-9, 12);
        expect(s5Tier3.feedbackMessage).toMatch(/75(\.0)?%/);
    });
});
