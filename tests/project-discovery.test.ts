import { describe, expect, it } from 'bun:test';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { discoverProject } from '../src/core/discovery';

async function fixture(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'verity-project-discovery-'));
}

describe('project discovery', () => {
  it('keeps monorepo package runners separate and reports evidence without running scripts', async () => {
    const root = await fixture();
    try {
      await mkdir(join(root, 'packages/api/src/routes'), { recursive: true });
      await mkdir(join(root, 'packages/web/src/pages'), { recursive: true });
      await writeFile(join(root, 'package.json'), JSON.stringify({
        name: 'workspace',
        workspaces: ['packages/*'],
        scripts: { preinstall: `touch ${join(root, 'script-ran')}` },
      }));
      await writeFile(join(root, 'packages/api/package.json'), JSON.stringify({
        name: '@app/api',
        main: 'src/index.ts',
        scripts: { test: 'bun test' },
        dependencies: { express: '^5', pg: '^8' },
      }));
      await writeFile(join(root, 'packages/api/src/index.ts'), 'export function startApi() {}');
      await writeFile(join(root, 'packages/api/src/routes/health.ts'), 'export function getHealth() { return "ok"; }');
      await writeFile(join(root, 'packages/web/package.json'), JSON.stringify({
        name: '@app/web',
        scripts: { test: 'vitest run' },
        dependencies: { react: '^19' },
      }));
      await writeFile(join(root, 'packages/web/src/pages/home.tsx'), 'export function HomePage() { return null; }');
      await writeFile(join(root, '.env.example'), 'DATABASE_URL=postgres://example:password@localhost/app\nREDIS_URL=redis://localhost\n');
      await writeFile(join(root, '.env'), 'API_TOKEN=do-not-return-this');
      await writeFile(join(root, 'ARCHITECTURE.md'), 'Production persistence currently uses MySQL. Redis is a cache dependency.');
      await writeFile(join(root, '.semgrep.yml'), 'rules: []\n');
      await writeFile(join(root, 'docs-security-testing.md'), 'Use semgrep scan for SAST.');

      const report = await discoverProject(root);
      const api = report.packages.find((item) => item.name === '@app/api');
      const web = report.packages.find((item) => item.name === '@app/web');
      const route = report.candidates.find((item) => item.label === 'routes');

      expect(api?.runners).toEqual(['Bun']);
      expect(api?.frameworks).toContain('Express');
      expect(api?.languages).toContain('TypeScript');
      expect(web?.runners).toEqual(['Vitest']);
      expect(web?.frameworks).toContain('React');
      expect(api?.entry_points.map((item) => item.path)).toContain('packages/api/src/index.ts');
      expect(route?.package_path).toBe('packages/api');
      expect(route?.source_symbols).toContain('getHealth');
      expect(report.environment_requirements.some((item) => item.evidence.includes('DATABASE_URL=<value omitted>'))).toBe(true);
      expect(JSON.stringify(report)).not.toContain('do-not-return-this');
      expect(JSON.stringify(report)).not.toContain('postgres://example:password');
      expect(report.documentation_comparisons.find((item) => item.topic === 'database choice')?.status).toBe('possible_drift');
      expect(report.configured_sast.some((item) => item.path === '.semgrep.yml')).toBe(true);
      expect(report.candidates.every((item) => item.review_required)).toBe(true);
      expect(await readFile(join(root, 'script-ran')).catch(() => null)).toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('returns project facts and questions when documentation and package manifests are absent', async () => {
    const root = await fixture();
    try {
      await mkdir(join(root, 'src'), { recursive: true });
      await writeFile(join(root, 'src/main.ts'), 'export function main() {}');
      await writeFile(join(root, 'src/Legacy.vue'), '<template><main /></template>');
      const report = await discoverProject(root);

      expect(report.status).toBe('partial');
      expect(report.packages[0]?.languages).toContain('TypeScript');
      expect(report.diagnostics.some((item) => item.code === 'UNSUPPORTED_ECOSYSTEM')).toBe(true);
      expect(report.open_questions.map((item) => item.id)).toContain('DOCS_NOT_FOUND');
      expect(report.open_questions.map((item) => item.id)).toContain('RUNNER_UNCONFIRMED');
      expect(report.open_questions.map((item) => item.id)).toContain('FEATURE_CONTRACTS_NOT_FOUND');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('excludes symlinks and reports a bounded inventory as partial', async () => {
    const root = await fixture();
    const outside = await fixture();
    try {
      await writeFile(join(root, 'one.ts'), 'const one = 1;');
      await writeFile(join(root, 'two.ts'), 'const two = 2;');
      await writeFile(join(root, 'three.ts'), 'const three = 3;');
      await writeFile(join(outside, 'secret.ts'), 'const secret = 1;');
      await symlink(join(outside, 'secret.ts'), join(root, 'linked.ts'));
      const report = await discoverProject(root, { max_files: 2 });

      expect(report.status).toBe('partial');
      expect(report.scope.truncated).toBe(true);
      expect(report.diagnostics.some((item) => item.code === 'SYMLINK_EXCLUDED')).toBe(true);
      expect(report.diagnostics.some((item) => item.code === 'FILE_LIMIT_REACHED')).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('reports invalid manifests and rejects unsafe discovery bounds', async () => {
    const root = await fixture();
    try {
      await writeFile(join(root, 'package.json'), '{broken');
      const report = await discoverProject(root);
      expect(report.status).toBe('partial');
      expect(report.diagnostics.some((item) => item.code === 'INVALID_MANIFEST')).toBe(true);
      await expect(discoverProject(root, { max_files: 0 })).rejects.toThrow('positive integer');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('filters ignore_patterns and classifies deprecated documents as historical without polluting signals', async () => {
    const root = await fixture();
    try {
      await mkdir(join(root, '.verity'), { recursive: true });
      await mkdir(join(root, 'docs/brief'), { recursive: true });
      await mkdir(join(root, 'docs/archive'), { recursive: true });
      await mkdir(join(root, 'src'), { recursive: true });

      await writeFile(join(root, '.verity/config.json'), JSON.stringify({
        discovery: {
          ignore_patterns: ['docs/brief/**', 'docs/archive/**'],
        },
      }));

      await writeFile(join(root, 'package.json'), JSON.stringify({
        name: 'test-app',
        dependencies: { pg: '^8' },
      }));
      await writeFile(join(root, 'src/index.ts'), 'export const active = true;');

      // Active doc: states PostgreSQL
      await writeFile(join(root, 'ARCHITECTURE.md'), 'Persistence uses PostgreSQL.');

      // Deprecated doc in active path: states MySQL (should be marked historical, should NOT cause drift)
      await writeFile(join(root, 'OLD_ARCHITECTURE.md'), '---\nstatus: deprecated\n---\nPersistence uses MySQL.');

      // Ignored docs in docs/brief and docs/archive (should be completely excluded from inventory)
      await writeFile(join(root, 'docs/brief/spec.md'), 'Requires Redis and MongoDB.');
      await writeFile(join(root, 'docs/archive/legacy.md'), 'Requires SQLite.');

      const report = await discoverProject(root);

      expect(report.scope.ignored_patterns).toContain('docs/brief/**');
      expect(report.scope.ignored_patterns).toContain('docs/archive/**');

      // Check documents inventory
      const archDoc = report.documents.find((d) => d.path === 'ARCHITECTURE.md');
      const oldArchDoc = report.documents.find((d) => d.path === 'OLD_ARCHITECTURE.md');
      const briefDoc = report.documents.find((d) => d.path.includes('docs/brief'));
      const legacyDoc = report.documents.find((d) => d.path.includes('docs/archive'));

      expect(archDoc?.category).toBe('active');
      expect(archDoc?.status).toBe('active');
      expect(oldArchDoc?.category).toBe('historical');
      expect(oldArchDoc?.status).toBe('deprecated');
      expect(briefDoc).toBeUndefined();
      expect(legacyDoc).toBeUndefined();

      // Conflicting MySQL claim from deprecated doc should NOT cause drift
      expect(report.documentation_comparisons.find((c) => c.topic === 'database choice')?.status).not.toBe('possible_drift');
      // Redis / MongoDB from ignored doc should NOT appear in comparisons
      expect(report.documentation_comparisons.some((c) => c.topic === 'Redis')).toBe(false);

      // Source file must remain intact
      expect(report.packages[0]?.languages).toContain('TypeScript');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('reports CONFIG_INVALID when .verity/config.json contains malformed JSON', async () => {
    const root = await fixture();
    try {
      await mkdir(join(root, '.verity'), { recursive: true });
      await writeFile(join(root, '.verity/config.json'), '{ malformed json');
      const report = await discoverProject(root);
      expect(report.status).toBe('partial');
      expect(report.diagnostics.some((d) => d.code === 'CONFIG_INVALID' && d.path === '.verity/config.json')).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
