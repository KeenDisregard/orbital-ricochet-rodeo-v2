import type { TLE } from '../types/aerospace';
import {
    classifyOrbitType,
    normalizeCatalogKey,
    parseCatalogId,
    resolveBasePrefix,
    safeTwoline2satrec
} from '../utils/tleCatalog';

interface ManifestGroup {
    group: string;
    tle_file?: string;
    satellite_files?: { tle_file?: string }[];
}

function resolveDefaultBaseUrl(): string {
    return `${resolveBasePrefix()}data/ephemerides`;
}

export class TLELoader {
    private cache = new Map<string, TLE[]>();
    private manifest: any = null;
    private baseUrl: string;

    constructor(baseUrl: string = resolveDefaultBaseUrl()) {
        this.baseUrl = baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl;
    }

    public getBaseUrl(): string {
        return this.baseUrl;
    }

    async loadManifest(): Promise<void> {
        if (this.manifest) return;
        try {
            const res = await fetch(`${this.baseUrl}/manifest.json`);
            if (!res.ok) throw new Error(`Failed to load manifest: ${res.statusText}`);
            this.manifest = await res.json();
        } catch (e) {
            console.error('[TLELoader] Manifest load failed', e);
        }
    }

    async loadGroup(groupId: string): Promise<TLE[]> {
        await this.loadManifest();
        if (!this.manifest) return [];

        if (this.cache.has(groupId)) return this.cache.get(groupId)!;

        const group = (this.manifest.groups || []).find((g: ManifestGroup) => g.group === groupId);
        if (!group) {
            console.warn(`[TLELoader] Group ${groupId} not found in manifest`);
            return [];
        }

        let filename = group.tle_file;
        if (!filename && group.satellite_files?.length) {
            filename = group.satellite_files[0].tle_file;
        }

        if (!filename) {
            console.warn(`[TLELoader] No TLE file specified for group ${groupId}`);
            return [];
        }

        const url = `${this.baseUrl}/${filename}`;
        console.log(`[TLELoader] Fetching ${url} for group ${groupId}...`);

        try {
            const res = await fetch(url);
            if (!res.ok) throw new Error(`Status ${res.status}`);

            const data = await res.json();
            const rawList = Array.isArray(data) ? data : (data.satellites || []);
            const tles: TLE[] = [];

            for (let idx = 0; idx < rawList.length; idx++) {
                const item = rawList[idx];
                if (!item || typeof item !== 'object') continue;

                const line1 = item.line1 ?? item.tle1;
                const line2 = item.line2 ?? item.tle2;
                if (typeof line1 !== 'string' || typeof line2 !== 'string') continue;

                try {
                    const rec = safeTwoline2satrec({ line1, line2 });
                    const orbitType = classifyOrbitType(rec);

                    let nonPlaceholderCatalogNo: string | undefined;
                    if (item.catalogNo !== undefined && item.catalogNo !== null) {
                        const rawCat = String(item.catalogNo).trim();
                        if (rawCat !== '' && rawCat !== '0' && rawCat !== '00000') {
                            const normCat = normalizeCatalogKey(rawCat);
                            if (normCat !== '0') {
                                nonPlaceholderCatalogNo = normCat;
                            }
                        }
                    }

                    const hasPositiveNoradId =
                        typeof item.noradId === 'number' &&
                        Number.isInteger(item.noradId) &&
                        item.noradId > 0;

                    let canonicalKey: string;
                    if (nonPlaceholderCatalogNo !== undefined) {
                        canonicalKey = nonPlaceholderCatalogNo;
                    } else if (hasPositiveNoradId) {
                        canonicalKey = normalizeCatalogKey(item.noradId);
                    } else {
                        canonicalKey = parseCatalogId(line1, 1).canonicalKey;
                    }

                    tles.push({
                        name: item.name || `SAT-${canonicalKey}`,
                        line1,
                        line2,
                        catalogNo: canonicalKey,
                        satId: Number(canonicalKey),
                        constellationId: groupId,
                        constellationIds: [groupId],
                        orbitType
                    });
                } catch (err) {
                    console.warn(`[TLELoader] Skipping invalid TLE at index ${idx} in group ${groupId}:`, err);
                }
            }

            console.log(`[TLELoader] Loaded ${tles.length} satellites for ${groupId}`);
            this.cache.set(groupId, tles);
            return tles;
        } catch (e) {
            console.error(`[TLELoader] Failed to load ${filename}`, e);
            return [];
        }
    }
}

export const tleLoader = new TLELoader();
