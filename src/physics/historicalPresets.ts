import {
    DEFAULT_COSMOS1408_SEED,
    DEFAULT_FY1C_SEED,
    DEFAULT_IRIDIUM_COSMOS_SEED
} from '../math/prng';

export type HistoricalPresetId = 'FY1C_2007' | 'IRIDIUM33_COSMOS2251_2009' | 'COSMOS1408_2021';

export interface HistoricalBreakupPreset {
    presetId: HistoricalPresetId;
    title: string;
    eventEpochIso: string;
    altitudeKm: number;
    inclinationDeg: number;
    secondaryInclinationDeg?: number;
    raanDeg: number;
    argpDeg: number;
    meanAnomalyDeg: number;
    eccentricity: number;
    targetMassKg: number;
    projectileMassKg: number;
    impactSpeedKmS: number;
    kkvDefaultsIllustrativeEditable: boolean;
    specificEnergyJg: number;
    isCatastrophic: boolean;
    analyticalYieldGe10cm: number;
    empiricalCatalogedGe10cmRange: readonly [number, number];
    rngSeed: number;
}

export const HISTORICAL_BREAKUP_PRESETS: Readonly<Record<HistoricalPresetId, HistoricalBreakupPreset>> = {
    FY1C_2007: {
        presetId: 'FY1C_2007',
        title: 'Fengyun-1C ASAT (2007)',
        eventEpochIso: '2007-01-11T22:28:00Z',
        altitudeKm: 865.0,
        inclinationDeg: 98.8,
        raanDeg: 18.5,
        argpDeg: 90.0,
        meanAnomalyDeg: 0.0,
        eccentricity: 0.0014,
        targetMassKg: 958.0,
        projectileMassKg: 60.0,
        impactSpeedKmS: 8.0,
        kkvDefaultsIllustrativeEditable: true,
        specificEnergyJg: 2004.175365,
        isCatastrophic: true,
        analyticalYieldGe10cm: 924.3,
        empiricalCatalogedGe10cmRange: [3531, 3534],
        rngSeed: DEFAULT_FY1C_SEED
    },
    IRIDIUM33_COSMOS2251_2009: {
        presetId: 'IRIDIUM33_COSMOS2251_2009',
        title: 'Iridium 33 – Cosmos 2251 (2009)',
        eventEpochIso: '2009-02-10T16:56:00Z',
        altitudeKm: 789.0,
        inclinationDeg: 86.4,
        secondaryInclinationDeg: 74.0,
        raanDeg: 121.7,
        argpDeg: 88.0,
        meanAnomalyDeg: 45.0,
        eccentricity: 0.0008,
        targetMassKg: 900.0,
        projectileMassKg: 560.0,
        impactSpeedKmS: 11.7,
        kkvDefaultsIllustrativeEditable: false,
        specificEnergyJg: 42588.0,
        isCatastrophic: true,
        analyticalYieldGe10cm: 1211.3,
        empiricalCatalogedGe10cmRange: [2370, 2370],
        rngSeed: DEFAULT_IRIDIUM_COSMOS_SEED
    },
    COSMOS1408_2021: {
        presetId: 'COSMOS1408_2021',
        title: 'Cosmos 1408 ASAT (2021)',
        eventEpochIso: '2021-11-15T02:47:00Z',
        altitudeKm: 477.5,
        inclinationDeg: 82.6,
        raanDeg: 64.2,
        argpDeg: 120.0,
        meanAnomalyDeg: 180.0,
        eccentricity: 0.0018,
        targetMassKg: 1750.0,
        projectileMassKg: 50.0,
        impactSpeedKmS: 7.5,
        kkvDefaultsIllustrativeEditable: true,
        specificEnergyJg: 803.571429,
        isCatastrophic: true,
        analyticalYieldGe10cm: 1417.3,
        empiricalCatalogedGe10cmRange: [1604, 1806],
        rngSeed: DEFAULT_COSMOS1408_SEED
    }
};
