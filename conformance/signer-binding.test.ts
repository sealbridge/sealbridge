// SPDX-License-Identifier: Apache-2.0
import { expect, it } from 'vitest';
import {
  createRelayAuthToken,
  createRevocationNotice,
  digest,
  generateKeyPair,
  signApproval,
  signEnvelope,
  signPayload,
  signUsage,
  verifyApproval,
  verifyEnvelope,
  verifyRelayAuthToken,
  verifyRevocationNotice,
  verifySignature,
  verifySigned,
  verifySignedIntegrity,
} from '../packages/core/src/index.js';
import { verifyRelayWake } from '../packages/relay/src/notifications.js';
import { verifyUsage } from '../packages/runtime/src/quota.js';
import { verifyContextAcceptanceAudit } from '../packages/runtime/src/context-grant-audit.js';
import { WebhookApprovalProvider } from '../packages/runtime/src/approval-providers.js';
import { createPost, verifyPost } from '../cli/src/board.js';
import { verifyReissueRequest } from '../cli/src/invite-share.js';

const owner = generateKeyPair();
const peer = generateKeyPair();
const taskId = 'task_binding001';
const origin = 'http://127.0.0.1:8787';
const budget = {
  maxInputTokens: 100,
  maxOutputTokens: 100,
  maxToolInvocations: 2,
  maxWallClockSeconds: 30,
};
const invalidDids: unknown[] = [
  undefined,
  null,
  '',
  0,
  false,
  ' ',
  'did:key:z',
  'did:web:example.test',
  owner.did + ' ',
  owner.did + '#key',
  'did:key:z1' + owner.did.slice(9),
];

it('requires an explicit signer while integrity-only verification still verifies bytes', () => {
  const signed = signPayload({ text: 'normal fixture' }, owner);
  expect(verifySigned(signed, owner.did)).toBe(true);
  expect(verifySigned(signed, peer.did)).toBe(false);
  expect(verifySignedIntegrity(signed)).toBe(true);
  expect(verifySignedIntegrity({ ...signed, payload: { text: 'changed fixture' } })).toBe(false);
  // @ts-expect-error Expected identity is mandatory for typed callers too.
  expect(verifySigned(signed)).toBe(false);
});

it.each(invalidDids)('rejects invalid signer input %j in both signature APIs', (did) => {
  const signed = signPayload({ text: 'normal fixture' }, owner);
  expect(verifySigned(signed, did as string)).toBe(false);
  expect(verifySignature(signed.payload, signed.signature, did as string)).toBe(false);
});

it('accepts a normal relay authentication token', () => {
  const token = createRelayAuthToken(owner, { action: 'receive', origin });
  expect(verifyRelayAuthToken(token, owner.did, { expectedOrigin: origin }).valid).toBe(true);
});

it.each(invalidDids)('rejects invalid expected relay authentication recipient %j', (did) => {
  const payload = {
    type: 'RelayAuth',
    action: 'receive',
    timestamp: new Date().toISOString(),
    nonce: 'normal-test-nonce',
    origin,
    ...(did === undefined ? {} : { recipientDid: did }),
  };
  const token = Buffer.from(JSON.stringify(signPayload(payload, owner))).toString('base64url');
  expect(verifyRelayAuthToken(token, did as string).valid).toBe(false);
});

it('accepts valid approvals, usage, wakes and revocations', () => {
  const approval = signApproval(taskId, 'contract_acceptance', {}, owner);
  expect(verifyApproval(approval, owner.did, taskId, 'contract_acceptance', {})).toBe(true);
  const usage = signUsage(
    {
      type: 'UsageReceipt',
      taskId,
      inputTokens: 1,
      outputTokens: 1,
      totalTokens: 2,
      toolCalls: 0,
      wallTimeMs: 1,
      halted: false,
    },
    owner,
  );
  expect(
    verifyUsage(usage, owner.did, taskId, {
      ...budget,
      costBearer: 'worker_byok',
      onOverrun: 'hard_stop',
    }),
  ).toBe(true);
  const wake = signPayload({ recipientDid: peer.did, taskId, relay: origin }, owner);
  expect(verifyRelayWake(wake, owner.did, origin)).toBe(true);
  const notice = createRevocationNotice(
    { targetType: 'capability', targetId: 'normal', reason: 'finished' },
    owner,
  );
  expect(verifyRevocationNotice(notice, owner.did)).toBe(true);
});

it.each(invalidDids)('rejects invalid required identities %j in public verifiers', (did) => {
  const approval = signApproval(taskId, 'contract_acceptance', {}, owner);
  expect(verifyApproval(approval, did as string, taskId, 'contract_acceptance', {})).toBe(false);
  const usage = signUsage(
    {
      type: 'UsageReceipt',
      taskId,
      inputTokens: 1,
      outputTokens: 1,
      totalTokens: 2,
      toolCalls: 0,
      wallTimeMs: 1,
      halted: false,
    },
    owner,
  );
  expect(
    verifyUsage(usage, did as string, taskId, {
      ...budget,
      costBearer: 'worker_byok',
      onOverrun: 'hard_stop',
    }),
  ).toBe(false);
  const wake = signPayload({ recipientDid: peer.did, taskId, relay: origin }, owner);
  expect(verifyRelayWake(wake, did as string, origin)).toBe(false);
  const notice = createRevocationNotice(
    { targetType: 'capability', targetId: 'normal', reason: 'finished' },
    owner,
  );
  if (did !== undefined) expect(verifyRevocationNotice(notice, did as string)).toBe(false);
  const envelope = signEnvelope(
    { taskId, recipientDid: peer.did, seq: 0, eventType: 'PROPOSE', payload: {} },
    owner,
  );
  if (did !== undefined) expect(verifyEnvelope(envelope, did as string)).toBe(false);
});

it.each([owner.did, peer.did, ...invalidDids])('checks context acceptance owner %j', (did) => {
  const manifest = {
    taskId,
    contextGrant: { deliveryMode: 'inline' },
    worker: { ...(did === undefined ? {} : { ownerDid: did }) },
  };
  const acceptance = signPayload(
    { type: 'ACCEPT', taskId, manifestDigest: digest(manifest) },
    owner,
  );
  const payload = {
    acceptance,
    manifestDigest: digest(manifest),
    grantDigest: digest(manifest.contextGrant),
    deliveryMode: 'inline',
  };
  expect(verifyContextAcceptanceAudit(payload, manifest as never)).toBe(did === owner.did);
});

it.each([owner.did, peer.did, ...invalidDids])(
  'checks board owner and reissue requester %j',
  (did) => {
    const post = createPost(
      owner,
      {
        what: 'normal fixture',
        skillId: 'echo',
        taskType: 'json',
        relay: 'https://example.test',
        budget,
        deadline: new Date(Date.now() + 3600000).toISOString(),
      },
      {},
    );
    const payload: Record<string, unknown> = { ...post.payload };
    if (did === undefined) delete payload.ownerDid;
    else payload.ownerDid = did;
    const signed = signPayload(payload, owner);
    if (did === owner.did) expect(verifyPost(signed as never).ownerDid).toBe(owner.did);
    else expect(() => verifyPost(signed as never)).toThrow('INVALID_BOARD_POST');
    const request = signPayload(
      {
        type: 'InviteReissueRequest',
        ...(did === undefined ? {} : { requesterDid: did }),
        issuerDid: peer.did,
        createdAt: new Date().toISOString(),
      },
      owner,
    );
    expect(verifyReissueRequest(request as never, peer.did)).toBe(did === owner.did);
  },
);

it.each([owner.did, peer.did, ...invalidDids])(
  'checks webhook configured owner %j without network',
  async (did) => {
    const receipt = signApproval(taskId, 'contract_acceptance', {}, owner);
    const provider = new WebhookApprovalProvider(owner, {
      url: origin,
      ownerDid: did as string,
      fetch: async () => Response.json(receipt),
    });
    const result = provider.approve({ taskId, gate: 'contract_acceptance', target: {} });
    if (did === owner.did || did === undefined) await expect(result).resolves.toEqual(receipt);
    else await expect(result).rejects.toThrow('INVALID_APPROVAL_RESPONSE');
  },
);
