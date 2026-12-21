#!/usr/bin/env node
/**
 * Manual utility to refresh TLE data from CelesTrak and bundle into
 * public/data/ephemerides/tle-catalog.json.
 *
 * Usage (online manual refresh only; never executed in offline builds/tests):
 *   node scripts/fetch-celestrak.js
 *
 * Rate Limiting: CelesTrak allows 2 requests/hour per dataset.
 * This script respects rate limits with delays between requests.
 */

import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// CelesTrak GP API endpoint
const CELESTRAK_API = 'https://celestrak.org/NORAD/elements/gp.php';

// Preset definitions with CelesTrak GROUP names
const PRESETS = [
    {
        id: 'iss',
        name: 'ISS (International Space Station)',
        group: 'stations',
        filter: (sat) => sat.OBJECT_NAME.includes('ISS (ZARYA)'),
        maxCount: 1
    },
    {
        id: 'stations',
        name: 'Space Stations',
        group: 'stations',
        maxCount: 10
    },
    {
        id: 'gps',
        name: 'GPS Constellation',
        group: 'gps-ops',
        maxCount: 50
    },
    {
        id: 'glonass',
        name: 'GLONASS Constellation',
        group: 'glo-ops',
        maxCount: 30
    },
    {
        id: 'galileo',
        name: 'Galileo Constellation',
        group: 'galileo',
        maxCount: 35
    },
    {
        id: 'weather',
        name: 'Weather Satellites',
        group: 'weather',
        maxCount: 100
    },
    {
        id: 'brightest',
        name: '100 Brightest',
        group: 'visual',
        maxCount: 100
    },
    {
        id: 'starlink',
        name: 'Starlink',
        group: 'starlink',
        // No maxCount - load full constellation
    },
    {
        id: 'oneweb',
        name: 'OneWeb',
        group: 'oneweb',
        maxCount: 700
    },
    {
        id: 'iridium',
        name: 'Iridium NEXT',
        group: 'iridium-NEXT',
        maxCount: 100
    }
];

function fetchText(url) {
    return new Promise((resolve, reject) => {
        https.get(url, (res) => {
            if (res.statusCode !== 200) {
                reject(new Error(`HTTP ${res.statusCode}: ${res.statusMessage}`));
                return;
            }

            let data = '';
            res.on('data', (chunk) => { data += chunk; });
            res.on('end', () => resolve(data));
        }).on('error', reject);
    });
}

function parse3LE(text) {
    const lines = text.trim().split('\n').map((l) => l.trim()).filter((l) => l.length > 0);
    const satellites = [];

    for (let i = 0; i + 2 < lines.length; i += 3) {
        const name = lines[i];
        const tle1 = lines[i + 1];
        const tle2 = lines[i + 2];

        if (tle1.startsWith('1 ') && tle2.startsWith('2 ')) {
            satellites.push({ name, tle1, tle2 });
        }
    }

    return satellites;
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
    console.log('CelesTrak TLE Fetcher');
    console.log('=====================\n');

    const catalog = {
        version: '1.0',
        generated: new Date().toISOString(),
        source: 'celestrak.org',
        presets: {}
    };

    const fetchedGroups = new Map();

    for (const preset of PRESETS) {
        console.log(`Fetching: ${preset.name} (GROUP=${preset.group})`);

        try {
            let satellites;
            if (fetchedGroups.has(preset.group)) {
                console.log(`  Using cached data for group: ${preset.group}`);
                satellites = fetchedGroups.get(preset.group);
            } else {
                const url = `${CELESTRAK_API}?GROUP=${preset.group}&FORMAT=3LE`;
                const text = await fetchText(url);
                satellites = parse3LE(text);
                fetchedGroups.set(preset.group, satellites);

                console.log(`  Fetched ${satellites.length} satellites`);
                await sleep(2000);
            }

            let filtered = satellites;
            if (preset.filter) {
                filtered = satellites.filter((sat) => preset.filter({ OBJECT_NAME: sat.name }));
            }

            const limited = preset.maxCount ? filtered.slice(0, preset.maxCount) : filtered;

            catalog.presets[preset.id] = {
                name: preset.name,
                count: limited.length,
                satellites: limited
            };

            console.log(`  Saved ${limited.length} satellites\n`);
        } catch (error) {
            console.error(`  Error: ${error.message}\n`);
            catalog.presets[preset.id] = {
                name: preset.name,
                count: 0,
                satellites: [],
                error: error.message
            };
        }
    }

    const outputPath = path.join(__dirname, '..', 'public', 'data', 'ephemerides', 'tle-catalog.json');
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(outputPath, JSON.stringify(catalog, null, 2));

    console.log('=====================');
    console.log(`Catalog saved to: ${outputPath}`);
    console.log(`Generated: ${catalog.generated}`);

    const totalSats = Object.values(catalog.presets).reduce((sum, p) => sum + p.count, 0);
    console.log(`Total satellites: ${totalSats} across ${Object.keys(catalog.presets).length} presets`);
}

main().catch((err) => {
    console.error('Fatal error:', err);
    process.exit(1);
});
