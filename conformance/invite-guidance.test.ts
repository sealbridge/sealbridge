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
      name: 'Bob ボブ',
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
      const result = JSON.parse(String(log.mock.calls.at(-1)![0]));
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
    [resolve('cli/dist/index.js'), ...steps.delegate.args],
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
    await networkCommand(step.args[0] as 'delegate' | 'worker', [...step.args.slice(1), '--help']);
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
