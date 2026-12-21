import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defineConfig, devices, chromium } from '@playwright/test';

function resolveFallbackChromium() {
    if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
        return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
    }
    const defaultBin = chromium.executablePath();
    if (defaultBin && fs.existsSync(defaultBin)) {
        return undefined;
    }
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
            if (fs.existsSync(candidate)) {
                return candidate;
            }
        }
    }
    return undefined;
}

const executablePath = resolveFallbackChromium();

export default defineConfig({
    testDir: './tests/e2e',
    fullyParallel: false,
    forbidOnly: !!process.env.CI,
    retries: process.env.CI ? 2 : 0,
    workers: 1,
    reporter: 'list',
    timeout: 60000,

    use: {
        baseURL: 'http://127.0.0.1:4173/',
        trace: 'on-first-retry',
        screenshot: 'only-on-failure',
        launchOptions: {
            ...(executablePath ? { executablePath } : {}),
            args: [
                '--use-gl=angle',
                '--use-angle=swiftshader',
                '--enable-webgl',
                '--ignore-gpu-blocklist'
            ]
        }
    },

    projects: [
        {
            name: 'chromium',
            use: { ...devices['Desktop Chrome'] },
        },
    ],

    webServer: {
        command: 'npx vite preview --host 127.0.0.1 --port 4173 --strictPort',
        url: 'http://127.0.0.1:4173/',
        reuseExistingServer: !process.env.CI,
        timeout: 120000,
    },
});
