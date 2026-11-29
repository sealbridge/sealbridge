// SPDX-License-Identifier: Apache-2.0
import { afterEach, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { digest, generateKeyPair, signPayload } from '../packages/core/src/index.js';
import { WorkerTrustStore, workerIntakePath } from '../packages/runtime/src/index.js';
import type { ConnectionTrustState } from '../packages/runtime/src/worker-trust-store.js';
import { connectionsCommand } from '../cli/src/connections.js';
import { formatCliError } from '../cli/src/error-messages.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const DAY = 86400000;
function fixture(pruned = false) {
  const root = mkdtempSync(join(tmpdir(), 'withdrawal-'));
  roots.push(root);
  const owner = generateKeyPair(),
    peer = generateKeyPair();
  const identityOptions = { env: { SEALBRIDGE_DATA_DIR: root }, keyStore: 'file' as const };
  const path = workerIntakePath(owner.did, identityOptions),
    key = join(root, 'owner.json');
  writeFileSync(key, JSON.stringify(owner), { mode: 0o600 });
  const started = Date.now() - 15 * DAY;
  let clock = started;
  const store = new WorkerTrustStore(owner, { path, now: () => clock });
  const offer = {
    requestId: 'old-request',
    requestDigest: digest('request'),
    fromOwnerDid: owner.did,
    toOwnerDid: peer.did,
    relayUrl: 'http://127.0.0.1:8787',
    createdAt: new Date(started).toISOString(),
    expiresAt: new Date(started + 14 * DAY).toISOString(),
  };
  const consent = signPayload(
    {
      type: 'ConnectionConsent' as const,
      v: 1 as const,
      ownerDid: owner.did,
      requestDigest: offer.requestDigest,
      decidedAt: offer.createdAt,
    },
    owner,
  );
  store.updateControls((s) => {
    s.controls = [
      {
        offer,
        direction: 'outgoing',
        active: true,
        consent,
        consentDigest: digest(consent),
        outbox: [],
      },
    ];
    if (!pruned)
      s.connections.push({
        peerOwnerDid: peer.did,
        relayUrl: offer.relayUrl,
        state: 'pending',
        outgoing: {
          requestId: offer.requestId,
          requestDigest: offer.requestDigest,
          createdAt: started,
          expiresAt: started + 14 * DAY,
          ownerConsentDigest: digest(consent),
        },
      });
  });
  clock += 15 * DAY;
  const mutate = (change: (s: ConnectionTrustState) => void) => {
    const state = JSON.parse(readFileSync(path, 'utf8')).payload as ConnectionTrustState;
    change(state);
    writeFileSync(path, JSON.stringify(signPayload(state, owner)), { mode: 0o600 });
  };
  return { store, path, owner, peer, offer, key, identityOptions, mutate };
}

it.each([false, true])(
  'withdraws retained expired outgoing with pruned projection=%s',
  (pruned) => {
    const f = fixture(pruned);
    expect(f.store.listConnections()).toEqual([]);
    expect(f.store.connectionWithdrawalTarget(f.offer.requestId)).toBe(f.peer.did);
    f.store.withdrawConnection(f.peer.did, f.offer.requestId);
    expect(f.store.controlSnapshot()).toEqual([]);
    expect(f.store.connectionState(f.peer.did)).toBe('none');
  },
);

const rejected = [
  'signature',
  'incoming',
  'recipient',
  'sender',
  'digest',
  'projection',
  'request-id',
  'outer-signature',
  'inactive',
  'duplicate',
  'absent',
] as const;
it.each(rejected)('rejects %s without writes or distinguishable CLI errors', async (scenario) => {
  const f = fixture();
  if (scenario === 'outer-signature') {
    const signed = JSON.parse(readFileSync(f.path, 'utf8'));
    signed.payload.controls[0].offer.toOwnerDid = generateKeyPair().did;
    writeFileSync(f.path, JSON.stringify(signed));
  } else if (scenario !== 'absent')
    f.mutate((s) => {
      const r = s.controls![0];
      switch (scenario) {
        case 'signature':
          if (!r.consent || !('payload' in r.consent)) throw new Error('Invalid fixture');
          r.consent = signPayload(r.consent.payload, generateKeyPair());
          r.consentDigest = digest(r.consent);
          break;
        case 'incoming':
          r.direction = 'incoming';
          break;
        case 'recipient':
          r.offer.toOwnerDid = generateKeyPair().did;
          break;
        case 'sender':
          r.offer.fromOwnerDid = generateKeyPair().did;
          break;
        case 'digest':
          r.offer.requestDigest = digest('changed');
          break;
        case 'projection':
          s.connections[0].outgoing!.requestDigest = digest('changed');
          break;
        case 'request-id':
          s.connections[0].outgoing!.requestId = 'different-request';
          break;
        case 'inactive':
          r.active = false;
          break;
        case 'duplicate':
          s.controls!.push(structuredClone(r));
          break;
      }
    });
  const id = scenario === 'absent' ? 'absent-request' : f.offer.requestId;
  const before = readFileSync(f.path);
  expect(() => f.store.connectionWithdrawalTarget(id)).toThrowError(/^CONNECTION_NOT_FOUND$/);
  expect(() => f.store.withdrawConnection(f.peer.did, id)).toThrowError(/^CONNECTION_NOT_FOUND$/);
  let error: unknown;
  try {
    await connectionsCommand(['withdraw', id, '--role', 'requester', '--key', f.key], {
      identityOptions: f.identityOptions,
      output: () => {
        throw new Error('Unexpected output');
      },
    });
  } catch (caught) {
    error = caught;
  }
  expect(formatCliError(error)).toBe(formatCliError(new Error('CONNECTION_NOT_FOUND')));
  expect(readFileSync(f.path)).toEqual(before);
});

it('rechecks the peer and owner decision under the mutation lock', () => {
  const f = fixture();
  const target = f.store.connectionWithdrawalTarget(f.offer.requestId);
  f.mutate((s) => {
    s.controls![0].active = false;
  });
  const before = readFileSync(f.path);
  expect(() => f.store.withdrawConnection(target, f.offer.requestId)).toThrow(
    'CONNECTION_NOT_FOUND',
  );
  expect(readFileSync(f.path)).toEqual(before);
});

it('preserves a current incoming request and other peers when withdrawing an expired outgoing', () => {
  const f = fixture();
  const incoming = {
    requestId: 'incoming',
    requestDigest: digest('incoming'),
    receivedAt: Date.now(),
    expiresAt: Date.now() + DAY,
  };
  const other = {
    peerOwnerDid: generateKeyPair().did,
    relayUrl: f.offer.relayUrl,
    state: 'pending' as const,
    incoming: { ...incoming, requestId: 'other' },
  };
  f.mutate((s) => {
    s.connections[0].incoming = incoming;
    s.connections.push(other);
  });
  f.store.withdrawConnection(f.peer.did, f.offer.requestId);
  const state = JSON.parse(readFileSync(f.path, 'utf8')).payload as ConnectionTrustState;
  expect(state.connections.find((c) => c.peerOwnerDid === f.peer.did)?.incoming).toEqual(incoming);
  expect(state.connections.find((c) => c.peerOwnerDid === other.peerOwnerDid)).toEqual(other);
});
