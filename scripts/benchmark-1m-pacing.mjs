import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { chromium } from '@playwright/test';

const REPO_ROOT = process.cwd();
const args = process.argv.slice(2);
const REQUIRE_TIER_A = args.includes('--require-tier-a');
const REQUIRE_TIER_B = args.includes('--require-tier-b');
const MEMORY_BUDGET_BYTES = 536_870_912; // 512.00 MiB

function getFlagValue(name, fallback) {
    const idx = args.indexOf(name);
    if (idx !== -1 && idx + 1 < args.length) return args[idx + 1];
    return fallback;
}

const PORT = Number(getFlagValue('--port', '4174'));
const EXPLICIT_URL = getFlagValue('--url', null);
const BASE_URL = EXPLICIT_URL ?? `http://127.0.0.1:${PORT}/`;
const OUT_PATH = getFlagValue('--out', null);

function resolveFallbackChromium() {
    if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
        return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
    }
    const defaultBin = chromium.executablePath();
    if (defaultBin && fs.existsSync(defaultBin)) return undefined;
    const localCache = process.env.LOCALAPPDATA
        ? path.join(process.env.LOCALAPPDATA, 'ms-playwright')
        : path.join(os.homedir(), 'AppData', 'Local', 'ms-playwright');
    if (fs.existsSync(localCache)) {
        const shells = fs.readdirSync(localCache)
            .filter((d) => d.startsWith('chromium_headless_shell-'))
            .sort()
            .reverse();
        for (const dir of shells) {
            const candidate = path.join(localCache, dir, 'chrome-headless-shell-win64', 'chrome-headless-shell.exe');
            if (fs.existsSync(candidate)) return candidate;
        }
    }
    return undefined;
}

function percentile(sorted, p) {
    if (sorted.length === 0) return NaN;
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
    return sorted[idx];
}

function parseBytesFromText(text) {
    if (!text) return null;
    const mibMatch = /([0-9]+(?:\.[0-9]+)?)\s*MiB/i.exec(text);
    if (mibMatch) return Math.round(Number(mibMatch[1]) * 1024 * 1024);
    const bytesMatch = /([0-9,]+)\s*B\b/i.exec(text);
    if (bytesMatch) return Number(bytesMatch[1].replace(/,/g, ''));
    return null;
}

function parseDrawnFromText(text) {
    if (!text) return null;
    const drawnMatch = /drawn[^0-9]*([0-9,]+)/i.exec(text);
    if (drawnMatch) return Number(drawnMatch[1].replace(/,/g, ''));
    const slashMatch = /([0-9,]+)\s*\/\s*([0-9,]+)/.exec(text);
    if (slashMatch) return Number(slashMatch[1].replace(/,/g, ''));
    return null;
}

async function waitForServer(url, timeoutMs = 30000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        try {
            const res = await fetch(url);
            if (res.ok) return;
        } catch {
            // retry
        }
        await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error(`Preview server did not become ready at ${url} within ${timeoutMs} ms`);
}

function startPreviewServer(port) {
    const viteBin = path.join(REPO_ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
    if (!fs.existsSync(path.join(REPO_ROOT, 'dist', 'index.html'))) {
        throw new Error('dist/index.html not found; run "npm run build" before benchmark:pacing.');
    }
    const child = spawn(process.execPath, [viteBin, 'preview', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], {
        cwd: REPO_ROOT,
        stdio: 'ignore',
    });
    return child;
}

async function run() {
    let previewProc = null;
    let browser = null;
    const failures = [];

    try {
        if (!EXPLICIT_URL) {
            previewProc = startPreviewServer(PORT);
            await waitForServer(BASE_URL);
        }

        const executablePath = resolveFallbackChromium();
        const launchArgs = REQUIRE_TIER_B
            ? [
                '--use-gl=angle',
                '--use-angle=swiftshader-webgl',
                '--enable-unsafe-swiftshader',
                '--enable-webgl',
                '--ignore-gpu-blocklist',
            ]
            : [
                '--enable-webgl',
                '--ignore-gpu-blocklist',
            ];

        browser = await chromium.launch({
            headless: true,
            ...(executablePath ? { executablePath } : {}),
            args: launchArgs,
        });

        const context = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
        const page = await context.newPage();

        // Capture pre-navigation about:blank CDP baseline across main + worker targets.
        const cdp = await context.newCDPSession(page);
        const attachedWorkers = new Map();
        cdp.on('Target.attachedToTarget', async (event) => {
            const { sessionId, targetInfo } = event;
            if (!targetInfo || targetInfo.type === 'page') return;
            attachedWorkers.set(sessionId, { type: targetInfo.type, url: targetInfo.url || '' });
            try {
                await cdp.send('Performance.enable', {}, sessionId);
            } catch {
                // Target may detach or not support Performance domain
            }
        });
        cdp.on('Target.detachedFromTarget', (event) => {
            if (event && event.sessionId) attachedWorkers.delete(event.sessionId);
        });

        async function sampleHeapAcrossTargets() {
            const mainMetricsRes = await cdp.send('Performance.getMetrics');
            const mainHeapMetric = mainMetricsRes.metrics.find((m) => m.name === 'JSHeapUsedSize');
            const mainHeapBytes = mainHeapMetric ? mainHeapMetric.value : 0;

            let workerHeapBytes = 0;
            let workerTargetsSampled = 0;
            for (const sessionId of [...attachedWorkers.keys()]) {
                try {
                    const res = await cdp.send('Performance.getMetrics', {}, sessionId);
                    const metric = res.metrics.find((m) => m.name === 'JSHeapUsedSize');
                    if (metric) {
                        workerHeapBytes += metric.value;
                        workerTargetsSampled += 1;
                    }
                } catch {
                    // Worker may have terminated during sample
                }
            }

            return {
                mainHeapBytes: Math.round(mainHeapBytes),
                workerHeapBytes: Math.round(workerHeapBytes),
                totalHeapBytes: Math.round(mainHeapBytes + workerHeapBytes),
                workerTargetsSampled,
            };
        }

        await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
        await cdp.send('Performance.enable');
        await page.goto('about:blank');
        const baselineSnapshot = await sampleHeapAcrossTargets();
        const baselineHeapBytes = baselineSnapshot.totalHeapBytes;

        // Track long tasks across hydration & post-hydration steady state.
        await page.addInitScript(() => {
            window.__orrLongTasks = [];
            try {
                const observer = new PerformanceObserver((list) => {
                    for (const entry of list.getEntries()) {
                        window.__orrLongTasks.push({
                            startTime: entry.startTime,
                            duration: entry.duration,
                        });
                    }
                });
                observer.observe({ type: 'longtask', buffered: true });
            } catch {
                // longtask observer unsupported in older engines
            }
        });

        await page.goto(BASE_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
        const toggleBtn = page.locator('[data-testid="toggle-1m-population-btn"]');
        await toggleBtn.waitFor({ state: 'visible', timeout: 20000 });

        const hydrationStart = Date.now();
        const hydrationPerfStart = await page.evaluate(() => performance.now());
        await toggleBtn.click();

        // Wait for 1M field activation telemetry to settle.
        await page.waitForFunction(
            () => {
                const el = document.querySelector('[data-testid="loaded-drawn-telemetry"]');
                return Boolean(el && /1,?000,?\d{3}|1\.0M|1M/i.test(el.textContent || ''));
            },
            { timeout: 30000 }
        );
        const hydrationMs = Date.now() - hydrationStart;
        const hydrationPerfEnd = await page.evaluate(() => performance.now());

        const peakHydrationRaw = await sampleHeapAcrossTargets();
        const peakHydrationSnapshot = {
            ...peakHydrationRaw,
            deltaFromBaselineBytes: Math.max(0, peakHydrationRaw.totalHeapBytes - baselineHeapBytes),
            capturedAtMs: hydrationMs,
        };

        const minFrames = REQUIRE_TIER_B ? 120 : 300;
        const frameDeltasMs = await page.evaluate(
            (targetFrames) =>
                new Promise((resolve) => {
                    const deltas = [];
                    let prev = performance.now();
                    function tick(now) {
                        deltas.push(now - prev);
                        prev = now;
                        if (deltas.length >= targetFrames) {
                            resolve(deltas);
                            return;
                        }
                        requestAnimationFrame(tick);
                    }
                    requestAnimationFrame((t) => {
                        prev = t;
                        requestAnimationFrame(tick);
                    });
                }),
            minFrames
        );

        const sortedDeltas = [...frameDeltasMs].sort((a, b) => a - b);
        const medianMs = percentile(sortedDeltas, 50);
        const p95Ms = percentile(sortedDeltas, 95);

        const longTasks = await page.evaluate(() => window.__orrLongTasks || []);
        const hydrationTasks = longTasks.filter((t) => t.startTime >= hydrationPerfStart && t.startTime <= hydrationPerfEnd);
        const postHydrationTasks = longTasks.filter((t) => t.startTime > hydrationPerfEnd);
        const maxHydrationTaskMs = hydrationTasks.reduce((m, t) => Math.max(m, t.duration), 0);
        const postHydrationMaxMainThreadTaskMs = postHydrationTasks.reduce((m, t) => Math.max(m, t.duration), 0);

        const steadyStateRaw = await sampleHeapAcrossTargets();
        const cdpBaselineSubtractedBytes = Math.max(0, steadyStateRaw.totalHeapBytes - baselineHeapBytes);
        const steadyStateSnapshot = {
            ...steadyStateRaw,
            deltaFromBaselineBytes: cdpBaselineSubtractedBytes,
            capturedAtMs: Date.now() - hydrationStart,
        };

        const unmaskedRenderer = await page.evaluate(() => {
            try {
                const canvas = document.createElement('canvas');
                const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
                if (!gl) return 'NO_WEBGL';
                const dbg = gl.getExtension('WEBGL_debug_renderer_info');
                const renderer = dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
                const ext = gl.getExtension('WEBGL_lose_context');
                if (ext) ext.loseContext();
                return renderer ? String(renderer) : 'UNKNOWN';
            } catch {
                return 'ERROR';
            }
        });

        const tierText = (await page.locator('[data-testid="tier-badge"]').textContent().catch(() => ''))?.trim() || 'UNKNOWN';
        const telemetryText = (await page.locator('[data-testid="loaded-drawn-telemetry"]').textContent().catch(() => ''))?.trim() || '';
        const memoryText = (await page.locator('[data-testid="memory-ledger-readout"]').textContent().catch(() => ''))?.trim() || '';

        const drawn = parseDrawnFromText(telemetryText);
        const ledgerBytes = parseBytesFromText(memoryText);
        const tier = /TIER\s*B/i.test(tierText)
            ? 'TIER_B_SOFTWARE_RASTERIZER'
            : /TIER\s*A/i.test(tierText)
                ? 'TIER_A_HARDWARE_GPU'
                : 'UNKNOWN';

        // Common SLAs
        if (hydrationMs > 5000) failures.push(`hydrationMs=${hydrationMs.toFixed(1)} ms > 5000 ms`);
        if (maxHydrationTaskMs > 250) failures.push(`maxHydrationTaskMs=${maxHydrationTaskMs.toFixed(1)} ms > 250 ms`);
        if (postHydrationMaxMainThreadTaskMs > 50.0) {
            failures.push(`postHydrationMaxMainThreadTaskMs=${postHydrationMaxMainThreadTaskMs.toFixed(1)} ms > 50.0 ms`);
        }
        if (ledgerBytes !== null && ledgerBytes > MEMORY_BUDGET_BYTES) {
            failures.push(`ledgerBytes=${ledgerBytes} > ${MEMORY_BUDGET_BYTES} (512 MiB)`);
        }
        if (cdpBaselineSubtractedBytes > MEMORY_BUDGET_BYTES) {
            failures.push(`cdpBaselineSubtractedBytes=${cdpBaselineSubtractedBytes} > ${MEMORY_BUDGET_BYTES} (512 MiB)`);
        }

        if (REQUIRE_TIER_A) {
            if (tier !== 'TIER_A_HARDWARE_GPU') failures.push(`expected TIER_A_HARDWARE_GPU, got ${tier}`);
            if (drawn !== null && drawn < 1_000_000) failures.push(`Tier A drawn=${drawn} < 1,000,000`);
            if (medianMs > 33.3) failures.push(`Tier A medianMs=${medianMs.toFixed(2)} ms > 33.3 ms`);
            if (p95Ms > 50.0) failures.push(`Tier A p95Ms=${p95Ms.toFixed(2)} ms > 50.0 ms`);
        }
        if (REQUIRE_TIER_B) {
            if (tier !== 'TIER_B_SOFTWARE_RASTERIZER') failures.push(`expected TIER_B_SOFTWARE_RASTERIZER, got ${tier}`);
            if (drawn !== null && drawn < 50_000) failures.push(`Tier B drawn=${drawn} < 50,000`);
            if (medianMs > 100.0) failures.push(`Tier B medianMs=${medianMs.toFixed(2)} ms > 100.0 ms`);
            if (p95Ms > 150.0) failures.push(`Tier B p95Ms=${p95Ms.toFixed(2)} ms > 150.0 ms`);
        }

        const report = {
            schema: 'orr-1m-pacing-v1',
            timestampUtc: new Date().toISOString(),
            mode: REQUIRE_TIER_A ? 'TIER_A_STRICT' : REQUIRE_TIER_B ? 'TIER_B_STRICT' : 'ADVISORY',
            tier,
            tierBadgeText: tierText,
            unmaskedRenderer,
            loadedDrawnTelemetry: telemetryText,
            drawn,
            framesSampled: frameDeltasMs.length,
            medianMs: Number(medianMs.toFixed(3)),
            p95Ms: Number(p95Ms.toFixed(3)),
            hydrationMs,
            maxHydrationTaskMs: Number(maxHydrationTaskMs.toFixed(3)),
            postHydrationMaxMainThreadTaskMs: Number(postHydrationMaxMainThreadTaskMs.toFixed(3)),
            cdpBaselineSubtractedBytes: Math.round(cdpBaselineSubtractedBytes),
            peakHydrationCdpBytes: peakHydrationSnapshot.deltaFromBaselineBytes,
            snapshots: {
                baseline: baselineSnapshot,
                PEAK_HYDRATION: peakHydrationSnapshot,
                steadyState: steadyStateSnapshot,
            },
            memoryLedgerReadout: memoryText,
            memoryLedgerBytes: ledgerBytes,
            memoryBudgetBytes: MEMORY_BUDGET_BYTES,
            slaPassed: failures.length === 0,
            failures,
        };

        console.log(JSON.stringify(report, null, 2));

        if (OUT_PATH) {
            fs.mkdirSync(path.dirname(path.resolve(REPO_ROOT, OUT_PATH)), { recursive: true });
            fs.writeFileSync(path.resolve(REPO_ROOT, OUT_PATH), JSON.stringify(report, null, 2) + '\n', 'utf8');
        }

        if (!report.slaPassed) {
            console.error('\n[FAIL] 1M pacing SLA misses:');
            for (const f of failures) console.error(`  - ${f}`);
            process.exitCode = 1;
        }
    } finally {
        if (browser) await browser.close().catch(() => {});
        if (previewProc && !previewProc.killed) {
            previewProc.kill('SIGTERM');
        }
    }
    if (process.exitCode === 1) {
        process.exit(1);
    }
}

run().catch((err) => {
    console.error(err);
    process.exit(1);
});
