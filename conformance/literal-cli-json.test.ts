// SPDX-License-Identifier: Apache-2.0
import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, realpathSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createInviteToken,
  createSignedAgentCard,
  generateKeyPair,
} from '../packages/core/src/index.js';
import { acceptCommand } from '../cli/src/accept.js';
import { contactsCommand } from '../cli/src/contacts.js';
import { boardCommand, createPost } from '../cli/src/board.js';
import { networkCommand } from '../cli/src/network.js';
import { inviteShareCommand } from '../cli/src/invite-share.js';
import { formatCliError } from '../cli/src/error-messages.js';
import { literalJson } from '../cli/src/literal-output.js';

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const name = '日本語 "quote" \\path\t\r\n\u0085\u2028\u2029\u2066\u2069';
function fixture(displayName = name) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'literal-cli-'));
  roots.push(root);
  const owner = generateKeyPair();
  const card = createSignedAgentCard(
    { name: displayName, agentDid: owner.did, relayEndpoint: 'https://relay.example', skills: [] },
    owner,
  );
  const token = createInviteToken({ agentCard: card, expiresInSeconds: 600 }, owner);
  const options = { home: root, env: { SEALBRIDGE_DATA_DIR: join(root, 'data') } };
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  return { root, owner, card, token, options, log };
}
function parsed(text: string, pretty = false) {
  expect(text.replaceAll(pretty ? '\n' : '\0', '')).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
  if (!pretty) expect(text.split('\n')).toHaveLength(1);
  expect(text).toContain('日本語');
  const value = JSON.parse(text);
  expect(JSON.parse(literalJson(value))).toEqual(value);
  return value;
}

it('accept output preserves the signed peer display name', async () => {
  const f = fixture();
  await acceptCommand('accept', [f.token, '--alias', 'peer'], f.options);
  expect(parsed(f.log.mock.calls.at(-1)![0]).displayName).toBe(name);
});
it('saved invitation list preserves the signed peer display name', async () => {
  const f = fixture();
  await acceptCommand('accept', [f.token, '--alias', 'peer'], f.options);
  await acceptCommand('invites', ['list'], f.options);
  expect(parsed(f.log.mock.calls.at(-1)![0]).invites[0].displayName).toBe(name);
});
it('contact add output preserves the peer display name', async () => {
  const displayName = name.replace(/[\x00-\x1f\x7f]/g, '');
  const f = fixture(displayName),
    key = join(f.root, 'owner.json'),
    file = join(f.root, 'contacts.json');
  writeFileSync(key, JSON.stringify(generateKeyPair()), { mode: 0o600 });
  await contactsCommand(['add', f.token, '--key', key, '--file', file]);
  expect(parsed(f.log.mock.calls.at(-1)![0]).contacts[0].displayName).toBe(displayName);
});
it('contact list output preserves the peer display name', async () => {
  const displayName = name.replace(/[\x00-\x1f\x7f]/g, '');
  const f = fixture(displayName),
    key = join(f.root, 'owner.json'),
    file = join(f.root, 'contacts.json');
  writeFileSync(key, JSON.stringify(generateKeyPair()), { mode: 0o600 });
  await contactsCommand(['add', f.token, '--key', key, '--file', file]);
  await contactsCommand(['list', '--key', key, '--file', file]);
  expect(parsed(f.log.mock.calls.at(-1)![0]).contacts[0].displayName).toBe(displayName);
});
it('board list preserves valid Unicode separators in peer fields', async () => {
  const f = fixture(),
    dir = join(f.root, 'posts');
  mkdirSync(dir);
  const what = '日本語 "quote" \\path\u0085\u2028\u2029\u2066\u2069';
  const post = createPost(
    f.owner,
    {
      what,
      skillId: 'echo',
      taskType: 'json',
      relay: 'https://relay.example',
      budget: {
        maxInputTokens: 100,
        maxOutputTokens: 100,
        maxToolInvocations: 2,
        maxWallClockSeconds: 30,
      },
      deadline: new Date(Date.now() + 600000).toISOString(),
    },
    {},
  );
  writeFileSync(join(dir, 'post.json'), JSON.stringify(post));
  await boardCommand(['list', '--dir', dir]);
  expect(parsed(f.log.mock.calls.at(-1)![0])[0]).toEqual(post.payload);
});
it('discovery pretty JSON preserves signed nested data and Japanese text', async () => {
  const f = fixture();
  await networkCommand('discover', ['--relay', 'https://relay.example'], {
    fetch: async () => Response.json([f.card]),
  });
  const value = parsed(f.log.mock.calls.at(-1)![0], true);
  expect(JSON.stringify(value)).toContain(JSON.stringify(name).slice(1, -1));
});
it('invite open output preserves peer name without changing stored data', async () => {
  const f = fixture();
  const file = join(f.root, 'invite.txt');
  writeFileSync(file, f.token);
  await inviteShareCommand(
    'open',
    [
      '--file',
      file,
      '--key',
      join(f.root, 'reciprocal.json'),
      '--out',
      join(f.root, 'reciprocal.txt'),
      '--contacts',
      join(f.root, 'contacts.json'),
      '--save-contact',
      'peer',
    ],
    f.options,
  );
  expect(parsed(f.log.mock.calls.at(-1)![0]).name).toBe(name);
});
it('pending rejection JSON preserves property values and types', () => {
  const value = {
    code: 'PENDING_OWNER_APPROVAL',
    pendingId: name,
    originalTaskId: name,
    pendingStoreError: name,
    nextStep: name,
  };
  expect(parsed(formatCliError(value))).toEqual({
    error: value.code,
    retryable: false,
    pendingId: name,
    originalTaskId: name,
    pendingStoreError: name,
    nextStep: name,
  });
});
