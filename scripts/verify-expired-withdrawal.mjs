// SPDX-License-Identifier: Apache-2.0
// Opt-in real-terminal verification after pnpm build. No approval/TTY mocks.
// SEALBRIDGE_TEST_PTY_MODULE selects an installed node-pty module; dependencies
// are not installed by this script. All identities and files are disposable.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { stripVTControlCharacters } from 'node:util';
import { randomUUID } from 'node:crypto';
import {
  createSignedAgentCard,
  createInviteToken,
  generateKeyPair,
  digest,
  signPayload,
} from '../packages/core/dist/index.js';
import { WorkerTrustStore, workerIntakePath, InviteStore } from '../packages/runtime/dist/index.js';
import { startLocalRelay } from '../packages/relay/dist/index.js';

const require = createRequire(import.meta.url);
const pty = require(process.env.SEALBRIDGE_TEST_PTY_MODULE || 'node-pty');
const root = mkdtempSync(join(tmpdir(), 'withdrawal-real-terminal-'));
const cli = resolve('cli/dist/index.js');
const DAY = 86400000,
  trace = [];
function context(label) {
  const dir = join(root, label);
  mkdirSync(dir, { recursive: true });
  const owner = generateKeyPair(),
    key = join(dir, 'owner.json');
  writeFileSync(key, JSON.stringify(owner), { mode: 0o600 });
  const identityOptions = { env: { SEALBRIDGE_DATA_DIR: join(dir, 'data') }, keyStore: 'file' };
  const path = workerIntakePath(owner.did, identityOptions);
  return { dir, owner, key, identityOptions, path, store: new WorkerTrustStore(owner, { path }) };
}
function environment(c) {
  const run = join(c.dir, randomUUID());
  mkdirSync(join(run, 'home'), { recursive: true });
  mkdirSync(join(run, 'temp'));
  return {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    COMSPEC: process.env.COMSPEC,
    PATHEXT: process.env.PATHEXT,
    HOME: join(run, 'home'),
    USERPROFILE: join(run, 'home'),
    TEMP: join(run, 'temp'),
    TMP: join(run, 'temp'),
    TMPDIR: join(run, 'temp'),
    SEALBRIDGE_DATA_DIR: c.identityOptions.env.SEALBRIDGE_DATA_DIR,
    SEALBRIDGE_KEY_STORE: 'file',
    NO_COLOR: '1',
  };
}
function args(c, command) {
  return [cli, 'connections', ...command, '--key', c.key];
}
function terminal(c, command, answer) {
  return new Promise((resolveRun, reject) => {
    let text = '',
      answered = false;
    const child = pty.spawn(process.execPath, args(c, command), {
      cwd: process.cwd(),
      env: environment(c),
      cols: 200,
      rows: 40,
      useConpty: true,
    });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('Terminal timeout: ' + command[0]));
    }, 30000);
    child.onData((data) => {
      text += data;
      if (!answered && stripVTControlCharacters(text).includes('Confirm owner decision [y/N]?')) {
        answered = true;
        child.write(answer + '\r');
      }
    });
    child.onExit(({ exitCode }) => {
      clearTimeout(timer);
      const result = { command, exitCode, answered, text: stripVTControlCharacters(text) };
      trace.push(result);
      resolveRun(result);
    });
  });
}
function pipe(c, command) {
  const run = spawnSync(process.execPath, args(c, command), {
    env: environment(c),
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.ifError(run.error);
  const result = { command, exitCode: run.status, stdout: run.stdout, stderr: run.stderr };
  trace.push(result);
  return result;
}
function oldOffer(c, peer, relayUrl, missing) {
  const started = Date.now() - 15 * DAY;
  const offer = {
    requestId: randomUUID(),
    requestDigest: digest(randomUUID()),
    fromOwnerDid: c.owner.did,
    toOwnerDid: peer.owner.did,
    relayUrl,
    ...(!missing ? { peerAgentDid: generateKeyPair().did } : {}),
    createdAt: new Date(started).toISOString(),
    expiresAt: new Date(started + 14 * DAY).toISOString(),
  };
  const consent = signPayload(
    {
      type: 'ConnectionConsent',
      v: 1,
      ownerDid: c.owner.did,
      requestDigest: offer.requestDigest,
      decidedAt: offer.createdAt,
    },
    c.owner,
  );
  new WorkerTrustStore(c.owner, { path: c.path, now: () => started }).updateControls((s) => {
    s.controls = [
      {
        offer,
        active: true,
        direction: 'outgoing',
        consent,
        consentDigest: digest(consent),
        outbox: [],
      },
    ];
    s.connections.push({
      peerOwnerDid: peer.owner.did,
      relayUrl,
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
  assert.equal(c.store.connectionStatus(peer.owner.did).status, 'expired');
  return offer;
}
async function scenario(missing) {
  const relay = await startLocalRelay({ host: '127.0.0.1', port: 0 });
  const requester = context(missing ? 'missing-agent' : 'rotated-agent'),
    peer = context(missing ? 'peer-missing' : 'peer-rotated');
  try {
    const offer = oldOffer(requester, peer, relay.url, missing);
    const before = readFileSync(requester.path);
    const baseline = pipe(requester, ['withdraw', randomUUID(), '--role', 'requester']);
    assert.equal(baseline.exitCode, 1);
    for (const variant of [
      'signature',
      'direction',
      'recipient',
      'sender',
      'digest',
      'projection',
      'request-id',
      'outer',
    ]) {
      const signed = JSON.parse(before.toString());
      const r = signed.payload.controls[0];
      if (variant === 'signature') {
        r.consent = signPayload(r.consent.payload, generateKeyPair());
        r.consentDigest = digest(r.consent);
      }
      if (variant === 'direction') r.direction = 'incoming';
      if (variant === 'recipient' || variant === 'outer')
        r.offer.toOwnerDid = generateKeyPair().did;
      if (variant === 'sender') r.offer.fromOwnerDid = generateKeyPair().did;
      if (variant === 'digest') r.offer.requestDigest = digest('tampered');
      if (variant === 'projection')
        signed.payload.connections[0].outgoing.requestDigest = digest('tampered');
      if (variant === 'request-id') signed.payload.connections[0].outgoing.requestId = randomUUID();
      writeFileSync(
        requester.path,
        JSON.stringify(variant === 'outer' ? signed : signPayload(signed.payload, requester.owner)),
      );
      const invalid = readFileSync(requester.path);
      const result = pipe(requester, ['withdraw', offer.requestId, '--role', 'requester']);
      assert.equal(result.stderr, baseline.stderr, variant);
      assert.equal(result.stdout, baseline.stdout, variant);
      assert.equal(result.exitCode, baseline.exitCode, variant);
      assert.deepEqual(readFileSync(requester.path), invalid, variant);
    }
    writeFileSync(requester.path, before);
    const nonTTY = pipe(requester, ['withdraw', offer.requestId, '--role', 'requester']);
    assert.equal(nonTTY.exitCode, 1);
    assert.match(nonTTY.stderr, /APPROVAL_CHANNEL_UNAVAILABLE/);
    assert.deepEqual(readFileSync(requester.path), before);
    const no = await terminal(requester, ['withdraw', offer.requestId, '--role', 'requester'], 'n');
    assert.equal(no.answered, true);
    assert.equal(no.exitCode, 1);
    assert.match(no.text, /APPROVAL_REJECTED/);
    assert.deepEqual(readFileSync(requester.path), before);
    const yes = await terminal(
      requester,
      ['withdraw', offer.requestId, '--role', 'requester'],
      'y',
    );
    assert.equal(yes.answered, true);
    assert.equal(yes.exitCode, 0);
    assert.equal(requester.store.connectionState(peer.owner.did), 'none');
    const token = createInviteToken(
      {
        agentCard: createSignedAgentCard(
          {
            name: 'Disposable peer',
            agentDid: peer.owner.did,
            relayEndpoint: relay.url,
            skills: [],
            protocolVersions: ['0.2.0'],
          },
          peer.owner,
        ),
      },
      peer.owner,
    );
    const invites = await InviteStore.open(requester.owner, {
      ...requester.identityOptions,
      relayPolicy: { allowPrivateRelay: true },
    });
    const saved = invites.import(token, 'fresh');
    const command = [
      'confirm-invite',
      saved.workerRef,
      '--role',
      'requester',
      '--allow-private-relay',
    ];
    // Replay the old fixture separately to prove automatic replacement still
    // refuses both identity mismatches, even after a real affirmative prompt.
    const withdrawn = readFileSync(requester.path);
    writeFileSync(requester.path, before);
    const automatic = await terminal(requester, command, 'y');
    assert.equal(automatic.exitCode, 1);
    assert.match(automatic.text, /CONNECTION_NOT_PENDING/);
    assert.deepEqual(readFileSync(requester.path), before);
    writeFileSync(requester.path, withdrawn);
    const rejected = await terminal(requester, command, 'n');
    assert.equal(rejected.answered, true);
    assert.equal(rejected.exitCode, 1);
    assert.match(rejected.text, /APPROVAL_REJECTED/);
    assert.deepEqual(readFileSync(requester.path), withdrawn);
    assert.equal(requester.store.connectionState(peer.owner.did), 'none');
    const confirmed = await terminal(requester, command, 'y');
    assert.equal(confirmed.answered, true);
    assert.equal(confirmed.exitCode, 0);
    const freshId = requester.store.connectionStatus(peer.owner.did).requestId;
    assert.notEqual(freshId, offer.requestId);
    const sync = (role) => [
      'sync',
      '--once',
      '--role',
      role,
      '--relay',
      relay.url,
      '--allow-private-relay',
    ];
    assert.equal((await terminal(peer, sync('worker'), 'y')).exitCode, 0);
    if (peer.store.connectionState(requester.owner.did) !== 'connected') {
      const accept = await terminal(
        peer,
        [
          'review',
          'approve',
          freshId,
          '--role',
          'worker',
          '--relay',
          relay.url,
          '--allow-private-relay',
        ],
        'y',
      );
      assert.equal(accept.answered, true);
      assert.equal(accept.exitCode, 0);
    }
    assert.equal((await terminal(requester, sync('requester'), 'y')).exitCode, 0);
    assert.equal((await terminal(peer, sync('worker'), 'y')).exitCode, 0);
    assert.equal(requester.store.connectionState(peer.owner.did), 'connected');
    assert.equal(peer.store.connectionState(requester.owner.did), 'connected');
    trace.push({
      scenario: missing ? 'missing-agent' : 'rotated-agent',
      oldId: offer.requestId,
      freshId,
      requester: requester.store.connectionStatus(peer.owner.did),
      peer: peer.store.connectionStatus(requester.owner.did),
    });
  } finally {
    await relay.close();
  }
}
let code = 0;
try {
  await scenario(true);
  await scenario(false);
  console.log('Both real-terminal recovery scenarios passed.');
} catch (error) {
  code = 1;
  console.error(error);
} finally {
  writeFileSync(join(root, 'trace.json'), JSON.stringify(trace, null, 2));
  console.log('Evidence:', root);
}
// Some Windows node-pty versions retain a helper handle after terminal exit.
process.exit(code);
