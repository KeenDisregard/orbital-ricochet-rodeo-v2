import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import ts from 'typescript';

const REPO_ROOT = process.cwd();
const args = process.argv.slice(2);
const DRY_RUN = args.includes('--dry-run');

function getFlagValue(name, fallback) {
    const idx = args.indexOf(name);
    if (idx !== -1 && idx + 1 < args.length) return args[idx + 1];
    return fallback;
}

const OUT_FILE = getFlagValue('--out', 'outputs/stryker_mutation.json');
const ONLY_FILTER = getFlagValue('--only', null);
const MAX_PER_FILE_RAW = getFlagValue('--max-per-file', null);
const MAX_PER_FILE = MAX_PER_FILE_RAW !== null ? Math.max(1, Number(MAX_PER_FILE_RAW)) : null;
const EQUIV_JSON_PATH = getFlagValue('--equivalent-proven', null);
const MUTANT_TIMEOUT_MS = Number(getFlagValue('--timeout-ms', '45000'));

const Z_95 = 1.959963984540054;
const TARGET_DIRS = ['src/math', 'src/physics', 'src/walkthrough', 'src/utils', 'src/services'];
const EXTRA_FILES = ['src/store/useStore.ts'];

function toPosixRelative(absPath) {
    return path.relative(REPO_ROOT, absPath).split(path.sep).join('/');
}

function discoverTargetFiles() {
    const files = new Set();
    for (const relDir of TARGET_DIRS) {
        const fullDir = path.join(REPO_ROOT, relDir);
        if (!fs.existsSync(fullDir)) continue;
        for (const entry of fs.readdirSync(fullDir, { withFileTypes: true })) {
            if (!entry.isFile()) continue;
            if (!entry.name.endsWith('.ts')) continue;
            if (entry.name.endsWith('.d.ts') || entry.name.endsWith('.test.ts')) continue;
            files.add(path.join(fullDir, entry.name));
        }
    }
    for (const relFile of EXTRA_FILES) {
        const full = path.join(REPO_ROOT, relFile);
        if (fs.existsSync(full)) files.add(full);
    }
    let sorted = [...files].sort((a, b) => toPosixRelative(a).localeCompare(toPosixRelative(b)));
    if (ONLY_FILTER) {
        sorted = sorted.filter((f) => toPosixRelative(f).includes(ONLY_FILTER));
    }
    return sorted;
}

function computeWilson95(killed, total) {
    if (total <= 0) return { lowerPct: 0, upperPct: 0 };
    const p = killed / total;
    const z2 = Z_95 * Z_95;
    const denom = 1 + z2 / total;
    const center = p + z2 / (2 * total);
    const half = Z_95 * Math.sqrt((p * (1 - p) + z2 / (4 * total)) / total);
    return {
        lowerPct: Number((((center - half) / denom) * 100).toFixed(2)),
        upperPct: Number((((center + half) / denom) * 100).toFixed(2)),
    };
}

function selectStratifiedMutants(mutants, cap) {
    if (cap === null || mutants.length <= cap) return mutants;
    if (cap === 1) return [mutants[Math.floor((mutants.length - 1) / 2)]];
    const selected = [];
    const used = new Set();
    for (let i = 0; i < cap; i++) {
        const idx = Math.round((i * (mutants.length - 1)) / (cap - 1));
        if (!used.has(idx)) {
            used.add(idx);
            selected.push(mutants[idx]);
        }
    }
    return selected;
}

function extractMutantsFromSource(relFile, sourceText) {
    const sf = ts.createSourceFile(relFile, sourceText, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
    const mutants = [];

    function isInTypeContext(node) {
        let cur = node.parent;
        while (cur) {
            if (
                ts.isTypeNode(cur) ||
                ts.isInterfaceDeclaration(cur) ||
                ts.isTypeAliasDeclaration(cur) ||
                ts.isTypeParameterDeclaration(cur)
            ) {
                return true;
            }
            cur = cur.parent;
        }
        return false;
    }

    function pushMutant(operator, start, end, replacement) {
        const originalCode = sourceText.slice(start, end);
        if (originalCode === replacement) return;
        const lc = sf.getLineAndCharacterOfPosition(start);
        mutants.push({
            file: relFile,
            line: lc.line + 1,
            column: lc.character + 1,
            operator,
            start,
            end,
            originalCode,
            mutatedCode: replacement,
        });
    }

    function visit(node) {
        if (
            ts.isTypeNode(node) ||
            ts.isInterfaceDeclaration(node) ||
            ts.isTypeAliasDeclaration(node) ||
            ts.isImportDeclaration(node) ||
            ts.isExportDeclaration(node)
        ) {
            return;
        }

        if (!isInTypeContext(node)) {
            if (ts.isBinaryExpression(node)) {
                const op = node.operatorToken;
                const kind = op.kind;
                const s = op.getStart(sf);
                const e = op.getEnd();

                // 1. LogicalOperator
                if (kind === ts.SyntaxKind.AmpersandAmpersandToken) pushMutant('LogicalOperator', s, e, '||');
                else if (kind === ts.SyntaxKind.BarBarToken) pushMutant('LogicalOperator', s, e, '&&');
                // 2. EqualityOperator
                else if (kind === ts.SyntaxKind.EqualsEqualsEqualsToken) pushMutant('EqualityOperator', s, e, '!==');
                else if (kind === ts.SyntaxKind.ExclamationEqualsEqualsToken) pushMutant('EqualityOperator', s, e, '===');
                else if (kind === ts.SyntaxKind.EqualsEqualsToken) pushMutant('EqualityOperator', s, e, '!=');
                else if (kind === ts.SyntaxKind.ExclamationEqualsToken) pushMutant('EqualityOperator', s, e, '==');
                else if (kind === ts.SyntaxKind.LessThanEqualsToken) pushMutant('EqualityOperator', s, e, '<');
                else if (kind === ts.SyntaxKind.GreaterThanEqualsToken) pushMutant('EqualityOperator', s, e, '>');
                // 3. ArithmeticOperator (avoid mutating string concatenation on + where operand is string literal)
                else if (kind === ts.SyntaxKind.PlusToken) {
                    const leftIsStr = ts.isStringLiteral(node.left) || ts.isNoSubstitutionTemplateLiteral(node.left) || ts.isTemplateExpression(node.left);
                    const rightIsStr = ts.isStringLiteral(node.right) || ts.isNoSubstitutionTemplateLiteral(node.right) || ts.isTemplateExpression(node.right);
                    if (!leftIsStr && !rightIsStr) {
                        pushMutant('ArithmeticOperator', s, e, '-');
                    }
                } else if (kind === ts.SyntaxKind.MinusToken) pushMutant('ArithmeticOperator', s, e, '+');
                else if (kind === ts.SyntaxKind.AsteriskToken) pushMutant('ArithmeticOperator', s, e, '/');
                else if (kind === ts.SyntaxKind.SlashToken) pushMutant('ArithmeticOperator', s, e, '*');
                else if (kind === ts.SyntaxKind.PercentToken) pushMutant('ArithmeticOperator', s, e, '*');
            } else if (ts.isConditionalExpression(node)) {
                // 4. ConditionalExpression: swap true/false branches
                const tStart = node.whenTrue.getStart(sf);
                const tEnd = node.whenTrue.getEnd();
                const fStart = node.whenFalse.getStart(sf);
                const fEnd = node.whenFalse.getEnd();
                const trueText = sourceText.slice(tStart, tEnd);
                const falseText = sourceText.slice(fStart, fEnd);
                const fullStart = node.condition.getStart(sf);
                const fullEnd = node.whenFalse.getEnd();
                const condText = sourceText.slice(fullStart, node.questionToken.getStart(sf)).trim();
                pushMutant('ConditionalExpression', fullStart, fullEnd, `${condText} ? ${falseText} : ${trueText}`);
            } else if (ts.isPrefixUnaryExpression(node)) {
                // 5. UnaryOperator
                const op = node.operator;
                if (op === ts.SyntaxKind.ExclamationToken) {
                    const operandText = sourceText.slice(node.operand.getStart(sf), node.operand.getEnd());
                    pushMutant('UnaryOperator', node.getStart(sf), node.getEnd(), operandText);
                } else if (op === ts.SyntaxKind.MinusToken) {
                    const operandText = sourceText.slice(node.operand.getStart(sf), node.operand.getEnd());
                    pushMutant('UnaryOperator', node.getStart(sf), node.getEnd(), `+${operandText}`);
                }
            }
        }

        ts.forEachChild(node, visit);
    }

    visit(sf);
    return selectStratifiedMutants(mutants, MAX_PER_FILE);
}

function validateEquivalentProven(entries, totalMutants) {
    const errors = [];
    const ALLOWED_CATEGORIES = new Set(['IEEE754_IDENTITY', 'DEAD_DEFENSIVE_CLAMP', 'MONOTONIC_TIE_BREAK']);
    const maxAllowed = Math.floor(totalMutants * 0.05);
    if (entries.length > maxAllowed) {
        errors.push(`equivalentProven count ${entries.length} exceeds 5.0% ceiling (${maxAllowed})`);
    }
    const seenProofs = new Set();
    for (let i = 0; i < entries.length; i++) {
        const e = entries[i];
        if (!e || typeof e !== 'object') {
            errors.push(`equivalentProven[${i}] must be an object`);
            continue;
        }
        for (const k of ['file', 'operator', 'originalCode', 'mutatedCode', 'equivalenceCategory', 'proof']) {
            if (typeof e[k] !== 'string' || e[k].length === 0) {
                errors.push(`equivalentProven[${i}].${k} must be a non-empty string`);
            }
        }
        if (!Number.isInteger(e.line) || !Number.isInteger(e.column)) {
            errors.push(`equivalentProven[${i}] line/column must be integers`);
        }
        if (!ALLOWED_CATEGORIES.has(e.equivalenceCategory)) {
            errors.push(`equivalentProven[${i}].equivalenceCategory invalid: ${e.equivalenceCategory}`);
        }
        const normProof = (e.proof || '').trim().toLowerCase().replace(/\s+/g, ' ');
        if (normProof.length < 40) {
            errors.push(`equivalentProven[${i}].proof must be >= 40 chars`);
        }
        if (seenProofs.has(normProof)) {
            errors.push(`equivalentProven[${i}].proof is duplicated`);
        }
        seenProofs.add(normProof);
        const tokens = (e.originalCode || '').match(/[A-Za-z0-9_]+/g) || [];
        if (tokens.length > 0 && !tokens.some((tok) => (e.proof || '').includes(tok))) {
            errors.push(`equivalentProven[${i}].proof must reference at least one token from originalCode`);
        }
    }
    return errors;
}

function copyWorkspaceToTemp(tempDir) {
    const entriesToCopy = ['src', 'tests', 'package.json', 'tsconfig.json', 'vitest.config.ts', 'vite.config.ts', 'public'];
    for (const entry of entriesToCopy) {
        const src = path.join(REPO_ROOT, entry);
        if (!fs.existsSync(src)) continue;
        const dst = path.join(tempDir, entry);
        fs.cpSync(src, dst, { recursive: true });
    }
    const nmSrc = path.join(REPO_ROOT, 'node_modules');
    const nmDst = path.join(tempDir, 'node_modules');
    fs.symlinkSync(nmSrc, nmDst, process.platform === 'win32' ? 'junction' : 'dir');
}

function run() {
    const targetFiles = discoverTargetFiles();
    const allMutants = [];
    const fileSources = new Map();
    const fileMutantCounts = new Map();

    for (const absPath of targetFiles) {
        const relFile = toPosixRelative(absPath);
        const srcText = fs.readFileSync(absPath, 'utf8');
        fileSources.set(relFile, srcText);
        const mutants = extractMutantsFromSource(relFile, srcText);
        fileMutantCounts.set(relFile, mutants.length);
        allMutants.push(...mutants);
    }

    let equivalentProven = [];
    if (EQUIV_JSON_PATH && fs.existsSync(EQUIV_JSON_PATH)) {
        equivalentProven = JSON.parse(fs.readFileSync(EQUIV_JSON_PATH, 'utf8'));
    }

    const eqErrors = validateEquivalentProven(equivalentProven, allMutants.length);
    if (eqErrors.length > 0) {
        console.error('[FAIL] equivalentProven validation errors:');
        for (const e of eqErrors) console.error(`  - ${e}`);
        process.exit(1);
    }

    const eqKeySet = new Set(equivalentProven.map((e) => `${e.file}:${e.line}:${e.column}:${e.operator}`));

    console.log(`=== ORR v2.0 5-Operator AST Mutation Harness ===`);
    console.log(`Target files: ${targetFiles.length} | Total mutants: ${allMutants.length} | Per-file cap: ${MAX_PER_FILE ?? 'uncapped'}`);

    if (DRY_RUN) {
        const byOp = {};
        for (const m of allMutants) byOp[m.operator] = (byOp[m.operator] || 0) + 1;
        console.log('Dry-run operator breakdown:', JSON.stringify(byOp));
        const report = {
            schema: 'orr-ast-mutation-v2',
            tool: 'vitest-5op-ast-mutator',
            dryRun: true,
            totalFiles: targetFiles.length,
            totalMutants: allMutants.length,
            perFileCap: MAX_PER_FILE,
            samplingStrategy: MAX_PER_FILE !== null ? 'stratified-even' : 'exhaustive',
            operators: ['LogicalOperator', 'EqualityOperator', 'ArithmeticOperator', 'ConditionalExpression', 'UnaryOperator'],
            operatorCounts: byOp,
            files: targetFiles.map((f) => {
                const rel = toPosixRelative(f);
                return { file: rel, totalMutants: fileMutantCounts.get(rel) || 0 };
            }),
        };
        console.log(JSON.stringify(report, null, 2));
        return;
    }

    // Expand Windows 8.3 short paths (e.g. SYS_EL~1) so `vitest related` resolves imports accurately.
    const tempDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'orr-mut-')));
    const results = [];
    const perFileStats = new Map();
    for (const absPath of targetFiles) {
        const rel = toPosixRelative(absPath);
        perFileStats.set(rel, { file: rel, totalMutants: 0, killed: 0, survived: 0, timeout: 0, equivalentCount: 0, mutationScorePct: 100.0 });
    }

    try {
        copyWorkspaceToTemp(tempDir);

        // Baseline check in isolated copy first.
        const vitestBin = path.join(tempDir, 'node_modules', 'vitest', 'vitest.mjs');
        execFileSync(process.execPath, [vitestBin, 'run'], {
            cwd: tempDir,
            stdio: 'ignore',
            timeout: 120000,
        });

        const runStartMs = performance.now();
        let id = 0;
        for (const m of allMutants) {
            id += 1;
            const stat = perFileStats.get(m.file);
            stat.totalMutants += 1;

            const key = `${m.file}:${m.line}:${m.column}:${m.operator}`;
            if (eqKeySet.has(key)) {
                stat.equivalentCount += 1;
                results.push({ id, file: m.file, line: m.line, column: m.column, operator: m.operator, originalCode: m.originalCode, mutatedCode: m.mutatedCode, status: 'Equivalent' });
                continue;
            }

            const origText = fileSources.get(m.file);
            const mutatedText = origText.slice(0, m.start) + m.mutatedCode + origText.slice(m.end);
            const targetInTemp = path.join(tempDir, m.file);
            fs.writeFileSync(targetInTemp, mutatedText, 'utf8');

            let status = 'Survived';
            try {
                // Targeted execution: only run tests transitively importing the mutated file.
                execFileSync(
                    process.execPath,
                    [vitestBin, 'related', m.file, '--run', '--bail=1', '--passWithNoTests'],
                    {
                        cwd: tempDir,
                        stdio: 'ignore',
                        timeout: MUTANT_TIMEOUT_MS,
                    }
                );
                status = 'Survived';
                stat.survived += 1;
            } catch (err) {
                if (err && err.killed && err.signal === 'SIGTERM') {
                    status = 'Timeout';
                    stat.timeout += 1;
                } else {
                    status = 'Killed';
                    stat.killed += 1;
                }
            } finally {
                fs.writeFileSync(targetInTemp, origText, 'utf8');
            }

            if (id % 15 === 0 || id === allMutants.length) {
                const elapsedSec = ((performance.now() - runStartMs) / 1000).toFixed(1);
                console.log(`[progress] ${id}/${allMutants.length} (${elapsedSec}s elapsed)`);
            }

            results.push({ id, file: m.file, line: m.line, column: m.column, operator: m.operator, originalCode: m.originalCode, mutatedCode: m.mutatedCode, status });
        }
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }

    const totalMutants = allMutants.length;
    const rawKilled = results.filter((r) => r.status === 'Killed' || r.status === 'Timeout').length;
    const rawSurvived = results.filter((r) => r.status === 'Survived').length;
    const rawTimeout = results.filter((r) => r.status === 'Timeout').length;
    const adjustedTotal = totalMutants - equivalentProven.length;
    const rawScorePct = totalMutants > 0 ? Number(((rawKilled / totalMutants) * 100).toFixed(2)) : 100.0;
    const scorePct = adjustedTotal > 0 ? Number(((rawKilled / adjustedTotal) * 100).toFixed(2)) : 100.0;
    const rawCi = computeWilson95(rawKilled, totalMutants);
    const adjCi = computeWilson95(rawKilled, adjustedTotal);

    const floorFailures = [];
    const filesReport = [];
    for (const stat of perFileStats.values()) {
        const nonEq = stat.totalMutants - stat.equivalentCount;
        const effectiveKilled = stat.killed + stat.timeout;
        stat.mutationScorePct = nonEq > 0 ? Number(((effectiveKilled / nonEq) * 100).toFixed(2)) : 100.0;
        filesReport.push(stat);
        if (nonEq >= 5 && stat.mutationScorePct < 75.0) {
            floorFailures.push(`${stat.file}: ${stat.mutationScorePct}% < 75.0% floor (${effectiveKilled}/${nonEq})`);
        } else if (nonEq >= 1 && nonEq < 5 && effectiveKilled !== nonEq) {
            floorFailures.push(`${stat.file}: ${effectiveKilled}/${nonEq} < 100.0% floor for small-n module`);
        }
    }

    const killedCount = rawKilled - rawTimeout;
    const killRate = totalMutants > 0 ? Number((rawKilled / totalMutants).toFixed(4)) : 1.0;

    const report = {
        schema: 'orr-ast-mutation-v2',
        tool: 'vitest-5op-ast-mutator',
        timestampUtc: new Date().toISOString(),
        kill_rate: killRate,
        killed: killedCount,
        survived: rawSurvived,
        timeout: rawTimeout,
        total: totalMutants,
        perFileCap: MAX_PER_FILE,
        samplingStrategy: MAX_PER_FILE !== null ? 'stratified-even' : 'exhaustive',
        operators: ['LogicalOperator', 'EqualityOperator', 'ArithmeticOperator', 'ConditionalExpression', 'UnaryOperator'],
        summary: {
            totalMutants,
            killed: killedCount,
            timeout: rawTimeout,
            survived: rawSurvived,
            equivalentCount: equivalentProven.length,
            rawMutationScorePct: rawScorePct,
            rawWilson95LowerBoundPct: rawCi.lowerPct,
            rawWilson95UpperBoundPct: rawCi.upperPct,
            mutationScorePct: scorePct,
            wilson95LowerBoundPct: adjCi.lowerPct,
            wilson95UpperBoundPct: adjCi.upperPct,
            status: rawCi.lowerPct >= 80.0 && adjCi.lowerPct >= 85.0 && floorFailures.length === 0 ? 'CLEAN_PASS' : 'FAIL',
        },
        equivalentProven,
        files: filesReport,
        floorFailures,
        mutants: results,
    };

    const serializedReport = JSON.stringify(report, null, 2) + '\n';
    const userToken = process.env.USERNAME || process.env.USER || '';
    const hasUserToken = userToken.length >= 4 && serializedReport.toLowerCase().includes(userToken.toLowerCase());
    if (/[A-Za-z]:\\|\/Users\/|\/home\//i.test(serializedReport) || hasUserToken) {
        throw new Error('Refusing to write mutation report containing a host-specific path');
    }

    const absOut = path.resolve(REPO_ROOT, OUT_FILE);
    fs.mkdirSync(path.dirname(absOut), { recursive: true });
    fs.writeFileSync(absOut, serializedReport, 'utf8');

    console.log(`Mutation Score: ${rawKilled}/${adjustedTotal} (${scorePct}%) | Wilson 95% CI Lower: ${adjCi.lowerPct}% (raw: ${rawCi.lowerPct}%)`);
    console.log(`Report written to: ${OUT_FILE}`);

    if (report.summary.status !== 'CLEAN_PASS') {
        console.error('[FAIL] Mutation gate criteria not met.');
        if (rawCi.lowerPct < 80.0) console.error(`  - rawWilson95LowerBoundPct ${rawCi.lowerPct}% < 80.0%`);
        if (adjCi.lowerPct < 85.0) console.error(`  - wilson95LowerBoundPct ${adjCi.lowerPct}% < 85.0%`);
        for (const f of floorFailures) console.error(`  - ${f}`);
        process.exit(1);
    }
}

run();
