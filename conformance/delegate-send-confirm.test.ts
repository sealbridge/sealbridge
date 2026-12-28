// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { join } from 'node:path';
import { createRelayFetchHandler } from '../packages/relay/src/index.js';
import { InviteStore, WorkerTrustStore, workerIntakePath } from '../packages/runtime/src/index.js';
import { claimInviteLink, shareInvite } from '../packages/runtime/src/invite-links.js';
import { networkCommand } from '../cli/src/network.js';
import { admissionFixture } from './connections-fixture.js';
import { protocolTestNow } from './protocol-test-clock.js';

const sendPrompt = 'Send delegation? / 依頼を送信しますか？ [y/N]';
const connectPrompt = 'Confirm owner decision [y/N]?';
const finalPrompt = 'Approve [y/N]?';
const workerName = 'Echo\x1b[2J';
const title = 'Review\n\x1b[2J changes';
const inputJson = JSON.stringify({ text: '変更' });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(protocolTestNow('2026-11-13T00:00:00Z'));
});
afterEach(() => vi.useRealTimers());

async function delegateInTerminal({
  answers,
  target = 'invite',
  automatic = false,
  connected = false,
}: {
  answers: (string | null)[];
  target?: 'invite' | 'short' | 'did' | 'one-off';
  automatic?: boolean;
  connected?: boolean;
}) {
  const received = vi.fn();
  const f = admissionFixture({ name: workerName, onEvent: received }, true);
  const requesterStore = () =>
    new WorkerTrustStore(f.requester, {
      path: workerIntakePath(f.requester.did, f.identityOptions),
    });
  const token = f.worker.invite();
  const key = join(f.root, 'requester.private.json');
  writeFileSync(key, JSON.stringify(f.requester), { mode: 0o600 });
  const handler = createRelayFetchHandler();
  const fetcher: typeof fetch = (input, init) => handler(new Request(input, init));
  const app = {
    identityOptions: f.identityOptions,
    transportFactory: () => f.relay,
    fetch: fetcher,
  };
  const args = [
    '--key',
    key,
    '--relay',
    'https://relay.example',
    '--title',
    title,
    '--description',
    'Review changes',
    '--input',
    inputJson,
    '--output-schema',
    '{"type":"object"}',
    '--task-timeout-ms',
    '8000',
  ];
  const stop = new AbortController();
  const runWorker = () => f.worker.start({ once: true, signal: stop.signal }).catch(() => {});
  let worker: Promise<unknown> | undefined;
  let stdin: ReturnType<typeof vi.spyOn> | undefined;
  let stderr: ReturnType<typeof vi.spyOn> | undefined;
  const onscreen: string[] = [];
  const prompts: string[] = [];
  try {
    if (connected) {
      await Promise.all([
        networkCommand('delegate', [...args, '--to', token, '--auto-approve'], app),
        runWorker(),
      ]);
      expect(requesterStore().connectionState(f.owner.did)).toBe('connected');
      received.mockClear();
      f.execute.mockClear();
    }
    let recipient = target === 'did' ? f.owner.did : token;
    if (target === 'short') {
      const { link } = await shareInvite(token, f.owner, { fetch: fetcher, fallback: false });
      const claimed = await claimInviteLink(link, { fetch: fetcher });
      const store = await InviteStore.open(f.requester, f.identityOptions);
      recipient = store.import(claimed, 'short-peer').alias;
    }
    const connections = () => {
      const requester = requesterStore();
      return {
        localState: requester.connectionState(f.owner.did),
        peerState: f.store.connectionState(f.requester.did),
        localOffers: requester.controlSnapshot(),
        peerOffers: f.store.controlSnapshot(),
      };
    };
    const before = connections();
    const send = vi.spyOn(f.relay, 'send');
    const input = Object.assign(new PassThrough(), { isTTY: true });
    const output = Object.assign(new PassThrough(), { isTTY: true, columns: 200 });
    output.on('data', (chunk: Buffer) => {
      const text = chunk.toString();
      onscreen.push(text);
      const prompt = [sendPrompt, connectPrompt, finalPrompt].find((value) => text.includes(value));
      if (!prompt) return;
      prompts.push(prompt);
      const answer = answers[prompts.length - 1];
      setImmediate(() => {
        if (answer === null) input.end();
        else if (answer === 'EOF after y') input.end('y');
        else if (answer !== undefined) input.write(answer);
      });
    });
    stdin = vi.spyOn(process, 'stdin', 'get').mockReturnValue(input as never);
    stderr = vi.spyOn(process, 'stderr', 'get').mockReturnValue(output as never);
    worker = runWorker();
    const result = await networkCommand(
      'delegate',
      [
        ...args,
        '--to',
        recipient,
        ...(automatic ? ['--auto-approve'] : []),
        ...(target === 'one-off' ? ['--no-connect'] : []),
      ],
      app,
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    return {
      result,
      screen: onscreen.join(''),
      prompts,
      ownerDid: f.owner.did,
      frames: send.mock.calls.map(([envelope]) => envelope.payload.eventType),
      received: received.mock.calls.filter(([event]) => event === 'TASK_RECEIVED').length,
      executed: f.execute.mock.calls.length,
      before,
      after: connections(),
    };
  } finally {
    stop.abort();
    f.worker.stop();
    await worker;
    stdin?.mockRestore();
    stderr?.mockRestore();
    f.cleanup();
  }
}

function expectNoSend(result: Awaited<ReturnType<typeof delegateInTerminal>>) {
  expect(result.frames).toEqual([]);
  expect(result.received).toBe(0);
  expect(result.executed).toBe(0);
  expect(result.after).toEqual(result.before);
  expect(result.result).toEqual(new Error('Delegation not sent. 依頼は送信されませんでした。'));
}

const declines = [
  ['N', 'N\r'],
  ['Enter', '\r'],
  ['EOF', null],
  ['EOF after y', 'EOF after y'],
  ['Ctrl-C', '\x03'],
] as const;

it.each(declines)('sends nothing when the send prompt receives %s', async (_, answer) => {
  const result = await delegateInTerminal({ answers: [answer] });
  expect(result.prompts).toEqual([sendPrompt]);
  expectNoSend(result);
});

it.each(declines)('sends nothing when the connection prompt receives %s', async (_, answer) => {
  const result = await delegateInTerminal({ answers: ['y\r', answer] });
  expect(result.prompts).toEqual([sendPrompt, connectPrompt]);
  expectNoSend(result);
});

it('does not send when the terminal connection prompt is declined with auto approval', async () => {
  const result = await delegateInTerminal({ answers: ['N\r'], automatic: true });
  expect(result.prompts).toEqual([connectPrompt]);
  expectNoSend(result);
});

it.each(['short', 'did', 'one-off', 'connected'] as const)(
  'asks before sending to a %s target',
  async (target) => {
    const result = await delegateInTerminal({
      answers: ['N\r'],
      ...(target === 'connected' ? { connected: true } : { target }),
    });
    expect(result.prompts).toEqual([sendPrompt]);
    expect(result.screen).toContain(result.ownerDid);
    expectNoSend(result);
  },
);

it('shows literal recipient and task text, then preserves connection and final verification', async () => {
  const result = await delegateInTerminal({ answers: ['y\r', 'y\r', 'y\n'] });
  expect(result.result).toBeUndefined();
  expect(result.prompts).toEqual([sendPrompt, connectPrompt, finalPrompt]);
  expect(result.screen).toContain('Recipient / 宛先: "Echo\\u001b[2J"');
  expect(result.screen).toContain('Title / 題名: "Review\\n\\u001b[2J changes"');
  expect(result.screen).toContain(
    'Input, description and output schema / 入力・説明・出力スキーマ: ' +
      Buffer.byteLength(
        JSON.stringify({
          input: JSON.parse(inputJson),
          description: 'Review changes',
          outputSchema: { type: 'object' },
        }),
      ),
  );
  expect(result.screen).toContain(
    'The recipient’s agent and its model provider will read this content.',
  );
  expect(result.screen).toContain('相手のエージェントとそのモデル提供者がこの内容を読みます。');
  expect(result.screen).not.toContain('\x1b[2J');
  expect(result.frames.filter((event) => event === 'PROPOSE')).toHaveLength(1);
  expect(result.frames).toContain('VERIFY_ACCEPT');
  expect(result.received).toBe(1);
  expect(result.executed).toBe(1);
  expect(result.after).toMatchObject({ localState: 'connected', peerState: 'connected' });
});
