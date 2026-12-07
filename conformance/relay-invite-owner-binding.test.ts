// SPDX-License-Identifier: Apache-2.0
import { expect, it } from 'vitest';
import { createRelayAuthToken, generateKeyPair, signPayload } from '../packages/core/src/index.js';
import { inviteOwner } from '../packages/relay/src/invites.js';

const owner = generateKeyPair();
const origin = 'http://127.0.0.1:8787';
const request = (token: string) =>
  new Request(origin + '/invites', {
    headers: { authorization: 'Bearer ' + token },
  });

it('accepts a normal signed invitation owner', () => {
  const token = createRelayAuthToken(owner, { action: 'invite-manage', origin });
  expect(inviteOwner(request(token)).did).toBe(owner.did);
});

it.each([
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
])('rejects an invalid invitation owner %j', (did) => {
  const payload = {
    type: 'RelayAuth',
    action: 'invite-manage',
    timestamp: new Date().toISOString(),
    nonce: 'normal-test-nonce',
    origin,
    ...(did === undefined ? {} : { recipientDid: did }),
  };
  const token = Buffer.from(JSON.stringify(signPayload(payload, owner))).toString('base64url');
  expect(() => inviteOwner(request(token))).toThrow('RELAY_UNAUTHORIZED');
});
