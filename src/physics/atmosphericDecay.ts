export type SolarFluxRegime = 'LOW' | 'MODERATE' | 'HIGH';

export const WGS72_POLAR_RADIUS_KM = 6356.7505;
export const WGS72_POLAR_OBLATENESS_OFFSET_KM = 21.3845;
export const CANONICAL_DRAG_CD = 2.2;
export const DEFAULT_BALLISTIC_COEFF_KG_M2 = 50.0;

const MU_KM3_S2 = 398600.8;
const EARTH_RADIUS_KM = 6378.135;
const LIFETIME_DENOM_SCALE = 3.15576e10;

export const CIRA72_EXOSPHERIC_ANCHORS: ReadonlyArray<readonly [altKm: number, rhoKgM3: number]> = [
    [120, 2.44e-8], [150, 2.07e-9], [200, 2.78e-10], [250, 7.25e-11],
    [300, 2.42e-11], [350, 9.52e-12], [400, 3.73e-12], [450, 1.59e-12],
    [500, 6.97e-13], [600, 1.45e-13], [700, 3.61e-14], [800, 1.17e-14],
    [900, 5.25e-15], [1000, 3.02e-15], [1200, 1.18e-15], [1500, 5.21e-16]
];

export function resolveSolarParameters(
    regime: SolarFluxRegime | { f107Sfu: number; ap: number }
): { f107Sfu: number; ap: number } {
    if (typeof regime === 'string') {
        switch (regime) {
            case 'LOW':
                return { f107Sfu: 70, ap: 4 };
            case 'MODERATE':
                return { f107Sfu: 140, ap: 15 };
            case 'HIGH':
                return { f107Sfu: 220, ap: 45 };
        }
    }
    const { f107Sfu, ap } = regime;
    if (!Number.isFinite(f107Sfu) || f107Sfu <= 0 || !Number.isFinite(ap) || ap < 0) {
        throw new RangeError(
            `Invalid solar parameters: f107Sfu=${String(f107Sfu)}, ap=${String(ap)}`
        );
    }
    return { f107Sfu, ap };
}

/**
 * Evaluate CIRA-72 log-linearly interpolated thermospheric mass density [kg/m^3]
 * with solar-flux/geomagnetic scaling and exospheric saturation z(h) <= 1.80.
 */
export function evaluateThermosphericDensityKgM3(
    altitudeKm: number,
    regime: SolarFluxRegime | { f107Sfu: number; ap: number }
): number {
    if (!Number.isFinite(altitudeKm)) {
        throw new RangeError(`altitudeKm must be finite, got ${String(altitudeKm)}`);
    }
    const { f107Sfu, ap } = resolveSolarParameters(regime);
    const h = Math.min(1500.0, Math.max(120.0, altitudeKm));

    let logRhoBase = Math.log(CIRA72_EXOSPHERIC_ANCHORS[0][1]);
    if (h >= CIRA72_EXOSPHERIC_ANCHORS[CIRA72_EXOSPHERIC_ANCHORS.length - 1][0]) {
        logRhoBase = Math.log(CIRA72_EXOSPHERIC_ANCHORS[CIRA72_EXOSPHERIC_ANCHORS.length - 1][1]);
    } else {
        for (let i = 0; i < CIRA72_EXOSPHERIC_ANCHORS.length - 1; i++) {
            const [h0, rho0] = CIRA72_EXOSPHERIC_ANCHORS[i];
            const [h1, rho1] = CIRA72_EXOSPHERIC_ANCHORS[i + 1];
            if (h >= h0 && h <= h1) {
                const t = (h - h0) / (h1 - h0);
                logRhoBase = Math.log(rho0) + t * (Math.log(rho1) - Math.log(rho0));
                break;
            }
        }
    }

    const rhoBase = Math.exp(logRhoBase);
    const z = Math.min(1.80, Math.max(0.0, (h - 120.0) / 500.0));
    const exponent = z * (0.45 * ((f107Sfu - 140.0) / 75.0) + 0.12 * ((ap - 15.0) / 30.0));
    return rhoBase * Math.pow(10, exponent);
}

/**
 * Compute circular-orbit King-Hele / CIRA-72 atmospheric decay lifetime [years]
 * via coordinate-matched SI composite Simpson quadrature from 120 km to h0.
 */
export function computeKingHeleLifetimeYears(
    altitudeKm: number,
    ballisticCoeffKgM2: number = DEFAULT_BALLISTIC_COEFF_KG_M2,
    regime: SolarFluxRegime | { f107Sfu: number; ap: number } = 'MODERATE'
): number {
    if (!Number.isFinite(altitudeKm)) {
        throw new RangeError(`altitudeKm must be finite, got ${String(altitudeKm)}`);
    }
    if (!Number.isFinite(ballisticCoeffKgM2) || ballisticCoeffKgM2 <= 0) {
        throw new RangeError(`ballisticCoeffKgM2 must be finite and > 0, got ${String(ballisticCoeffKgM2)}`);
    }

    const solar = resolveSolarParameters(regime);
    const h0 = Math.min(1500.0, Math.max(121.0, altitudeKm));
    const nSub = Math.max(40, 2 * Math.ceil((h0 - 120.0) / 4.0));
    const dh = (h0 - 120.0) / nSub;

    const integrand = (h: number): number => {
        const rho = evaluateThermosphericDensityKgM3(h, solar);
        return 1.0 / (Math.sqrt(MU_KM3_S2 * (EARTH_RADIUS_KM + h)) * rho);
    };

    let sum = integrand(120.0) + integrand(h0);
    for (let j = 1; j < nSub; j++) {
        const h = 120.0 + j * dh;
        sum += (j & 1 ? 4.0 : 2.0) * integrand(h);
    }

    return (ballisticCoeffKgM2 / LIFETIME_DENOM_SCALE) * (dh / 3.0) * sum;
}
