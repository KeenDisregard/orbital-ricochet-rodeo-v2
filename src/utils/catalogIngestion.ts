import * as satellite from 'satellite.js';
import type { ExtendedSatRec, OrbitClass, TLE, Vector3D } from '../types/aerospace';
import type { ConjunctionEvent } from '../services/ConjunctionService';
import { ephemerisLoader } from '../services/ephemeris';
import {
    classifyOrbitType,
    getCanonicalSatKey,
    normalizeCatalogKey,
    parseCatalogId,
    resolveBasePrefix,
    safeTwoline2satrec
} from './tleCatalog';

const BULK_DRIFT_LIMIT_MS = 3600_000;
const JD_UNIX_EPOCH = 2440587.5;

export interface RawCatalogSatellite {
    name: string;
    tle1: string;
    tle2: string;
    catalogNo?: string | number;
}

export interface RawCatalogPreset {
    satellites?: RawCatalogSatellite[];
}

export interface RawCatalogFile {
    presets?: Record<string, RawCatalogPreset>;
}

export interface CascadeVictimSelection {
    hitDistanceKm: number;
    victimTle: TLE;
    victimKey: string;
    nextGen: number;
}

/**
 * Deduplicate overlapping multi-preset catalog entries in deterministic order
 * (`iss` first, then lexicographically sorted preset IDs), merging membership
 * into `constellationIds` and precomputing orbital class once.
 */
export function deduplicateCatalogPresets(catalog: RawCatalogFile): TLE[] {
    const deduped = new Map<string, TLE>();
    if (!catalog.presets) {
        return [];
    }

    const allPresetKeys = Object.keys(catalog.presets);
    const presetOrder = allPresetKeys.includes('iss')
        ? ['iss', ...allPresetKeys.filter((k) => k !== 'iss').sort()]
        : allPresetKeys.sort();

    for (const presetId of presetOrder) {
        const preset = catalog.presets[presetId];
        if (!preset?.satellites || !Array.isArray(preset.satellites)) continue;

        for (const sat of preset.satellites) {
            let canonicalKey: string;
            try {
                const rawCatalog = sat.catalogNo !== undefined && sat.catalogNo !== null
                    ? String(sat.catalogNo).trim()
                    : '';
                if (rawCatalog !== '' && rawCatalog !== '0' && rawCatalog !== '00000') {
                    canonicalKey = normalizeCatalogKey(rawCatalog);
                } else {
                    canonicalKey = parseCatalogId(sat.tle1, 1).canonicalKey;
                }
            } catch {
                continue;
            }

            const existing = deduped.get(canonicalKey);
            if (existing) {
                const ids = existing.constellationIds ?? (existing.constellationId ? [existing.constellationId] : []);
                if (!ids.includes(presetId)) {
                    existing.constellationIds = [...ids, presetId];
                }
                continue;
            }

            let orbitType: OrbitClass = 'LEO';
            try {
                const rec = safeTwoline2satrec({ line1: sat.tle1, line2: sat.tle2 });
                orbitType = classifyOrbitType(rec);
            } catch {
                orbitType = 'LEO';
            }

            deduped.set(canonicalKey, {
                name: sat.name,
                line1: sat.tle1,
                line2: sat.tle2,
                satId: Number(canonicalKey),
                catalogNo: canonicalKey,
                constellationId: presetId,
                constellationIds: [presetId],
                orbitType
            });
        }
    }

    return Array.from(deduped.values());
}

/**
 * Fetch and deduplicate the static bundled TLE catalog relative to the active base prefix.
 */
export async function loadDeduplicatedCatalog(basePrefixOverride?: string): Promise<TLE[]> {
    const basePrefix = resolveBasePrefix(basePrefixOverride);
    const res = await fetch(`${basePrefix}data/ephemerides/tle-catalog.json`);
    if (!res.ok) {
        throw new Error(`Failed to fetch catalog: ${res.statusText || res.status}`);
    }
    const catalog = (await res.json()) as RawCatalogFile;
    return deduplicateCatalogPresets(catalog);
}

/**
 * Detect whether visible bulk-rendered objects include non-LEO orbits or epochs
 * drifted more than 1 hour from their TLE epoch for operator model disclosure.
 */
export function computeBulkDriftWarning(
    sats: TLE[],
    simTimeMs: number,
    visibleFn: (sat: TLE, index: number) => boolean,
    getOrbitType: (sat: TLE) => OrbitClass,
    getCachedSatRec: (sat: TLE) => ExtendedSatRec | null
): boolean {
    const step = sats.length > 512 ? Math.ceil(sats.length / 512) : 1;
    for (let i = 0; i < sats.length; i += step) {
        const sat = sats[i];
        if (!visibleFn(sat, i)) continue;
        if (getOrbitType(sat) !== 'LEO') {
            return true;
        }
        const rec = getCachedSatRec(sat);
        const jdEpoch = (rec as (ExtendedSatRec & { jdsatepoch?: number }) | null)?.jdsatepoch;
        if (typeof jdEpoch === 'number' && Number.isFinite(jdEpoch)) {
            const tleEpochMs = (jdEpoch - JD_UNIX_EPOCH) * 86400_000;
            if (Math.abs(simTimeMs - tleEpochMs) > BULK_DRIFT_LIMIT_MS) {
                return true;
            }
        }
    }
    return false;
}

/**
 * Select the highest-priority qualifying secondary breakup victim from screened
 * conjunction alerts, supporting both debris x intact and cross-lineage debris x debris
 * cascades up to Generation 3.
 */
export function selectCascadeVictim(
    events: ConjunctionEvent[],
    data: TLE[],
    impactedTargets: ReadonlySet<string>
): CascadeVictimSelection | null {
    for (const ev of events) {
        if (ev.missDistanceKm > 5.0 || ev.relativeSpeedKmS < 0.8) continue;

        const satA = data[ev.primaryIndex];
        const satB = data[ev.secondaryIndex];
        if (!satA || !satB) continue;

        const isDebA = satA.constellationId === 'debris';
        const isDebB = satB.constellationId === 'debris';
        if (!isDebA && !isDebB) continue;

        if (isDebA && isDebB) {
            if (!satA.breakupId || !satB.breakupId || satA.breakupId === satB.breakupId) {
                continue;
            }
        }

        const genA = satA.generation ?? 0;
        const genB = satB.generation ?? 0;
        const nextGen = Math.max(genA, genB) + 1;
        if (nextGen > 3) continue;

        let victimTle: TLE | null = null;
        if (isDebA !== isDebB) {
            const intact = isDebA ? satB : satA;
            if (!impactedTargets.has(getCanonicalSatKey(intact))) {
                victimTle = intact;
            }
        } else {
            const firstCandidate = genA <= genB ? satA : satB;
            const secondCandidate = firstCandidate === satA ? satB : satA;
            if (!impactedTargets.has(getCanonicalSatKey(firstCandidate))) {
                victimTle = firstCandidate;
            } else if (!impactedTargets.has(getCanonicalSatKey(secondCandidate))) {
                victimTle = secondCandidate;
            }
        }

        if (victimTle) {
            return {
                hitDistanceKm: ev.missDistanceKm,
                victimTle,
                victimKey: getCanonicalSatKey(victimTle),
                nextGen
            };
        }
    }

    return null;
}

/**
 * Evaluate a single object's precision ECI state at `epochMs` using `.ca.eph`
 * 6-DOF cubic Hermite ephemeris first and falling back to cached analytical SGP4.
 */
export function evaluatePrecisionState(
    sat: TLE,
    epochMs: number,
    getCachedSatRec: (tle: TLE) => ExtendedSatRec | null
): { position: Vector3D; velocity: Vector3D | null } | null {
    if (!Number.isFinite(epochMs)) return null;

    const key = getCanonicalSatKey(sat);
    const caState = ephemerisLoader.getState(key, epochMs);
    if (caState) {
        return caState;
    }

    const rec = getCachedSatRec(sat);
    if (!rec) return null;

    try {
        const pv = satellite.propagate(rec, new Date(epochMs));
        if (!pv.position || typeof pv.position === 'boolean') {
            return null;
        }
        const p = pv.position as satellite.EciVec3;
        if (!Number.isFinite(p.x) || !Number.isFinite(p.y) || !Number.isFinite(p.z)) {
            return null;
        }

        let velocity: Vector3D | null = null;
        if (pv.velocity && typeof pv.velocity !== 'boolean') {
            const v = pv.velocity as satellite.EciVec3;
            if (Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z)) {
                velocity = { x: v.x, y: v.y, z: v.z };
            }
        }

        return {
            position: { x: p.x, y: p.y, z: p.z },
            velocity
        };
    } catch {
        return null;
    }
}

/**
 * Populate reusable Float64Array screening state buffers, writing explicit NaN
 * sentinels for invisible or unpropagatable slots so prior-pass data never leaks.
 */
export function populatePrecisionBuffers(
    data: TLE[],
    posBuf: Float64Array,
    velBuf: Float64Array,
    simTimeMs: number,
    isVisible: (sat: TLE) => boolean,
    getPrecisionState: (
        sat: TLE,
        index: number,
        epochMs: number
    ) => { position: Vector3D; velocity: Vector3D | null } | null
): void {
    for (let i = 0; i < data.length; i++) {
        const i3 = i * 3;
        const sat = data[i];
        const precision = isVisible(sat) ? getPrecisionState(sat, i, simTimeMs) : null;
        if (!precision) {
            posBuf[i3] = Number.NaN;
            posBuf[i3 + 1] = Number.NaN;
            posBuf[i3 + 2] = Number.NaN;
            velBuf[i3] = Number.NaN;
            velBuf[i3 + 1] = Number.NaN;
            velBuf[i3 + 2] = Number.NaN;
            continue;
        }

        posBuf[i3] = precision.position.x;
        posBuf[i3 + 1] = precision.position.y;
        posBuf[i3 + 2] = precision.position.z;
        if (precision.velocity) {
            velBuf[i3] = precision.velocity.x;
            velBuf[i3 + 1] = precision.velocity.y;
            velBuf[i3 + 2] = precision.velocity.z;
        } else {
            velBuf[i3] = Number.NaN;
            velBuf[i3 + 1] = Number.NaN;
            velBuf[i3 + 2] = Number.NaN;
        }
    }
}
