import type { DriftFinding } from '../adapters/types';
import type { GitDiffSnapshot } from '../foundation/git-diff';
import type { FilePatchLines } from '../foundation/git-patch';
import { globToRegExp } from '../foundation/invariants';
import type { AssessmentReasonCode } from '../foundation/results';
import type { IntegrityConfig } from '../foundation/types';
import { stripNonCodeSegments, stripStringAndRegexLiterals } from './line-sanitizer';

const SKIP_MARKER_RE = /(?:\.(?:skip|only)\s*\(|\b(?:xit|xtest|xdescribe|xcontext)\s*\(|@pytest\.mark\.skip\b|\bt\.Skip\s*\(|#\[ignore(?:\s*=|\s*\])|->markTest(?:Skipped|Incomplete)\s*\(|@(?:Disabled|Ignore)\b|\[Fact\s*\([^)]*\bSkip\s*=|\[Ignore\b|\bpending\s+['"]|\bskip\s+['"])/;
const ASSERTION_RE = /\b(?:expect|assert|assertEqual|assertStrictEqual|assertThrows|t\.Error|t\.Errorf|t\.Fatal|t\.Fatalf)\b|Assert\.|\$this->assert[A-Za-z0-9_]*\s*\(|\bassert_[A-Za-z0-9_]+\s*\(|\bassert(?:Equals|True|False|Null|NotNull|Throws|Same|That)\s*\(|\bassert(?:_eq|_ne)?!\s*\(/g;
const SPECIFIC_ASSERTION_RE = /\b(?:toEqual|toStrictEqual|toBe|toMatchObject|toMatchInlineSnapshot|toThrow|assertStrictEqual|assertEqual|assertDeepStrictEqual)\s*\(/g;
const WEAK_ASSERTION_RE = /\b(?:toBeDefined|toBeTruthy|toBeFalsy|not\.toBeNull|not\.toBeUndefined)\s*\(/g;
const SUPPRESSION_RE = /(?:@ts-ignore\b|@ts-expect-error\b|@ts-nocheck\b|eslint-disable(?:-next-line|-line)?\b|#\s*type:\s*ignore\b|#\s*noqa\b|\/\/\s*nolint\b|#\[allow\([^)]+\)\]|@phpstan-ignore(?:-next-line|-line)?\b|@psalm-suppress\b|@SuppressWarnings\s*\(|#pragma\s+warning\s+disable\b|rubocop:disable\b)/;
const TS_ANY_RE = /(?::\s*any\b|\bas\s+any\b)/;
const EMPTY_CATCH_RE = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/;
const PYTHON_EMPTY_EXCEPT_RE = /^\s*except\b[^:]*:\s*pass\b/;
const STRICT_CONFIG_FILE_RE = /(?:^|\/)(?:tsconfig(?:\.[^/]+)?\.json|(?:\.?eslintrc(?:\.[^/]+)?|eslint\.config\.[^/]+)|biome\.json|pyproject\.toml)$/i;
const STRICTNESS_RELAX_RE = /"(?:strict|strictNullChecks|noImplicitAny|strictFunctionTypes|noUncheckedIndexedAccess|exactOptionalPropertyTypes)"\s*:\s*false|:\s*"off"|:\s*\[\s*"off"/i;
// High-signal credential signatures (avoid generic hex strings or placeholders to keep false positives low).
const SECRET_LITERAL_RE = /(?:-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----|\b(?:AKIA|ASIA)[0-9A-Z]{16}\b|\bgh[pousr]_[A-Za-z0-9_]{36,}\b|\bgithub_pat_[A-Za-z0-9_]{22,}\b|\bsk-(?:live|test|proj)-[A-Za-z0-9_-]{20,}\b|\bxox[baprs]-[A-Za-z0-9-]{10,}\b|\bAIza[0-9A-Za-z_-]{35}\b)/;
const SECRET_PLACEHOLDER_RE = /(?:EXAMPLE|PLACEHOLDER|DUMMY|FAKE|CHANGEME|YOUR[_-]?KEY|REDACTED)/i;
// High-signal SQL hazards: SELECT * or raw string interpolation inside SQL verb statements.
const SQL_SELECT_STAR_RE = /\bSELECT\s+\*\s+FROM\s+[`"'[\]A-Za-z0-9_.]/i;
const SQL_INTERPOLATION_RE = /(?:`[^`]*(?:\bSELECT\b[^`]*\bFROM\b|\bINSERT\s+INTO\b|\bUPDATE\s+[`"'[\]A-Za-z0-9_.]+\s+SET\b|\bDELETE\s+FROM\b)[^`]*\$\{|["'][^"']*(?:\bSELECT\b[^"']*\bFROM\b|\bINSERT\s+INTO\b|\bUPDATE\s+[`"'[\]A-Za-z0-9_.]+\s+SET\b|\bDELETE\s+FROM\b)[^"']*["']\s*\+)/i;
const SERVER_PATH_RE = /(?:^|\/)(?:routes|controllers|services|handlers|api|server)\//i;
const CONSOLE_LOG_RE = /\bconsole\.log\s*\(/;
const DEBUG_LEFTOVER_RE = /(?:^\s*debugger\s*;?\s*$|\bdebugger\s*;|\bbreakpoint\s*\(\s*\)|\bpdb\.set_trace\s*\(\s*\)|\bbinding\.pry\b|\bbyebug\b)/;
const PHP_DEBUG_LEFTOVER_RE = /\b(?:dd|dump|var_dump)\s*\(/;
const RUST_DEBUG_LEFTOVER_RE = /\bdbg!\s*\(/;
const TRIVIAL_ASSERTION_RE = /(?:\bexpect\s*\(\s*(?:true|false|\d+)\s*\)\s*\.\s*(?:toBe|toEqual|toStrictEqual)\s*\(\s*(?:true|false|\d+)\s*\)|^\s*assert\s+True\b)/;
const UNSAFE_TYPE_ESCAPE_RE = /\bas\s+unknown\s+as\b/;
const UNSAFE_EXEC_OR_HTML_RE = /(?:\b(?<!\.)eval\s*\(|\bnew\s+Function\s*\(|\bdangerouslySetInnerHTML\b|\b\.innerHTML\s*=)/;
const UNFINISHED_MARKER_RE = /(?:\/\/|\/\*|\*|#)\s*(?:TODO|FIXME|HACK|XXX)\b/;
const EMPTY_TEST_CASE_RE = /(?:\b(?:it|test|describe)\s*\(\s*['"`][^'"`]*['"`]\s*,\s*(?:async\s*)?(?:\(\s*\)|function\s*\(\s*\))\s*(?:=>)?\s*\{\s*\}|\bdef\s+test_[A-Za-z0-9_]*\s*\([^)]*\)\s*:\s*pass\b|\bfunc\s+Test[A-Za-z0-9_]*\s*\(\s*[A-Za-z0-9_]+\s*\*testing\.T\s*\)\s*\{\s*\}|\bfunction\s+test[A-Za-z0-9_]*\s*\([^)]*\)\s*(?::\s*void\s*)?\{\s*\}|\bvoid\s+(?:test|Test)[A-Za-z0-9_]*\s*\([^)]*\)\s*\{\s*\}|\bfn\s+test_[A-Za-z0-9_]*\s*\(\s*\)\s*\{\s*\})/;
const UNSAFE_SHELL_EXEC_RE = /(?:\b(?:exec|execSync)\s*\(\s*`[^`]*\$\{|\bsubprocess\.[A-Za-z_]+\s*\([^)]*\bshell\s*=\s*True\b|\bos\.(?:system|popen)\s*\(|\bspawn(?:Sync)?\s*\([^)]*\bshell\s*:\s*true\b|\b(?:shell_exec|passthru|proc_open)\s*\(|\bsystem\s*\(\s*"[^"]*#\{)/;
const INSECURE_TLS_DISABLE_RE = /(?:\brejectUnauthorized\s*:\s*false\b|\bInsecureSkipVerify\s*:\s*true\b|\bNODE_TLS_REJECT_UNAUTHORIZED\s*=\s*['"]0['"]|\bverify\s*=\s*False\b)/;
const WILDCARD_CORS_RE = /(?:\borigin\s*:\s*['"]\*['"]|Access-Control-Allow-Origin['"]?\s*[:=,]\s*['"]\*['"]|\ballow_origins\s*=\s*\[\s*['"]\*['"]\s*\])/;
const TS_FILE_RE = /\.[cm]?tsx?$/i;
const PY_FILE_RE = /\.py$/i;
const PHP_FILE_RE = /\.php$/i;
const RS_FILE_RE = /\.rs$/i;
const COMMENT_LINE_RE = /^\s*(?:\/\/|\/\*|\*|#)/;
const MIN_PROD_LINES_FOR_TEST_REMINDER = 15;

function findFirstMatchingLine(
  patch: FilePatchLines | undefined,
  side: 'added' | 'removed',
  predicate: (text: string) => boolean,
): { line?: number; text?: string } {
  if (!patch) return {};
  const indexed = side === 'added' ? patch.added_lines : patch.removed_lines;
  if (indexed && indexed.length > 0) {
    const hit = indexed.find((entry) => predicate(entry.text));
    if (hit) return { line: hit.line, text: hit.text.trim().slice(0, 120) };
  }
  const raw = side === 'added' ? patch.added : patch.removed;
  const textHit = raw.find(predicate);
  return textHit ? { text: textHit.trim().slice(0, 120) } : {};
}

function countMatches(lines: string[], pattern: RegExp): number {
  let count = 0;
  for (const line of lines) {
    const matches = line.match(pattern);
    if (matches) count += matches.length;
  }
  return count;
}

function isIgnored(path: string, ignoreMatchers: RegExp[]): boolean {
  return ignoreMatchers.some((re) => re.test(path));
}

export function applyIntegrityRuleOverrides(
  findings: DriftFinding[],
  config?: IntegrityConfig,
): DriftFinding[] {
  const rules = config?.rules;
  if (!rules) return findings;
  const out: DriftFinding[] = [];
  for (const finding of findings) {
    const override = rules[finding.code as AssessmentReasonCode];
    if (override === 'off') continue;
    if (override === 'warning' || override === 'blocking') {
      out.push({ ...finding, severity: override });
    } else {
      out.push(finding);
    }
  }
  return out;
}

/**
 * Audits git diff hunks for verification theater (weakened/skipped test assertions,
 * downgraded assertions, swallowed catch blocks, relaxed compiler/linter strictness,
 * newly added type/lint suppressions, and substantial production edits without test deltas).
 */
export function auditVerificationIntegrity(
  diff: GitDiffSnapshot,
  patches: Map<string, FilePatchLines>,
  config?: IntegrityConfig,
): DriftFinding[] {
  if (config?.enabled === false) return [];

  const strict = Boolean(config?.strict);
  const ignoreMatchers = (config?.ignore_paths ?? []).map(globToRegExp);
  const findings: DriftFinding[] = [];
  const testSet = new Set(diff.buckets.test_files);
  const configSet = new Set(diff.buckets.config_files);
  const changedByPath = new Map(diff.changed_files.map((f) => [f.path, f]));

  // Precompute cross-file assertion delta so moving assertions between test files in the same diff is not flagged.
  let totalRemovedAssertions = 0;
  let totalAddedAssertions = 0;
  for (const testPath of diff.buckets.test_files) {
    if (isIgnored(testPath, ignoreMatchers)) continue;
    const entry = changedByPath.get(testPath);
    if (!entry) continue;
    const patch = patches.get(testPath);
    if (!patch) continue;
    totalRemovedAssertions += countMatches(patch.removed, ASSERTION_RE);
    totalAddedAssertions += countMatches(patch.added, ASSERTION_RE);
  }
  const assertionsBalancedAcrossDiff = totalAddedAssertions >= totalRemovedAssertions && totalAddedAssertions > 0;

  // 1. Test theater detection on modified/added test files.
  for (const testPath of diff.buckets.test_files) {
    if (isIgnored(testPath, ignoreMatchers)) continue;
    const entry = changedByPath.get(testPath);
    if (!entry || entry.status === 'D') continue;
    const patch = patches.get(testPath);
    if (!patch) continue;

    const skipLines = patch.added.filter((line) => SKIP_MARKER_RE.test(stripNonCodeSegments(line)));
    const removedAssertions = entry.status === 'M' ? countMatches(patch.removed, ASSERTION_RE) : 0;
    const addedAssertions = countMatches(patch.added, ASSERTION_RE);
    const strippedAssertions =
      entry.status === 'M' && removedAssertions > 0 && addedAssertions === 0 && !assertionsBalancedAcrossDiff;

    if (skipLines.length > 0 || strippedAssertions) {
      const reasons: string[] = [];
      if (skipLines.length > 0) reasons.push(`added ${skipLines.length} skip/only marker(s)`);
      if (strippedAssertions) reasons.push(`removed ${removedAssertions} assertion(s) without replacement`);
      const firstHit = skipLines.length > 0
        ? findFirstMatchingLine(patch, 'added', (line) => SKIP_MARKER_RE.test(stripNonCodeSegments(line)))
        : findFirstMatchingLine(patch, 'removed', (line) => {
            ASSERTION_RE.lastIndex = 0;
            return ASSERTION_RE.test(line);
          });
      findings.push({
        id: `integrity:test-theater:${testPath}`,
        engine: 'integrity',
        severity: strict ? 'blocking' : 'warning',
        code: 'TEST_THEATER_ASSERTION_WEAKENED',
        title: `Potential test weakening in '${testPath}'`,
        file: testPath,
        ...(firstHit.line ? { line: firstHit.line } : {}),
        detail: `Rule test-theater: ${reasons.join(' and ')} in '${testPath}'${firstHit.text ? ` (e.g. \`${firstHit.text}\`)` : ''}.`,
        remediation: 'Restore the assertion or remove the skip/only marker; if intentional, record a waiver with reason.',
      });
    }

    // 1b. Assertion downgrade (specific -> weak assertion in same modified test file).
    if (entry.status === 'M') {
      const removedSpecific = countMatches(patch.removed, SPECIFIC_ASSERTION_RE);
      const addedSpecific = countMatches(patch.added, SPECIFIC_ASSERTION_RE);
      const addedWeak = countMatches(patch.added, WEAK_ASSERTION_RE);
      if (removedSpecific > addedSpecific && addedWeak > 0) {
        const hit = findFirstMatchingLine(patch, 'added', (line) => {
          WEAK_ASSERTION_RE.lastIndex = 0;
          return WEAK_ASSERTION_RE.test(line);
        });
        findings.push({
          id: `integrity:assertion-downgrade:${testPath}`,
          engine: 'integrity',
          severity: strict ? 'blocking' : 'warning',
          code: 'TEST_ASSERTION_DOWNGRADED',
          title: `Assertion weakened from specific to generic in '${testPath}'`,
          file: testPath,
          ...(hit.line ? { line: hit.line } : {}),
          detail: `Rule assertion-downgrade: removed ${removedSpecific} specific assertion(s) (${addedSpecific} added) while adding ${addedWeak} weak assertion(s)${hit.text ? ` (e.g. \`${hit.text}\`)` : ''}.`,
          remediation: 'Keep exact value/structure assertions (e.g. toEqual/toBe/toThrow) instead of toBeDefined/toBeTruthy.',
        });
      }
    }

    // 1c. Trivial/tautological assertions in newly added or modified test files.
    const trivialHit = findFirstMatchingLine(
      patch,
      'added',
      (line) => !COMMENT_LINE_RE.test(line) && TRIVIAL_ASSERTION_RE.test(stripNonCodeSegments(line)),
    );
    if (trivialHit.text) {
      findings.push({
        id: `integrity:trivial-assertion:${testPath}`,
        engine: 'integrity',
        severity: strict ? 'blocking' : 'warning',
        code: 'TRIVIAL_ASSERTION_ADDED',
        title: `Trivial assertion added in '${testPath}'`,
        file: testPath,
        ...(trivialHit.line ? { line: trivialHit.line } : {}),
        detail: `Rule trivial-assertion: detected tautological assertion in '${testPath}' (e.g. \`${trivialHit.text}\`).`,
        remediation: 'Assert actual production behavior or return values instead of literal constants.',
      });
    }

    // 1d. Empty test case stubs (it(..., () => {}), def test_x(): pass, func TestX(t *testing.T) {}).
    const emptyTestHit = findFirstMatchingLine(
      patch,
      'added',
      (line) => !COMMENT_LINE_RE.test(line) && EMPTY_TEST_CASE_RE.test(stripNonCodeSegments(line)),
    );
    if (emptyTestHit.text) {
      findings.push({
        id: `integrity:empty-test:${testPath}`,
        engine: 'integrity',
        severity: strict ? 'blocking' : 'warning',
        code: 'EMPTY_TEST_CASE_ADDED',
        title: `Empty test case added in '${testPath}'`,
        file: testPath,
        ...(emptyTestHit.line ? { line: emptyTestHit.line } : {}),
        detail: `Rule empty-test: detected empty test stub in '${testPath}' (e.g. \`${emptyTestHit.text}\`).`,
        remediation: 'Implement real assertions in the test case or remove the empty stub.',
      });
    }
  }

  // 2. Type/lint bypass and swallowed error detection on non-test production files.
  const prodCandidates = [...new Set([
    ...diff.buckets.js_ts_files,
    ...diff.buckets.backend_files,
    ...diff.buckets.ui_files,
  ])].filter((p) => !testSet.has(p) && !configSet.has(p) && !isIgnored(p, ignoreMatchers));

  for (const prodPath of prodCandidates) {
    const patch = patches.get(prodPath);
    if (!patch) continue;
    const isTs = TS_FILE_RE.test(prodPath);
    const isPy = PY_FILE_RE.test(prodPath);
    const isPhp = PHP_FILE_RE.test(prodPath);
    const isRs = RS_FILE_RE.test(prodPath);
    let bypassCount = 0;
    let firstBypass: { line?: number; text?: string } = {};
    const isBypassLine = (line: string): boolean => {
      const withoutLiterals = stripStringAndRegexLiterals(line);
      if (SUPPRESSION_RE.test(withoutLiterals)) return true;
      return isTs && !COMMENT_LINE_RE.test(line) && TS_ANY_RE.test(stripNonCodeSegments(line));
    };
    for (const line of patch.added) {
      if (isBypassLine(line)) {
        bypassCount++;
      }
    }
    if (bypassCount > 0) {
      firstBypass = findFirstMatchingLine(patch, 'added', isBypassLine);
      findings.push({
        id: `integrity:bypass:${prodPath}`,
        engine: 'integrity',
        severity: strict ? 'blocking' : 'warning',
        code: 'TYPE_OR_LINT_BYPASS_ADDED',
        title: `Type or lint suppression added in '${prodPath}'`,
        file: prodPath,
        ...(firstBypass.line ? { line: firstBypass.line } : {}),
        detail: `Rule type-lint-bypass: detected ${bypassCount} newly added suppression(s) or explicit 'any'${firstBypass.text ? ` (e.g. \`${firstBypass.text}\`)` : ''}.`,
        remediation: 'Replace the suppression or explicit any with a narrowed type or runtime guard.',
      });
    }

    // 2b. Empty catch block / swallowed error detection.
    const addedJoined = patch.added.join('\n');
    const hasEmptyCatch = EMPTY_CATCH_RE.test(addedJoined) || (isPy && patch.added.some((l) => PYTHON_EMPTY_EXCEPT_RE.test(l)));
    if (hasEmptyCatch) {
      let catchHit = findFirstMatchingLine(
        patch,
        'added',
        (line) => EMPTY_CATCH_RE.test(line) || (isPy && PYTHON_EMPTY_EXCEPT_RE.test(line)),
      );
      if (!catchHit.text && patch.added_lines) {
        const addedLines = patch.added_lines;
        for (let i = 0; i < addedLines.length; i += 1) {
          const entry = addedLines[i]!;
          if (/\bcatch\s*(?:\([^)]*\))?\s*\{\s*$/.test(entry.text)) {
            const next = addedLines[i + 1];
            if (next && /^\s*\}\s*(?:;|$)/.test(next.text)) {
              catchHit = { line: entry.line, text: entry.text.trim().slice(0, 120) };
              break;
            }
          }
        }
      }
      findings.push({
        id: `integrity:empty-catch:${prodPath}`,
        engine: 'integrity',
        severity: strict ? 'blocking' : 'warning',
        code: 'EMPTY_CATCH_BLOCK_ADDED',
        title: `Empty catch/except block added in '${prodPath}'`,
        file: prodPath,
        ...(catchHit.line ? { line: catchHit.line } : {}),
        detail: `Rule swallowed-error: detected an empty error handler in '${prodPath}'${catchHit.text ? ` (e.g. \`${catchHit.text}\`)` : ''}.`,
        remediation: 'Handle, wrap, or log the error explicitly instead of swallowing it silently.',
      });
    }

    // 2d. High-signal literal secret/private-key detection (never echo the raw secret value).
    const secretHit = findFirstMatchingLine(
      patch,
      'added',
      (line) => !COMMENT_LINE_RE.test(line) && SECRET_LITERAL_RE.test(line) && !SECRET_PLACEHOLDER_RE.test(line),
    );
    if (secretHit.text) {
      findings.push({
        id: `integrity:secret-literal:${prodPath}`,
        engine: 'integrity',
        severity: strict ? 'blocking' : 'warning',
        code: 'SECRET_LITERAL_ADDED',
        title: `Potential hardcoded secret or private key added in '${prodPath}'`,
        file: prodPath,
        ...(secretHit.line ? { line: secretHit.line } : {}),
        detail: `Rule secret-literal: matched a high-signal credential or private key signature in '${prodPath}'${secretHit.line ? ` at line ${secretHit.line}` : ''}. Value redacted.`,
        remediation: 'Remove the hardcoded credential, rotate it immediately if real, and load it from environment/secret storage.',
      });
    }

    // 2e. High-signal SQL hazards (SELECT * or string-interpolated SQL statements).
    const sqlHit = findFirstMatchingLine(
      patch,
      'added',
      (line) => !COMMENT_LINE_RE.test(line) && (SQL_INTERPOLATION_RE.test(line) || SQL_SELECT_STAR_RE.test(line)),
    );
    if (sqlHit.text) {
      const isInterpolation = SQL_INTERPOLATION_RE.test(sqlHit.text);
      findings.push({
        id: `integrity:unsafe-sql:${prodPath}`,
        engine: 'integrity',
        severity: strict ? 'blocking' : 'warning',
        code: 'UNSAFE_SQL_PATTERN_ADDED',
        title: isInterpolation
          ? `Raw SQL string interpolation added in '${prodPath}'`
          : `Unbounded SELECT * query added in '${prodPath}'`,
        file: prodPath,
        ...(sqlHit.line ? { line: sqlHit.line } : {}),
        detail: `Rule unsafe-sql: detected ${isInterpolation ? 'string interpolation inside a SQL statement' : 'SELECT * projection'} in '${prodPath}' (e.g. \`${sqlHit.text}\`).`,
        remediation: isInterpolation
          ? 'Use parameterized queries / bound placeholders instead of interpolating variables into SQL strings.'
          : 'Select explicit columns needed by the caller to avoid over-fetching and schema drift.',
      });
    }

    // 2f. Opt-in console.log detection in server paths (enabled via integrity.flag_console_log or backend-prod/fullstack-prod).
    if (config?.flag_console_log && SERVER_PATH_RE.test(prodPath)) {
      const logHit = findFirstMatchingLine(
        patch,
        'added',
        (line) => !COMMENT_LINE_RE.test(line) && CONSOLE_LOG_RE.test(line),
      );
      if (logHit.text) {
        findings.push({
          id: `integrity:server-console-log:${prodPath}`,
          engine: 'integrity',
          severity: 'warning',
          code: 'SERVER_CONSOLE_LOG_ADDED',
          title: `console.log added in server code '${prodPath}'`,
          file: prodPath,
          ...(logHit.line ? { line: logHit.line } : {}),
          detail: `Rule server-console-log: detected console.log call in server path '${prodPath}' (e.g. \`${logHit.text}\`).`,
          remediation: 'Use the project structured logger facade with trace/correlation context instead of console.log.',
        });
      }
    }

    // 2g. Debug leftovers left in production code.
    const debugHit = findFirstMatchingLine(
      patch,
      'added',
      (line) =>
        !COMMENT_LINE_RE.test(line) &&
        (DEBUG_LEFTOVER_RE.test(line) ||
          (isPhp && PHP_DEBUG_LEFTOVER_RE.test(line)) ||
          (isRs && RUST_DEBUG_LEFTOVER_RE.test(line))),
    );
    if (debugHit.text) {
      findings.push({
        id: `integrity:debug-leftover:${prodPath}`,
        engine: 'integrity',
        severity: strict ? 'blocking' : 'warning',
        code: 'DEBUG_LEFTOVER_ADDED',
        title: `Debug statement left in '${prodPath}'`,
        file: prodPath,
        ...(debugHit.line ? { line: debugHit.line } : {}),
        detail: `Rule debug-leftover: detected debugger/breakpoint statement in '${prodPath}' (e.g. \`${debugHit.text}\`).`,
        remediation: 'Remove the debug breakpoint before committing or releasing.',
      });
    }

    // 2h. Unsafe TypeScript double-cast (as unknown as T).
    if (isTs) {
      const escapeHit = findFirstMatchingLine(
        patch,
        'added',
        (line) => !COMMENT_LINE_RE.test(line) && UNSAFE_TYPE_ESCAPE_RE.test(stripNonCodeSegments(line)),
      );
      if (escapeHit.text) {
        findings.push({
          id: `integrity:unsafe-type-escape:${prodPath}`,
          engine: 'integrity',
          severity: strict ? 'blocking' : 'warning',
          code: 'UNSAFE_TYPE_ESCAPE_ADDED',
          title: `Unsafe type double-cast ('as unknown as') added in '${prodPath}'`,
          file: prodPath,
          ...(escapeHit.line ? { line: escapeHit.line } : {}),
          detail: `Rule unsafe-type-escape: detected double-cast bypassing type safety in '${prodPath}' (e.g. \`${escapeHit.text}\`).`,
          remediation: 'Validate the value with a type guard or narrow the declared contract instead of double-casting.',
        });
      }
    }

    // 2i. Unsafe dynamic code execution or raw HTML injection sinks.
    const execHtmlHit = findFirstMatchingLine(
      patch,
      'added',
      (line) => !COMMENT_LINE_RE.test(line) && UNSAFE_EXEC_OR_HTML_RE.test(line),
    );
    if (execHtmlHit.text) {
      findings.push({
        id: `integrity:unsafe-exec-html:${prodPath}`,
        engine: 'integrity',
        severity: strict ? 'blocking' : 'warning',
        code: 'UNSAFE_EXEC_OR_HTML_ADDED',
        title: `Unsafe dynamic execution or raw HTML sink added in '${prodPath}'`,
        file: prodPath,
        ...(execHtmlHit.line ? { line: execHtmlHit.line } : {}),
        detail: `Rule unsafe-exec-html: detected eval/Function/raw HTML sink in '${prodPath}' (e.g. \`${execHtmlHit.text}\`).`,
        remediation: 'Avoid eval/new Function and sanitize or use safe DOM/framework rendering instead of raw HTML sinks.',
      });
    }

    // 2j. Unfinished placeholder markers (always warning by default even under strict: true).
    const todoHit = findFirstMatchingLine(
      patch,
      'added',
      (line) => UNFINISHED_MARKER_RE.test(line),
    );
    if (todoHit.text) {
      findings.push({
        id: `integrity:unfinished-marker:${prodPath}`,
        engine: 'integrity',
        severity: 'warning',
        code: 'UNFINISHED_MARKER_ADDED',
        title: `Unfinished TODO/FIXME/HACK/XXX marker added in '${prodPath}'`,
        file: prodPath,
        ...(todoHit.line ? { line: todoHit.line } : {}),
        detail: `Rule unfinished-marker: detected unfinished work marker in '${prodPath}' (e.g. \`${todoHit.text}\`).`,
        remediation: 'Complete the implementation or link a tracked issue if intentionally deferred.',
      });
    }

    // 2k. Unsafe shell execution (command injection sinks).
    const shellHit = findFirstMatchingLine(
      patch,
      'added',
      (line) => !COMMENT_LINE_RE.test(line) && UNSAFE_SHELL_EXEC_RE.test(line),
    );
    if (shellHit.text) {
      findings.push({
        id: `integrity:unsafe-shell-exec:${prodPath}`,
        engine: 'integrity',
        severity: strict ? 'blocking' : 'warning',
        code: 'UNSAFE_SHELL_EXEC_ADDED',
        title: `Unsafe shell command execution added in '${prodPath}'`,
        file: prodPath,
        ...(shellHit.line ? { line: shellHit.line } : {}),
        detail: `Rule unsafe-shell-exec: detected interpolated or shell=True execution in '${prodPath}' (e.g. \`${shellHit.text}\`).`,
        remediation: 'Pass arguments as an argv array without shell=True / shell: true or string interpolation.',
      });
    }

    // 2l. Disabled TLS certificate verification.
    const tlsHit = findFirstMatchingLine(
      patch,
      'added',
      (line) => !COMMENT_LINE_RE.test(line) && INSECURE_TLS_DISABLE_RE.test(line),
    );
    if (tlsHit.text) {
      findings.push({
        id: `integrity:insecure-tls:${prodPath}`,
        engine: 'integrity',
        severity: strict ? 'blocking' : 'warning',
        code: 'INSECURE_TLS_DISABLE_ADDED',
        title: `TLS certificate verification disabled in '${prodPath}'`,
        file: prodPath,
        ...(tlsHit.line ? { line: tlsHit.line } : {}),
        detail: `Rule insecure-tls: detected disabled TLS verification in '${prodPath}' (e.g. \`${tlsHit.text}\`).`,
        remediation: 'Keep TLS verification enabled and configure the proper CA bundle instead of disabling verification.',
      });
    }

    // 2m. Wildcard CORS configuration (warning by default even under strict: true since public APIs may allow '*').
    const corsHit = findFirstMatchingLine(
      patch,
      'added',
      (line) => !COMMENT_LINE_RE.test(line) && WILDCARD_CORS_RE.test(line),
    );
    if (corsHit.text) {
      findings.push({
        id: `integrity:wildcard-cors:${prodPath}`,
        engine: 'integrity',
        severity: 'warning',
        code: 'WILDCARD_CORS_ADDED',
        title: `Wildcard CORS origin ('*') added in '${prodPath}'`,
        file: prodPath,
        ...(corsHit.line ? { line: corsHit.line } : {}),
        detail: `Rule wildcard-cors: detected permissive wildcard CORS origin in '${prodPath}' (e.g. \`${corsHit.text}\`).`,
        remediation: 'Restrict CORS origins to an explicit allowlist unless the endpoint is intentionally public without credentials.',
      });
    }
  }

  // 2c. Compiler/linter strictness relaxation detection on config files.
  for (const entry of diff.changed_files) {
    if (entry.status === 'D' || isIgnored(entry.path, ignoreMatchers)) continue;
    if (!STRICT_CONFIG_FILE_RE.test(entry.path)) continue;
    const patch = patches.get(entry.path);
    if (!patch) continue;
    const relaxedHit = findFirstMatchingLine(patch, 'added', (line) => STRICTNESS_RELAX_RE.test(line));
    if (relaxedHit.text) {
      findings.push({
        id: `integrity:config-relaxed:${entry.path}`,
        engine: 'integrity',
        severity: strict ? 'blocking' : 'warning',
        code: 'CONFIG_STRICTNESS_RELAXED',
        title: `Compiler or linter strictness relaxed in '${entry.path}'`,
        file: entry.path,
        ...(relaxedHit.line ? { line: relaxedHit.line } : {}),
        detail: `Rule config-strictness: detected relaxed setting \`${relaxedHit.text}\` in '${entry.path}'.`,
        remediation: 'Keep strict compiler/linter flags enabled and fix the underlying violation instead.',
      });
    }
  }

  // 3. Substantial production code edits without any test file delta.
  if (config?.require_test_delta !== false && diff.buckets.test_files.length === 0) {
    const substantialProdFiles = prodCandidates.filter((p) => {
      const entry = changedByPath.get(p);
      return entry && entry.status !== 'D' && entry.added_lines >= MIN_PROD_LINES_FOR_TEST_REMINDER;
    });
    if (substantialProdFiles.length > 0) {
      findings.push({
        id: 'integrity:prod-without-tests',
        engine: 'integrity',
        severity: strict && config?.require_test_delta ? 'blocking' : 'warning',
        code: 'PRODUCTION_CHANGE_WITHOUT_TEST',
        title: `${substantialProdFiles.length} production file(s) changed (>=${MIN_PROD_LINES_FOR_TEST_REMINDER} added lines) with no test delta`,
        file: substantialProdFiles[0],
        related_files: substantialProdFiles.slice(0, 10),
        detail: `Rule test-delta: modified [${substantialProdFiles.slice(0, 5).join(', ')}] without any accompanying test file changes.`,
        remediation: 'Add or update unit/integration tests covering the changed behavior.',
      });
    }
  }

  return applyIntegrityRuleOverrides(findings, config);
}
