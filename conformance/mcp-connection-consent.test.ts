// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  RequesterClient,
  WorkerTrustStore,
  workerIntakePath,
} from '../packages/runtime/src/index.js';
import { DeliveryStore } from '../packages/runtime/src/delivery-store.js';
import { admissionFixture } from './connections-fixture.js';
import { body, form, harness, initialize, toolCall } from './mcp-approval-helpers.js';
import { protocolTestNow } from './protocol-test-clock.js';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(protocolTestNow('2026-11-13T00:00:00Z'));
});
afterEach(() => vi.useRealTimers());

function setup(requireInteractiveApproval: boolean, multi = false) {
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
        expect(body(response).error).toMatch(/timeout/i);
        expectUnsent(test);
      } finally {
        await test.close();
      }
    },
  );
}

it('distinguishes a refused send approval from refused connection consent', async () => {
  const test = setup(true);
  try {
    await initialize(test.h, { elicitation: { form: {} } });
    test.request();
    test.reply(await form(test.h), refusals[0][1]);
    expect(body(await test.result()).error).toBe('APPROVAL_REJECTED');
    expectUnsent(test);
  } finally {
    await test.close();
  }
});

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
        if (decisions === 'deadline') expect(body(response).error).toBe('TASK_TIMEOUT');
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

it.each(['race', 'quorum'])(
  'continues a %s batch after one worker invite has expired',
  async (mode) => {
    const test = setup(false, true);
    try {
      const expired = test.fixtures[1].worker.invite(1);
      vi.setSystemTime(Date.now() + 2000);
      await initialize(test.h, { elicitation: { form: {} } });
      test.request({
        mode,
        workers: test.fixtures.map(({ owner, worker }, index) => ({
          workerDid: owner.did,
          inviteToken: index ? expired : worker.invite(),
        })),
      });
      test.reply(await form(test.h), approve('connect'));
      expect(body(await test.result()).status).toBe('SETTLED');
      expect(test.frames().filter((event) => event === 'PROPOSE')).toHaveLength(1);
      expect(test.fixtures[1].execute).not.toHaveBeenCalled();
    } finally {
      await test.close();
    }
  },
);
