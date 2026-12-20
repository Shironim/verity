import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { UiFramework } from '../readiness/engine-readiness';

export interface StarterCheckEntry {
  id: string;
  kind: 'lint' | 'typecheck' | 'test' | 'build' | 'integration' | 'security';
  required: boolean;
  command: string[];
  inputs?: string[];
  cwd?: string;
  tier?: 'fast' | 'full';
}

const STARTER_CHECK_SUBDIRS = ['web', 'app', 'frontend', 'backend', 'api', 'server', 'client'] as const;
const MONOREPO_CONTAINER_DIRS = ['apps', 'packages', 'services'] as const;
export const MAX_STARTER_CHECKS = 16;

function discoverCandidateSubdirs(rootDir: string): string[] {
  const result: string[] = [];
  const pushIfDir = (rel: string): void => {
    const abs = join(rootDir, rel);
    try {
      if (existsSync(abs) && !lstatSync(abs).isSymbolicLink() && lstatSync(abs).isDirectory()) {
        result.push(rel);
      }
    } catch {
      // Ignore unreadable directory.
    }
  };
  for (const subdir of STARTER_CHECK_SUBDIRS) {
    pushIfDir(subdir);
  }
  for (const container of MONOREPO_CONTAINER_DIRS) {
    const containerAbs = join(rootDir, container);
    try {
      if (!existsSync(containerAbs) || lstatSync(containerAbs).isSymbolicLink() || !lstatSync(containerAbs).isDirectory()) {
        continue;
      }
      const children = readdirSync(containerAbs, { withFileTypes: true })
        .filter((d) => d.isDirectory() && !d.isSymbolicLink() && !d.name.startsWith('.'))
        .map((d) => d.name)
        .sort();
      for (const child of children) {
        result.push(`${container}/${child}`);
      }
    } catch {
      // Ignore unreadable container directory.
    }
  }
  return result;
}

export const UI_DEV_BASE_URL_HINTS: Record<UiFramework, string> = {
  vite: 'http://localhost:5173',
  svelte: 'http://localhost:5173',
  next: 'http://localhost:3000',
  nuxt: 'http://localhost:3000',
  astro: 'http://localhost:4321',
};

function detectPackageRunner(dir: string, rootDir: string): 'bun' | 'pnpm' | 'yarn' | 'npm' {
  for (const base of [dir, rootDir]) {
    if (existsSync(join(base, 'bun.lock')) || existsSync(join(base, 'bun.lockb'))) return 'bun';
    if (existsSync(join(base, 'pnpm-lock.yaml'))) return 'pnpm';
    if (existsSync(join(base, 'yarn.lock'))) return 'yarn';
  }
  return 'npm';
}

function readScriptsFromPackageJson(dir: string): Record<string, unknown> | null {
  const pkgPath = join(dir, 'package.json');
  try {
    if (!existsSync(pkgPath) || lstatSync(pkgPath).isSymbolicLink() || !lstatSync(pkgPath).isFile()) {
      return null;
    }
    const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as { scripts?: unknown };
    if (!parsed || typeof parsed !== 'object' || !parsed.scripts || typeof parsed.scripts !== 'object' || Array.isArray(parsed.scripts)) {
      return null;
    }
    return parsed.scripts as Record<string, unknown>;
  } catch {
    return null;
  }
}

const COMPOUND_OR_RECURSIVE_TEST_RE = /[|;&><]|(?:^|\s)(?:-r|--recursive|--workspaces?)(?:\s|$)/;

export function detectStarterChecks(rootDir: string): StarterCheckEntry[] {
  const candidates: Array<{ script: string; kind: StarterCheckEntry['kind']; required: boolean }> = [
    { script: 'typecheck', kind: 'typecheck', required: true },
    { script: 'lint', kind: 'lint', required: true },
    { script: 'test', kind: 'test', required: true },
    { script: 'build', kind: 'build', required: false },
  ];
  const detected: StarterCheckEntry[] = [];
  const seenIds = new Set<string>();

  const pushCheck = (entry: StarterCheckEntry): void => {
    if (detected.length >= MAX_STARTER_CHECKS || seenIds.has(entry.id)) return;
    seenIds.add(entry.id);
    detected.push(entry);
  };

  const collectFromDir = (dir: string, relSubdir?: string): void => {
    const prefix = relSubdir ? `${relSubdir.replace(/[\\/]+/g, '-')}-` : '';
    const subdirInputs = relSubdir ? [relSubdir] : undefined;
    const scripts = readScriptsFromPackageJson(dir);
    if (scripts) {
      const runner = detectPackageRunner(dir, rootDir);
      for (const c of candidates) {
        if (detected.length >= MAX_STARTER_CHECKS) break;
        const rawScript = scripts[c.script];
        if (typeof rawScript === 'string' && rawScript.trim()) {
          const isCompoundTest =
            c.kind === 'test' && COMPOUND_OR_RECURSIVE_TEST_RE.test(rawScript.trim());
          pushCheck({
            id: `${prefix}${c.script}`,
            kind: c.kind,
            required: c.required,
            command: [runner, 'run', c.script],
            ...(isCompoundTest ? { tier: 'full' } : {}),
            ...(subdirInputs ? { inputs: subdirInputs } : {}),
            ...(relSubdir ? { cwd: relSubdir } : {}),
          });
        }
      }
    }

    if (existsSync(join(dir, 'go.mod'))) {
      pushCheck({
        id: `${prefix}go-vet`,
        kind: 'lint',
        required: true,
        command: ['go', 'vet', './...'],
        ...(subdirInputs ? { inputs: subdirInputs } : {}),
        ...(relSubdir ? { cwd: relSubdir } : {}),
      });
      pushCheck({
        id: `${prefix}go-test`,
        kind: 'test',
        required: true,
        command: ['go', 'test', './...'],
        ...(subdirInputs ? { inputs: subdirInputs } : {}),
        ...(relSubdir ? { cwd: relSubdir } : {}),
      });
    }

    if (existsSync(join(dir, 'pyproject.toml')) || existsSync(join(dir, 'pytest.ini'))) {
      pushCheck({
        id: `${prefix}pytest`,
        kind: 'test',
        required: true,
        command: ['pytest'],
        ...(subdirInputs ? { inputs: subdirInputs } : {}),
        ...(relSubdir ? { cwd: relSubdir } : {}),
      });
    }

    if (existsSync(join(dir, 'Cargo.toml'))) {
      pushCheck({
        id: `${prefix}cargo-test`,
        kind: 'test',
        required: true,
        command: ['cargo', 'test'],
        ...(subdirInputs ? { inputs: subdirInputs } : {}),
        ...(relSubdir ? { cwd: relSubdir } : {}),
      });
    }

    if (existsSync(join(dir, 'composer.json'))) {
      let hasComposerTest = false;
      try {
        const composerPath = join(dir, 'composer.json');
        if (!lstatSync(composerPath).isSymbolicLink() && lstatSync(composerPath).isFile()) {
          const parsed = JSON.parse(readFileSync(composerPath, 'utf8')) as { scripts?: Record<string, unknown> };
          if (parsed?.scripts && typeof parsed.scripts === 'object') {
            if (parsed.scripts.test !== undefined) {
              hasComposerTest = true;
              pushCheck({
                id: `${prefix}composer-test`,
                kind: 'test',
                required: true,
                command: ['composer', 'test'],
                ...(subdirInputs ? { inputs: subdirInputs } : {}),
                ...(relSubdir ? { cwd: relSubdir } : {}),
              });
            }
            if (parsed.scripts.lint !== undefined) {
              pushCheck({
                id: `${prefix}composer-lint`,
                kind: 'lint',
                required: true,
                command: ['composer', 'lint'],
                ...(subdirInputs ? { inputs: subdirInputs } : {}),
                ...(relSubdir ? { cwd: relSubdir } : {}),
              });
            }
          }
        }
      } catch {
        // Ignore malformed composer.json.
      }
      if (!hasComposerTest && existsSync(join(dir, 'vendor', 'bin', 'phpunit'))) {
        pushCheck({
          id: `${prefix}phpunit`,
          kind: 'test',
          required: true,
          command: ['php', 'vendor/bin/phpunit'],
          ...(subdirInputs ? { inputs: subdirInputs } : {}),
          ...(relSubdir ? { cwd: relSubdir } : {}),
        });
      }
    }

    if (existsSync(join(dir, 'Gemfile'))) {
      if (existsSync(join(dir, 'spec'))) {
        pushCheck({
          id: `${prefix}rspec`,
          kind: 'test',
          required: true,
          command: ['bundle', 'exec', 'rspec'],
          ...(subdirInputs ? { inputs: subdirInputs } : {}),
          ...(relSubdir ? { cwd: relSubdir } : {}),
        });
      } else if (existsSync(join(dir, 'Rakefile')) && existsSync(join(dir, 'test'))) {
        pushCheck({
          id: `${prefix}rake-test`,
          kind: 'test',
          required: true,
          command: ['bundle', 'exec', 'rake', 'test'],
          ...(subdirInputs ? { inputs: subdirInputs } : {}),
          ...(relSubdir ? { cwd: relSubdir } : {}),
        });
      }
    }

    if (existsSync(join(dir, 'pom.xml'))) {
      pushCheck({
        id: `${prefix}maven-test`,
        kind: 'test',
        required: true,
        command: [existsSync(join(dir, 'mvnw')) ? './mvnw' : 'mvn', 'test'],
        ...(subdirInputs ? { inputs: subdirInputs } : {}),
        ...(relSubdir ? { cwd: relSubdir } : {}),
      });
    } else if (existsSync(join(dir, 'build.gradle')) || existsSync(join(dir, 'build.gradle.kts'))) {
      pushCheck({
        id: `${prefix}gradle-test`,
        kind: 'test',
        required: true,
        command: [existsSync(join(dir, 'gradlew')) ? './gradlew' : 'gradle', 'test'],
        ...(subdirInputs ? { inputs: subdirInputs } : {}),
        ...(relSubdir ? { cwd: relSubdir } : {}),
      });
    }

    try {
      if (readdirSync(dir).some((name) => /\.(?:csproj|sln)$/i.test(name))) {
        pushCheck({
          id: `${prefix}dotnet-test`,
          kind: 'test',
          required: true,
          command: ['dotnet', 'test'],
          ...(subdirInputs ? { inputs: subdirInputs } : {}),
          ...(relSubdir ? { cwd: relSubdir } : {}),
        });
      }
    } catch {
      // Ignore unreadable directory.
    }
  };

  collectFromDir(rootDir);

  for (const subdir of discoverCandidateSubdirs(rootDir)) {
    if (detected.length >= MAX_STARTER_CHECKS) break;
    collectFromDir(join(rootDir, subdir), subdir);
  }

  return detected;
}

function commandExists(bin: string): boolean {
  try {
    return typeof Bun !== 'undefined' && typeof Bun.which === 'function' ? Bun.which(bin) !== null : false;
  } catch {
    return false;
  }
}

export function detectProfileSecurityChecks(
  rootDir: string,
  profile: 'backend-prod' | 'frontend-prod' | 'fullstack-prod',
  existingIds: ReadonlySet<string>,
  remainingSlots: number,
): { checks: StarterCheckEntry[]; missingTools: string[] } {
  const checks: StarterCheckEntry[] = [];
  const missingTools: string[] = [];
  const pushIfRoom = (entry: StarterCheckEntry): void => {
    if (checks.length >= remainingSlots || existingIds.has(entry.id) || checks.some((c) => c.id === entry.id)) return;
    checks.push(entry);
  };

  if (commandExists('gitleaks')) {
    pushIfRoom({
      id: 'secret-scan',
      kind: 'security',
      required: false,
      tier: 'full',
      command: ['gitleaks', 'detect', '--no-banner', '--redact'],
    });
  } else {
    missingTools.push('gitleaks (secret scanning)');
  }

  if (commandExists('osv-scanner')) {
    pushIfRoom({
      id: 'dep-audit',
      kind: 'security',
      required: false,
      tier: 'full',
      command: ['osv-scanner', '--recursive', '.'],
    });
  } else {
    missingTools.push('osv-scanner (dependency vulnerability audit)');
  }

  if (profile === 'backend-prod' || profile === 'fullstack-prod') {
    const searchDirs: Array<{ abs: string; rel?: string }> = [
      { abs: rootDir },
      ...discoverCandidateSubdirs(rootDir).map((rel) => ({ abs: join(rootDir, rel), rel })),
    ];
    const hasMarker = (fileNames: string[]): { abs: string; rel?: string } | undefined =>
      searchDirs.find((d) => fileNames.some((name) => existsSync(join(d.abs, name))));

    const goDir = hasMarker(['go.mod']);
    if (goDir) {
      if (commandExists('golangci-lint')) {
        pushIfRoom({
          id: 'golangci-lint',
          kind: 'lint',
          required: true,
          tier: 'fast',
          command: ['golangci-lint', 'run'],
          ...(goDir.rel ? { cwd: goDir.rel, inputs: [goDir.rel] } : {}),
        });
      } else {
        missingTools.push('golangci-lint (Go static analysis)');
      }
    }
    const pyDir = hasMarker(['pyproject.toml', 'requirements.txt']);
    if (pyDir) {
      if (commandExists('ruff')) {
        pushIfRoom({
          id: 'ruff-check',
          kind: 'lint',
          required: true,
          tier: 'fast',
          command: ['ruff', 'check', '.'],
          ...(pyDir.rel ? { cwd: pyDir.rel, inputs: [pyDir.rel] } : {}),
        });
      } else {
        missingTools.push('ruff (Python linter)');
      }
    }
    const rustDir = hasMarker(['Cargo.toml']);
    if (rustDir) {
      if (commandExists('cargo-clippy')) {
        pushIfRoom({
          id: 'cargo-clippy',
          kind: 'lint',
          required: true,
          tier: 'fast',
          command: ['cargo', 'clippy', '--all-targets', '--', '-D', 'warnings'],
          ...(rustDir.rel ? { cwd: rustDir.rel, inputs: [rustDir.rel] } : {}),
        });
      } else {
        missingTools.push('cargo-clippy (Rust linter)');
      }
    }
    const phpDir = hasMarker(['composer.json']);
    if (phpDir) {
      const localPhpstan = join(phpDir.abs, 'vendor', 'bin', 'phpstan');
      if (existsSync(localPhpstan)) {
        pushIfRoom({
          id: 'phpstan',
          kind: 'lint',
          required: true,
          tier: 'fast',
          command: ['php', 'vendor/bin/phpstan', 'analyse'],
          ...(phpDir.rel ? { cwd: phpDir.rel, inputs: [phpDir.rel] } : {}),
        });
      } else if (commandExists('phpstan')) {
        pushIfRoom({
          id: 'phpstan',
          kind: 'lint',
          required: true,
          tier: 'fast',
          command: ['phpstan', 'analyse'],
          ...(phpDir.rel ? { cwd: phpDir.rel, inputs: [phpDir.rel] } : {}),
        });
      } else {
        missingTools.push('phpstan (PHP static analysis)');
      }
    }
    const rubyDir = hasMarker(['Gemfile']);
    if (rubyDir) {
      if (commandExists('rubocop')) {
        pushIfRoom({
          id: 'rubocop',
          kind: 'lint',
          required: true,
          tier: 'fast',
          command: ['rubocop'],
          ...(rubyDir.rel ? { cwd: rubyDir.rel, inputs: [rubyDir.rel] } : {}),
        });
      } else {
        missingTools.push('rubocop (Ruby linter)');
      }
    }
    if (commandExists('semgrep')) {
      pushIfRoom({
        id: 'sast-semgrep',
        kind: 'security',
        required: false,
        tier: 'full',
        command: ['semgrep', '--config', 'auto', '--error'],
      });
    } else {
      missingTools.push('semgrep (SAST rules)');
    }
  }

  return { checks, missingTools };
}
