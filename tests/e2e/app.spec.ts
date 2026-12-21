import { test, expect, type Page } from '@playwright/test';

interface SessionTelemetry {
    consoleErrors: string[];
    pageErrors: string[];
    httpErrors: string[];
    externalRequests: string[];
}

function isAllowedOfflineUrl(rawUrl: string): boolean {
    if (
        rawUrl.startsWith('data:') ||
        rawUrl.startsWith('blob:') ||
        rawUrl.startsWith('about:') ||
        rawUrl.startsWith('javascript:')
    ) {
        return true;
    }
    try {
        const parsed = new URL(rawUrl);
        return parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
    } catch {
        return false;
    }
}

function attachAirGapObservers(page: Page): SessionTelemetry {
    const telemetry: SessionTelemetry = {
        consoleErrors: [],
        pageErrors: [],
        httpErrors: [],
        externalRequests: [],
    };

    page.on('console', (msg) => {
        if (msg.type() === 'error') {
            telemetry.consoleErrors.push(msg.text());
        }
    });

    page.on('pageerror', (err) => {
        telemetry.pageErrors.push(err.message);
    });

    page.on('response', (res) => {
        if (res.status() >= 400) {
            telemetry.httpErrors.push(`${res.status()} ${res.url()}`);
        }
    });

    page.on('request', (req) => {
        const url = req.url();
        if (!isAllowedOfflineUrl(url)) {
            telemetry.externalRequests.push(url);
        }
    });

    return telemetry;
}

function assertCleanSession(telemetry: SessionTelemetry): void {
    expect(telemetry.consoleErrors, `Console errors: ${telemetry.consoleErrors.join('; ')}`).toEqual([]);
    expect(telemetry.pageErrors, `Page errors: ${telemetry.pageErrors.join('; ')}`).toEqual([]);
    expect(telemetry.httpErrors, `HTTP >= 400 responses: ${telemetry.httpErrors.join('; ')}`).toEqual([]);
    expect(telemetry.externalRequests, `Outbound non-loopback requests: ${telemetry.externalRequests.join('; ')}`).toEqual([]);
}

test.describe('Orbital Ricochet Rodeo E2E (VAL-1-04, REQ-3-03, REQ-3-04, REQ-3-07, REQ-3-08, REQ-3-09)', () => {
    test('boots offline with zero errors, renders WebGL canvas, HUD telemetry, and cap disclosures', async ({ page }) => {
        const telemetry = attachAirGapObservers(page);

        await page.goto('/', { waitUntil: 'domcontentloaded' });

        const canvas = page.locator('canvas').first();
        await expect(canvas).toBeVisible({ timeout: 20000 });
        const box = await canvas.boundingBox();
        expect(box).not.toBeNull();
        expect(box!.width).toBeGreaterThan(100);
        expect(box!.height).toBeGreaterThan(100);

        const capStrip = page.getByTestId('cap-disclosures');
        await expect(capStrip).toBeVisible({ timeout: 15000 });

        const bodyText = await page.locator('body').innerText();
        expect(bodyText.trim().length).toBeGreaterThan(20);

        assertCleanSession(telemetry);
    });

    test('supports canonical satellite search (25544), Add TLE checksum & duplicate rejection, and breakup spawn', async ({ page }) => {
        const telemetry = attachAirGapObservers(page);

        await page.goto('/', { waitUntil: 'domcontentloaded' });
        const canvas = page.locator('canvas').first();
        await expect(canvas).toBeVisible({ timeout: 20000 });
        await expect(page.getByTestId('cap-disclosures')).toBeVisible({ timeout: 15000 });
        await expect(page.getByTestId('trigger-ricochet-btn')).toBeEnabled({ timeout: 20000 });

        // 1. Canonical 25544 search (unconditional)
        const searchToggle = page.getByRole('button', { name: /SEARCH DATABASE/i });
        await expect(searchToggle).toBeVisible({ timeout: 10000 });
        await searchToggle.click();

        const searchInput = page.locator('input[placeholder*="NORAD ID" i]');
        await expect(searchInput).toBeVisible({ timeout: 5000 });
        await searchInput.fill('25544');

        const issResult = page.locator('.search-result').filter({ hasText: /25544/ }).first();
        await expect(issResult).toBeVisible({ timeout: 5000 });
        await issResult.click();

        await expect(page.getByTestId('selected-canonical-id')).toContainText('25544', { timeout: 5000 });

        // 2. Add TLE modal: reject invalid checksum AND reject duplicate canonical ID 25544 (unconditional)
        const addTleToggle = page.locator('#add-tle-toggle');
        await expect(addTleToggle).toBeVisible({ timeout: 5000 });
        await addTleToggle.click();

        const nameInput = page.locator('#tle-name');
        const line1Input = page.locator('#tle-line1');
        const line2Input = page.locator('#tle-line2');
        const submitBtn = page.locator('#tle-submit');
        const errorAlert = page.locator('#tle-error');

        await expect(nameInput).toBeVisible({ timeout: 5000 });
        await expect(line1Input).toBeVisible({ timeout: 5000 });
        await expect(line2Input).toBeVisible({ timeout: 5000 });

        // 2a. Bad checksum rejection
        const badL1 = '1 25544U 98067A   20353.50422454  .00000862  00000-0  23696-4 0  9997';
        const goodL2 = '2 25544  51.6442 207.2808 0002769 310.2227 154.5126 15.49138404260902';
        await nameInput.fill('BAD-CHECKSUM-SAT');
        await line1Input.fill(badL1);
        await line2Input.fill(goodL2);
        await submitBtn.click();

        await expect(errorAlert).toBeVisible({ timeout: 5000 });
        await expect(errorAlert).toHaveAttribute('role', 'alert');
        await expect(errorAlert).toContainText(/checksum|invalid/i);

        // 2b. Duplicate canonical ID 25544 rejection
        const goodL1 = '1 25544U 98067A   20353.50422454  .00000862  00000-0  23696-4 0  9995';
        await nameInput.fill('DUPLICATE-ISS');
        await line1Input.fill(goodL1);
        await line2Input.fill(goodL2);
        await submitBtn.click();

        await expect(errorAlert).toBeVisible({ timeout: 5000 });
        await expect(errorAlert).toContainText(/duplicate|already|exists/i);

        await page.locator('#tle-cancel').click();
        await expect(nameInput).toBeHidden({ timeout: 5000 });

        // 3. Trigger breakup event and assert exact debris count telemetry (unconditional)
        const breakupBtn = page.getByTestId('trigger-ricochet-btn');
        await expect(breakupBtn).toBeVisible({ timeout: 5000 });
        await breakupBtn.click();

        await expect(page.getByTestId('debris-count')).toContainText('36 (G1)', { timeout: 10000 });

        assertCleanSession(telemetry);
    });

    test('supports Mega-Shell >20k GL_POINTS LOD, live conjunction alerts, and bounded steady-state SwiftShader pacing', async ({ page }) => {
        const telemetry = attachAirGapObservers(page);

        await page.goto('/', { waitUntil: 'domcontentloaded' });
        const canvas = page.locator('canvas').first();
        await expect(canvas).toBeVisible({ timeout: 20000 });
        await expect(page.getByTestId('cap-disclosures')).toBeVisible({ timeout: 15000 });
        await expect(page.getByTestId('trigger-ricochet-btn')).toBeEnabled({ timeout: 20000 });

        const megaShellBtn = page.getByTestId('toggle-megashell-btn');
        await expect(megaShellBtn).toBeVisible({ timeout: 5000 });
        await megaShellBtn.click();

        await expect(page.getByTestId('render-mode-badge')).toContainText('GL_POINTS LOD', { timeout: 15000 });
        await expect(page.locator('body')).toContainText(/2[0-9],[0-9]{3}|[3-9][0-9],[0-9]{3}|2[0-9]{4}/, {
            timeout: 15000,
        });
        await expect(page.getByTestId('conjunction-alerts-list')).toBeVisible({ timeout: 15000 });

        // Allow initial 12-worker bootstrap burst to drain before steady-state rAF sampling
        await page.waitForTimeout(1500);

        const frameDeltas = await page.evaluate(
            () =>
                new Promise<number[]>((resolve) => {
                    const deltas: number[] = [];
                    let last = performance.now();
                    function step(now: number) {
                        deltas.push(now - last);
                        last = now;
                        if (deltas.length >= 8) {
                            resolve(deltas);
                        } else {
                            requestAnimationFrame(step);
                        }
                    }
                    requestAnimationFrame((t) => {
                        last = t;
                        requestAnimationFrame(step);
                    });
                }),
        );
        expect(frameDeltas.length).toBe(8);
        const sorted = [...frameDeltas].sort((a, b) => a - b);
        const medianMs = sorted[Math.floor(sorted.length / 2)];
        expect(Number.isFinite(medianMs)).toBe(true);
        expect(medianMs).toBeLessThanOrEqual(100.0);

        assertCleanSession(telemetry);
    });
});
