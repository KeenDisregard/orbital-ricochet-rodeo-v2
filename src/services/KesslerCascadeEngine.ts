import * as satellite from 'satellite.js';
import type { OrbitClass, TLE } from '../types/aerospace';
import {
    classifyOrbitType,
    computeTleChecksum,
    getCanonicalSatKey,
    safeTwoline2satrec
} from '../utils/tleCatalog';
import { DEFAULT_QUICK_RICOCHET_SEED, splitMix32 } from '../math/prng';
import {
    type Evolve4SampleOutput,
    synthesizeEvolve4Breakup
} from '../physics/evolve4Breakup';
import {
    HISTORICAL_BREAKUP_PRESETS,
    type HistoricalPresetId
} from '../physics/historicalPresets';
import type { OrbRecordInput } from '../physics/secularJ2GpuMirror';
import {
    EARTH_RADIUS_KM,
    MAX_ECCENTRICITY,
    MAX_MEAN_MOTION_REV_DAY,
    MIN_PERIGEE_KM,
    MU_KM3_S2,
    SEC_PER_DAY,
    TWO_PI,
    buildTLELines,
    formatEpoch,
    projectBoundEllipticalVelocity,
    specificEnergy,
    type ClassicalElements,
    type ProjectedVelocityResult,
    type TleOrbitParams
} from './kesslerProjection';
import {
    classifyOrbClassCode,
    computeRtnBasis,
    elementsToEciState,
    generateMegaShellTLEs,
    mulberry32,
    shouldTriggerSecondaryAutoCascade
} from './kesslerCascadeHelpers';

export { computeTleChecksum };
export {
    buildTLELines,
    projectBoundEllipticalVelocity,
    generateMegaShellTLEs,
    shouldTriggerSecondaryAutoCascade,
    type TleOrbitParams,
    type ClassicalElements,
    type ProjectedVelocityResult
};

const MIN_DEBRIS_NORAD_ID = 10_000_000;

let nextDebrisNoradId = MIN_DEBRIS_NORAD_ID;
let breakupSeq = 0;

export interface BreakupOptions {
    count?: number;
    spreadKmS?: number;
    generation?: number;
    baseNoradId?: number;
    rngSeed?: number;
    originTag?: string;
}

export function resetDebrisIdAllocator(startId: number = MIN_DEBRIS_NORAD_ID): void {
    if (!Number.isFinite(startId) || Math.trunc(startId) !== startId || startId < MIN_DEBRIS_NORAD_ID) {
        throw new RangeError(
            `resetDebrisIdAllocator requires an integer >= ${MIN_DEBRIS_NORAD_ID}, got ${String(startId)}`
        );
    }
    nextDebrisNoradId = startId;
    breakupSeq = 0;
}

/**
 * Convert an ECI/TEME state vector (r [km], v [km/s]) at `epochMs` into a valid TLE,
 * using joint bound elliptical projection and bounded damped J2 Brouwer compensation.
 */
export function stateVectorToTLE(
    posEci: [number, number, number],
    velEci: [number, number, number],
    epochMs: number,
    name: string,
    noradId: number,
    constellationId: string = 'debris'
): TLE {
    const { epochYear, epochDay } = formatEpoch(epochMs);
    const targetDate = new Date(epochMs);

    const proj0 = projectBoundEllipticalVelocity(posEci, velEci);
    const vProj = proj0.velocity;
    const lines0 = buildTLELines({
        noradId,
        epochYear,
        epochDay,
        ...proj0.elements
    });

    let bestLines = lines0;
    let bestOrbitType: OrbitClass | undefined;

    try {
        const satrec0 = safeTwoline2satrec(lines0);
        bestOrbitType = classifyOrbitType(satrec0);
        const pv0 = satellite.propagate(satrec0, targetDate);

        if (
            pv0.position && typeof pv0.position !== 'boolean' &&
            pv0.velocity && typeof pv0.velocity !== 'boolean' &&
            Number.isFinite(pv0.position.x) && Number.isFinite(pv0.position.y) && Number.isFinite(pv0.position.z) &&
            Number.isFinite(pv0.velocity.x) && Number.isFinite(pv0.velocity.y) && Number.isFinite(pv0.velocity.z)
        ) {
            const p0 = pv0.position;
            const v0 = pv0.velocity;
            const posErr0 = Math.hypot(
                p0.x - posEci[0],
                p0.y - posEci[1],
                p0.z - posEci[2]
            );
            const targetEnergy = specificEnergy(
                posEci[0], posEci[1], posEci[2],
                vProj[0], vProj[1], vProj[2]
            );
            const energy0 = specificEnergy(
                p0.x, p0.y, p0.z,
                v0.x, v0.y, v0.z
            );
            const dE0 = Math.abs(energy0 - targetEnergy);

            let bestPosErr = posErr0;
            const alphas = [1.0, 0.5, 0.25];

            for (const alpha of alphas) {
                const corrR: [number, number, number] = [
                    posEci[0] + alpha * (posEci[0] - p0.x),
                    posEci[1] + alpha * (posEci[1] - p0.y),
                    posEci[2] + alpha * (posEci[2] - p0.z)
                ];
                const corrV: [number, number, number] = [
                    vProj[0] + alpha * (vProj[0] - v0.x),
                    vProj[1] + alpha * (vProj[1] - v0.y),
                    vProj[2] + alpha * (vProj[2] - v0.z)
                ];

                let proj1: ProjectedVelocityResult;
                try {
                    proj1 = projectBoundEllipticalVelocity(corrR, corrV);
                } catch {
                    continue;
                }

                const els1 = proj1.elements;
                const n1 = (els1.meanMotionRevPerDay * TWO_PI) / SEC_PER_DAY;
                const a1 = Math.pow(MU_KM3_S2 / (n1 * n1), 1 / 3);
                const rp1 = a1 * (1 - Math.max(els1.eccentricity, 1e-7));
                const boundsOk =
                    Number.isFinite(els1.eccentricity) &&
                    Number.isFinite(rp1) &&
                    Number.isFinite(els1.meanMotionRevPerDay) &&
                    els1.eccentricity <= MAX_ECCENTRICITY &&
                    rp1 >= MIN_PERIGEE_KM &&
                    els1.meanMotionRevPerDay <= MAX_MEAN_MOTION_REV_DAY;

                if (!boundsOk) {
                    continue;
                }

                const lines1 = buildTLELines({
                    noradId,
                    epochYear,
                    epochDay,
                    ...els1
                });

                let satrec1: satellite.SatRec;
                let pv1: satellite.PositionAndVelocity;
                try {
                    satrec1 = safeTwoline2satrec(lines1);
                    pv1 = satellite.propagate(satrec1, targetDate);
                } catch {
                    continue;
                }

                if (
                    !pv1.position || typeof pv1.position === 'boolean' ||
                    !pv1.velocity || typeof pv1.velocity === 'boolean' ||
                    !Number.isFinite(pv1.position.x) || !Number.isFinite(pv1.position.y) || !Number.isFinite(pv1.position.z) ||
                    !Number.isFinite(pv1.velocity.x) || !Number.isFinite(pv1.velocity.y) || !Number.isFinite(pv1.velocity.z)
                ) {
                    continue;
                }

                const posErr1 = Math.hypot(
                    pv1.position.x - posEci[0],
                    pv1.position.y - posEci[1],
                    pv1.position.z - posEci[2]
                );
                const energy1 = specificEnergy(
                    pv1.position.x, pv1.position.y, pv1.position.z,
                    pv1.velocity.x, pv1.velocity.y, pv1.velocity.z
                );
                const dE1 = Math.abs(energy1 - targetEnergy);

                if (posErr1 < bestPosErr && dE1 <= dE0 + 1e-4) {
                    bestPosErr = posErr1;
                    bestLines = lines1;
                    bestOrbitType = classifyOrbitType(satrec1);
                }

                if (alpha === 1.0 && posErr1 < 0.25 && dE1 <= dE0 + 1e-4) {
                    break;
                }
            }
        }
    } catch {
        // Retain zero-order projected TLE if refinement fails
    }

    return {
        name,
        line1: bestLines.line1,
        line2: bestLines.line2,
        catalogNo: String(noradId),
        satId: noradId,
        constellationId,
        constellationIds: [constellationId],
        orbitType: bestOrbitType
    };
}

/**
 * Spawn orbital breakup fragments from a valid parent TLE at `simTimeMs`.
 * Throws explicitly on invalid/unpropagatable/sub-orbital parent states.
 */
export function generateBreakupFragments(
    parentTle: TLE,
    simTimeMs: number,
    options: BreakupOptions = {}
): TLE[] {
    if (!Number.isFinite(simTimeMs)) {
        throw new RangeError(`generateBreakupFragments requires finite simTimeMs, got ${String(simTimeMs)}`);
    }

    const count = options.count ?? 36;
    const spreadKmS = options.spreadKmS ?? 0.35;
    const generation = options.generation ?? 1;

    let pv: satellite.PositionAndVelocity;
    try {
        const satrec = safeTwoline2satrec(parentTle);
        pv = satellite.propagate(satrec, new Date(simTimeMs));
    } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`Parent TLE propagation failed for "${parentTle.name}": ${msg}`);
    }

    if (
        !pv.position || typeof pv.position === 'boolean' ||
        !pv.velocity || typeof pv.velocity === 'boolean' ||
        !Number.isFinite(pv.position.x) || !Number.isFinite(pv.position.y) || !Number.isFinite(pv.position.z) ||
        !Number.isFinite(pv.velocity.x) || !Number.isFinite(pv.velocity.y) || !Number.isFinite(pv.velocity.z)
    ) {
        throw new Error(`Parent TLE "${parentTle.name}" produced invalid SGP4 state at epoch ${simTimeMs}`);
    }

    const px = pv.position.x;
    const py = pv.position.y;
    const pz = pv.position.z;
    const vx = pv.velocity.x;
    const vy = pv.velocity.y;
    const vz = pv.velocity.z;

    const rMag = Math.hypot(px, py, pz);
    if (!Number.isFinite(rMag) || rMag < MIN_PERIGEE_KM) {
        throw new RangeError(
            `Parent TLE "${parentTle.name}" is sub-orbital at epoch ${simTimeMs} (r = ${rMag.toFixed(2)} km < ${MIN_PERIGEE_KM} km)`
        );
    }

    let startId: number;
    if (
        options.baseNoradId !== undefined &&
        Number.isInteger(options.baseNoradId) &&
        options.baseNoradId >= MIN_DEBRIS_NORAD_ID
    ) {
        startId = options.baseNoradId;
        nextDebrisNoradId = Math.max(nextDebrisNoradId, startId + count);
    } else {
        startId = nextDebrisNoradId;
        nextDebrisNoradId += count;
    }

    const seed = options.rngSeed ?? ((Math.floor(simTimeMs) & 0xffffffff) ^ (startId * 7919));
    const rand = mulberry32(seed);

    const breakupId = `BK-${++breakupSeq}-${Math.floor(simTimeMs)}`;
    const originParentId = getCanonicalSatKey(parentTle);

    const { rHatX, rHatY, rHatZ, tx, ty, tz, nx, ny, nz } = computeRtnBasis(
        px, py, pz, vx, vy, vz, rMag
    );

    const cleanStem = (options.originTag ?? parentTle.name)
        .replace(/[^A-Za-z0-9_-]/g, '')
        .slice(0, 12) || 'TARGET';

    const fragments: TLE[] = [];
    for (let i = 0; i < count; i++) {
        const u = rand() * 2 - 1;
        const theta = rand() * TWO_PI;
        const sinPhi = Math.sqrt(Math.max(0, 1 - u * u));
        const mag = spreadKmS * (0.15 + 0.85 * Math.pow(rand(), 0.7));

        const dvR = mag * sinPhi * Math.cos(theta) * 0.75;
        const dvT = mag * sinPhi * Math.sin(theta) * 1.15;
        const dvN = mag * u * 0.65;

        const dvX = dvR * rHatX + dvT * tx + dvN * nx;
        const dvY = dvR * rHatY + dvT * ty + dvN * ny;
        const dvZ = dvR * rHatZ + dvT * tz + dvN * nz;

        const fvx = vx + dvX;
        const fvy = vy + dvY;
        const fvz = vz + dvZ;

        const offsetScale = 0.05 + rand() * 0.45;
        let dpx = dvX * offsetScale;
        let dpy = dvY * offsetScale;
        let dpz = dvZ * offsetScale;

        let fpx = px + dpx;
        let fpy = py + dpy;
        let fpz = pz + dpz;

        if (Math.hypot(fpx, fpy, fpz) < MIN_PERIGEE_KM) {
            const radialJitter = dpx * rHatX + dpy * rHatY + dpz * rHatZ;
            if (radialJitter < 0) {
                dpx -= radialJitter * rHatX;
                dpy -= radialJitter * rHatY;
                dpz -= radialJitter * rHatZ;
                fpx = px + dpx;
                fpy = py + dpy;
                fpz = pz + dpz;
            }
        }

        const id = startId + i;
        const fragName = `DEB-${cleanStem}-${breakupId}-G${generation}-${String(i + 1).padStart(2, '0')}`;

        const frag = stateVectorToTLE(
            [fpx, fpy, fpz],
            [fvx, fvy, fvz],
            simTimeMs,
            fragName,
            id,
            'debris'
        );

        frag.breakupId = breakupId;
        frag.originParentId = originParentId;
        frag.breakupEpochMs = simTimeMs;
        frag.generation = generation;
        fragments.push(frag);
    }

    return fragments;
}

// =============================================================================
// Dual-Tier EVOLVE 4.0 Breakup Router & Auto-Cascade Gate (v2.0 DSDS-4-01 §6.1.4)
// =============================================================================
export const TIER_A_GENERATION_QUOTAS = { 1: 1500, 2: 600, 3: 400 } as const;
export const DEFAULT_LIVE_TARGET_MASS_KG = 900.0;
export const DEFAULT_LIVE_PRIMARY_PROJECTILE_MASS_KG = 250.0;
export const DEFAULT_LIVE_SECONDARY_PROJECTILE_MASS_KG = 120.0;
export const DEFAULT_LIVE_IMPACT_SPEED_KM_S = 10.0;

/**
 * Dual-tier NASA EVOLVE 4.0 breakup router producing both:
 * - Tier (a): quantile-stratified SGP4-screened TLE fragments (Partition 5 >= 10,000,000)
 * - Tier (b): GPU statistical cloud OrbRecordInput entries (sourcePool = 1)
 */
export function spawnHistoricalOrLiveBreakupDualTier(params: {
    parentTle?: TLE;
    presetId?: HistoricalPresetId;
    epochMs: number;
    tierACount?: number;
    tierBSampleCount?: number;
    generation?: 1 | 2 | 3;
    seed?: number;
    targetMassKgOverride?: number;
    projectileMassKgOverride?: number;
    impactSpeedKmSOverride?: number;
}): {
    tierAScreenedFragments: TLE[];
    tierBOrbRecords: OrbRecordInput[];
    evolve4Stats: Evolve4SampleOutput;
} {
    if (!Number.isFinite(params.epochMs)) {
        throw new RangeError(`spawnHistoricalOrLiveBreakupDualTier requires finite epochMs, got ${String(params.epochMs)}`);
    }

    const generation: 1 | 2 | 3 = params.generation ?? 1;
    const preset = params.presetId ? HISTORICAL_BREAKUP_PRESETS[params.presetId] : undefined;

    const targetMassKg =
        params.targetMassKgOverride ??
        preset?.targetMassKg ??
        (params.parentTle?.massKg && params.parentTle.massKg > 0
            ? params.parentTle.massKg
            : DEFAULT_LIVE_TARGET_MASS_KG);
    const projectileMassKg =
        params.projectileMassKgOverride ??
        preset?.projectileMassKg ??
        (generation >= 2 ? DEFAULT_LIVE_SECONDARY_PROJECTILE_MASS_KG : DEFAULT_LIVE_PRIMARY_PROJECTILE_MASS_KG);
    const impactSpeedKmS =
        params.impactSpeedKmSOverride ??
        preset?.impactSpeedKmS ??
        DEFAULT_LIVE_IMPACT_SPEED_KM_S;
    const seed =
        params.seed ??
        preset?.rngSeed ??
        splitMix32((DEFAULT_QUICK_RICOCHET_SEED + generation * 1009) >>> 0);

    const nominalYield = preset
        ? preset.analyticalYieldGe10cm
        : 0.1 * Math.pow(targetMassKg + projectileMassKg, 0.75) * Math.pow(0.10, -1.71);
    const sampleCount = params.tierBSampleCount ?? Math.max(1000, Math.round(nominalYield));
    const requestedTierA = params.tierACount ?? (preset ? Math.min(Math.round(preset.analyticalYieldGe10cm), 1500) : 36);
    const genQuota = TIER_A_GENERATION_QUOTAS[generation];
    const tierACount = Math.max(0, Math.min(requestedTierA, genQuota, sampleCount));

    let px: number;
    let py: number;
    let pz: number;
    let vx: number;
    let vy: number;
    let vz: number;
    let originParentId: string;
    let cleanStem: string;

    if (params.parentTle) {
        const satrec = safeTwoline2satrec(params.parentTle);
        const pv = satellite.propagate(satrec, new Date(params.epochMs));
        if (
            !pv.position || typeof pv.position === 'boolean' ||
            !pv.velocity || typeof pv.velocity === 'boolean' ||
            !Number.isFinite(pv.position.x) || !Number.isFinite(pv.position.y) || !Number.isFinite(pv.position.z) ||
            !Number.isFinite(pv.velocity.x) || !Number.isFinite(pv.velocity.y) || !Number.isFinite(pv.velocity.z)
        ) {
            throw new Error(`Parent TLE "${params.parentTle.name}" produced invalid SGP4 state at epoch ${params.epochMs}`);
        }
        px = pv.position.x;
        py = pv.position.y;
        pz = pv.position.z;
        vx = pv.velocity.x;
        vy = pv.velocity.y;
        vz = pv.velocity.z;
        originParentId = getCanonicalSatKey(params.parentTle);
        cleanStem = params.parentTle.name.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 12) || 'TARGET';
    } else if (preset) {
        const aKm = EARTH_RADIUS_KM + preset.altitudeKm;
        const st = elementsToEciState(
            aKm,
            preset.eccentricity,
            preset.inclinationDeg,
            preset.raanDeg,
            preset.argpDeg,
            preset.meanAnomalyDeg
        );
        [px, py, pz] = st.pos;
        [vx, vy, vz] = st.vel;
        originParentId = preset.presetId;
        cleanStem = preset.presetId.slice(0, 12);
    } else {
        throw new RangeError('spawnHistoricalOrLiveBreakupDualTier requires either parentTle or presetId');
    }

    const rMag = Math.hypot(px, py, pz);
    if (!Number.isFinite(rMag) || rMag < MIN_PERIGEE_KM) {
        throw new RangeError(`Breakup state is sub-orbital (r = ${rMag.toFixed(2)} km < ${MIN_PERIGEE_KM} km)`);
    }

    const evolve4Stats = synthesizeEvolve4Breakup({
        mode: 'COLLISION',
        targetMassKg,
        projectileMassKg,
        impactSpeedKmS,
        minLcMeters: 0.10,
        maxLcMeters: 1.00,
        sampleCount,
        seed
    });

    // Orthonormal RTN basis at breakup state
    const { rHatX, rHatY, rHatZ, tx, ty, tz, nx, ny, nz } = computeRtnBasis(
        px, py, pz, vx, vy, vz, rMag
    );

    const breakupId = `BK-${++breakupSeq}-${Math.floor(params.epochMs)}`;
    const degToRad = Math.PI / 180;

    // Build Tier (b) OrbRecordInput array for the full cloud
    const tierBOrbRecords: OrbRecordInput[] = new Array(sampleCount);
    for (let k = 0; k < sampleCount; k++) {
        const base = k * 3;
        const dvR = evolve4Stats.fragments.deltaVRtnKmS[base];
        const dvT = evolve4Stats.fragments.deltaVRtnKmS[base + 1];
        const dvN = evolve4Stats.fragments.deltaVRtnKmS[base + 2];

        const fvx = vx + dvR * rHatX + dvT * tx + dvN * nx;
        const fvy = vy + dvR * rHatY + dvT * ty + dvN * ny;
        const fvz = vz + dvR * rHatZ + dvT * tz + dvN * nz;

        const proj = projectBoundEllipticalVelocity([px, py, pz], [fvx, fvy, fvz]);
        const els = proj.elements;
        const nRadSec = (els.meanMotionRevPerDay * TWO_PI) / SEC_PER_DAY;
        const aKm = Math.pow(MU_KM3_S2 / (nRadSec * nRadSec), 1 / 3);
        const hKm = aKm - EARTH_RADIUS_KM;
        const altBin50km = hKm < 200 ? 0 : hKm > 40000 ? 797 : Math.min(796, Math.floor((hKm - 200) / 50) + 1);

        tierBOrbRecords[k] = {
            aKm,
            ecc: els.eccentricity,
            incRad: els.inclinationDeg * degToRad,
            raan0Rad: els.raanDeg * degToRad,
            argp0Rad: els.argPerigeeDeg * degToRad,
            meanAnomaly0Rad: els.meanAnomalyDeg * degToRad,
            orbitClass: classifyOrbClassCode(aKm, els.eccentricity),
            generation,
            sourcePool: 1,
            altBin50km,
            log10AreaToMass: evolve4Stats.fragments.log10AreaToMass[k]
        };
    }

    // Quantile-stratified midpoint selection for Tier (a) screened fragments
    const startId = nextDebrisNoradId;
    nextDebrisNoradId += tierACount;
    const tierAScreenedFragments: TLE[] = new Array(tierACount);

    for (let m = 0; m < tierACount; m++) {
        const sampleIdx = Math.min(
            sampleCount - 1,
            Math.floor(((m + 0.5) * sampleCount) / tierACount)
        );
        const base = sampleIdx * 3;
        const dvR = evolve4Stats.fragments.deltaVRtnKmS[base];
        const dvT = evolve4Stats.fragments.deltaVRtnKmS[base + 1];
        const dvN = evolve4Stats.fragments.deltaVRtnKmS[base + 2];

        const fvx = vx + dvR * rHatX + dvT * tx + dvN * nx;
        const fvy = vy + dvR * rHatY + dvT * ty + dvN * ny;
        const fvz = vz + dvR * rHatZ + dvT * tz + dvN * nz;

        const id = startId + m;
        const fragName = `DEB-${cleanStem}-${breakupId}-G${generation}-${String(m + 1).padStart(4, '0')}`;
        const frag = stateVectorToTLE([px, py, pz], [fvx, fvy, fvz], params.epochMs, fragName, id, 'debris');

        const chi = evolve4Stats.fragments.log10AreaToMass[sampleIdx];
        frag.breakupId = breakupId;
        frag.originParentId = originParentId;
        frag.breakupEpochMs = params.epochMs;
        frag.generation = generation;
        frag.characteristicLengthM = evolve4Stats.fragments.lcMeters[sampleIdx];
        frag.areaToMassM2Kg = Math.pow(10, chi);
        frag.massKg = evolve4Stats.fragments.massKg[sampleIdx];
        tierAScreenedFragments[m] = frag;
    }

    return {
        tierAScreenedFragments,
        tierBOrbRecords,
        evolve4Stats
    };
}
