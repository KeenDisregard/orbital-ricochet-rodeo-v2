import { useEffect, useMemo, useRef } from 'react';
import { BarChart3 } from 'lucide-react';
import { useStore } from '../../store/useStore';
import { diagnosticBrushBus } from '../../walkthrough/diagnosticBrushBus';
import type { DiagnosticTabId } from '../../walkthrough/walkthroughEngine';
import {
    computeKingHeleLifetimeYears,
    type SolarFluxRegime
} from '../../physics/atmosphericDecay';
import {
    simulateMitigation200Yr,
    type MitigationPolicyId
} from '../../physics/mitigationEvolution200yr';
import {
    computePeakDilutionPcMax,
    estimateTleAgeRtnCovarianceKm2,
    evaluate2DBPlanePrincipalPc
} from '../../physics/collisionProbabilityBPlane';
import {
    computeSphericalShellDensity,
    projectOsculatingPhaseSpace
} from '../../physics/phaseSpaceAndDensity';
import { millionStateManager } from '../../services/millionStateManager';
import { ORB_TIER_B_RESERVE_OFFSET } from '../../physics/secularJ2GpuMirror';

const TABS: ReadonlyArray<{ id: DiagnosticTabId; label: string }> = [
    { id: 'DENSITY', label: 'Density' },
    { id: 'GABBARD', label: 'Gabbard' },
    { id: 'PC_DILUTION', label: 'Pc' },
    { id: 'MITIGATION_200YR', label: '200-yr' }
];

const POLICY_OPTIONS: ReadonlyArray<{ id: MitigationPolicyId; label: string }> = [
    { id: 'TIER0_BAU', label: 'Tier 0: BAU' },
    { id: 'NFL_DIAGNOSTIC', label: 'No Future Launches' },
    { id: 'TIER1_PMD25_90', label: 'Tier 1: PMD 25yr (90%)' },
    { id: 'TIER2_PMD5_90', label: 'Tier 2: PMD 5yr (90%)' },
    { id: 'TIER3_PMD5_90_ADR5', label: 'Tier 3: PMD 5yr + 5 ADR/yr' },
    { id: 'TIER4_PMD5_90_ADR15', label: 'Tier 4: PMD 5yr + 15 ADR/yr' }
];

export function LinkedDiagnosticPlots() {
    const activeTab = useStore((state) => state.activeDiagnosticTab);
    const setActiveTab = useStore((state) => state.setActiveDiagnosticTab);
    const solarRegime = useStore((state) => state.solarRegime);
    const setSolarRegime = useStore((state) => state.setSolarRegime);
    const mitigationPolicy = useStore((state) => state.mitigationPolicy);
    const setMitigationPolicy = useStore((state) => state.setMitigationPolicy);
    const covarianceAgeDays = useStore((state) => state.covarianceAgeDays);
    const setCovarianceAgeDays = useStore((state) => state.setCovarianceAgeDays);
    const brushedBand = useStore((state) => state.brushedAltitudeBandKm);
    const setBrushedBand = useStore((state) => state.setBrushedAltitudeBandKm);
    const activeTierBCloudCount = useStore((state) => state.activeTierBCloudCount);
    const millionPopulationActive = useStore((state) => state.millionPopulationActive);

    const densityCanvasRef = useRef<HTMLCanvasElement | null>(null);
    const gabbardCanvasRef = useRef<HTMLCanvasElement | null>(null);
    const pcCanvasRef = useRef<HTMLCanvasElement | null>(null);
    const mitigationCanvasRef = useRef<HTMLCanvasElement | null>(null);

    const bauSeries = useMemo(() => simulateMitigation200Yr('TIER0_BAU', { solarRegime }), [solarRegime]);
    const activeSeries = useMemo(
        () => simulateMitigation200Yr(mitigationPolicy, { solarRegime }),
        [mitigationPolicy, solarRegime]
    );

    // Draw 50 km altitude-density histogram
    useEffect(() => {
        if (activeTab !== 'DENSITY' || !densityCanvasRef.current) return;
        const canvas = densityCanvasRef.current;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;

        const w = canvas.width;
        const h = canvas.height;
        ctx.fillStyle = '#02040A';
        ctx.fillRect(0, 0, w, h);

        // Collect radii sample from hydrated 1M background or synthetic LEO baseline
        const sampleCount = millionStateManager.isBackgroundHydrated && millionPopulationActive
            ? Math.min(2000, millionStateManager.activeBackgroundCount)
            : 0;
        const radii = new Float64Array(sampleCount > 0 ? sampleCount : 1);
        if (sampleCount > 0) {
            const stride = Math.max(1, Math.floor(millionStateManager.activeBackgroundCount / sampleCount));
            const pF32 = millionStateManager.primaryF32;
            for (let i = 0; i < sampleCount; i++) {
                radii[i] = pF32[i * stride * 8] || 7178.135;
            }
        }
        const profile = computeSphericalShellDensity(radii, 200, 2000, 50);
        const numBins = profile.densityObjectsPerKm3.length;
        const displayBins = new Float64Array(numBins);

        let maxD = 1e-12;
        for (let i = 0; i < numBins; i++) {
            const altMid = 200 + (i + 0.5) * 50;
            const baseline =
                sampleCount > 0
                    ? profile.densityObjectsPerKm3[i]
                    : 1.5e-8 * Math.exp(-Math.pow((altMid - 825) / 170, 2)) +
                      0.6e-8 * Math.exp(-Math.pow((altMid - 540) / 80, 2)) +
                      0.4e-8 * Math.exp(-Math.pow((altMid - 1400) / 120, 2));
            displayBins[i] = baseline;
            if (baseline > maxD) maxD = baseline;
        }

        const padL = 28;
        const padR = 8;
        const padT = 14;
        const padB = 20;
        const plotW = w - padL - padR;
        const plotH = h - padT - padB;
        const barW = plotW / numBins;

        for (let i = 0; i < numBins; i++) {
            const altMin = 200 + i * 50;
            const altMax = altMin + 50;
            const inBrush =
                brushedBand !== null && altMax >= brushedBand[0] && altMin <= brushedBand[1];
            const barH = (displayBins[i] / maxD) * plotH;
            ctx.fillStyle = inBrush ? '#E69F00' : altMin >= 750 && altMax <= 1000 ? '#56B4E9' : '#009E73';
            ctx.fillRect(padL + i * barW + 0.5, padT + plotH - barH, Math.max(1, barW - 1), barH);
        }

        // Axes & labels
        ctx.fillStyle = '#F1F5F9';
        ctx.font = '10px monospace';
        ctx.fillText('50 km Shell Density (200–2000 km)', padL, 10);
        ctx.fillStyle = '#B8C4D4';
        ctx.fillText('200', padL, h - 5);
        ctx.fillText('750–1000', padL + plotW * 0.31, h - 5);
        ctx.fillText('2000 km', w - 44, h - 5);
    }, [activeTab, brushedBand, millionPopulationActive]);

    // Draw Gabbard diagram (bound elliptical 0 <= e < 1)
    useEffect(() => {
        if (activeTab !== 'GABBARD' || !gabbardCanvasRef.current) return;
        const canvas = gabbardCanvasRef.current;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;

        const w = canvas.width;
        const h = canvas.height;
        ctx.fillStyle = '#02040A';
        ctx.fillRect(0, 0, w, h);

        const padL = 32;
        const padR = 8;
        const padT = 14;
        const padB = 20;
        const plotW = w - padL - padR;
        const plotH = h - padT - padB;

        const minPeriod = 85;
        const maxPeriod = 125;
        const minAlt = 200;
        const maxAlt = 2000;

        const toX = (pMin: number) => padL + ((pMin - minPeriod) / (maxPeriod - minPeriod)) * plotW;
        const toY = (altKm: number) => padT + plotH - ((altKm - minAlt) / (maxAlt - minAlt)) * plotH;

        ctx.strokeStyle = 'rgba(184,196,212,0.22)';
        ctx.strokeRect(padL, padT, plotW, plotH);

        const count = Math.min(250, activeTierBCloudCount);
        if (count > 0) {
            const pF32 = millionStateManager.primaryF32;
            const slotStart = millionStateManager.isBackgroundHydrated ? ORB_TIER_B_RESERVE_OFFSET : 0;
            for (let i = 0; i < count; i++) {
                const idx = (slotStart + i) * 8;
                const aKm = pF32[idx];
                const ecc = pF32[idx + 1];
                if (!Number.isFinite(aKm) || !Number.isFinite(ecc) || ecc < 0 || ecc >= 1) continue;
                const proj = projectOsculatingPhaseSpace([aKm, 0, 0], [0, Math.sqrt(398600.8 / aKm), 0]);
                if (proj.classification !== 'BOUND_ELLIPTICAL' || proj.periodMin === null) continue;
                const ha = aKm * (1 + ecc) - 6378.135;
                const hp = aKm * (1 - ecc) - 6378.135;
                const period = (2 * Math.PI / 60) * Math.sqrt((aKm * aKm * aKm) / 398600.8);
                const x = toX(period);
                ctx.fillStyle = '#D55E00'; // Apogee
                ctx.fillRect(x - 1.5, toY(ha) - 1.5, 3, 3);
                ctx.fillStyle = '#56B4E9'; // Perigee
                ctx.fillRect(x - 1.5, toY(hp) - 1.5, 3, 3);
            }
        } else {
            // Reference Gabbard X-pattern guide
            ctx.fillStyle = '#B8C4D4';
            ctx.font = '10px monospace';
            ctx.fillText('Trigger breakup preset to populate', padL + 10, padT + plotH * 0.5);
        }

        ctx.fillStyle = '#F1F5F9';
        ctx.font = '10px monospace';
        ctx.fillText('Gabbard (Apogee #D55E00 / Perigee #56B4E9)', padL, 10);
        ctx.fillStyle = '#B8C4D4';
        ctx.fillText('85m', padL, h - 5);
        ctx.fillText('125m', w - 32, h - 5);
    }, [activeTab, activeTierBCloudCount]);

    // Draw Alfano Pc dilution curve
    useEffect(() => {
        if (activeTab !== 'PC_DILUTION' || !pcCanvasRef.current) return;
        const canvas = pcCanvasRef.current;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;

        const w = canvas.width;
        const h = canvas.height;
        ctx.fillStyle = '#02040A';
        ctx.fillRect(0, 0, w, h);

        const padL = 32;
        const padR = 8;
        const padT = 14;
        const padB = 20;
        const plotW = w - padL - padR;
        const plotH = h - padT - padB;

        ctx.strokeStyle = 'rgba(184,196,212,0.22)';
        ctx.strokeRect(padL, padT, plotW, plotH);

        const maxAge = 30;
        const samples = 60;
        const pts: Array<{ x: number; pc: number }> = [];
        let maxPc = 1e-6;
        for (let i = 0; i <= samples; i++) {
            const age = (i / samples) * maxAge;
            const cov = estimateTleAgeRtnCovarianceKm2('LEO', age);
            const sx = Math.sqrt(Math.max(cov[1][1], 1e-12));
            const sy = Math.sqrt(Math.max(cov[0][0], 1e-12));
            const res = evaluate2DBPlanePrincipalPc(0.15, 0.0, sx, sy, 0.015);
            pts.push({ x: age, pc: res.pc });
            if (res.pc > maxPc) maxPc = res.pc;
        }

        ctx.beginPath();
        ctx.strokeStyle = '#56B4E9';
        ctx.lineWidth = 1.5;
        pts.forEach((pt, idx) => {
            const px = padL + (pt.x / maxAge) * plotW;
            const py = padT + plotH - (pt.pc / maxPc) * plotH;
            if (idx === 0) ctx.moveTo(px, py);
            else ctx.lineTo(px, py);
        });
        ctx.stroke();

        // Current age marker
        const curCov = estimateTleAgeRtnCovarianceKm2('LEO', covarianceAgeDays);
        const curSx = Math.sqrt(Math.max(curCov[1][1], 1e-12));
        const curSy = Math.sqrt(Math.max(curCov[0][0], 1e-12));
        const curDil = computePeakDilutionPcMax(0.15, 0.0, curSx, curSy, 0.015);
        const markerX = padL + (Math.min(maxAge, covarianceAgeDays) / maxAge) * plotW;
        ctx.strokeStyle = curDil.isDiluted ? '#D55E00' : '#009E73';
        ctx.beginPath();
        ctx.moveTo(markerX, padT);
        ctx.lineTo(markerX, padT + plotH);
        ctx.stroke();

        ctx.fillStyle = '#F1F5F9';
        ctx.font = '10px monospace';
        ctx.fillText(`Pc vs TLE Age (${curDil.isDiluted ? 'DILUTED' : 'NOMINAL'})`, padL, 10);
        ctx.fillStyle = '#B8C4D4';
        ctx.fillText('0d', padL, h - 5);
        ctx.fillText('30d', w - 24, h - 5);
    }, [activeTab, covarianceAgeDays]);

    // Draw 200-yr mitigation sparkline
    useEffect(() => {
        if (activeTab !== 'MITIGATION_200YR' || !mitigationCanvasRef.current) return;
        const canvas = mitigationCanvasRef.current;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;

        const w = canvas.width;
        const h = canvas.height;
        ctx.fillStyle = '#02040A';
        ctx.fillRect(0, 0, w, h);

        const padL = 32;
        const padR = 8;
        const padT = 14;
        const padB = 20;
        const plotW = w - padL - padR;
        const plotH = h - padT - padB;

        ctx.strokeStyle = 'rgba(184,196,212,0.22)';
        ctx.strokeRect(padL, padT, plotW, plotH);

        let maxN = 1;
        for (let i = 0; i < bauSeries.totalLeoObjectsSeries.length; i++) {
            maxN = Math.max(maxN, bauSeries.totalLeoObjectsSeries[i], activeSeries.totalLeoObjectsSeries[i]);
        }

        const drawCurve = (series: Float64Array, color: string) => {
            ctx.beginPath();
            ctx.strokeStyle = color;
            ctx.lineWidth = 1.6;
            const n = series.length;
            for (let i = 0; i < n; i += 4) {
                const px = padL + (i / (n - 1)) * plotW;
                const py = padT + plotH - (series[i] / maxN) * plotH;
                if (i === 0) ctx.moveTo(px, py);
                else ctx.lineTo(px, py);
            }
            ctx.stroke();
        };

        drawCurve(bauSeries.totalLeoObjectsSeries, '#D55E00');
        drawCurve(activeSeries.totalLeoObjectsSeries, '#009E73');

        ctx.fillStyle = '#F1F5F9';
        ctx.font = '10px monospace';
        ctx.fillText('200-yr LEO (BAU #D55E00 vs Policy #009E73)', padL, 10);
        ctx.fillStyle = '#B8C4D4';
        ctx.fillText('0 yr', padL, h - 5);
        ctx.fillText('200 yr', w - 38, h - 5);
    }, [activeTab, bauSeries, activeSeries]);

    const handleDensityClick = () => {
        const nextBand: readonly [number, number] | null =
            brushedBand && brushedBand[0] === 750 && brushedBand[1] === 1000 ? null : [750, 1000];
        setBrushedBand(nextBand);
        diagnosticBrushBus.publish({ hoverAltitudeBandKm: nextBand });
    };

    const lifetime477 = computeKingHeleLifetimeYears(477.5, 50, solarRegime);

    return (
        <section className="diagnostic-rail" data-testid="diagnostic-rail" aria-label="Linked Diagnostic Plots">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '4px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '5px', fontSize: '11px', fontWeight: 700, color: 'var(--accent-primary)' }}>
                    <BarChart3 size={13} />
                    <span>DIAGNOSTICS</span>
                </div>
                <div style={{ display: 'flex', gap: '3px' }}>
                    {TABS.map((t) => (
                        <button
                            key={t.id}
                            type="button"
                            className={`btn ${activeTab === t.id ? 'btn-primary active' : ''}`}
                            data-testid={`diagnostic-tab-${t.id}`}
                            style={{ padding: '2px 5px', fontSize: '9.5px' }}
                            onClick={() => setActiveTab(t.id)}
                        >
                            {t.label}
                        </button>
                    ))}
                </div>
            </div>

            {activeTab === 'DENSITY' && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '5px' }}>
                    <canvas
                        ref={densityCanvasRef}
                        data-testid="spatial-density-canvas"
                        width={260}
                        height={110}
                        style={{ width: '100%', height: 'auto', borderRadius: '3px', cursor: 'pointer', border: '1px solid var(--border-subtle)' }}
                        onClick={handleDensityClick}
                        title="Click to brush 750–1,000 km critical corridor"
                    />
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px', fontSize: '10px' }}>
                        <label htmlFor="solar-regime-select" style={{ color: 'var(--text-secondary)' }}>Solar Flux:</label>
                        <select
                            id="solar-regime-select"
                            data-testid="solar-regime-select"
                            value={solarRegime}
                            onChange={(e) => {
                                const next = e.target.value as SolarFluxRegime;
                                setSolarRegime(next);
                                diagnosticBrushBus.publish({ solarRegime: next });
                            }}
                            style={{ background: 'var(--bg-input)', color: 'var(--text-primary)', border: '1px solid var(--border-subtle)', fontSize: '10px', padding: '2px 4px', borderRadius: '3px' }}
                        >
                            <option value="LOW">LOW (F10.7=70)</option>
                            <option value="MODERATE">MODERATE (F10.7=140)</option>
                            <option value="HIGH">HIGH (F10.7=220)</option>
                        </select>
                        <button
                            type="button"
                            className="btn"
                            style={{ padding: '2px 5px', fontSize: '9px' }}
                            onClick={handleDensityClick}
                        >
                            {brushedBand ? 'Clear' : '750–1k'}
                        </button>
                    </div>
                    <div className="monospace" style={{ fontSize: '9.5px', color: 'var(--text-secondary)' }}>
                        477.5 km drag lifetime: {lifetime477.toFixed(2)} yr ({solarRegime})
                    </div>
                </div>
            )}

            {activeTab === 'GABBARD' && (
                <canvas
                    ref={gabbardCanvasRef}
                    data-testid="gabbard-canvas"
                    width={260}
                    height={110}
                    style={{ width: '100%', height: 'auto', borderRadius: '3px', border: '1px solid var(--border-subtle)' }}
                />
            )}

            {activeTab === 'PC_DILUTION' && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '5px' }}>
                    <canvas
                        ref={pcCanvasRef}
                        data-testid="pc-dilution-canvas"
                        width={260}
                        height={110}
                        style={{ width: '100%', height: 'auto', borderRadius: '3px', border: '1px solid var(--border-subtle)' }}
                    />
                    <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: '10px', color: 'var(--text-secondary)' }}>
                        <span>Cov Age: {covarianceAgeDays.toFixed(1)} d</span>
                        <input
                            type="range"
                            data-testid="covariance-age-slider"
                            min={0}
                            max={30}
                            step={0.5}
                            value={covarianceAgeDays}
                            onChange={(e) => {
                                const days = Number(e.target.value);
                                setCovarianceAgeDays(days);
                                diagnosticBrushBus.publish({ covarianceAgeDays: days });
                            }}
                            style={{ width: '130px' }}
                        />
                    </label>
                </div>
            )}

            {activeTab === 'MITIGATION_200YR' && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '5px' }}>
                    <canvas
                        ref={mitigationCanvasRef}
                        data-testid="mitigation-200yr-canvas"
                        width={260}
                        height={110}
                        style={{ width: '100%', height: 'auto', borderRadius: '3px', border: '1px solid var(--border-subtle)' }}
                    />
                    <select
                        data-testid="mitigation-policy-select"
                        aria-label="Mitigation Policy Tier"
                        value={mitigationPolicy}
                        onChange={(e) => {
                            const next = e.target.value as MitigationPolicyId;
                            setMitigationPolicy(next);
                            diagnosticBrushBus.publish({ mitigationPolicy: next });
                        }}
                        style={{ background: 'var(--bg-input)', color: 'var(--text-primary)', border: '1px solid var(--border-subtle)', fontSize: '10px', padding: '3px 5px', borderRadius: '3px' }}
                    >
                        {POLICY_OPTIONS.map((opt) => (
                            <option key={opt.id} value={opt.id}>{opt.label}</option>
                        ))}
                    </select>
                </div>
            )}
        </section>
    );
}
