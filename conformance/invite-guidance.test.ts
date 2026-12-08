// SPDX-License-Identifier: Apache-2.0
import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, realpathSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { generateKeyPair } from '../packages/core/src/index.js';
import { HttpRelayClient, createRelayFetchHandler } from '../packages/relay/src/index.js';
import {
  WorkerNode,
  WorkerTrustStore,
  workerIntakePath,
  resolveStoredIdentity,
  PolicyAutoApprovalProvider,
  shareInvite,
  InviteStore,
  ConnectionRouter,
  HeldRequestReview,
  syncConnections,
} from '../packages/runtime/src/index.js';
import { completeInspection } from './connections-fixture.js';
import { acceptCommand } from '../cli/src/accept.js';
import { connectionsCommand } from '../cli/src/connections.js';
import { networkCommand } from '../cli/src/network.js';
import {
  acceptNextSteps,
  formatAcceptNextSteps,
  shareMessage,
  guidanceCommand,
  terminalText,
} from '../cli/src/invite-guidance.js';

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true }));
});

it.each([
  ['token', true],
  ['pending link', true],
  ['connected link', true],
  ['pending link', false],
  ['connected link', false],
] as const)(
  'adds guidance to %s (explicit alias: %s) without additional permissions, task execution or worker startup',
  async (mode, explicitAlias) => {
    const root = mkdtempSync(join(tmpdir(), 'invite-guidance-'));
    roots.push(root);
    const identityOptions = { env: { SEALBRIDGE_DATA_DIR: root }, home: root };
    const requester = await resolveStoredIdentity('requester', identityOptions);
    const owner = generateKeyPair();
    const handler = createRelayFetchHandler();
    const events: string[] = [];
    let router: ConnectionRouter | undefined;
    const fetcher: typeof fetch = async (input, init) => {
      let event: string | undefined;
      if (new URL(String(input)).pathname === '/envelopes' && init?.method === 'POST')
        events.push((event = JSON.parse(String(init.body)).payload.eventType));
      const response = await handler(new Request(input, init));
      if (mode === 'connected link' && event === 'CONNECTION_REQUEST')
        await syncConnections(router!, { once: true });
      return response;
    };
    const executeTask = vi.fn(async () => ({}));
    const worker = new WorkerNode({
      owner,
      name: 'Bob ボブ\u202e\u001b\u007f\u009b\u2028',
      identityOptions,
      relay: new HttpRelayClient('https://relay.example', fetcher, owner),
      relayUrl: 'https://relay.example',
      deliveryOptions: {
        identityOptions,
        resolveTransport: (_url, key) => new HttpRelayClient('https://relay.example', fetcher, key),
      },
      adapter: { id: 'test', name: 'Test', skills: [], executeTask },
      approvalProvider: new PolicyAutoApprovalProvider(owner),
    });
    const starts = vi.spyOn(WorkerNode.prototype, 'start');
    router = new ConnectionRouter({
      owner,
      agentCard: worker.agentCard,
      relayUrl: 'https://relay.example',
      relay: new HttpRelayClient('https://relay.example', fetcher, owner),
      store: new WorkerTrustStore(owner, { path: workerIntakePath(owner.did, identityOptions) }),
      review: new HeldRequestReview(owner, { ...identityOptions, provider: completeInspection }),
      identityOptions,
    });
    const store = new WorkerTrustStore(requester, {
      path: workerIntakePath(requester.did, identityOptions),
    });
    expect(store.listConnections()).toEqual([]);
    expect(store.level(owner.did)).toBe('unknown');
    const token = worker.invite();
    const link =
      mode === 'token'
        ? token
        : (await shareInvite(token, owner, { ...identityOptions, fetch: fetcher })).link;
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const output = Object.assign(new PassThrough(), { isTTY: true });
    let human = '';
    output.on('data', (chunk) => {
      human += chunk;
    });
    try {
      await acceptCommand(
        'accept',
        ['--paste', ...(explicitAlias ? ['--alias', 'reviewer'] : [])],
        {
          ...identityOptions,
          fetch: fetcher,
          output,
          input: Object.assign(new PassThrough(), { isTTY: true }),
          readPaste: async () => link,
        },
      );
      const raw = String(log.mock.calls.at(-1)![0]);
      expect(raw).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
      const result = JSON.parse(raw);
      await acceptCommand('invites', ['list'], identityOptions);
      const saved = JSON.parse(String(log.mock.calls.at(-1)![0])).invites[0];
      expect(result.nextSteps.notice.en).toContain('Suggestions only');
      expect(result.nextSteps.notice.ja).toContain('提案だけ');
      expect(result.nextSteps.delegate.args.slice(0, 3)).toEqual(['delegate', '--to', saved.alias]);
      expect(result.nextSteps.connect.args.slice(0, 3)).toEqual([
        'connections',
        'confirm-invite',
        saved.alias,
      ]);
      if (!explicitAlias) expect(result.alias).not.toBe(saved.alias);
      expect(result.verificationNumber).toMatch(/^\d{6}$/);
      expect(human).toContain('Bob ボブ');
      expect(human.replaceAll('\n', '')).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
      expect(human).toContain(result.verificationNumber);
      expect(human).toContain('確認番号');
      expect(human).toContain(owner.did);
      expect(human).toContain(saved.alias);
      expect(human).toContain('connections allow ' + owner.did + ' read-only --role requester');
      expect(human).not.toContain(token);
      expect(JSON.stringify(result)).not.toContain(token);
      expect(store.level(owner.did)).toBe('unknown');
      expect(store.listPriorApprovedPeers()).toEqual([]);
      if (mode === 'token') {
        expect(store.listConnections()).toEqual([]);
        expect(store.controlSnapshot()).toEqual([]);
        expect(events).toEqual([]);
        expect(human).toContain('ローカルに保存');
      } else {
        expect(result.connectionState).toBe(mode === 'connected link' ? 'connected' : 'pending');
        expect(human).toContain(result.connectionState);
        expect(store.controlSnapshot()).toHaveLength(1);
        // Existing outbox delivery may retry the same single recorded offer.
        expect(
          events.filter((event) => event === 'CONNECTION_REQUEST').length,
        ).toBeGreaterThanOrEqual(1);
        expect(store.listConnections()).toHaveLength(1);
        const connection = store.listConnections()[0];
        expect('acceptance' in connection ? (connection.acceptance ?? 'off') : 'off').toBe('off');
        await connectionsCommand(result.nextSteps.connect.args.slice(1), {
          identityOptions,
          output: () => {},
        });
        expect(store.listConnections()).toHaveLength(1);
      }
      expect(events).not.toContain('PROPOSE');
      expect(events).not.toContain('START');
      expect(executeTask).not.toHaveBeenCalled();
      expect(starts).not.toHaveBeenCalled();
      expect(
        (await InviteStore.open(requester, identityOptions)).resolve(saved.alias).inviteToken,
      ).toBe(token);

      // Validate the exact emitted permission command on the recorded connection,
      // only after proving that accept itself left permission off.
      if (mode === 'connected link') {
        await connectionsCommand(result.nextSteps.allowReverseRequests.args.slice(1), {
          identityOptions,
          output: () => {},
        });
        expect(store.listConnections()[0]).toMatchObject({ acceptance: 'read-only' });
        expect(executeTask).not.toHaveBeenCalled();
      }
    } finally {
      worker.stop();
    }
  },
);

it('keeps command examples parseable and does not embed names as commands', async () => {
  const steps = acceptNextSteps(
    {
      workerRef: 'saved:ref',
      alias: 'reviewer',
      ownerDid: generateKeyPair().did,
      agentDid: generateKeyPair().did,
      displayName: '$(untrusted)\nname',
      relayUrl: 'https://relay.example',
      importedAt: '',
      effectiveExpiresAt: '',
      status: 'current',
    },
    true,
  );
  expect(formatAcceptNextSteps(steps)).not.toContain('$(untrusted)');
  expect(steps.delegate.args).toEqual([
    'delegate',
    '--to',
    'reviewer',
    '--title',
    'Code review',
    '--description',
    'Review this diff',
    '--input-file',
    'changes.diff',
    '--allow-private-relay',
  ]);
  expect(steps.startWorker.args).toContain('--also-requester');
  expect(steps.startMigratedWorker.args).not.toContain('--also-requester');
  expect(steps.startWorker.args).not.toContain('--auto-accept');
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'guidance-command-')));
  roots.push(root);
  writeFileSync(join(root, 'changes.diff'), 'diff --git a/a b/a\n');
  const child = spawnSync(
    process.execPath,
    [resolve('cli/dist/index.js'), ...steps.delegate.args!],
    {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, SEALBRIDGE_DATA_DIR: join(root, 'data') },
    },
  );
  expect(child.status).toBe(1);
  expect(child.stderr).toContain('APPROVAL_REQUIRED');
  expect(readdirSync(root)).toEqual(['changes.diff']);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  // Help routes validate the command family without starting a worker or sending a task.
  for (const step of [steps.delegate, steps.startWorker, steps.startMigratedWorker])
    await networkCommand(step.args![0] as 'delegate' | 'worker', [
      ...step.args!.slice(1),
      '--help',
    ]);
  expect(log).toHaveBeenCalledTimes(3);
  expect(
    shareMessage(
      'Bob\n\u001b[31m\u202E',
      'https://sealbridge.app/j#test',
      '2026-11-26T00:00:00.000Z',
      1,
    ).en,
  ).not.toMatch(/[\n\u001b\u202E]/);
});

function savedForGuidance(relayUrl = 'https://relay.example') {
  return {
    workerRef: 'saved:ref',
    alias: 'reviewer',
    displayName: 'Reviewer',
    ownerDid: 'did:key:z123',
    agentDid: 'did:key:z123',
    relayUrl,
    importedAt: '',
    effectiveExpiresAt: '',
    status: 'current' as const,
  };
}

it.each([
  ['https://RELAY.example:443/team/', false, 'https://relay.example/team'],
  ['https://relay.example:8443/team%20one/', false, 'https://relay.example:8443/team%20one'],
  ['http://127.0.0.1:8787/relay/', true, 'http://127.0.0.1:8787/relay'],
  ['https://[2606:4700:4700::1111]:8443/relay', false, 'https://[2606:4700:4700::1111]:8443/relay'],
] as const)('uses a validated canonical relay for %s', (input, allowPrivate, expected) => {
  const steps = acceptNextSteps(savedForGuidance(input), allowPrivate);
  for (const step of [steps.startWorker, steps.startMigratedWorker]) {
    expect(step.args![step.args!.indexOf('--relay') + 1]).toBe(expected);
    expect(step.warning).toBeUndefined();
    expect(step.command).toContain(expected);
  }
});

it.each([
  'https://relay.example/\tteam',
  'https://relay.example/\nteam',
  'https://relay.example/\u202eteam',
  'https://relay.example/\u2028team',
  'https://relay.example/%0Ateam',
  'https://relay.example/%E2%80%AEteam',
  'ftp://relay.example/team',
  'ws://relay.example/team',
  'wss://relay.example/team',
  'https://relay_example/team',
  'https://relay.example:0/team',
  'https://relay.example:70000/team',
  'https://relay.example/team?view=1',
  'https://relay.example/team#section',
  'https://reader@relay.example/team',
  'https://relay.example/team;extra',
  'http://127.0.0.1:8787',
  'https://relay.example/%notencoded',
])('omits worker suggestions for an unsupported relay value %j', (relay) => {
  const steps = acceptNextSteps(savedForGuidance(relay), false);
  for (const step of [steps.startWorker, steps.startMigratedWorker]) {
    expect(step).not.toHaveProperty('command');
    expect(step).not.toHaveProperty('args');
    expect(step.warning?.en).toContain('Command omitted');
  }
  const rendered = formatAcceptNextSteps(steps);
  expect(rendered).not.toContain('sealbridge worker start');
  expect(rendered).toContain('Command omitted');
  expect(rendered).not.toContain(relay);
});

it('omits only the commands that use an invalid alias or owner DID', () => {
  const saved = savedForGuidance();
  const invalidAlias = acceptNextSteps({ ...saved, alias: '--reviewer' }, false);
  const invalidOwner = acceptNextSteps({ ...saved, ownerDid: '--role' }, false);
  for (const step of [
    invalidAlias.delegate,
    invalidAlias.connect,
    invalidOwner.allowReverseRequests,
  ]) {
    expect(step.command).toBeUndefined();
    expect(step.args).toBeUndefined();
    expect(step.warning?.en).toContain('Command omitted');
  }
  expect(invalidAlias.allowReverseRequests.args).toContain(saved.ownerDid);
  expect(invalidOwner.delegate.args).toContain(saved.alias);
  expect(invalidOwner.connect.args).toContain(saved.alias);

  const workerRef = 'saved:' + 'a'.repeat(64);
  const steps = acceptNextSteps({ ...saved, alias: workerRef, workerRef }, false);
  expect(steps.delegate.args).toContain(workerRef);
  expect(steps.connect.args).toContain(workerRef);
});

it('omits guidance arguments containing double quotes on Windows', () => {
  const args = ['example', 'team "name"'];
  expect(guidanceCommand(args, 'win32')).toEqual({
    warning: expect.objectContaining({ en: expect.stringContaining('Command omitted') }),
  });
  expect(guidanceCommand(args, 'linux').args).toEqual(args);
});

it.each(['win32', 'linux'] as const)('formats ordinary quoted arguments for %s', (platform) => {
  const result = guidanceCommand(
    ['example', "team's notes", '日本語', 'two words', '@team'],
    platform,
  );
  expect(result.args).toEqual(['example', "team's notes", '日本語', 'two words', '@team']);
  expect(result.command).toBe(
    platform === 'win32'
      ? "sealbridge example 'team''s notes' '日本語' 'two words' '@team'"
      : "sealbridge example 'team'\"'\"'s notes' '日本語' 'two words' '@team'",
  );
});

it.each([
  '\n',
  '\r',
  '\t',
  '\u001b',
  '\u202e',
  '\u200d',
  '\u2028',
  '\u2029',
  '\u2018',
  '\u2019',
  '\u201a',
  '\u201b',
  '\u201c',
  '\u201d',
  '\u201e',
  '\u201f',
])('omits guidance arguments containing unsupported characters %j', (character) => {
  for (const platform of ['win32', 'linux'] as const) {
    expect(guidanceCommand(['example', 'team' + character + 'name'], platform)).toEqual({
      warning: expect.objectContaining({ en: expect.stringContaining('Command omitted') }),
    });
  }
  const saved = {
    ...savedForGuidance(),
    alias: 'team' + character + 'name',
    ownerDid: 'owner' + character,
  };
  const steps = acceptNextSteps(saved, false);
  for (const step of [steps.delegate, steps.connect, steps.allowReverseRequests]) {
    expect(step.command).toBeUndefined();
    expect(step.args).toBeUndefined();
    expect(step.warning).toBeDefined();
  }
});

it('uses common terminal formatting for human guidance', () => {
  expect(terminalText('A\tB\u202eC\u2028D')).toBe('A B C D');
  const messages = shareMessage('A\u202eB', 'link\ntext', 'date\ttext', 1);
  for (const message of Object.values(messages))
    expect(message).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
  const steps = acceptNextSteps(savedForGuidance(), false);
  steps.notice.en = 'A\u202eB';
  expect(formatAcceptNextSteps(steps)).toContain('A B');
});

it('describes accept output and connection behavior in help', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  await acceptCommand('accept', ['--help']);
  const help = String(log.mock.calls[0][0]);
  for (const text of [
    'nextSteps',
    'Short links request a connection',
    'long invitations are saved locally',
    'Importing does not authorize work',
    'Suggested commands are not executed',
  ])
    expect(help).toContain(text);
});
