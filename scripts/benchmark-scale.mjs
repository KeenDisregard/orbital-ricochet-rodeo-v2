import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const REPO_ROOT = process.cwd();
const TEMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'orr-bench-'));
const BUNDLE_PATH = path.join(TEMP_DIR, 'bench-bundle.mjs');
const SKIP_GO = process.argv.includes('--skip-go');
const REQUIRE_TIER_A = process.argv.includes('--require-tier-a');
const REQUIRE_TIER_B = process.argv.includes('--require-tier-b');
const ALLOW_ADVISORY_SHARED_CI = process.argv.includes('--allow-advisory-shared-ci');
const FAIL_ON_SLA_MISS = REQUIRE_TIER_A || REQUIRE_TIER_B || !ALLOW_ADVISORY_SHARED_CI;
const SLA_FAILURES = [];
const BENCH_EPOCH_MS = Date.UTC(2026, 11, 18, 0, 0, 0);
const ALPHA5_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ';

function seededFloat(seed) {
    let a = seed >>> 0;
    return () => {
        a |= 0;
        a = (a + 0x6D2B79F5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function tleChecksum(lineWithoutChecksum) {
    let sum = 0;
    for (let i = 0; i < lineWithoutChecksum.length; i++) {
        const c = lineWithoutChecksum.charCodeAt(i);
        if (c >= 48 && c <= 57) sum += c - 48;
        else if (c === 45) sum += 1;
    }
    return String(sum % 10);
}

function formatCatalogId5(noradId) {
    if (noradId <= 0 || noradId > 339999) return '00000';
    if (noradId <= 99999) return String(noradId).padStart(5, '0');
    const prefixIdx = Math.floor(noradId / 10000) - 10;
    const suffix = String(noradId % 10000).padStart(4, '0');
    return `${ALPHA5_ALPHABET[prefixIdx]}${suffix}`;
}

function normalizePairForSatelliteJs(line1, line2) {
    const normalizeLine = (line) => {
        const token5 = line.slice(2, 7);
        if (/^[A-Za-z]/.test(token5)) {
            const body = line.slice(0, 2) + '00000' + line.slice(7, 68);
            return body + tleChecksum(body);
        }
        return line;
    };
    return [normalizeLine(line1), normalizeLine(line2)];
}

function parseGoDurationSeconds(durStr) {
    let totalSec = 0;
    const tokenRe = /(\d+(?:\.\d+)?)(h|ms|µs|μs|us|ns|m|s)/g;
    let match;
    while ((match = tokenRe.exec(durStr)) !== null) {
        const value = Number(match[1]);
        const unit = match[2];
        if (!Number.isFinite(value)) return NaN;
        if (unit === 'h') totalSec += value * 3600;
        else if (unit === 'm') totalSec += value * 60;
        else if (unit === 's') totalSec += value;
        else if (unit === 'ms') totalSec += value * 1e-3;
        else if (unit === 'µs' || unit === 'μs' || unit === 'us') totalSec += value * 1e-6;
        else if (unit === 'ns') totalSec += value * 1e-9;
    }
    return totalSec > 0 ? totalSec : NaN;
}

function parseGoPureSgp4Seconds(stdoutText) {
    const match = /\[float32\]\s+Done\s+&\s+written\s+.*?\s+in\s+([0-9.a-zA-Zµμ]+)/i.exec(stdoutText);
    if (!match) return NaN;
    return parseGoDurationSeconds(match[1]);
}

function generateCircularShellStateVectors(count) {
    const positions = new Float64Array(count * 3);
    const velocities = new Float64Array(count * 3);
    const rand = seededFloat(20261218);
    const MU = 398600.8;

    for (let i = 0; i < count; i++) {
        // Distribute across 6,850..8,400 km orbital shells (LEO + lower MEO)
        const r = 6850 + (i % 16) * 95 + rand() * 40;
        const theta = rand() * Math.PI * 2;
        const cosPhi = rand() * 2 - 1;
        const sinPhi = Math.sqrt(Math.max(0, 1 - cosPhi * cosPhi));

        const x = r * sinPhi * Math.cos(theta);
        const y = r * sinPhi * Math.sin(theta);
        const z = r * cosPhi;

        const base = i * 3;
        positions[base] = x;
        positions[base + 1] = y;
        positions[base + 2] = z;

        // Tangent circular orbital speed
        const vMag = Math.sqrt(MU / r);
        const vxRaw = -y;
        const vyRaw = x;
        const vzRaw = (rand() - 0.5) * 0.4 * r;
        const norm = Math.sqrt(vxRaw * vxRaw + vyRaw * vyRaw + vzRaw * vzRaw) || 1;
        velocities[base] = (vxRaw / norm) * vMag;
        velocities[base + 1] = (vyRaw / norm) * vMag;
        velocities[base + 2] = (vzRaw / norm) * vMag;
    }

    return { positions, velocities };
}

function generateSyntheticBenchTLEs(count, baseId = 100000) {
    const tles = new Array(count);
    const l1Tail = 'U 26001A   26352.00000000  .00000000  00000-0  10000-4 0  999';
    const l2Tail = '  53.0000 120.0000 0005000  90.0000 180.0000 15.1000000000001';
    for (let i = 0; i < count; i++) {
        const id = baseId + i;
        const id5 = formatCatalogId5(id);
        const body1 = `1 ${id5}${l1Tail}`;
        const body2 = `2 ${id5}${l2Tail}`;
        tles[i] = {
            name: `BENCH-${id}`,
            line1: body1 + tleChecksum(body1),
            line2: body2 + tleChecksum(body2),
            satId: id,
            catalogNo: String(id),
            constellationId: 'bench'
        };
    }
    return tles;
}

function propagateSgp4Float64(satellite, tles, epochMs) {
    const n = tles.length;
    const positions = new Float64Array(n * 3);
    const velocities = new Float64Array(n * 3);
    const date = new Date(epochMs);
    let validCount = 0;

    for (let i = 0; i < n; i++) {
        const base = i * 3;
        const [n1, n2] = normalizePairForSatelliteJs(tles[i].line1, tles[i].line2);
        const satrec = satellite.twoline2satrec(n1, n2);
        const pv = satellite.propagate(satrec, date);
        if (pv && pv.position && typeof pv.position !== 'boolean' && pv.velocity && typeof pv.velocity !== 'boolean') {
            positions[base] = pv.position.x;
            positions[base + 1] = pv.position.y;
            positions[base + 2] = pv.position.z;
            velocities[base] = pv.velocity.x;
            velocities[base + 1] = pv.velocity.y;
            velocities[base + 2] = pv.velocity.z;
            validCount++;
        } else {
            positions[base] = NaN;
            positions[base + 1] = NaN;
            positions[base + 2] = NaN;
            velocities[base] = NaN;
            velocities[base + 1] = NaN;
            velocities[base + 2] = NaN;
        }
    }

    return { positions, velocities, validCount };
}

async function runBenchmarks() {
    try {
        await build({
            stdin: {
                contents: `
                    export * as satellite from 'satellite.js';
                    export { SpatialIndexer } from './src/services/SpatialIndexer';
                    export { ConjunctionService } from './src/services/ConjunctionService';
                    export { generateMegaShellTLEs } from './src/services/KesslerCascadeEngine';
                `,
                resolveDir: REPO_ROOT,
                loader: 'ts'
            },
            bundle: true,
            format: 'esm',
            platform: 'node',
            outfile: BUNDLE_PATH,
            logLevel: 'silent'
        });

        const { satellite, SpatialIndexer, ConjunctionService, generateMegaShellTLEs } = await import(
            pathToFileURL(BUNDLE_PATH).href
        );

        console.log('=== Orbital Ricochet Rodeo Scale Benchmark ===');
        console.log(`Host CPU cores: ${os.cpus().length}, Runtime: Node ${process.version}`);
        console.log(`Fixed Epoch: ${new Date(BENCH_EPOCH_MS).toISOString()}`);

        const tShellStart = performance.now();
        const shell25k = generateMegaShellTLEs(25000, BENCH_EPOCH_MS);
        const shell25kMs = performance.now() - tShellStart;
        console.log(`Mega-Shell TLE Generation (25,000 SGP4 TLEs): ${shell25kMs.toFixed(2)} ms (${shell25k.length} objects)`);

        // Pre-allocate full 1,000,000-object capacity before warmup & measurement.
        const indexer = new SpatialIndexer(1000000);
        const svc = new ConjunctionService(1000000);

        // Un-timed JIT warmup pass (10,000 objects rebuild + tight instantaneous screen).
        {
            const warmVecs = generateCircularShellStateVectors(10000);
            const warmTles = generateSyntheticBenchTLEs(10000, 100000);
            indexer.rebuild(warmVecs.positions, 10000);
            svc.screen(warmTles, warmVecs.positions, warmVecs.velocities, {
                thresholdKm: 5,
                broadPhaseKm: 5,
                lookaheadSec: 0,
                maxAlerts: 25,
                refineWithSgp4: false,
                simTimeMs: BENCH_EPOCH_MS
            });
        }

        // === Suite A: 10k..1M Morton Rebuild + Tight-Radius Instantaneous Screen (lookaheadSec: 0, 5 km) ===
        console.log('\n--- Suite A: Morton Z-Order Rebuild (10k..1M) + Tight Instantaneous Screen (<= 5 km, lookahead=0s) ---');
        const scales = [10000, 50000, 100000, 250000, 1000000];
        const rebuildTimings = new Map();
        let rebuild1mMinMs = NaN;
        let rebuild1mMedianMs = NaN;

        for (const n of scales) {
            const { positions, velocities } = generateCircularShellStateVectors(n);

            // Time indexer.rebuild(positions, n) before allocating the JS TLE array so
            // fresh JS object GC pauses cannot confound pure typed-array Morton timings.
            let rebuildMs = 0;
            let rebuildSummary = '';
            if (n === 1000000) {
                // One untimed warmup pass once the Float64Array is ready, then 5 warmed passes.
                indexer.rebuild(positions, n);
                const passTimings = [];
                for (let pass = 0; pass < 5; pass++) {
                    const t0 = performance.now();
                    indexer.rebuild(positions, n);
                    passTimings.push(performance.now() - t0);
                }
                passTimings.sort((a, b) => a - b);
                rebuild1mMinMs = passTimings[0];
                rebuild1mMedianMs = passTimings[Math.floor(passTimings.length / 2)];
                rebuildMs = rebuild1mMedianMs;
                rebuildSummary = `${rebuild1mMedianMs.toFixed(2).padStart(7)} ms median (min ${rebuild1mMinMs.toFixed(2)} ms, 5 warmed passes)`;
            } else {
                indexer.rebuild(positions, n);
                const t0 = performance.now();
                indexer.rebuild(positions, n);
                rebuildMs = performance.now() - t0;
                rebuildSummary = `${rebuildMs.toFixed(2).padStart(7)} ms`;
            }
            rebuildTimings.set(n, rebuildMs);

            const tles = generateSyntheticBenchTLEs(n, 100000);
            const screenRes = svc.screen(tles, positions, velocities, {
                thresholdKm: 5,
                broadPhaseKm: 5,
                lookaheadSec: 0,
                maxAlerts: 25,
                refineWithSgp4: false,
                simTimeMs: BENCH_EPOCH_MS
            });

            const cellCount = screenRes.cellCount ?? indexer.lastCellCount ?? 0;
            const pairCheckCount = screenRes.pairCheckCount ?? indexer.lastPairCheckCount ?? 0;

            console.log(
                `Scale ${String(n).padStart(7)} | Morton Rebuild: ${rebuildSummary} | ` +
                `Instant Screen (<=5km): ${screenRes.screenMs.toFixed(2).padStart(7)} ms | ` +
                `Cells: ${cellCount} | PairChecks: ${pairCheckCount} | ` +
                `Candidates: ${screenRes.candidatePairs} | Alerts: ${screenRes.events.length}`
            );
        }

        const t100k = rebuildTimings.get(100000);
        const t1m = rebuild1mMedianMs;
        if (!(t1m > t100k)) {
            throw new Error(`Work-scaling invariant violated: T(1M)=${t1m.toFixed(2)} ms <= T(100k)=${t100k.toFixed(2)} ms`);
        }
        const rebuild1mStatus = rebuild1mMedianMs <= 41 ? '[PASS]' : '[HOST_VARIANCE: > 41 ms target]';
        if (rebuild1mMedianMs > 41) {
            SLA_FAILURES.push(`Suite A 1M Morton rebuild median=${rebuild1mMedianMs.toFixed(2)} ms > 41.0 ms SLA`);
        }
        console.log(
            `Suite A 1M Morton Rebuild (5 warmed passes): min=${rebuild1mMinMs.toFixed(2)} ms, ` +
            `median=${rebuild1mMedianMs.toFixed(2)} ms (design target <= 41 ms) ${rebuild1mStatus}`
        );
        console.log(`Suite A work-scaling check: T(1M) ${t1m.toFixed(2)} ms > T(100k) ${t100k.toFixed(2)} ms`);

        // === Suite B: Operational Crossing-Shell Curved SGP4 Screening (10k, 25k) ===
        console.log('\n--- Suite B: Operational Crossing-Shell Curved SGP4 Screen (threshold=50km, lookahead=20s, refineWithSgp4=true) ---');
        console.log('Note: Suite B benchmarks t=0 forward reach (>= ceil(v_rel_max * 20 + 50), >= 461 km), whereas live browser screenAsync uses centered t_center = simTimeMs + 10_000 ms reach (>= ceil(v_rel_max * 10 + 50), >= 256 km).');

        for (const count of [10000, 25000]) {
            const shellTles = count === 25000 ? shell25k : generateMegaShellTLEs(count, BENCH_EPOCH_MS);
            const { positions, velocities, validCount } = propagateSgp4Float64(satellite, shellTles, BENCH_EPOCH_MS);
            const screenRes = svc.screen(shellTles, positions, velocities, {
                thresholdKm: 50,
                lookaheadSec: 20,
                maxAlerts: 50,
                refineWithSgp4: true,
                simTimeMs: BENCH_EPOCH_MS
            });

            if (screenRes.candidatePairs <= 0) {
                throw new Error(`Suite B (${count}) expected candidatePairs > 0 for crossing LEO shells, got ${screenRes.candidatePairs}`);
            }

            const cellCount = screenRes.cellCount ?? 0;
            const pairCheckCount = screenRes.pairCheckCount ?? 0;
            console.log(
                `Crossing-Shell ${String(count).padStart(6)} (valid=${validCount}) | ` +
                `Curved SGP4 Screen: ${screenRes.screenMs.toFixed(2).padStart(7)} ms | ` +
                `Cells: ${cellCount} | PairChecks: ${pairCheckCount} | ` +
                `Candidates: ${screenRes.candidatePairs} | Alerts: ${screenRes.events.length}`
            );
        }

        // === Suite C: Go SGP4 Precompute Engine (1h @ 60s = 60 steps/sat) ===
        if (SKIP_GO) {
            console.log('\n--- Suite C: Go SGP4 Precompute Engine skipped (--skip-go) ---');
            if (REQUIRE_TIER_A || REQUIRE_TIER_B) {
                SLA_FAILURES.push('Suite C Go precompute cannot be skipped when --require-tier-a or --require-tier-b is set');
            }
            if (SLA_FAILURES.length > 0 && FAIL_ON_SLA_MISS) {
                console.error('\n[FAIL] SLA misses detected:');
                for (const msg of SLA_FAILURES) console.error(`  - ${msg}`);
                process.exitCode = 1;
            }
            return;
        }

        const goDir = path.join(REPO_ROOT, 'backend', 'go-precompute');
        const repoExePath = path.join(goDir, 'precompute.exe');
        let exePath = repoExePath;

        if (!fs.existsSync(exePath)) {
            exePath = path.join(TEMP_DIR, 'precompute_bench.exe');
            console.log('\n[Go] precompute.exe absent; building untimed temporary binary in os.tmpdir()...');
            execFileSync('go', ['build', '-trimpath', '-ldflags=-s -w', '-o', exePath, '.'], {
                cwd: goDir,
                stdio: 'inherit'
            });
        }

        const workerCount = String(Math.max(1, os.cpus().length));
        const stepsPerSat = 60;
        console.log(`\n--- Suite C: Go SGP4 Precompute Engine (1h @ 60s = ${stepsPerSat} steps/sat, workers=${workerCount}) ---`);
        for (const count of [10000, 50000, 100000]) {
            const satellites = generateMegaShellTLEs(count, BENCH_EPOCH_MS, 100000).map((t) => ({
                name: t.name,
                tle1: t.line1,
                tle2: t.line2,
                noradId: t.satId
            }));
            const tlePath = path.join(TEMP_DIR, `tles-${count}.json`);
            const ephPath = path.join(TEMP_DIR, `out-${count}.eph`);
            fs.writeFileSync(tlePath, JSON.stringify({ satellites }));

            const tGoStart = performance.now();
            const goStdout = execFileSync(exePath, [
                '-tles', tlePath,
                '-output', ephPath,
                '-duration', '1',
                '-step', '60',
                '-workers', workerCount,
                '-start-time', '2026-12-18T00:00:00Z'
            ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
            const elapsedMs = performance.now() - tGoStart;
            const sizeBytes = fs.statSync(ephPath).size;
            const sizeMiB = sizeBytes / (1024 * 1024);
            const e2eSatsPerSec = count / (elapsedMs / 1000);
            const pureSgp4Sec = parseGoPureSgp4Seconds(goStdout);
            const pureSummary = Number.isFinite(pureSgp4Sec)
                ? `Pure SGP4: ${(pureSgp4Sec * 1000).toFixed(1)} ms (${Math.round(count / pureSgp4Sec).toLocaleString()} sats/sec, ${Math.round((count * stepsPerSat) / pureSgp4Sec).toLocaleString()} steps/sec)`
                : 'Pure SGP4: N/A (stdout timing marker not matched)';
            const throughputStatus = e2eSatsPerSec >= 100000
                ? '[PASS]'
                : '[HOST_VARIANCE: < 100,000 sats/sec target]';
            if (count === 100000 && e2eSatsPerSec < 100000) {
                SLA_FAILURES.push(
                    `Suite C Go WriteAt 100k end-to-end throughput=${Math.round(e2eSatsPerSec).toLocaleString()} sats/sec < 100,000 sats/sec SLA`
                );
            }

            console.log(
                `Go Precompute ${String(count).padStart(6)} sats | ${pureSummary} | ` +
                `End-to-End Wall: ${elapsedMs.toFixed(1).padStart(7)} ms (${Math.round(e2eSatsPerSec).toLocaleString()} sats/sec, incl. JSON parse + disk I/O) | ` +
                `Binary Size: ${sizeMiB.toFixed(2)} MiB ${throughputStatus}`
            );
            fs.rmSync(tlePath, { force: true });
            fs.rmSync(ephPath, { force: true });
        }

        if (SLA_FAILURES.length > 0) {
            if (FAIL_ON_SLA_MISS) {
                console.error('\n[FAIL] Benchmark SLA misses detected:');
                for (const msg of SLA_FAILURES) console.error(`  - ${msg}`);
                process.exitCode = 1;
            } else {
                console.warn('\n[ADVISORY] Benchmark SLA variances recorded (--allow-advisory-shared-ci):');
                for (const msg of SLA_FAILURES) console.warn(`  - ${msg}`);
            }
        }
    } finally {
        fs.rmSync(TEMP_DIR, { recursive: true, force: true });
    }
}

runBenchmarks().catch((err) => {
    console.error(err);
    process.exit(1);
});
