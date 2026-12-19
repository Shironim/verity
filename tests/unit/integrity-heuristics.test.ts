import { describe, expect, test } from 'bun:test';
import {
  classifyChangedFiles,
  type ChangedFileEntry,
  type GitDiffSnapshot,
} from '../../src/core/foundation/git-diff';
import type { FilePatchLines } from '../../src/core/foundation/git-patch';
import { auditVerificationIntegrity } from '../../src/core/verification/integrity-audit';

function makeSnapshot(changed: ChangedFileEntry[]): GitDiffSnapshot {
  return {
    workspace_root: '/tmp/repo',
    repo_root: '/tmp/repo',
    base_ref: 'HEAD',
    base_sha: 'a'.repeat(40),
    candidate: 'working-tree',
    candidate_kind: 'working-tree',
    candidate_sha: null,
    diff_fingerprint: 'b'.repeat(64),
    changed_files: changed,
    buckets: classifyChangedFiles(changed),
  };
}

describe('auditVerificationIntegrity v2 heuristics & explainability', () => {
  test('does not false-positive when assertions are moved across test files in the same diff', () => {
    const diff = makeSnapshot([
      { path: 'tests/old.test.ts', status: 'M', added_lines: 0, removed_lines: 2 },
      { path: 'tests/new.test.ts', status: 'A', added_lines: 3, removed_lines: 0 },
    ]);
    const patches = new Map<string, FilePatchLines>([
      ['tests/old.test.ts', { added: [], removed: ['expect(res.status).toBe(200);'] }],
      ['tests/new.test.ts', { added: ['expect(res.status).toBe(200);'], removed: [] }],
    ]);

    expect(auditVerificationIntegrity(diff, patches)).toEqual([]);
  });

  test('detects assertion downgrade with exact line number and remediation', () => {
    const diff = makeSnapshot([
      { path: 'tests/auth.test.ts', status: 'M', added_lines: 1, removed_lines: 1 },
    ]);
    const patches = new Map<string, FilePatchLines>([
      [
        'tests/auth.test.ts',
        {
          added: ['  expect(token).toBeDefined();'],
          removed: ['  expect(token).toEqual("abc");'],
          added_lines: [{ line: 14, text: '  expect(token).toBeDefined();' }],
          removed_lines: [{ line: 14, text: '  expect(token).toEqual("abc");' }],
        },
      ],
    ]);

    const findings = auditVerificationIntegrity(diff, patches);
    const downgrade = findings.find((f) => f.code === 'TEST_ASSERTION_DOWNGRADED');
    expect(downgrade).toBeDefined();
    expect(downgrade?.line).toBe(14);
    expect(downgrade?.remediation).toContain('toEqual');
  });

  test('detects empty catch blocks in JS/TS and except: pass in Python', () => {
    const diff = makeSnapshot([
      { path: 'src/api.ts', status: 'M', added_lines: 1, removed_lines: 0 },
      { path: 'src/worker.py', status: 'M', added_lines: 1, removed_lines: 0 },
    ]);
    const patches = new Map<string, FilePatchLines>([
      [
        'src/api.ts',
        {
          added: ['} catch (err) {}'],
          removed: [],
          added_lines: [{ line: 42, text: '} catch (err) {}' }],
        },
      ],
      [
        'src/worker.py',
        {
          added: ['    except Exception: pass'],
          removed: [],
          added_lines: [{ line: 19, text: '    except Exception: pass' }],
        },
      ],
    ]);

    const findings = auditVerificationIntegrity(diff, patches, { strict: true });
    const tsCatch = findings.find((f) => f.code === 'EMPTY_CATCH_BLOCK_ADDED' && f.file === 'src/api.ts');
    const pyCatch = findings.find((f) => f.code === 'EMPTY_CATCH_BLOCK_ADDED' && f.file === 'src/worker.py');
    expect(tsCatch?.severity).toBe('blocking');
    expect(tsCatch?.line).toBe(42);
    expect(pyCatch?.line).toBe(19);
  });

  test('detects relaxed strictness in tsconfig.json and eslint config', () => {
    const diff = makeSnapshot([
      { path: 'tsconfig.json', status: 'M', added_lines: 1, removed_lines: 1 },
    ]);
    const patches = new Map<string, FilePatchLines>([
      [
        'tsconfig.json',
        {
          added: ['    "strict": false,'],
          removed: ['    "strict": true,'],
          added_lines: [{ line: 8, text: '    "strict": false,' }],
        },
      ],
    ]);

    const findings = auditVerificationIntegrity(diff, patches);
    const relaxed = findings.find((f) => f.code === 'CONFIG_STRICTNESS_RELAXED');
    expect(relaxed).toBeDefined();
    expect(relaxed?.line).toBe(8);
    expect(relaxed?.file).toBe('tsconfig.json');
  });

  test('detects hardcoded secret literal with redacted detail and ignores placeholders', () => {
    const fakeToken = ['ghp', '_'].join('') + 'a'.repeat(36);
    const diff = makeSnapshot([
      { path: 'src/config.ts', status: 'M', added_lines: 1, removed_lines: 0 },
      { path: 'src/sample.ts', status: 'M', added_lines: 1, removed_lines: 0 },
    ]);
    const patches = new Map<string, FilePatchLines>([
      [
        'src/config.ts',
        {
          added: [`export const TOKEN = "${fakeToken}";`],
          removed: [],
          added_lines: [{ line: 5, text: `export const TOKEN = "${fakeToken}";` }],
        },
      ],
      [
        'src/sample.ts',
        {
          added: ['export const AWS_KEY = "AKIAEXAMPLE123456789";'],
          removed: [],
          added_lines: [{ line: 2, text: 'export const AWS_KEY = "AKIAEXAMPLE123456789";' }],
        },
      ],
    ]);

    const findings = auditVerificationIntegrity(diff, patches, { strict: true });
    const secret = findings.find((f) => f.code === 'SECRET_LITERAL_ADDED');
    expect(secret?.file).toBe('src/config.ts');
    expect(secret?.line).toBe(5);
    expect(secret?.severity).toBe('blocking');
    expect(secret?.detail).not.toContain(fakeToken);
    expect(findings.filter((f) => f.code === 'SECRET_LITERAL_ADDED').length).toBe(1);
  });

  test('detects raw SQL string interpolation and SELECT * in production code', () => {
    const diff = makeSnapshot([
      { path: 'src/repo.ts', status: 'M', added_lines: 2, removed_lines: 0 },
      { path: 'src/list.ts', status: 'M', added_lines: 1, removed_lines: 0 },
    ]);
    const patches = new Map<string, FilePatchLines>([
      [
        'src/repo.ts',
        {
          added: ['const q = `SELECT id FROM users WHERE email = ${email}`;'],
          removed: [],
          added_lines: [{ line: 12, text: 'const q = `SELECT id FROM users WHERE email = ${email}`;' }],
        },
      ],
      [
        'src/list.ts',
        {
          added: ['const rows = db.query("SELECT * FROM orders");'],
          removed: [],
          added_lines: [{ line: 21, text: 'const rows = db.query("SELECT * FROM orders");' }],
        },
      ],
    ]);

    const findings = auditVerificationIntegrity(diff, patches);
    const interp = findings.find((f) => f.code === 'UNSAFE_SQL_PATTERN_ADDED' && f.file === 'src/repo.ts');
    const selectStar = findings.find((f) => f.code === 'UNSAFE_SQL_PATTERN_ADDED' && f.file === 'src/list.ts');
    expect(interp?.severity).toBe('warning');
    expect(interp?.line).toBe(12);
    expect(interp?.title).toContain('interpolation');
    expect(selectStar?.line).toBe(21);
    expect(selectStar?.title).toContain('SELECT *');
  });

  test('supports per-rule severity overrides (off, warning, blocking) and opt-in server console.log', () => {
    const diff = makeSnapshot([
      { path: 'src/routes/users.ts', status: 'M', added_lines: 2, removed_lines: 0 },
      { path: 'src/cli/main.ts', status: 'M', added_lines: 1, removed_lines: 0 },
    ]);
    const patches = new Map<string, FilePatchLines>([
      [
        'src/routes/users.ts',
        {
          added: [
            'console.log("debug user");',
            'const rows = db.query("SELECT * FROM users");',
          ],
          removed: [],
          added_lines: [
            { line: 10, text: 'console.log("debug user");' },
            { line: 11, text: 'const rows = db.query("SELECT * FROM users");' },
          ],
        },
      ],
      [
        'src/cli/main.ts',
        {
          added: ['console.log("cli ok");'],
          removed: [],
          added_lines: [{ line: 3, text: 'console.log("cli ok");' }],
        },
      ],
    ]);

    const findings = auditVerificationIntegrity(diff, patches, {
      flag_console_log: true,
      rules: {
        UNSAFE_SQL_PATTERN_ADDED: 'blocking',
        SERVER_CONSOLE_LOG_ADDED: 'warning',
      },
    });
    const sqlFinding = findings.find((f) => f.code === 'UNSAFE_SQL_PATTERN_ADDED');
    const logFindings = findings.filter((f) => f.code === 'SERVER_CONSOLE_LOG_ADDED');
    expect(sqlFinding?.severity).toBe('blocking');
    expect(logFindings).toHaveLength(1);
    expect(logFindings[0]?.file).toBe('src/routes/users.ts');
    expect(logFindings[0]?.line).toBe(10);

    const silenced = auditVerificationIntegrity(diff, patches, {
      flag_console_log: true,
      rules: {
        UNSAFE_SQL_PATTERN_ADDED: 'off',
        SERVER_CONSOLE_LOG_ADDED: 'off',
      },
    });
    expect(silenced).toEqual([]);
  });

  test('detects debug leftovers, trivial assertions, unsafe type escapes, unsafe exec/HTML sinks, and unfinished markers', () => {
    const diff = makeSnapshot([
      { path: 'src/app.ts', status: 'M', added_lines: 4, removed_lines: 0 },
      { path: 'src/ml.py', status: 'M', added_lines: 2, removed_lines: 0 },
      { path: 'tests/trivial.test.ts', status: 'A', added_lines: 2, removed_lines: 0 },
    ]);
    const patches = new Map<string, FilePatchLines>([
      [
        'src/app.ts',
        {
          added: [
            'debugger;',
            'const u = raw as unknown as User;',
            'el.innerHTML = userInput;',
            '// TODO: wire real auth check',
          ],
          removed: [],
          added_lines: [
            { line: 4, text: 'debugger;' },
            { line: 5, text: 'const u = raw as unknown as User;' },
            { line: 6, text: 'el.innerHTML = userInput;' },
            { line: 7, text: '// TODO: wire real auth check' },
          ],
        },
      ],
      [
        'src/ml.py',
        {
          added: ['model.eval()', 'breakpoint()'],
          removed: [],
          added_lines: [
            { line: 10, text: 'model.eval()' },
            { line: 11, text: 'breakpoint()' },
          ],
        },
      ],
      [
        'tests/trivial.test.ts',
        {
          added: ['expect(true).toBe(true);', 'expect(actual).toBe(true);'],
          removed: [],
          added_lines: [
            { line: 2, text: 'expect(true).toBe(true);' },
            { line: 3, text: 'expect(actual).toBe(true);' },
          ],
        },
      ],
    ]);

    const findings = auditVerificationIntegrity(diff, patches, { strict: true });
    expect(findings.find((f) => f.code === 'DEBUG_LEFTOVER_ADDED' && f.file === 'src/app.ts')?.severity).toBe('blocking');
    expect(findings.find((f) => f.code === 'DEBUG_LEFTOVER_ADDED' && f.file === 'src/ml.py')?.line).toBe(11);
    expect(findings.find((f) => f.code === 'UNSAFE_TYPE_ESCAPE_ADDED' && f.file === 'src/app.ts')?.line).toBe(5);
    expect(findings.find((f) => f.code === 'UNSAFE_EXEC_OR_HTML_ADDED' && f.file === 'src/app.ts')?.line).toBe(6);
    expect(findings.find((f) => f.code === 'UNSAFE_EXEC_OR_HTML_ADDED' && f.file === 'src/ml.py')).toBeUndefined();
    expect(findings.find((f) => f.code === 'TRIVIAL_ASSERTION_ADDED' && f.file === 'tests/trivial.test.ts')?.line).toBe(2);
    // UNFINISHED_MARKER_ADDED remains warning even under strict: true unless overridden in rules.
    expect(findings.find((f) => f.code === 'UNFINISHED_MARKER_ADDED' && f.file === 'src/app.ts')?.severity).toBe('warning');

    const promoted = auditVerificationIntegrity(diff, patches, {
      strict: true,
      rules: { UNFINISHED_MARKER_ADDED: 'blocking' },
    });
    expect(promoted.find((f) => f.code === 'UNFINISHED_MARKER_ADDED')?.severity).toBe('blocking');
  });

  test('detects empty test cases, unsafe shell exec, disabled TLS, and wildcard CORS', () => {
    const diff = makeSnapshot([
      { path: 'tests/stub.test.ts', status: 'A', added_lines: 1, removed_lines: 0 },
      { path: 'src/cmd.ts', status: 'M', added_lines: 3, removed_lines: 0 },
      { path: 'src/http.go', status: 'M', added_lines: 1, removed_lines: 0 },
      { path: 'src/py_client.py', status: 'M', added_lines: 2, removed_lines: 0 },
    ]);
    const patches = new Map<string, FilePatchLines>([
      [
        'tests/stub.test.ts',
        {
          added: ["test('placeholder', () => {})"],
          removed: [],
          added_lines: [{ line: 1, text: "test('placeholder', () => {})" }],
        },
      ],
      [
        'src/cmd.ts',
        {
          added: [
            'execSync(`ls ${dir}`);',
            'const agent = { rejectUnauthorized: false };',
            "app.use(cors({ origin: '*' }));",
          ],
          removed: [],
          added_lines: [
            { line: 5, text: 'execSync(`ls ${dir}`);' },
            { line: 6, text: 'const agent = { rejectUnauthorized: false };' },
            { line: 7, text: "app.use(cors({ origin: '*' }));" },
          ],
        },
      ],
      [
        'src/http.go',
        {
          added: ['tlsCfg := &tls.Config{InsecureSkipVerify: true}'],
          removed: [],
          added_lines: [{ line: 9, text: 'tlsCfg := &tls.Config{InsecureSkipVerify: true}' }],
        },
      ],
      [
        'src/py_client.py',
        {
          added: ['subprocess.run(cmd, shell=True)', 'requests.get(url, verify=False)'],
          removed: [],
          added_lines: [
            { line: 3, text: 'subprocess.run(cmd, shell=True)' },
            { line: 4, text: 'requests.get(url, verify=False)' },
          ],
        },
      ],
    ]);

    const findings = auditVerificationIntegrity(diff, patches, { strict: true });
    expect(findings.find((f) => f.code === 'EMPTY_TEST_CASE_ADDED')?.severity).toBe('blocking');
    expect(findings.find((f) => f.code === 'UNSAFE_SHELL_EXEC_ADDED' && f.file === 'src/cmd.ts')?.line).toBe(5);
    expect(findings.find((f) => f.code === 'UNSAFE_SHELL_EXEC_ADDED' && f.file === 'src/py_client.py')?.line).toBe(3);
    expect(findings.find((f) => f.code === 'INSECURE_TLS_DISABLE_ADDED' && f.file === 'src/cmd.ts')?.line).toBe(6);
    expect(findings.find((f) => f.code === 'INSECURE_TLS_DISABLE_ADDED' && f.file === 'src/http.go')?.line).toBe(9);
    expect(findings.find((f) => f.code === 'INSECURE_TLS_DISABLE_ADDED' && f.file === 'src/py_client.py')?.line).toBe(4);
    expect(findings.find((f) => f.code === 'WILDCARD_CORS_ADDED')?.severity).toBe('warning');
  });

  test('detects PHP, Rust, Ruby, Java, and C# anti-slop and suppression patterns', () => {
    const diff = makeSnapshot([
      { path: 'app/Http/Controllers/UserController.php', status: 'M', added_lines: 3, removed_lines: 0 },
      { path: 'src/lib.rs', status: 'M', added_lines: 1, removed_lines: 0 },
      { path: 'tests/Unit/UserTest.php', status: 'M', added_lines: 1, removed_lines: 0 },
      { path: 'src/UserService.java', status: 'M', added_lines: 1, removed_lines: 0 },
      { path: 'src/UserService.cs', status: 'M', added_lines: 1, removed_lines: 0 },
      { path: 'app/models/user.rb', status: 'M', added_lines: 1, removed_lines: 0 },
    ]);
    const patches = new Map<string, FilePatchLines>([
      [
        'app/Http/Controllers/UserController.php',
        {
          added: ['dd($user);', 'shell_exec($cmd);', '// @phpstan-ignore-next-line'],
          removed: [],
          added_lines: [
            { line: 10, text: 'dd($user);' },
            { line: 11, text: 'shell_exec($cmd);' },
            { line: 12, text: '// @phpstan-ignore-next-line' },
          ],
        },
      ],
      [
        'src/lib.rs',
        { added: ['dbg!(value);'], removed: [], added_lines: [{ line: 4, text: 'dbg!(value);' }] },
      ],
      [
        'tests/Unit/UserTest.php',
        {
          added: ['$this->markTestSkipped("flaky");'],
          removed: [],
          added_lines: [{ line: 8, text: '$this->markTestSkipped("flaky");' }],
        },
      ],
      [
        'src/UserService.java',
        {
          added: ['@SuppressWarnings("unchecked")'],
          removed: [],
          added_lines: [{ line: 3, text: '@SuppressWarnings("unchecked")' }],
        },
      ],
      [
        'src/UserService.cs',
        {
          added: ['#pragma warning disable CS8602'],
          removed: [],
          added_lines: [{ line: 2, text: '#pragma warning disable CS8602' }],
        },
      ],
      [
        'app/models/user.rb',
        {
          added: ['byebug'],
          removed: [],
          added_lines: [{ line: 6, text: 'byebug' }],
        },
      ],
    ]);

    const findings = auditVerificationIntegrity(diff, patches, { strict: true });
    expect(findings.find((f) => f.code === 'DEBUG_LEFTOVER_ADDED' && f.file === 'app/Http/Controllers/UserController.php')?.line).toBe(10);
    expect(findings.find((f) => f.code === 'UNSAFE_SHELL_EXEC_ADDED' && f.file === 'app/Http/Controllers/UserController.php')?.line).toBe(11);
    expect(findings.find((f) => f.code === 'TYPE_OR_LINT_BYPASS_ADDED' && f.file === 'app/Http/Controllers/UserController.php')?.line).toBe(12);
    expect(findings.find((f) => f.code === 'DEBUG_LEFTOVER_ADDED' && f.file === 'src/lib.rs')?.line).toBe(4);
    expect(findings.find((f) => f.code === 'TEST_THEATER_ASSERTION_WEAKENED' && f.file === 'tests/Unit/UserTest.php')?.line).toBe(8);
    expect(findings.find((f) => f.code === 'TYPE_OR_LINT_BYPASS_ADDED' && f.file === 'src/UserService.java')?.line).toBe(3);
    expect(findings.find((f) => f.code === 'TYPE_OR_LINT_BYPASS_ADDED' && f.file === 'src/UserService.cs')?.line).toBe(2);
    expect(findings.find((f) => f.code === 'DEBUG_LEFTOVER_ADDED' && f.file === 'app/models/user.rb')?.line).toBe(6);
  });

  test('avoids false positives on non-SQL error messages and commented catch blocks', () => {
    const diff = makeSnapshot([
      { path: 'src/updater.ts', status: 'M', added_lines: 3, removed_lines: 0 },
      { path: 'src/sql.ts', status: 'M', added_lines: 1, removed_lines: 0 },
    ]);
    const patches = new Map<string, FilePatchLines>([
      [
        'src/updater.ts',
        {
          added: [
            'throw new Error(`Unsupported platform for standalone binary update: ${platform}/${arch}`);',
            'try { await reader.cancel(); } catch { /* Stream may already be closed. */ }',
            'try { cleanup(); } catch (error) {\n  log(error);\n}',
          ],
          removed: [],
          added_lines: [
            { line: 10, text: 'throw new Error(`Unsupported platform for standalone binary update: ${platform}/${arch}`);' },
            { line: 20, text: 'try { await reader.cancel(); } catch { /* Stream may already be closed. */ }' },
            { line: 30, text: 'try { cleanup(); } catch (error) {' },
          ],
        },
      ],
      [
        'src/sql.ts',
        {
          added: ['const q = `UPDATE users SET name = ${name} WHERE id = 1`;'],
          removed: [],
          added_lines: [{ line: 5, text: 'const q = `UPDATE users SET name = ${name} WHERE id = 1`;' }],
        },
      ],
    ]);

    const findings = auditVerificationIntegrity(diff, patches, { strict: true });
    expect(findings.find((f) => f.file === 'src/updater.ts' && f.code === 'UNSAFE_SQL_PATTERN_ADDED')).toBeUndefined();
    expect(findings.find((f) => f.file === 'src/updater.ts' && f.code === 'EMPTY_CATCH_BLOCK_ADDED')).toBeUndefined();
    expect(findings.find((f) => f.file === 'src/sql.ts' && f.code === 'UNSAFE_SQL_PATTERN_ADDED')?.line).toBe(5);
  });
});
