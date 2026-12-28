// SPDX-License-Identifier: Apache-2.0
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { diff } from '../examples/code-review-demo/sample.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function run(args: string[], mode = 'normal') {
  const root = mkdtempSync(join(tmpdir(), 'solo-demo-test-'));
  roots.push(root);
  const home = join(root, 'home');
  const data = join(home, 'data');
  const temp = join(root, 'temp');
  mkdirSync(data, { recursive: true });
  mkdirSync(temp);
  writeFileSync(join(home, 'identity-sentinel'), 'keep this');
  writeFileSync(join(data, 'config.json'), '{"keyStore":"keychain"}');
  const result = spawnSync(
    process.execPath,
    [
      '--import',
      './conformance/fixtures/code-review-demo-probe.mjs',
      'cli/dist/index.js',
      'demo',
      'code-review',
      ...args,
    ],
    {
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        SEALBRIDGE_DATA_DIR: data,
        SEALBRIDGE_KEY_STORE: 'keychain',
        TEMP: temp,
        TMP: temp,
        TMPDIR: temp,
        DEMO_TEST_ROOT: root,
        DEMO_TEST_MODE: mode,
      },
      encoding: 'utf8',
      timeout: 12000,
    },
  );
  if (result.error) throw result.error;
  expect(readdirSync(home).sort()).toEqual(['data', 'identity-sentinel']);
  expect(readdirSync(data)).toEqual(['config.json']);
  expect(readFileSync(join(home, 'identity-sentinel'), 'utf8')).toBe('keep this');
  expect(readFileSync(join(data, 'config.json'), 'utf8')).toBe('{"keyStore":"keychain"}');
  expect(readdirSync(temp), result.stderr).toHaveLength(mode === 'cleanup-failure' ? 1 : 0);
  expect(result.stderr).not.toContain('DEMO_TEST_KEYCHAIN_USED');
  return { ...result, captured: readdirSync(root), root };
}

it.each([
  ['en', 'prewritten text, not an AI response', 'Alice’s log: VALID'],
  ['ja', '前もって書いた文です。AI の答えではありません', 'Alice の記録: VALID'],
])('runs the built CLI in %s without network or persistent settings', (lang, labeling, audit) => {
  const result = run(['--lang', lang]);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain(labeling);
  expect(result.stdout).toContain('source: prewritten-sample');
  expect(result.stdout).toContain(audit);
  expect(result.stdout).toContain('changes.diff');
  expect(readFileSync(join(result.root, 'relay-events'), 'utf8')).toMatch(
    /PROPOSE.*CHECKPOINT_ACK/s,
  );
});

it.each(['no-send', 'blank-send'])(
  'keeps a declined request off Bob’s relay queue (%s)',
  (mode) => {
    const result = run(['--lang', 'en'], mode);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain('Send delegation? [y/N]');
    expect(result.stdout).toContain('Bob did not receive a request');
    expect(result.captured).not.toContain('relay-events');
    expect(result.stdout).not.toContain('[3/4]');
  },
);

it.each([
  ['en', 'Both logs recorded your decision', 'no-result'],
  ['ja', '断ったことは、2 人の記録に残りました', 'blank-result'],
])('shows the recorded refusal in %s without claiming VALID', (lang, message, mode) => {
  const result = run(['--lang', lang], mode);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain(message);
  expect(result.stdout).not.toMatch(/[:：] VALID/);
  for (const side of ['alice', 'bob']) {
    const text = readFileSync(join(result.root, side + '.jsonl'), 'utf8').trim();
    const entry = JSON.parse(text.split('\n').at(-1)!).entry;
    expect(entry.body.eventType).toBe('VERIFY_REJECT');
    expect(text).not.toContain('"checkpoint"');
  }
});

it('fails when the recorded refusal is missing', () => {
  const result = run(['--lang', 'en'], 'missing-reject');
  expect(result.status).toBe(1);
  expect(result.stdout).not.toContain('Both logs recorded your decision');
});

it.each([
  ['failure', 1, 'synthetic preparation failure'],
  ['interrupt', 130, ''],
  ['cleanup-failure', 1, 'Could not remove demo data'],
] as const)('reports %s and handles owned temp files', (mode, code, error) => {
  const result = run(['--lang', 'en'], mode);
  expect(result.status).toBe(code);
  expect(result.stderr).toContain(error);
  expect(result.stdout.includes('Cleanup complete')).toBe(mode !== 'cleanup-failure');
  if (mode === 'cleanup-failure')
    expect(result.stderr).toContain(join(result.root, 'temp', 'sealbridge-code-review-demo-'));
});

it('blocks writes and removals outside the dedicated directory for all supported path forms', () => {
  const result = run(['--lang', 'en'], 'guard-paths');
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toContain(
    'Blocked outside writes and removals for string, Buffer, and file URL paths',
  );
});

it('prints help and rejects other options without setting up a session', () => {
  const help = run(['--help']);
  expect(help.status).toBe(0);
  expect(help.stdout).toBe('Usage: sealbridge demo code-review [--lang ja|en]\n');
  expect(run(['--lang', 'fr']).status).toBe(1);
  expect(run(['--audit-dir', 'elsewhere']).status).toBe(1);
});

it('demonstrates the actual 100% discount regression', () => {
  const returns = [...diff.matchAll(/^[-+]  return (.+);$/gm)].map((line) => line[1]);
  const [before, after] = returns.map(
    (expression) => new Function('price', 'percent', 'return ' + expression),
  );
  expect(before(500, 100)).toBe(0);
  expect(after(500, 100)).toBe(500);
});
