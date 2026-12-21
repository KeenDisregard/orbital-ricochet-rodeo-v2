import { describe, it, expect } from 'vitest';
import * as satellite from 'satellite.js';
import {
    ALPHA5_ALPHABET,
    resolveBasePrefix,
    normalizeCatalogKey,
    parseCatalogId,
    formatCatalogId5,
    computeTleChecksum,
    validateTleChecksum,
    normalizeTleForSgp4,
    safeTwoline2satrec,
    getCanonicalSatKey,
    classifyOrbitType,
    isSatelliteVisible,
} from '../../src/utils/tleCatalog';
import type { TLE, OrbitClass } from '../../src/types/aerospace';

const ISS_L1 = '1 25544U 98067A   20353.50422454  .00000862  00000-0  23696-4 0  9995';
const ISS_L2 = '2 25544  51.6442 207.2808 0002769 310.2227 154.5126 15.49138404260902';

const BASE_99999_L1 = '1 99999U 26001A   26033.49236111  .00000000  00000-0  10000-3 0  9999';
const BASE_99999_L2 = '2 99999  97.5000  80.3559 0005000 265.1296 243.6118 14.80000000000002';

const ALPHA5_A0000_L1 = '1 A0000U 26001A   26033.49236111  .00000000  00000-0  10000-3 0  9994';
const ALPHA5_A0000_L2 = '2 A0000  97.5000  80.3559 0005000 265.1296 243.6118 14.80000000000007';

const EXT_1089999_L1 = '1 1089999U 26001A   26033.49236111  .00000000  00000-0  10000-3 0  9999';
const EXT_1089999_L2 = '2 1089999  97.5000  80.3559 0005000 265.1296 243.6118 14.80000000000002';

const SHORT_255_L1 = '1   255U 26001A   26033.49236111  .00000000  00000-0  10000-3 0  9996';
const SHORT_255_L2 = '2   255  97.5000  80.3559 0005000 265.1296 243.6118 14.80000000000009';

describe('tleCatalog utilities (REQ-3-06, DEF-009, DEF-038, DEF-040, DEF-043)', () => {
    it('defines 24-character Space-Track Alpha-5 alphabet excluding I and O', () => {
        expect(ALPHA5_ALPHABET).toBe('ABCDEFGHJKLMNPQRSTUVWXYZ');
        expect(ALPHA5_ALPHABET.length).toBe(24);
        expect(ALPHA5_ALPHABET).not.toContain('I');
        expect(ALPHA5_ALPHABET).not.toContain('O');
    });

    it('normalizes decimal, padded, numeric, and case-insensitive Alpha-5 catalog keys', () => {
        expect(normalizeCatalogKey(5)).toBe('5');
        expect(normalizeCatalogKey(0)).toBe('0');
        expect(normalizeCatalogKey('00005')).toBe('5');
        expect(normalizeCatalogKey('00000')).toBe('0');
        expect(normalizeCatalogKey('  25544  ')).toBe('25544');
        expect(normalizeCatalogKey('A0000')).toBe('100000');
        expect(normalizeCatalogKey('a0001')).toBe('100001');
        expect(normalizeCatalogKey('B0001')).toBe('110001');
        expect(normalizeCatalogKey('Z9999')).toBe('339999');
        expect(normalizeCatalogKey('10000000')).toBe('10000000');

        // Reject forbidden Alpha-5 letters I/O, signed strings, non-integers
        expect(() => normalizeCatalogKey('I0001')).toThrow();
        expect(() => normalizeCatalogKey('O0001')).toThrow();
        expect(() => normalizeCatalogKey('i0001')).toThrow();
        expect(() => normalizeCatalogKey('A+123')).toThrow();
        expect(() => normalizeCatalogKey('A-123')).toThrow();
        expect(() => normalizeCatalogKey('-5')).toThrow();
        expect(() => normalizeCatalogKey(-1)).toThrow();
        expect(() => normalizeCatalogKey(Number.NaN)).toThrow();
        expect(() => normalizeCatalogKey(12.5)).toThrow();
        expect(() => normalizeCatalogKey('CUSTOM')).toThrow();
    });

    it('parses catalog IDs from Line 1 and Line 2 across 5-digit, right-aligned, Alpha-5, and extended IDs', () => {
        expect(parseCatalogId(ISS_L1, 1)).toEqual({ id: 25544, canonicalKey: '25544' });
        expect(parseCatalogId(ISS_L2, 2)).toEqual({ id: 25544, canonicalKey: '25544' });
        expect(parseCatalogId(SHORT_255_L1, 1)).toEqual({ id: 255, canonicalKey: '255' });
        expect(parseCatalogId(SHORT_255_L2, 2)).toEqual({ id: 255, canonicalKey: '255' });
        expect(parseCatalogId(ALPHA5_A0000_L1, 1)).toEqual({ id: 100000, canonicalKey: '100000' });
        expect(parseCatalogId(ALPHA5_A0000_L2, 2)).toEqual({ id: 100000, canonicalKey: '100000' });
        expect(parseCatalogId(EXT_1089999_L1, 1)).toEqual({ id: 1089999, canonicalKey: '1089999' });
        expect(parseCatalogId(EXT_1089999_L2, 2)).toEqual({ id: 1089999, canonicalKey: '1089999' });

        // Reject line prefix mismatches and short inputs
        expect(() => parseCatalogId(ISS_L1, 2)).toThrow();
        expect(() => parseCatalogId(ISS_L2, 1)).toThrow();
        expect(() => parseCatalogId('1 1234', 1)).toThrow();
    });

    it('formats 5-character TLE catalog IDs across decimal, Alpha-5, and >339999 placeholder', () => {
        expect(formatCatalogId5(0)).toBe('00000');
        expect(formatCatalogId5(5)).toBe('00005');
        expect(formatCatalogId5(25544)).toBe('25544');
        expect(formatCatalogId5(99999)).toBe('99999');
        expect(formatCatalogId5(100000)).toBe('A0000');
        expect(formatCatalogId5(100001)).toBe('A0001');
        expect(formatCatalogId5(339999)).toBe('Z9999');
        expect(formatCatalogId5(340000)).toBe('00000');
        expect(formatCatalogId5(10000000)).toBe('00000');
    });

    it('computes and validates modulo-10 checksums on 69-char and 70/71-char extended TLE lines (DEF-043)', () => {
        expect(computeTleChecksum(ISS_L1.slice(0, -1))).toBe(5);
        expect(computeTleChecksum(ISS_L2.slice(0, -1))).toBe(2);
        // 71-char extended line (70-char prefix) must NOT truncate at 68 chars
        expect(EXT_1089999_L1.length).toBe(71);
        expect(computeTleChecksum(EXT_1089999_L1.slice(0, -1))).toBe(9);
        expect(computeTleChecksum(EXT_1089999_L2.slice(0, -1))).toBe(2);

        expect(validateTleChecksum(ISS_L1)).toBe(true);
        expect(validateTleChecksum(ISS_L2)).toBe(true);
        expect(validateTleChecksum(EXT_1089999_L1)).toBe(true);
        expect(validateTleChecksum(EXT_1089999_L2)).toBe(true);

        // Bad checksum, <69 chars, NUL byte, non-ASCII
        expect(validateTleChecksum(ISS_L1.slice(0, -1) + '7')).toBe(false);
        expect(validateTleChecksum(ISS_L1.slice(0, 68))).toBe(false);
        expect(validateTleChecksum(ISS_L1.replace('98067A', '9806\x00A'))).toBe(false);
        expect(validateTleChecksum(ISS_L1.replace('98067A', '9806éA'))).toBe(false);
    });

    it('normalizes Alpha-5 and extended TLEs to 69-char SGP4 lines with identical propagation parity', () => {
        const normAlpha = normalizeTleForSgp4(ALPHA5_A0000_L1, ALPHA5_A0000_L2);
        expect(normAlpha.canonicalKey).toBe('100000');
        expect(normAlpha.noradId).toBe(100000);
        expect(normAlpha.line1.length).toBe(69);
        expect(normAlpha.line2.length).toBe(69);
        expect(normAlpha.line1.slice(2, 7)).toBe('00000');
        expect(normAlpha.line2.slice(2, 7)).toBe('00000');
        expect(validateTleChecksum(normAlpha.line1)).toBe(true);
        expect(validateTleChecksum(normAlpha.line2)).toBe(true);

        const normExt = normalizeTleForSgp4(EXT_1089999_L1, EXT_1089999_L2);
        expect(normExt.canonicalKey).toBe('1089999');
        expect(normExt.line1.length).toBe(69);
        expect(normExt.line2.length).toBe(69);
        expect(normExt.line1.slice(2, 7)).toBe('00000');
        expect(normExt.line2.slice(2, 7)).toBe('00000');

        // Reject bad checksum, trailing extra column (post-norm len != 69), and mismatched IDs
        expect(() => normalizeTleForSgp4(ISS_L1.slice(0, -1) + '7', ISS_L2)).toThrow();
        const extraColPrefix = ISS_L1.slice(0, -1) + '0';
        const extraColL1 = extraColPrefix + String(computeTleChecksum(extraColPrefix));
        expect(() => normalizeTleForSgp4(extraColL1, ISS_L2)).toThrow();
        expect(() => normalizeTleForSgp4(ISS_L1, BASE_99999_L2)).toThrow();

        // safeTwoline2satrec propagates 99999, A0000, and 1089999 to identical ECI positions
        const recBase = safeTwoline2satrec({ line1: BASE_99999_L1, line2: BASE_99999_L2 });
        const recAlpha = safeTwoline2satrec({ line1: ALPHA5_A0000_L1, line2: ALPHA5_A0000_L2 });
        const recExt = safeTwoline2satrec({ line1: EXT_1089999_L1, line2: EXT_1089999_L2 });

        const epoch = new Date(Date.UTC(2026, 1, 2, 12, 0, 0));
        const pvBase = satellite.propagate(recBase, epoch);
        const pvAlpha = satellite.propagate(recAlpha, epoch);
        const pvExt = satellite.propagate(recExt, epoch);

        expect(pvBase && typeof pvBase.position === 'object').toBe(true);
        expect(pvAlpha && typeof pvAlpha.position === 'object').toBe(true);
        expect(pvExt && typeof pvExt.position === 'object').toBe(true);
        if (pvBase && pvAlpha && pvExt && typeof pvBase.position === 'object' && typeof pvAlpha.position === 'object' && typeof pvExt.position === 'object') {
            expect(Math.abs(pvBase.position.x - pvAlpha.position.x)).toBeLessThan(1e-9);
            expect(Math.abs(pvBase.position.y - pvAlpha.position.y)).toBeLessThan(1e-9);
            expect(Math.abs(pvBase.position.z - pvAlpha.position.z)).toBeLessThan(1e-9);
            expect(Math.abs(pvBase.position.x - pvExt.position.x)).toBeLessThan(1e-9);
            expect(Math.abs(pvBase.position.y - pvExt.position.y)).toBeLessThan(1e-9);
            expect(Math.abs(pvBase.position.z - pvExt.position.z)).toBeLessThan(1e-9);
        }
    });

    it('resolves canonical satellite keys ignoring 00000 placeholder when satId > 0 and distinguishing colliding suffixes', () => {
        const placeholderL1 = '1 00000U 26001A   26033.49236111  .00000000  00000-0  10000-3 0  9994';
        const placeholderL2 = '2 00000  97.5000  80.3559 0005000 265.1296 243.6118 14.80000000000007';

        const debrisSat: TLE = {
            name: 'DEB-1',
            line1: placeholderL1,
            line2: placeholderL2,
            catalogNo: '00000',
            satId: 10000000,
        };
        expect(getCanonicalSatKey(debrisSat)).toBe('10000000');

        const s1: TLE = { name: 'SAME', line1: ISS_L1, line2: ISS_L2, catalogNo: '00001' };
        const s2: TLE = { name: 'SAME', line1: ISS_L1, line2: ISS_L2, catalogNo: '100001' };
        const s3: TLE = { name: 'SAME', line1: ISS_L1, line2: ISS_L2, catalogNo: 'B0001' };
        const s4: TLE = { name: 'SAME', line1: placeholderL1, line2: placeholderL2, catalogNo: '00000', satId: 340001 };
        const keys = new Set([getCanonicalSatKey(s1), getCanonicalSatKey(s2), getCanonicalSatKey(s3), getCanonicalSatKey(s4)]);
        expect(keys.size).toBe(4);

        const sAlpha: TLE = { name: 'ALPHA', line1: ISS_L1, line2: ISS_L2, catalogNo: 'A0001' };
        expect(getCanonicalSatKey(sAlpha)).toBe(getCanonicalSatKey(s2));
    });

    it('classifies LEO, MEO, GEO, and HEO orbits accurately', () => {
        const revDayToRadMin = (revDay: number) => (revDay * 2 * Math.PI) / 1440;
        expect(classifyOrbitType({ no: revDayToRadMin(15.5), ecco: 0.001 })).toBe('LEO');
        expect(classifyOrbitType({ no: revDayToRadMin(2.0), ecco: 0.01 })).toBe('MEO');
        expect(classifyOrbitType({ no: revDayToRadMin(1.0027), ecco: 0.0005 })).toBe('GEO');
        expect(classifyOrbitType({ no: revDayToRadMin(2.28), ecco: 0.73 })).toBe('HEO');
        expect(classifyOrbitType({ no: revDayToRadMin(12.0), ecco: 0.30 })).toBe('HEO');
    });

    it('evaluates multi-preset visibility parity with constellationIds and satelliteFilters', () => {
        const iss: TLE = {
            name: 'ISS (ZARYA)',
            line1: ISS_L1,
            line2: ISS_L2,
            catalogNo: '25544',
            constellationId: 'iss',
            constellationIds: ['iss', 'stations', 'brightest'],
            orbitType: 'LEO',
        };
        const allFilters: Record<OrbitClass, boolean> = { LEO: true, MEO: true, GEO: true, HEO: true };
        const noLeo: Record<OrbitClass, boolean> = { LEO: false, MEO: true, GEO: true, HEO: true };

        expect(isSatelliteVisible(iss, 'LEO', { stations: true }, allFilters, true)).toBe(true);
        expect(isSatelliteVisible(iss, 'LEO', { brightest: true }, allFilters, true)).toBe(true);
        expect(isSatelliteVisible(iss, 'LEO', { gps: true }, allFilters, true)).toBe(false);
        expect(isSatelliteVisible(iss, 'LEO', { iss: true }, noLeo, true)).toBe(false);
        expect(isSatelliteVisible(iss, 'LEO', {}, allFilters, false)).toBe(true);
        expect(isSatelliteVisible(iss, 'LEO', {}, noLeo, false)).toBe(false);
    });

    it('normalizes BASE_URL prefixes with guaranteed trailing slash', () => {
        expect(resolveBasePrefix('/')).toBe('/');
        expect(resolveBasePrefix('./')).toBe('./');
        expect(resolveBasePrefix('/subpath')).toBe('/subpath/');
        expect(resolveBasePrefix('/subpath/')).toBe('/subpath/');
    });

    it('enforces printable ASCII (0x20..0x7E) guard on both tle1 and tle2 even when checksum matches', () => {
        const withChecksum = (prefix: string): string => prefix + String(computeTleChecksum(prefix));

        // Control chars (< 0x20) and DEL / non-ASCII (> 0x7E)
        const forbiddenChars = [
            '\x00', // NUL
            '\x01', // SOH
            '\t',   // TAB (0x09)
            '\x0b', // VT
            '\x1f', // US
            '\r',   // embedded CR
            '\n',   // embedded LF
            '\x7f', // DEL
            '\u0080',
            '\u00e9',
            '\u2028',
        ];

        for (const ch of forbiddenChars) {
            const badL1 = withChecksum(ISS_L1.slice(0, 12) + ch + ISS_L1.slice(13, -1));
            const badL2 = withChecksum(ISS_L2.slice(0, 12) + ch + ISS_L2.slice(13, -1));

            expect(validateTleChecksum(badL1)).toBe(false);
            expect(validateTleChecksum(badL2)).toBe(false);
            expect(() => normalizeTleForSgp4(badL1, ISS_L2)).toThrow();
            expect(() => normalizeTleForSgp4(ISS_L1, badL2)).toThrow();
            expect(() => safeTwoline2satrec({ line1: badL1, line2: ISS_L2 })).toThrow();
            expect(() => safeTwoline2satrec({ line1: ISS_L1, line2: badL2 })).toThrow();
        }

        // Valid boundary printable ASCII: 0x20 (space) and 0x7E (~)
        const tildeL1 = withChecksum(ISS_L1.slice(0, 14) + '~' + ISS_L1.slice(15, -1));
        const spaceL1 = withChecksum(ISS_L1.slice(0, 14) + ' ' + ISS_L1.slice(15, -1));
        const tildeL2 = withChecksum(ISS_L2.slice(0, 7) + '~' + ISS_L2.slice(8, -1));
        expect(validateTleChecksum(tildeL1)).toBe(true);
        expect(validateTleChecksum(spaceL1)).toBe(true);
        expect(validateTleChecksum(tildeL2)).toBe(true);

        // Trailing CRLF line endings are stripped cleanly by normalizeTleForSgp4
        const crlfNorm = normalizeTleForSgp4(`${ISS_L1}\r\n`, `${ISS_L2}\r\n`);
        expect(crlfNorm.line1.length).toBe(69);
        expect(crlfNorm.line2.length).toBe(69);
        expect(crlfNorm.canonicalKey).toBe('25544');
    });

    it('validates boundary line lengths (< 69, = 69, > 69 extended IDs), checksums, and line 1/2 prefixes', () => {
        const withChecksum = (prefix: string): string => prefix + String(computeTleChecksum(prefix));

        // Length < 69 (68 chars with valid checksum, 7 chars, empty string)
        const short68L1 = withChecksum(ISS_L1.slice(0, 67));
        const short68L2 = withChecksum(ISS_L2.slice(0, 67));
        expect(short68L1.length).toBe(68);
        expect(short68L2.length).toBe(68);
        expect(validateTleChecksum(short68L1)).toBe(false);
        expect(validateTleChecksum(short68L2)).toBe(false);
        expect(validateTleChecksum('')).toBe(false);
        expect(validateTleChecksum('1 25544')).toBe(false);
        expect(() => normalizeTleForSgp4(short68L1, ISS_L2)).toThrow();
        expect(() => normalizeTleForSgp4(ISS_L1, short68L2)).toThrow();
        expect(() => normalizeTleForSgp4('', ISS_L2)).toThrow();
        expect(() => normalizeTleForSgp4('1 25544', '2 25544')).toThrow();

        // Exact 69-char line accepted
        expect(ISS_L1.length).toBe(69);
        expect(ISS_L2.length).toBe(69);
        const norm69 = normalizeTleForSgp4(ISS_L1, ISS_L2);
        expect(norm69.line1).toBe(ISS_L1);
        expect(norm69.line2).toBe(ISS_L2);

        // Extended > 69-char IDs: 6-digit (70 chars) and 8-digit (72 chars)
        for (const extId of ['100000', '10000000']) {
            const extL1 = withChecksum(`1 ${extId}` + BASE_99999_L1.slice(7, -1));
            const extL2 = withChecksum(`2 ${extId}` + BASE_99999_L2.slice(7, -1));
            expect(extL1.length).toBe(69 + (extId.length - 5));
            expect(extL2.length).toBe(69 + (extId.length - 5));
            expect(validateTleChecksum(extL1)).toBe(true);
            expect(validateTleChecksum(extL2)).toBe(true);

            const normExt = normalizeTleForSgp4(extL1, extL2);
            expect(normExt.canonicalKey).toBe(extId);
            expect(normExt.noradId).toBe(Number(extId));
            expect(normExt.line1.length).toBe(69);
            expect(normExt.line2.length).toBe(69);
            expect(validateTleChecksum(normExt.line1)).toBe(true);
            expect(validateTleChecksum(normExt.line2)).toBe(true);
        }

        // Trailing extra column on line 2 (post-norm len != 69) rejected
        const extraColL2 = withChecksum(ISS_L2.slice(0, -1) + '0');
        expect(() => normalizeTleForSgp4(ISS_L1, extraColL2)).toThrow();

        // Invalid checksums on line 1 alone, line 2 alone, and non-digit checksum characters
        const badCkL1 = ISS_L1.slice(0, -1) + String((computeTleChecksum(ISS_L1.slice(0, -1)) + 1) % 10);
        const badCkL2 = ISS_L2.slice(0, -1) + String((computeTleChecksum(ISS_L2.slice(0, -1)) + 1) % 10);
        expect(validateTleChecksum(badCkL1)).toBe(false);
        expect(validateTleChecksum(badCkL2)).toBe(false);
        expect(validateTleChecksum(ISS_L1.slice(0, -1) + 'X')).toBe(false);
        expect(validateTleChecksum(ISS_L2.slice(0, -1) + ' ')).toBe(false);
        expect(() => normalizeTleForSgp4(badCkL1, ISS_L2)).toThrow();
        expect(() => normalizeTleForSgp4(ISS_L1, badCkL2)).toThrow();

        // Missing or mismatched line prefixes ('1 ' / '2 ')
        const missingSpaceL1 = withChecksum('125544U ' + ISS_L1.slice(8, -1));
        const missingSpaceL2 = withChecksum('225544  ' + ISS_L2.slice(8, -1));
        const wrongPrefixL1 = withChecksum('3 ' + ISS_L1.slice(2, -1));
        const wrongPrefixL2 = withChecksum('3 ' + ISS_L2.slice(2, -1));
        expect(() => normalizeTleForSgp4(missingSpaceL1, ISS_L2)).toThrow();
        expect(() => normalizeTleForSgp4(ISS_L1, missingSpaceL2)).toThrow();
        expect(() => normalizeTleForSgp4(wrongPrefixL1, ISS_L2)).toThrow();
        expect(() => normalizeTleForSgp4(ISS_L1, wrongPrefixL2)).toThrow();
        expect(() => normalizeTleForSgp4(ISS_L2, ISS_L1)).toThrow();
        expect(() => normalizeTleForSgp4(ISS_L1, ISS_L1)).toThrow();
        expect(() => normalizeTleForSgp4(ISS_L2, ISS_L2)).toThrow();

        // formatCatalogId5 rejects negative / non-integer values
        expect(() => formatCatalogId5(-1)).toThrow();
        expect(() => formatCatalogId5(12.5)).toThrow();
        expect(() => formatCatalogId5(Number.NaN)).toThrow();
    });
});
