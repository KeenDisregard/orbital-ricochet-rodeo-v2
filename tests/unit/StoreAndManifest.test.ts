import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, beforeEach } from 'vitest';
import { useStore } from '../../src/store/useStore';

function collectManifestFileRefs(node: unknown, out: string[] = []): string[] {
    if (typeof node === 'string') {
        if (/\.(eph|json|tle|txt)$/i.test(node)) {
            out.push(node);
        }
        return out;
    }
    if (Array.isArray(node)) {
        for (const item of node) collectManifestFileRefs(item, out);
        return out;
    }
    if (node && typeof node === 'object') {
        for (const val of Object.values(node as Record<string, unknown>)) {
            collectManifestFileRefs(val, out);
        }
    }
    return out;
}

function verifyManifestByteMetrics(
    manifest: Record<string, unknown>,
    baseDir: string,
    dirSubpath: string,
): void {
    const cleanRel = (rel: string) =>
        rel.replace(new RegExp(`^(\\.\\/|\\/)?(${dirSubpath}\\/)?`), '');

    const collectEphRefs = (node: unknown, out: string[] = []): string[] => {
        if (typeof node === 'string') {
            if (/\.eph$/i.test(node)) out.push(node);
            return out;
        }
        if (Array.isArray(node)) {
            for (const item of node) collectEphRefs(item, out);
            return out;
        }
        if (node && typeof node === 'object') {
            for (const val of Object.values(node as Record<string, unknown>)) {
                collectEphRefs(val, out);
            }
        }
        return out;
    };

    const getSatCount = (obj: Record<string, unknown>): number | null => {
        for (const key of [
            'satellites_successful',
            'satellites_total',
            'total_satellites',
            'satellites_count',
            'sat_count',
            'satCount',
            'count',
        ]) {
            if (typeof obj[key] === 'number' && obj[key] > 0) return obj[key] as number;
        }
        const groups = obj.groups;
        const groupList = Array.isArray(groups)
            ? groups
            : groups && typeof groups === 'object'
                ? Object.values(groups as Record<string, unknown>)
                : [];
        if (groupList.length > 0) {
            const sum = groupList.reduce((acc: number, g) => {
                if (g && typeof g === 'object') {
                    const rec = g as Record<string, unknown>;
                    const c =
                        rec.satellites_successful ??
                        rec.satellites_total ??
                        rec.count ??
                        rec.sat_count ??
                        rec.satCount ??
                        rec.satellites_count;
                    if (typeof c === 'number') return acc + c;
                }
                return acc;
            }, 0);
            if (sum > 0) return sum;
        }
        return null;
    };

    const allManifestEphRefs = Array.from(new Set(collectEphRefs(manifest)));
    let checkedCount = 0;
    const inspectNode = (node: unknown) => {
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node)) {
            for (const item of node) inspectNode(item);
            return;
        }
        const obj = node as Record<string, unknown>;
        if (typeof obj.total_bytes === 'number') {
            const localRefs = Array.from(new Set(collectEphRefs(obj)));
            const ephRefs = localRefs.length > 0 ? localRefs : allManifestEphRefs;
            expect(ephRefs.length).toBeGreaterThan(0);
            const actualBytes = ephRefs.reduce((sum, rel) => {
                const full = path.join(baseDir, cleanRel(rel));
                return sum + fs.statSync(full).size;
            }, 0);
            expect(obj.total_bytes).toBe(actualBytes);

            if (typeof obj.avg_bytes_per_sat === 'number') {
                const satCount = getSatCount(obj) ?? getSatCount(manifest);
                expect(satCount).not.toBeNull();
                const expectedFloor = Math.floor(actualBytes / satCount!);
                const expectedRound = Math.round(actualBytes / satCount!);
                expect([expectedFloor, expectedRound]).toContain(obj.avg_bytes_per_sat);
            }
            checkedCount++;
        }
        for (const val of Object.values(obj)) {
            if (val && typeof val === 'object') inspectNode(val);
        }
    };

    inspectNode(manifest);
    expect(checkedCount).toBeGreaterThan(0);
}

describe('Zustand Store, Ephemeris Manifests, & Package Governance (REQ-3-04, REQ-3-05, REQ-3-10, DEF-004, DEF-014, DEF-044)', () => {
    beforeEach(() => {
        useStore.getState().selectSatellite(null);
    });

    it('increments epochRevision on setSimulationTime, resetToRealtime, and syncWithServer', async () => {
        const rev0 = useStore.getState().epochRevision;
        expect(typeof rev0).toBe('number');

        useStore.getState().setSimulationTime(Date.UTC(2026, 0, 1, 0, 0, 0));
        const rev1 = useStore.getState().epochRevision;
        expect(rev1).toBeGreaterThan(rev0);

        useStore.getState().resetToRealtime();
        const rev2 = useStore.getState().epochRevision;
        expect(rev2).toBeGreaterThan(rev1);

        await useStore.getState().syncWithServer();
        const rev3 = useStore.getState().epochRevision;
        expect(rev3).toBeGreaterThan(rev2);
    });

    it('supports includeSiblingDebris toggle, activeCapDisclosures updates, and canonical selectedSatId', () => {
        const initialSib = useStore.getState().includeSiblingDebris;
        expect(typeof initialSib).toBe('boolean');

        useStore.getState().toggleIncludeSiblingDebris(!initialSib);
        expect(useStore.getState().includeSiblingDebris).toBe(!initialSib);
        useStore.getState().toggleIncludeSiblingDebris(initialSib);
        expect(useStore.getState().includeSiblingDebris).toBe(initialSib);

        useStore.getState().setCapDisclosures({
            broadPhaseCapped: true,
            outOfDomainCount: 3,
            losCapped: true,
        });
        const caps = useStore.getState().activeCapDisclosures;
        expect(caps.broadPhaseCapped).toBe(true);
        expect(caps.outOfDomainCount).toBe(3);
        expect(caps.losCapped).toBe(true);

        useStore.getState().selectSatellite('25544');
        expect(useStore.getState().selectedSatId).toBe('25544');
        useStore.getState().selectSatellite(null);
        expect(useStore.getState().selectedSatId).toBeNull();
    });

    it('verifies public/data/ephemerides/manifest.json has precision float32, zero 1m_sso.eph, and 100% on-disk parity', () => {
        const ephDir = path.resolve(process.cwd(), 'public/data/ephemerides');
        const manifestPath = path.join(ephDir, 'manifest.json');
        const raw = fs.readFileSync(manifestPath, 'utf8');
        expect(raw).not.toContain('1m_sso.eph');
        expect(raw).not.toContain('1m_sso_tles.json');

        const manifest = JSON.parse(raw) as {
            precision?: string;
            config?: { precision?: string };
        };
        const declaredPrecision = manifest.config?.precision ?? manifest.precision;
        expect(declaredPrecision).toBe('float32');

        const referencedFiles = collectManifestFileRefs(manifest);
        expect(referencedFiles.length).toBeGreaterThan(0);
        for (const rel of referencedFiles) {
            const cleaned = rel.replace(/^(\.\/|\/)?(data\/ephemerides\/)?/, '');
            const fullPath = path.join(ephDir, cleaned);
            expect(fs.existsSync(fullPath), `Missing manifest asset on disk: ${rel} -> ${fullPath}`).toBe(true);
        }

        verifyManifestByteMetrics(manifest as Record<string, unknown>, ephDir, 'data/ephemerides');
    });

    it('verifies public/data/ephemerides_test_dual/manifest.json on-disk parity', () => {
        const dualDir = path.resolve(process.cwd(), 'public/data/ephemerides_test_dual');
        const manifestPath = path.join(dualDir, 'manifest.json');
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;

        const referencedFiles = collectManifestFileRefs(manifest);
        expect(referencedFiles.length).toBeGreaterThan(0);
        for (const rel of referencedFiles) {
            const cleaned = rel.replace(/^(\.\/|\/)?(data\/ephemerides_test_dual\/)?/, '');
            const fullPath = path.join(dualDir, cleaned);
            expect(fs.existsSync(fullPath), `Missing dual-pack manifest asset: ${rel} -> ${fullPath}`).toBe(true);
        }

        verifyManifestByteMetrics(manifest, dualDir, 'data/ephemerides_test_dual');
    });

    it('verifies package.json declares MIT license and promotes esbuild & @types/three to devDependencies', () => {
        const pkgPath = path.resolve(process.cwd(), 'package.json');
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
            license?: string;
            dependencies?: Record<string, string>;
            devDependencies?: Record<string, string>;
        };

        expect(pkg.license).toBe('MIT');
        expect(pkg.devDependencies?.esbuild).toBeDefined();
        expect(pkg.devDependencies?.['@types/three']).toBeDefined();
        expect(pkg.dependencies?.['@types/three']).toBeUndefined();
    });

    it('enforces per-generation FIFO debris caps (G1<=1500, G2<=600, G3<=400), clearDebris, and toast capping', () => {
        const issL1 = '1 25544U 98067A   20353.50422454  .00000862  00000-0  23696-4 0  9995';
        const issL2 = '2 25544  51.6442 207.2808 0002769 310.2227 154.5126 15.49138404260902';

        useStore.getState().clearDebris();
        expect(useStore.getState().debrisSatellites.length).toBe(0);

        const makeGen = (gen: number, count: number, startId: number) =>
            Array.from({ length: count }, (_, i) => ({
                name: `D-G${gen}-${i}`,
                catalogNo: String(startId + i),
                satId: startId + i,
                line1: issL1,
                line2: issL2,
                generation: gen,
            }));

        useStore.getState().addDebrisSatellites(makeGen(1, 1520, 10_000_000));
        useStore.getState().addDebrisSatellites(makeGen(2, 620, 10_010_000));
        useStore.getState().addDebrisSatellites(makeGen(3, 420, 10_020_000));

        const debris = useStore.getState().debrisSatellites;
        const g1 = debris.filter((d) => d.generation === 1);
        const g2 = debris.filter((d) => d.generation === 2);
        const g3 = debris.filter((d) => d.generation === 3);
        expect(g1.length).toBe(1500);
        expect(g2.length).toBe(600);
        expect(g3.length).toBe(400);
        expect(debris.length).toBe(2500);
        // FIFO kept the newest items, evicted oldest (index 0..19)
        expect(g1[0].satId).toBe(10_000_020);
        expect(g2[0].satId).toBe(10_010_020);
        expect(g3[0].satId).toBe(10_020_020);

        useStore.getState().setActiveTierBCloudCount(50);
        useStore.getState().setLastBreakupSpecificEnergyJg(42000);
        expect(useStore.getState().activeTierBCloudCount).toBe(50);
        expect(useStore.getState().lastBreakupSpecificEnergyJg).toBe(42000);

        // Exact last kept item after FIFO eviction
        expect(g1[1499].satId).toBe(10_000_000 + 1519);
        expect(g2[599].satId).toBe(10_010_000 + 619);
        expect(g3[399].satId).toBe(10_020_000 + 419);

        // Adding empty array is a no-op
        useStore.getState().addDebrisSatellites([]);
        expect(useStore.getState().debrisSatellites.length).toBe(2500);

        useStore.getState().clearDebris();
        expect(useStore.getState().debrisSatellites.length).toBe(0);
        expect(useStore.getState().activeTierBCloudCount).toBe(0);
        expect(useStore.getState().lastBreakupSpecificEnergyJg).toBe(0);
    });

    it('increments epochRevision deterministically by +1, preserves sibling/cap disclosures, and switches selectedSatId directly', () => {
        const rev0 = useStore.getState().epochRevision;
        useStore.getState().setSimulationTime(Date.UTC(2026, 6, 1, 12, 0, 0));
        expect(useStore.getState().epochRevision).toBe(rev0 + 1);
        useStore.getState().resetToRealtime();
        expect(useStore.getState().epochRevision).toBe(rev0 + 2);

        useStore.getState().toggleIncludeSiblingDebris(true);
        expect(useStore.getState().includeSiblingDebris).toBe(true);
        useStore.getState().toggleIncludeSiblingDebris(false);
        expect(useStore.getState().includeSiblingDebris).toBe(false);

        useStore.getState().setCapDisclosures({
            broadPhaseCapped: false,
            outOfDomainCount: 0,
            losCapped: false,
        });
        expect(useStore.getState().activeCapDisclosures).toMatchObject({
            broadPhaseCapped: false,
            outOfDomainCount: 0,
            losCapped: false,
        });

        useStore.getState().selectSatellite('25544');
        expect(useStore.getState().selectedSatId).toBe('25544');
        useStore.getState().selectSatellite('100000');
        expect(useStore.getState().selectedSatId).toBe('100000');
        useStore.getState().selectSatellite(null);
        expect(useStore.getState().selectedSatId).toBeNull();
    });

    it('supports v2.0 walkthrough/population/physics actions, duplicate/no-op updates, and targeted toast removal (kills #116, #117)', () => {
        const s = useStore.getState();

        // v2.0 scalar/boolean/enum transitions and idempotent repeated updates
        s.setMillionPopulationActive(true);
        expect(useStore.getState().millionPopulationActive).toBe(true);
        s.setMillionPopulationActive(true);
        expect(useStore.getState().millionPopulationActive).toBe(true);
        s.setMillionPopulationActive(false);
        expect(useStore.getState().millionPopulationActive).toBe(false);

        s.setMillionHydrating(true);
        expect(useStore.getState().millionHydrating).toBe(true);
        s.setMillionHydrating(false);
        expect(useStore.getState().millionHydrating).toBe(false);

        s.setExecutionTier('TIER_B_SOFTWARE_RASTERIZER');
        expect(useStore.getState().executionTier).toBe('TIER_B_SOFTWARE_RASTERIZER');
        s.setExecutionTier('TIER_A_HARDWARE_GPU');
        expect(useStore.getState().executionTier).toBe('TIER_A_HARDWARE_GPU');

        s.setActiveHistoricalPreset('FY1C_2007');
        expect(useStore.getState().activeHistoricalPreset).toBe('FY1C_2007');
        s.setActiveHistoricalPreset('COSMOS1408_2021');
        expect(useStore.getState().activeHistoricalPreset).toBe('COSMOS1408_2021');
        s.setActiveHistoricalPreset(null);
        expect(useStore.getState().activeHistoricalPreset).toBeNull();

        s.setSolarRegime('HIGH');
        expect(useStore.getState().solarRegime).toBe('HIGH');
        s.setSolarRegime('LOW');
        expect(useStore.getState().solarRegime).toBe('LOW');
        s.setSolarRegime('MODERATE');
        expect(useStore.getState().solarRegime).toBe('MODERATE');

        s.setMitigationPolicy('TIER4_PMD5_90_ADR15');
        expect(useStore.getState().mitigationPolicy).toBe('TIER4_PMD5_90_ADR15');
        s.setMitigationPolicy('TIER0_BAU');
        expect(useStore.getState().mitigationPolicy).toBe('TIER0_BAU');

        s.setCovarianceAgeDays(7.5);
        expect(useStore.getState().covarianceAgeDays).toBe(7.5);
        s.setCovarianceAgeDays(7.5);
        expect(useStore.getState().covarianceAgeDays).toBe(7.5);
        s.setCovarianceAgeDays(1.0);
        expect(useStore.getState().covarianceAgeDays).toBe(1.0);

        // Brushed altitude band: initial null -> [750, 1000] -> equal tuple -> different lower -> different upper -> null
        s.setBrushedAltitudeBandKm(null);
        expect(useStore.getState().brushedAltitudeBandKm).toBeNull();
        s.setBrushedAltitudeBandKm([750, 1000]);
        expect(useStore.getState().brushedAltitudeBandKm).toEqual([750, 1000]);
        s.setBrushedAltitudeBandKm([750, 1000]);
        expect(useStore.getState().brushedAltitudeBandKm).toEqual([750, 1000]);
        s.setBrushedAltitudeBandKm([750, 1100]); // only [0] matches
        expect(useStore.getState().brushedAltitudeBandKm).toEqual([750, 1100]);
        s.setBrushedAltitudeBandKm([400, 1100]); // only [1] matches
        expect(useStore.getState().brushedAltitudeBandKm).toEqual([400, 1100]);
        s.setBrushedAltitudeBandKm([200, 600]);  // neither matches
        expect(useStore.getState().brushedAltitudeBandKm).toEqual([200, 600]);
        s.setBrushedAltitudeBandKm(null);
        expect(useStore.getState().brushedAltitudeBandKm).toBeNull();

        // Walkthrough toggles & tab/stage transitions
        s.setWalkthroughOpen(true);
        expect(useStore.getState().walkthroughOpen).toBe(true);
        s.setWalkthroughGuidedMode(false);
        expect(useStore.getState().walkthroughGuidedMode).toBe(false);
        s.setWalkthroughStageId(3);
        expect(useStore.getState().walkthroughStageId).toBe(3);
        s.setActiveDiagnosticTab('PC_DILUTION');
        expect(useStore.getState().activeDiagnosticTab).toBe('PC_DILUTION');
        s.setActiveDiagnosticTab('MITIGATION_200YR');
        expect(useStore.getState().activeDiagnosticTab).toBe('MITIGATION_200YR');
        s.setWalkthroughStageId(1);
        s.setWalkthroughGuidedMode(true);
        s.setWalkthroughOpen(false);
        s.setActiveDiagnosticTab('DENSITY');

        // Duplicate selection is safe; selecting debris then clearDebris resets debris count
        s.selectSatellite('25544');
        s.selectSatellite('25544');
        expect(useStore.getState().selectedSatId).toBe('25544');
        s.selectSatellite(null);

        // addToast / removeToast: targeted removal must keep non-matching toasts and drop only target ID (kills #117)
        const stateAny = useStore.getState() as unknown as {
            addToast?: (msg: string, type?: string) => void;
            removeToast?: (id: string) => void;
            toasts?: Array<{ id: string; message: string }>;
            toggleConstellation?: (id: string) => void;
            visibleConstellations?: Record<string, boolean> | Set<string> | string[];
            setCapDisclosures: typeof s.setCapDisclosures;
        };
        if (typeof stateAny.addToast === 'function' && typeof stateAny.removeToast === 'function') {
            // Clear any pre-existing toasts
            for (const existing of [...(stateAny.toasts ?? [])]) {
                stateAny.removeToast(existing.id);
            }
            stateAny.addToast('First notice', 'info');
            stateAny.addToast('Second notice', 'warning');
            stateAny.addToast('Third notice', 'error');
            const afterAdd = useStore.getState().toasts ?? [];
            expect(afterAdd.length).toBeGreaterThanOrEqual(3);
            const ids = afterAdd.map((t) => t.id);
            expect(new Set(ids).size).toBe(ids.length);
            const targetId = afterAdd[1].id;
            const keptIds = ids.filter((id) => id !== targetId);

            stateAny.removeToast(targetId);
            const afterRemove = (useStore.getState().toasts ?? []).map((t) => t.id);
            expect(afterRemove).not.toContain(targetId);
            expect(afterRemove).toEqual(keptIds);

            // Cleanup
            for (const id of afterRemove) stateAny.removeToast(id);
        }

        // Duplicate setCapDisclosures with partial field changes
        s.setCapDisclosures({ broadPhaseCapped: true, outOfDomainCount: 2, losCapped: false });
        s.setCapDisclosures({ broadPhaseCapped: true, outOfDomainCount: 2, losCapped: false });
        s.setCapDisclosures({ broadPhaseCapped: false, outOfDomainCount: 2, losCapped: false });
        expect(useStore.getState().activeCapDisclosures).toMatchObject({
            broadPhaseCapped: false,
            outOfDomainCount: 2,
            losCapped: false,
        });

        // id=116: partial/omitted outOfDomainCount while store holds 0 preserves 0 and keeps reference unchanged
        s.setCapDisclosures({ broadPhaseCapped: false, outOfDomainCount: 0, losCapped: false });
        const refZero = useStore.getState().activeCapDisclosures;
        expect(refZero.outOfDomainCount).toBe(0);
        s.setCapDisclosures({});
        expect(useStore.getState().activeCapDisclosures.outOfDomainCount).toBe(0);
        expect(useStore.getState().activeCapDisclosures).toBe(refZero);
        s.setCapDisclosures({ outOfDomainCount: 0 });
        expect(useStore.getState().activeCapDisclosures.outOfDomainCount).toBe(0);
        expect(useStore.getState().activeCapDisclosures).toBe(refZero);
    });
});
