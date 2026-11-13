import { afterEach, describe, expect, it } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { discoverWorkspaceTests } from '../src/core/discovery';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });
async function inventory(source: string) {
  const root = await mkdtemp(join(tmpdir(), 'verity-js-ast-')); roots.push(root);
  await mkdir(join(root, 'tests'));
  await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'bun test' } }));
  await writeFile(join(root, 'tests/app.test.ts'), source);
  return (await discoverWorkspaceTests(root)).tests.packages[0]!.files[0]!;
}
describe('AST JavaScript test declarations', () => {
  it('never treats regex, comments or strings as testcase calls', async () => {
    const file = await inventory(`import { test } from 'bun:test';
const pattern = /test('phantom', () => {})/;
const text = "test('string', () => {})";
// test('comment', () => {});
/* describe('fake suite', () => {}); */
test('real', () => { const delimiters = /[)]/; });`);
    expect(file.cases.map((test) => test.name)).toEqual(['real']);
    expect(file.suites).toEqual([]);
    expect(file.status).toBe('parsed');
  });
  it('resolves imported aliases and namespace DSL including aliased lifecycle hooks', async () => {
    const file = await inventory(`import { test as spec, describe as group, beforeEach as setup } from 'bun:test';
import * as bun from 'bun:test';
group('suite', () => { setup(() => {}); spec('alias', () => {}); bun.test('namespace', () => {}); });`);
    expect(file.cases.map((test) => test.name)).toEqual(['alias', 'namespace']);
    expect(file.suites.map((suite) => suite.name)).toEqual(['suite']);
    expect(file.hook_contexts?.map((hook) => hook.name)).toEqual(['beforeEach']);
    expect(file.status).toBe('parsed');
  });
  it('refuses function, block and parameter bindings that shadow imported or global DSL names', async () => {
    const file = await inventory(`import { test } from 'bun:test';
function unrelated(test: Function) { test('parameter', () => {}); }
{ const test = (...args: unknown[]) => {}; test('block', () => {}); }
const object = { test() {} }; object.test('member', () => {});
test('real', () => {});`);
    expect(file.cases.map((test) => test.name)).toEqual(['real']);
  });
  it('preserves parameterized, skipped, dynamic and conditional evidence without double-counting curried calls', async () => {
    const file = await inventory(`import { test } from 'bun:test';
test.each([1, 2])('item %s', () => {});
test.skipIf(true)('conditional', () => {});
test.skip('skipped', () => {});
const label = 'computed'; test(label, () => {});`);
    expect(file.cases).toHaveLength(4);
    expect(file.cases[0]).toMatchObject({ parameterized: true, name: 'item %s' });
    expect(file.cases[1]).toMatchObject({ conditional: true, declared_disposition: 'conditional' });
    expect(file.cases[2]).toMatchObject({ declared_disposition: 'skipped' });
    expect(file.cases[3]).toMatchObject({ name: null, name_status: 'dynamic' });
    expect(file.status).toBe('partial');
    expect(file.cases.every((test) => test.execution_status === 'NOT_RUN' && test.junit_mapping === 'UNVERIFIED')).toBe(true);
  });
  it('does not treat a similarly named import from an unrelated module as a test declaration', async () => {
    const file = await inventory(`import { test } from './application'; test('application call', () => {});`);
    expect(file.cases).toEqual([]);
    expect(file.status).toBe('partial');
  });
  it('respects var hoisting, named function bindings and catch parameters', async () => {
    const file = await inventory(`import { test } from 'bun:test';
function helper() { test('hoisted', () => {}); if (true) { var test = () => {}; } }
for (let test of []) { test('loop binding', () => {}); }
const callback = function test() { test('self', () => {}); };
try {} catch (test) { test('caught', () => {}); }
test('real', () => {});`);
    expect(file.cases.map((test) => test.name)).toEqual(['real']);
  });
  it('recognizes Playwright suites and hooks while excluding configuration and uncalled DSL factories', async () => {
    const file = await inventory(`import { test } from '@playwright/test';
test.use({ locale: 'en' }); test.extend({}); test.skipIf(true); test.each([1]);
test.describe('browser suite', () => { test.beforeEach(() => {}); test('renders', () => {}); });`);
    expect(file.cases.map((test) => test.name)).toEqual(['renders']);
    expect(file.suites.map((suite) => suite.name)).toEqual(['browser suite']);
    expect(file.hook_contexts?.map((hook) => hook.name)).toEqual(['beforeEach']);
  });
});
