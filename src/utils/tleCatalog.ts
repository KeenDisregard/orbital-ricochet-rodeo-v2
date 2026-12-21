import * as satellite from 'satellite.js';
import type { ExtendedSatRec, OrbitClass, TLE } from '../types/aerospace';

/**
 * 24-character Alpha-5 prefix alphabet (omits 'I' and 'O').
 * Encodes catalog numbers 100,000 ('A0000') through 339,999 ('Z9999').
 */
export const ALPHA5_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ';

/**
 * Five disjoint KG-1-06 canonical catalog identifier partitions:
 * - 1: 1..99,999 (5-digit decimal NORAD catalog numbers)
 * - 2: 100,000..339,999 (Space-Track Alpha-5 A0000-Z9999 excl. I/O)
 * - 3: 340,000..999,999 (extended 6-digit OMM / mega-shell synthetic IDs)
 * - 4: 1,000,000..2,099,999 (WebGL2 .orb VBO field: 1M background + 100k Tier (b) cloud reserve)
 * - 5: >= 10,000,000 (foreground Tier (a) SGP4-screened live G1..G3 breakup fragments)
 */
export function getCatalogIdPartition(canonicalId: number): 1 | 2 | 3 | 4 | 5 {
    if (
        !Number.isInteger(canonicalId) ||
        canonicalId <= 0 ||
        (canonicalId >= 2_100_000 && canonicalId < 10_000_000)
    ) {
        throw new RangeError(`Invalid or gap canonical catalog ID: ${String(canonicalId)}`);
    }
    if (canonicalId <= 99_999) {
        return 1;
    }
    if (canonicalId <= 339_999) {
        return 2;
    }
    if (canonicalId <= 999_999) {
        return 3;
    }
    if (canonicalId <= 2_099_999) {
        return 4;
    }
    return 5;
}

function isPrintableAscii(text: string): boolean {
    for (let i = 0; i < text.length; i++) {
        const ch = text.charCodeAt(i);
        if (ch < 0x20 || ch > 0x7e) {
            return false;
        }
    }
    return true;
}

/**
 * Normalize a Vite/runtime base URL prefix so it always terminates with '/'.
 */
export function resolveBasePrefix(overrideBase?: string): string {
    const viteBase =
        overrideBase !== undefined
            ? overrideBase
            : (typeof import.meta !== 'undefined' && import.meta.env?.BASE_URL) || '/';
    const normalized = viteBase.length > 0 ? viteBase : '/';
    return normalized.endsWith('/') ? normalized : `${normalized}/`;
}

/**
 * Convert numeric, zero-padded decimal, or 5-character Alpha-5 catalog identifiers
 * into canonical unpadded decimal strings (e.g. "00005" -> "5", "A0000" -> "100000").
 */
export function normalizeCatalogKey(raw: string | number): string {
    if (typeof raw === 'number') {
        if (!Number.isFinite(raw) || Math.trunc(raw) !== raw || raw < 0) {
            throw new Error(`Invalid numeric catalog key: ${String(raw)}`);
        }
        return raw === 0 ? '0' : String(raw);
    }

    const token = raw.trim();
    if (token.length === 0) {
        throw new Error('Catalog key cannot be empty');
    }

    if (/^[A-Za-z][0-9]{4}$/.test(token)) {
        const prefix = token.charAt(0).toUpperCase();
        const idx = ALPHA5_ALPHABET.indexOf(prefix);
        if (idx < 0) {
            throw new Error(`Invalid Alpha-5 prefix character "${token.charAt(0)}" in catalog key "${raw}"`);
        }
        const tail = Number(token.slice(1));
        return String((10 + idx) * 10000 + tail);
    }

    if (/^[0-9]+$/.test(token)) {
        const stripped = token.replace(/^0+/, '');
        return stripped.length > 0 ? stripped : '0';
    }

    throw new Error(`Invalid catalog key format: "${raw}"`);
}

function scanCatalogTokenBounds(trimmed: string, isLine1: boolean): { start: number; end: number } {
    let start = 2;
    while (start < trimmed.length && trimmed.charAt(start) === ' ') {
        start++;
    }
    let end = start;
    while (end < trimmed.length) {
        const ch = trimmed.charAt(end);
        if (ch === ' ' || ch === '\t') {
            break;
        }
        if (isLine1 && end > start && (ch === 'U' || ch === 'C' || ch === 'S')) {
            break;
        }
        end++;
    }
    if (end <= start) {
        throw new Error('Missing catalog identifier token in TLE line');
    }
    return { start, end };
}

/**
 * Parse canonical catalog ID from TLE Line 1 or Line 2, supporting right-aligned
 * short IDs, 5-digit numeric IDs, Alpha-5 IDs, and extended >5-digit numeric IDs.
 */
export function parseCatalogId(
    line: string,
    expectedLineNum?: 1 | 2
): { id: number; canonicalKey: string } {
    const trimmed = line.replace(/[\r\n]+$/, '');
    if (trimmed.length < 7) {
        throw new Error(`TLE line too short (${trimmed.length} chars) to parse catalog ID`);
    }

    const prefix = trimmed.slice(0, 2);
    if (expectedLineNum === 1 && prefix !== '1 ') {
        throw new Error(`Expected TLE Line 1 prefix "1 ", got "${prefix}"`);
    }
    if (expectedLineNum === 2 && prefix !== '2 ') {
        throw new Error(`Expected TLE Line 2 prefix "2 ", got "${prefix}"`);
    }
    if (expectedLineNum === undefined && prefix !== '1 ' && prefix !== '2 ') {
        throw new Error(`Expected TLE line prefix "1 " or "2 ", got "${prefix}"`);
    }

    const isLine1 = prefix === '1 ';
    const { start, end } = scanCatalogTokenBounds(trimmed, isLine1);
    const token = trimmed.slice(start, end);
    const canonicalKey = normalizeCatalogKey(token);
    return { id: Number(canonicalKey), canonicalKey };
}

/**
 * Format a non-negative integer NORAD ID into its 5-character TLE field:
 * - 0 -> "00000"
 * - 1..99,999 -> zero-padded 5-digit decimal
 * - 100,000..339,999 -> Alpha-5 ("A0000".."Z9999")
 * - >339,999 -> "00000" placeholder (runtime identity remains in catalogNo/satId)
 */
export function formatCatalogId5(noradId: number): string {
    if (!Number.isFinite(noradId) || Math.trunc(noradId) !== noradId || noradId < 0) {
        throw new RangeError(`formatCatalogId5 requires a non-negative integer, got ${String(noradId)}`);
    }
    if (noradId === 0) {
        return '00000';
    }
    if (noradId <= 99999) {
        return String(noradId).padStart(5, '0');
    }
    if (noradId <= 339999) {
        const prefixIdx = Math.floor(noradId / 10000) - 10;
        const suffix = String(noradId % 10000).padStart(4, '0');
        return `${ALPHA5_ALPHABET.charAt(prefixIdx)}${suffix}`;
    }
    return '00000';
}

/**
 * Compute modulo-10 TLE checksum across the full provided substring without truncation.
 */
export function computeTleChecksum(lineWithoutChecksum: string): number {
    let sum = 0;
    for (let i = 0; i < lineWithoutChecksum.length; i++) {
        const ch = lineWithoutChecksum.charCodeAt(i);
        if (ch >= 48 && ch <= 57) {
            sum += ch - 48;
        } else if (ch === 45) {
            sum += 1;
        }
    }
    return sum % 10;
}

/**
 * Verify printable ASCII (0x20..0x7E), length >= 69, and trailing modulo-10 checksum.
 */
export function validateTleChecksum(line: string): boolean {
    if (line.length < 69 || !isPrintableAscii(line)) {
        return false;
    }
    const lastCode = line.charCodeAt(line.length - 1);
    if (lastCode < 48 || lastCode > 57) {
        return false;
    }
    const expected = computeTleChecksum(line.slice(0, line.length - 1));
    return expected === (lastCode - 48);
}

function normalizeSingleLineForSgp4(raw: string, isLine1: boolean): string {
    const { start, end } = scanCatalogTokenBounds(raw, isLine1);
    const token = raw.slice(start, end);
    const isAlpha5 = token.length === 5 && /^[A-Za-z][0-9]{4}$/.test(token);
    const isExtended = (end - 2) > 5;

    let rewritten = raw;
    if (isAlpha5 || isExtended) {
        rewritten = `${raw.slice(0, 2)}00000${raw.slice(end)}`;
    }

    if (rewritten.length !== 69) {
        throw new Error(
            `Normalized TLE Line ${isLine1 ? '1' : '2'} must be exactly 69 characters, got ${rewritten.length}`
        );
    }

    const body68 = rewritten.slice(0, 68);
    return `${body68}${computeTleChecksum(body68)}`;
}

/**
 * Validate incoming TLE lines (ASCII, prefixes, checksums, Line-1/Line-2 ID parity)
 * and rewrite Alpha-5 or extended >5-digit IDs to "00000" with strict 69-char output
 * and recomputed index-68 modulo-10 checksums for SGP4 parsing.
 */
export function normalizeTleForSgp4(
    line1: string,
    line2: string
): { line1: string; line2: string; canonicalKey: string; noradId: number } {
    const raw1 = line1.replace(/[\r\n]+$/, '');
    const raw2 = line2.replace(/[\r\n]+$/, '');

    if (raw1.length < 69 || !isPrintableAscii(raw1) || !raw1.startsWith('1 ')) {
        throw new Error('Invalid TLE Line 1: requires printable ASCII, prefix "1 ", and length >= 69');
    }
    if (raw2.length < 69 || !isPrintableAscii(raw2) || !raw2.startsWith('2 ')) {
        throw new Error('Invalid TLE Line 2: requires printable ASCII, prefix "2 ", and length >= 69');
    }
    if (!validateTleChecksum(raw1)) {
        throw new Error('Invalid TLE Line 1 checksum');
    }
    if (!validateTleChecksum(raw2)) {
        throw new Error('Invalid TLE Line 2 checksum');
    }

    const parsed1 = parseCatalogId(raw1, 1);
    const parsed2 = parseCatalogId(raw2, 2);
    if (parsed1.canonicalKey !== parsed2.canonicalKey) {
        throw new Error(
            `TLE Line 1 catalog ID (${parsed1.canonicalKey}) disagrees with Line 2 (${parsed2.canonicalKey})`
        );
    }

    const norm1 = normalizeSingleLineForSgp4(raw1, true);
    const norm2 = normalizeSingleLineForSgp4(raw2, false);

    return {
        line1: norm1,
        line2: norm2,
        canonicalKey: parsed1.canonicalKey,
        noradId: parsed1.id
    };
}

/**
 * Guarded SGP4 parser: validates and normalizes TLE lines before invoking satellite.twoline2satrec.
 */
export function safeTwoline2satrec(tle: Pick<TLE, 'line1' | 'line2'>): ExtendedSatRec {
    const norm = normalizeTleForSgp4(tle.line1, tle.line2);
    const rec = satellite.twoline2satrec(norm.line1, norm.line2) as ExtendedSatRec;
    if (!rec || !Number.isFinite(rec.no) || !Number.isFinite(rec.ecco)) {
        throw new Error('satellite.twoline2satrec produced non-finite orbital elements');
    }
    return rec;
}

/**
 * Resolve the canonical unpadded decimal string key for a TLE record.
 * Treats empty or placeholder catalogNo ("", "0", "00000") as absent when satId > 0.
 */
export function getCanonicalSatKey(sat: TLE): string {
    if (sat.catalogNo !== undefined) {
        const trimmed = sat.catalogNo.trim();
        if (trimmed.length > 0 && trimmed !== '0' && trimmed !== '00000') {
            try {
                const normalized = normalizeCatalogKey(trimmed);
                if (normalized !== '0') {
                    return normalized;
                }
            } catch {
                // Fall through to satId / line1 resolution
            }
        }
    }

    if (sat.satId !== undefined && Number.isInteger(sat.satId) && sat.satId > 0) {
        return normalizeCatalogKey(sat.satId);
    }

    return parseCatalogId(sat.line1, 1).canonicalKey;
}

/**
 * Classify orbital regime consistently across loaders, renderers, UI panels, and screening.
 */
export function classifyOrbitType(rec: { no: number; ecco: number }): OrbitClass {
    if (rec.ecco > 0.25) {
        return 'HEO';
    }
    const meanMotion = (rec.no * 1440) / (2 * Math.PI);
    if (meanMotion >= 11.25) {
        return 'LEO';
    }
    if (meanMotion >= 0.9 && meanMotion <= 1.1) {
        return 'GEO';
    }
    return 'MEO';
}

/**
 * Shared satellite visibility predicate enforcing both constellation presets and orbit filters.
 */
export function isSatelliteVisible(
    sat: TLE,
    orbitType: OrbitClass,
    visibleConstellations: Record<string, boolean>,
    satelliteFilters: Record<OrbitClass, boolean>,
    isAnyConstellationActive: boolean
): boolean {
    const groups = sat.constellationIds?.length
        ? sat.constellationIds
        : (sat.constellationId ? [sat.constellationId] : []);
    const matchesConstellation =
        !isAnyConstellationActive || groups.some((g) => visibleConstellations[g] === true);
    return matchesConstellation && satelliteFilters[orbitType] === true;
}
