// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import { digest, signApproval } from '../packages/core/src/index.js';
import { connectionIdFor } from '../packages/runtime/src/connection-service.js';
import {
  RequesterClient,
  PolicyAutoApprovalProvider,
  WebhookApprovalProvider,
  WorkerTrustStore,
  workerIntakePath,
} from '../packages/runtime/src/index.js';
import { DeliveryStore } from '../packages/runtime/src/delivery-store.js';
import { StoredConnectionExchange } from '../packages/runtime/src/connection-persistence.js';
import { admissionFixture } from './connections-fixture.js';
import { body, form, harness, initialize, toolCall } from './mcp-approval-helpers.js';
import { protocolTestNow } from './protocol-test-clock.js';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(protocolTestNow('2026-11-13T00:00:00Z'));
});
afterEach(() => vi.useRealTimers());

function setup(requireInteractiveApproval: boolean, multi = false, webhookUrl?: string) {
  const first = admissionFixture({ onEvent: vi.fn() }, true);
  const fixtures = multi
    ? [first, admissionFixture({ relay: first.relay, onEvent: vi.fn() }, true)]
    : [first];
  const send = vi.spyOn(first.relay, 'send');
  const serverOptions = {
    owner: first.requester,
    relay: 'https://relay.example',
    transportFactory: () => first.relay,
    identityOptions: first.identityOptions,
    requireInteractiveApproval,
    approvalTimeoutMs: 1000,
    ...(webhookUrl
      ? {
          approvalProvider: new WebhookApprovalProvider(first.requester, {
            url: webhookUrl,
            response: 'owner-decision',
            timeoutMs: 400,
          }),
        }
      : {}),
  };
  const h = harness(serverOptions);
  const stop = new AbortController();
  const running = fixtures.map(({ worker }) =>
    worker.start({ once: true, signal: stop.signal }).catch(() => {}),
  );
  const reply = (prompt: { id: string }, reply: object) =>
    h.send({ jsonrpc: '2.0', id: prompt.id, ...reply });
  const request = (args = {}) =>
    h.send(
      toolCall(
        'delegate',
        {
          ...first.task,
          ...(multi
            ? {
                mode: 'quorum',
                quorumSize: 1,
                workers: fixtures.map(({ owner, worker }) => ({
                  workerDid: owner.did,
                  inviteToken: worker.invite(),
                })),
              }
            : { inviteToken: first.worker.invite() }),
          ...args,
        },
        multi ? 'acp_delegate_multi' : 'acp_delegate_task',
      ),
    );
  const result = () => h.next((message) => message.id === 'delegate');
  const frames = () => send.mock.calls.map(([envelope]) => envelope.payload.eventType);
  const requester = () =>
    new WorkerTrustStore(first.requester, {
      path: workerIntakePath(first.requester.did, first.identityOptions),
    });
  return {
    first,
    fixtures,
    h,
    reply,
    request,
    result,
    frames,
    requester,
    async close() {
      stop.abort();
      fixtures.forEach(({ worker }) => worker.stop());
      await Promise.all(running);
      await h.close();
      fixtures.forEach(({ cleanup }) => cleanup());
    },
  };
}

const approve = (key: 'connect' | 'approved') => ({
  result: { action: 'accept', content: { [key]: true } },
});

it.each([0, 1])(
  'reports the unanswered send review at the task deadline for position %s',
  async (index) => {
    const test = setup(true, true);
    try {
      await initialize(test.h, { elicitation: { form: {} } });
      test.request({ taskTimeoutMs: 500 });
      const first = await form(test.h);
      if (index) test.reply(first, approve('approved'));
      const pending = index
        ? await test.h.next(
            (m) => m.id !== first.id && m.params?.requestedSchema?.required?.includes('approved'),
          )
        : first;
      const peer = test.fixtures.find(({ owner }) => pending.params.message.includes(owner.did))!;
      expect(body(await test.result())).toMatchObject({
        error: 'APPROVAL_TIMEOUT',
        peerOwnerDid: peer.owner.did,
        sent: false,
      });
      expectUnsent(test);
    } finally {
      await test.close();
    }
  },
);

it.each([0, 1])('keeps the oversized-review code for batch recipient %s', async (index) => {
  const test = setup(true, true);
  try {
    await initialize(test.h, { elicitation: { form: {} } });
    test.request({
      input: { text: 'x'.repeat(70000) },
      workers: [test.fixtures[index], test.fixtures[1 - index]].map((f) => ({
        workerDid: f.owner.did,
        inviteToken: f.worker.invite(),
      })),
    });
    expect(body(await test.result())).toMatchObject({
      error: 'APPROVAL_REVIEW_TOO_LARGE',
      sent: false,
      peerOwnerDid: expect.any(String),
    });
    expectUnsent(test);
  } finally {
    await test.close();
  }
});

it('cancels the batch when the caller cancels an open send review', async () => {
  const test = setup(true, true);
  try {
    await initialize(test.h, { elicitation: { form: {} } });
    test.request();
    await form(test.h);
    test.h.send({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 'delegate' },
    });
    expect(body(await test.result()).error).toMatch(/ABORT|CANCEL/i);
    expectUnsent(test);
  } finally {
    await test.close();
  }
});

it.each(
  [0, 1].flatMap((index) => ['reject', 'throw', 'timeout'].map((mode) => [index, mode] as const)),
)('cancels context proposal approval for peer %s on %s', async (index, mode) => {
  const test = setup(false, true);
  const peer = test.fixtures[index].owner.did;
  const client = new RequesterClient({
    owner: test.first.requester,
    relay: test.first.relay,
    identityOptions: test.first.identityOptions,
    approvalProvider: {
      kind: 'human',
      ownerDecision: true,
      async approve(request) {
        const target = request.target as { workerOwnerDid: string };
        if (target.workerOwnerDid === peer) {
          if (mode === 'throw') throw new Error('Review unavailable');
          if (mode === 'timeout') return new Promise(() => {});
        }
        return signApproval(
          request.taskId,
          request.gate,
          request.target,
          test.first.requester,
          target.workerOwnerDid === peer ? 'REJECTED' : 'APPROVED',
        );
      },
    },
  });
  try {
    await expect(
      client.delegateMulti({
        ...test.first.task,
        input: { x: 1 },
        mode: 'quorum',
        quorumSize: 2,
        taskTimeoutMs: 500,
        contextGrant: {
          deliveryMode: 'approval_redelegation',
          selectors: ['one'],
          fieldsAllowed: ['x'],
          fieldsDenied: ['private'],
          angle: 'Review',
        },
        workers: test.fixtures.map((f) => ({
          workerDid: f.owner.did,
          inviteToken: f.worker.invite(),
        })),
      }),
    ).rejects.toMatchObject({
      peerOwnerDid: peer,
      code: mode === 'timeout' ? 'APPROVAL_TIMEOUT' : expect.stringMatching(/^APPROVAL_/),
      sent: false,
    });
    expectUnsent(test);
  } finally {
    await test.close();
  }
});

it.each(['send', 'connection'])('cancels the SDK batch when %s review throws', async (stage) => {
  const test = setup(false, true);
  const failed = test.fixtures[1].owner.did;
  const cause = new Error('review provider failed');
  const review = async (peer: string) => {
    if (peer === failed) throw cause;
    return true;
  };
  const client = new RequesterClient({
    owner: test.first.requester,
    approvalProvider: new PolicyAutoApprovalProvider(test.first.requester),
    relay: test.first.relay,
    pendingRelayUrl: 'https://relay.example',
    identityOptions: test.first.identityOptions,
    ...(stage === 'connection'
      ? {
          connectionReview: {
            kind: 'human' as const,
            review: ({ peerOwnerDid }: { peerOwnerDid: string }) => review(peerOwnerDid),
          },
        }
      : {}),
  });
  try {
    const result = await client
      .delegateMulti({
        ...test.first.task,
        workers: test.fixtures.map((f) => ({
          workerDid: f.owner.did,
          inviteToken: f.worker.invite(),
        })),
        mode: 'race',
        ...(stage === 'send'
          ? {
              beforePropose: async ({ manifest }) => {
                await review(manifest.worker!.ownerDid);
              },
            }
          : {}),
      })
      .catch((error: unknown) => error);
    expectUnsent(test);
    expect(result).toMatchObject({ cause, peerOwnerDid: failed });
  } finally {
    await test.close();
  }
});

it.each(['disconnect', 'timeout', 'body timeout'])(
  'sends nothing when a loopback approval webhook ends in %s',
  async (mode) => {
    let calls = 0;
    const server = createServer((request, response) => {
      request.resume();
      if (++calls === 1) response.end('{"approved":true}');
      else if (mode === 'disconnect') request.socket.destroy();
      else if (mode === 'body timeout') response.write('{"approved":');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP listener');
    const test = setup(false, true, 'http://127.0.0.1:' + address.port);
    try {
      await initialize(test.h, {});
      test.request({ quorumSize: 2 });
      const result = body(await test.result());
      expect(calls).toBe(2);
      expectUnsent(test);
      expect(result).toMatchObject({
        error: mode !== 'disconnect' ? 'APPROVAL_TIMEOUT' : 'APPROVAL_FAILED',
        sent: false,
        peerOwnerDid: expect.any(String),
      });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await test.close();
    }
  },
);

it('checks the full batch again when an invite expires during review', async () => {
  const test = setup(false, true);
  try {
    await initialize(test.h, { elicitation: { form: {} } });
    test.request({
      workers: test.fixtures.map((f, index) => ({
        workerDid: f.owner.did,
        inviteToken: f.worker.invite(index ? 1 : 3600),
      })),
    });
    const prompts = await Promise.all([form(test.h), form(test.h, 1)]);
    for (const prompt of prompts) {
      if (prompt.params.message.includes(test.fixtures[1].owner.did)) continue;
      test.reply(prompt, approve('connect'));
    }
    vi.setSystemTime(Date.now() + 2000);
    test.reply(
      prompts.find((prompt) => prompt.params.message.includes(test.fixtures[1].owner.did)),
      approve('connect'),
    );
    expect(body(await test.result())).toMatchObject({
      error: 'INVITE_EXPIRED',
      peerOwnerDid: test.fixtures[1].owner.did,
      sent: false,
    });
    expectUnsent(test);
  } finally {
    await test.close();
  }
});
const refusals = [
  ['decline', { result: { action: 'decline' } }],
  ['cancel', { result: { action: 'cancel' } }],
  ['unchecked', { result: { action: 'accept', content: { connect: false } } }],
  ['host error', { error: { code: -32603, message: 'Host did not approve' } }],
] as const;

function expectUnsent(test: ReturnType<typeof setup>) {
  expect(test.frames()).toEqual([]);
  const delivery = new DeliveryStore(test.first.requester, test.first.identityOptions);
  expect(delivery.ids('messages')).toEqual([]);
  expect(delivery.ids('outbox')).toEqual([]);
  expect(test.requester().listConnections()).toEqual([]);
  expect(test.requester().controlSnapshot()).toEqual([]);
  for (const f of test.fixtures) {
    expect(f.worker.options.onEvent).not.toHaveBeenCalledWith('TASK_RECEIVED', expect.anything());
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.store.listConnections()).toEqual([]);
    expect(f.store.controlSnapshot()).toEqual([]);
  }
}

function markConnected(test: ReturnType<typeof setup>, f: ReturnType<typeof admissionFixture>) {
  const link = connectionIdFor(test.first.requester.did, f.owner.did);
  const evidence = digest(f.task);
  for (const [store, peer] of [
    [test.requester(), f.owner.did],
    [f.store, test.first.requester.did],
  ] as const)
    store.recordAcceptedInviteTask(
      { peerOwnerDid: peer, peerAgentDid: peer, relayUrl: 'https://relay.example' },
      link,
      evidence,
      evidence,
      f.manifest(),
    );
}

it.each(['decline', 'timeout', 'approve'])(
  'handles %s when only one peer needs connection consent',
  async (decision) => {
    const test = setup(true, true);
    try {
      markConnected(test, test.first);
      const local = test.requester().listConnections();
      await initialize(test.h, { elicitation: { form: {} } });
      test.request({ quorumSize: 2 });
      const first = await form(test.h);
      test.reply(first, approve('approved'));
      const second = await test.h.next(
        (m) => m.id !== first.id && m.params?.requestedSchema?.required?.includes('approved'),
      );
      test.reply(second, approve('approved'));
      const connection = await test.h.next((m) =>
        m.params?.requestedSchema?.required?.includes('connect'),
      );
      expect(connection.params.message).toContain(test.fixtures[1].owner.did);
      expect(test.frames()).toEqual([]);
      if (decision === 'approve') {
        test.reply(connection, approve('connect'));
        test.reply(await form(test.h, 3), approve('approved'));
        test.reply(await form(test.h, 4), approve('approved'));
        expect(body(await test.result()).status).toBe('SETTLED');
        return;
      }
      if (decision === 'decline') test.reply(connection, refusals[0][1]);
      expect(body(await test.result())).toMatchObject({
        error:
          decision === 'timeout' ? 'CONNECTION_CONSENT_TIMEOUT' : 'CONNECTION_CONSENT_REJECTED',
        sent: false,
        peerOwnerDid: test.fixtures[1].owner.did,
      });
      expect(test.frames()).toEqual([]);
      expect(test.requester().listConnections()).toEqual(local);
      expect(test.requester().controlSnapshot()).toEqual([]);
      expect(test.fixtures[1].store.listConnections()).toEqual([]);
      for (const f of test.fixtures) expect(f.execute).not.toHaveBeenCalled();
      const delivery = new DeliveryStore(test.first.requester, test.first.identityOptions);
      expect(delivery.ids('messages')).toEqual([]);
      expect(delivery.ids('outbox')).toEqual([]);
    } finally {
      await test.close();
    }
  },
);

for (const requireApproval of [false, true]) {
  it.each(refusals)(
    'rejects connection consent via %s with send approval ' + requireApproval,
    async (_, decline) => {
      const test = setup(requireApproval);
      try {
        await initialize(test.h, { elicitation: { form: {} } });
        test.request();
        if (requireApproval) test.reply(await form(test.h), approve('approved'));
        const connect = await form(test.h, Number(requireApproval));
        expect(connect.params.message).toContain('Declining cancels the task without sending it.');
        test.reply(connect, decline);
        const response = await test.result();
        expectUnsent(test);
        expect(response.result.isError).toBe(true);
        expect(body(response)).toMatchObject({
          error: 'CONNECTION_CONSENT_REJECTED',
          peerOwnerDid: test.first.owner.did,
          sent: false,
        });
      } finally {
        await test.close();
      }
    },
  );

  it('settles after connection consent with send approval ' + requireApproval, async () => {
    const test = setup(requireApproval);
    try {
      await initialize(test.h, { elicitation: { form: {} } });
      test.request();
      if (requireApproval) test.reply(await form(test.h), approve('approved'));
      test.reply(await form(test.h, Number(requireApproval)), approve('connect'));
      if (requireApproval) test.reply(await form(test.h, 2), approve('approved'));
      const response = await test.result();
      expect(response.result.isError).toBe(false);
      expect(body(response).status).toBe('SETTLED');
      expect(test.requester().connectionState(test.first.owner.did)).toBe('connected');
      expect(test.first.store.connectionState(test.first.requester.did)).toBe('connected');
    } finally {
      await test.close();
    }
  });

  it(
    'does not send after connection consent times out with send approval ' + requireApproval,
    async () => {
      const test = setup(requireApproval);
      try {
        await initialize(test.h, { elicitation: { form: {} } });
        test.request();
        if (requireApproval) test.reply(await form(test.h), approve('approved'));
        await form(test.h, Number(requireApproval));
        const response = await test.result();
        expect(response.result.isError).toBe(true);
        expect(body(response)).toMatchObject({
          error: 'CONNECTION_CONSENT_TIMEOUT',
          sent: false,
          peerOwnerDid: test.first.owner.did,
        });
        expectUnsent(test);
      } finally {
        await test.close();
      }
    },
  );
}

it('identifies the unsent recipient when a single task expires during connection review', async () => {
  const test = setup(false);
  try {
    await initialize(test.h, { elicitation: { form: {} } });
    test.request({ taskTimeoutMs: 500 });
    await form(test.h);
    expect(body(await test.result())).toMatchObject({
      error: 'CONNECTION_CONSENT_TIMEOUT',
      sent: false,
      peerOwnerDid: test.first.owner.did,
      message: 'Connection consent timed out. No tasks or connection offers were sent.',
    });
    expectUnsent(test);
  } finally {
    await test.close();
  }
});

it.each(['decline', 'timeout'])(
  'identifies the unsent peer after single send approval %s',
  async (decision) => {
    const test = setup(true);
    try {
      await initialize(test.h, { elicitation: { form: {} } });
      test.request();
      const prompt = await form(test.h);
      if (decision === 'decline') test.reply(prompt, refusals[0][1]);
      expect(body(await test.result())).toMatchObject({
        error: decision === 'decline' ? 'APPROVAL_REJECTED' : 'APPROVAL_TIMEOUT',
        sent: false,
        peerOwnerDid: test.first.owner.did,
      });
      expectUnsent(test);
    } finally {
      await test.close();
    }
  },
);

it('sends without prompting when the host has no form support and approvals are off', async () => {
  const test = setup(false);
  try {
    await initialize(test.h, {});
    test.request();
    expect(body(await test.result()).status).toBe('SETTLED');
    expect(test.h.messages.some(({ method }) => method === 'elicitation/create')).toBe(false);
  } finally {
    await test.close();
  }
});

it('rejects SDK delegation when connectionReview returns false', async () => {
  const test = setup(false);
  try {
    const request = new RequesterClient({
      owner: test.first.requester,
      relay: test.first.relay,
      identityOptions: test.first.identityOptions,
      connectionReview: { kind: 'human', review: async () => false },
    });
    await expect(
      request.delegate({ ...test.first.task, to: test.first.worker.invite() }),
    ).rejects.toMatchObject({
      name: 'Error',
      message: 'CONNECTION_CONSENT_REJECTED',
      code: 'CONNECTION_CONSENT_REJECTED',
      peerOwnerDid: test.first.owner.did,
    });
    expectUnsent(test);
  } finally {
    await test.close();
  }
});

it.each(['approve', 'one decline', 'both decline', 'timeout', 'deadline', 'cancel call'] as const)(
  'resolves a batch of connection forms before sending: %s',
  async (decisions) => {
    const test = setup(false, true);
    try {
      await initialize(test.h, { elicitation: { form: {} } });
      test.request({ quorumSize: 2, ...(decisions === 'deadline' ? { taskTimeoutMs: 500 } : {}) });
      const first = await form(test.h, 0);
      const second = await form(test.h, 1);
      expect(first.params.message).not.toBe(second.params.message);
      const declined = test.fixtures.find(({ owner }) =>
        second.params.message.includes(owner.did),
      )!;
      if (decisions === 'both decline') {
        test.reply(second, refusals[0][1]);
        test.reply(first, refusals[0][1]);
      } else {
        test.reply(first, approve('connect'));
        await new Promise<void>((resolve) => setTimeout(resolve, 25));
        expectUnsent(test);
        if (decisions === 'approve') test.reply(second, approve('connect'));
        if (decisions === 'one decline') test.reply(second, refusals[0][1]);
        if (decisions === 'cancel call')
          test.h.send({
            jsonrpc: '2.0',
            method: 'notifications/cancelled',
            params: { requestId: 'delegate' },
          });
      }
      const response = await test.result();
      if (decisions === 'approve') {
        expect(body(response).status).toBe('SETTLED');
        expect(test.frames().filter((event) => event === 'PROPOSE')).toHaveLength(2);
      } else {
        expect(response.result.isError).toBe(true);
        expectUnsent(test);
        if (decisions === 'deadline')
          expect(body(response)).toMatchObject({
            error: 'CONNECTION_CONSENT_TIMEOUT',
            peerOwnerDid: declined.owner.did,
            sent: false,
          });
        else if (decisions !== 'cancel call')
          expect(body(response)).toMatchObject({
            error:
              decisions === 'timeout'
                ? 'CONNECTION_CONSENT_TIMEOUT'
                : 'CONNECTION_CONSENT_REJECTED',
            peerOwnerDid: declined.owner.did,
            sent: false,
          });
      }
    } finally {
      await test.close();
    }
  },
);

it('cancels a batch when a later send approval is declined', async () => {
  const test = setup(true, true);
  try {
    await initialize(test.h, { elicitation: { form: {} } });
    test.request();
    const outgoing = await form(test.h);
    test.reply(outgoing, approve('approved'));
    const laterSend = await test.h.next(
      (message) =>
        message.id !== outgoing.id &&
        message.params?.requestedSchema?.required?.includes('approved'),
    );
    const connection = await test.h.next((message) =>
      message.params?.requestedSchema?.required?.includes('connect'),
    );
    test.reply(connection, approve('connect'));
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
    expectUnsent(test);
    test.reply(laterSend, refusals[0][1]);
    const response = await test.result();
    expect(response.result.isError).toBe(true);
    const peer = test.fixtures.find(({ owner }) => laterSend.params.message.includes(owner.did))!;
    expect(body(response)).toMatchObject({
      error: 'APPROVAL_REJECTED',
      peerOwnerDid: peer.owner.did,
      sent: false,
    });
    expectUnsent(test);
  } finally {
    await test.close();
  }
});

it.each(['send timeout', 'connection timeout', 'approve'])(
  'handles %s in a batch requiring send and connection approvals',
  async (decision) => {
    const test = setup(true, true);
    try {
      await initialize(test.h, { elicitation: { form: {} } });
      test.request({ quorumSize: 2 });
      const first = await form(test.h);
      test.reply(first, approve('approved'));
      const laterSend = await test.h.next(
        (m) => m.id !== first.id && m.params?.requestedSchema?.required?.includes('approved'),
      );
      const firstConnection = await test.h.next((m) =>
        m.params?.requestedSchema?.required?.includes('connect'),
      );
      test.reply(firstConnection, approve('connect'));
      if (decision !== 'send timeout') {
        test.reply(laterSend, approve('approved'));
        const laterConnection = await test.h.next(
          (m) =>
            m.id !== firstConnection.id && m.params?.requestedSchema?.required?.includes('connect'),
        );
        if (decision === 'approve') {
          expectUnsent(test);
          test.reply(laterConnection, approve('connect'));
          test.reply(await form(test.h, 4), approve('approved'));
          test.reply(await form(test.h, 5), approve('approved'));
          expect(body(await test.result()).status).toBe('SETTLED');
          expect(test.frames().filter((event) => event === 'PROPOSE')).toHaveLength(2);
          return;
        }
      }
      const peer = test.fixtures.find(({ owner }) => laterSend.params.message.includes(owner.did))!;
      expect(body(await test.result())).toMatchObject({
        error:
          decision === 'connection timeout' ? 'CONNECTION_CONSENT_TIMEOUT' : 'APPROVAL_TIMEOUT',
        peerOwnerDid: peer.owner.did,
        sent: false,
      });
      expectUnsent(test);
    } finally {
      await test.close();
    }
  },
);

it.each(refusals)(
  'cancels a batch after connection refusal via %s with send approval enabled',
  async (_, decline) => {
    const test = setup(true, true);
    try {
      await initialize(test.h, { elicitation: { form: {} } });
      test.request();
      const first = await form(test.h);
      test.reply(first, approve('approved'));
      const laterSend = await test.h.next(
        (m) => m.id !== first.id && m.params?.requestedSchema?.required?.includes('approved'),
      );
      test.reply(laterSend, approve('approved'));
      const firstConnection = await test.h.next((m) =>
        m.params?.requestedSchema?.required?.includes('connect'),
      );
      const laterConnection = await test.h.next(
        (m) =>
          m.id !== firstConnection.id && m.params?.requestedSchema?.required?.includes('connect'),
      );
      test.reply(firstConnection, approve('connect'));
      test.reply(laterConnection, decline);
      const peer = test.fixtures.find(({ owner }) =>
        laterConnection.params.message.includes(owner.did),
      )!;
      expect(body(await test.result())).toMatchObject({
        error: 'CONNECTION_CONSENT_REJECTED',
        peerOwnerDid: peer.owner.did,
        sent: false,
      });
      expectUnsent(test);
    } finally {
      await test.close();
    }
  },
);

it.each(['cancel', 'deadline'])(
  'never queues a standalone connection offer before a proposal interrupted by %s',
  async (reason) => {
    const test = setup(false);
    const stop = new AbortController();
    const requester = test.requester();
    const client = new RequesterClient({
      owner: test.first.requester,
      relay: test.first.relay,
      connectionStore: requester,
      identityOptions: test.first.identityOptions,
      connectionReview: { kind: 'human', review: async () => true },
    });
    try {
      await expect(
        client.delegate({
          ...test.first.task,
          to: test.first.worker.invite(),
          signal: stop.signal,
          taskTimeoutMs: 5000,
          beforeTransmit: () => {
            expect(requester.controlSnapshot()).toHaveLength(1);
            if (reason === 'cancel') stop.abort(new Error('cancelled by test'));
            else vi.setSystemTime(Date.now() + 5001);
          },
        }),
      ).rejects.toThrow(reason === 'cancel' ? 'cancelled by test' : 'TASK_TIMEOUT');
      expect(test.frames()).toEqual([]);
      expect(await new StoredConnectionExchange(requester).listOutbox(Date.now())).toEqual([]);
      expect(requester.connectionState(test.first.owner.did)).not.toBe('connected');
    } finally {
      await test.close();
    }
  },
);

it.each([
  [false, false],
  [false, true],
  [true, false],
  [true, true],
])(
  'rejects an expired batch before any prompt with send approval %s and forms %s',
  async (required, forms) => {
    const test = setup(required, true);
    try {
      const expired = test.fixtures[1].worker.invite(1);
      vi.setSystemTime(Date.now() + 2000);
      await initialize(test.h, forms ? { elicitation: { form: {} } } : {});
      test.request({
        workers: test.fixtures.map(({ owner, worker }, index) => ({
          workerDid: owner.did,
          inviteToken: index ? expired : worker.invite(),
        })),
      });
      const firstMessage = await test.h.next(
        (m) => m.id === 'delegate' || m.method === 'elicitation/create',
      );
      expect(firstMessage.id).toBe('delegate');
      expect(body(firstMessage)).toMatchObject({
        error: 'INVITE_EXPIRED',
        sent: false,
        peerOwnerDid: test.fixtures[1].owner.did,
        message: 'A worker invitation expired. No tasks or connection offers were sent.',
      });
      expectUnsent(test);
    } finally {
      await test.close();
    }
  },
);

it.each(['decline', 'cancel', 'unchecked', 'host error', 'timeout', 'approve'])(
  'handles %s for a fully connected batch',
  async (decision) => {
    const test = setup(true, true);
    try {
      for (const f of test.fixtures) markConnected(test, f);
      const local = test.requester().listConnections();
      const remote = test.fixtures.map((f) => f.store.listConnections());
      await initialize(test.h, { elicitation: { form: {} } });
      test.request({ quorumSize: 2 });
      test.reply(await form(test.h), approve('approved'));
      const second = await form(test.h, 1);
      const peer = test.fixtures.find(({ owner }) => second.params.message.includes(owner.did))!;
      if (decision === 'approve') {
        expect(test.frames()).toEqual([]);
        test.reply(second, approve('approved'));
        test.reply(await form(test.h, 2), approve('approved'));
        test.reply(await form(test.h, 3), approve('approved'));
        expect(body(await test.result()).status).toBe('SETTLED');
        return;
      }
      const refusal = refusals.find(([mode]) => mode === decision);
      if (refusal) test.reply(second, refusal[1]);
      // Reply to an unexpected final prompt on the old implementation so the
      // regression fails on observed sends instead of waiting for verification.
      void test.h
        .next((m) => m.params?.message?.includes('"gate": "final_verification"'))
        .then((m) => test.reply(m, approve('approved')));
      const response = await test.result();
      expect(test.frames()).toEqual([]);
      expect(body(response)).toMatchObject({
        error: decision === 'timeout' ? 'APPROVAL_TIMEOUT' : 'APPROVAL_REJECTED',
        sent: false,
        peerOwnerDid: peer.owner.did,
        message:
          decision === 'timeout'
            ? 'Send approval timed out. No tasks or connection offers were sent.'
            : 'Send approval was declined. No tasks or connection offers were sent.',
      });
      const delivery = new DeliveryStore(test.first.requester, test.first.identityOptions);
      expect(delivery.ids('messages')).toEqual([]);
      expect(delivery.ids('outbox')).toEqual([]);
      expect(test.requester().listConnections()).toEqual(local);
      expect(test.fixtures.map((f) => f.store.listConnections())).toEqual(remote);
      for (const f of test.fixtures) expect(f.execute).not.toHaveBeenCalled();
    } finally {
      await test.close();
    }
  },
);
