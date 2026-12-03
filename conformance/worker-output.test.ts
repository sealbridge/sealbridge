// SPDX-License-Identifier: Apache-2.0
import { protocolTestNow } from './protocol-test-clock.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { digest, generateKeyPair, parseAndVerifyInviteToken } from '../packages/core/src/index.js';
import {
  RelayAuthRecoveryExhaustedError,
  createRelayFetchHandler,
} from '../packages/relay/src/index.js';
import type { WorkerNodeOptions } from '../packages/runtime/src/session.js';

const captured = vi.hoisted(() => ({
  options: undefined as WorkerNodeOptions | undefined,
  token: '',
  starts: 0,
  owners: [] as string[],
  onStart: undefined as (() => Promise<void>) | undefined,
}));
vi.mock('../packages/runtime/dist/index.js', async (original) => {
  const runtime = await original<typeof import('../packages/runtime/src/index.js')>();
  return {
    ...runtime,
    WorkerNode: class extends runtime.WorkerNode {
      constructor(options: WorkerNodeOptions) {
        super(options);
        captured.options = options;
        captured.owners.push(options.owner.did);
      }
      override invite(ttl?: number) {
        return (captured.token = super.invite(ttl));
      }
      override async start() {
        captured.starts++;
        await captured.onStart?.();
        return undefined;
      }
    },
  };
});
import { networkCommand } from '../cli/src/network.js';
import { deliverInvite, parseInviteOutput } from '../cli/src/invite-output.js';
import { acceptNextSteps } from '../cli/src/invite-guidance.js';
import {
  resolveStoredIdentity,
  migrateWorkerIdentity,
  claimInviteLink,
} from '../packages/runtime/src/index.js';

let dir: string;
const ttyDescriptors = [process.stdout, process.stderr].map((stream) =>
  Object.getOwnPropertyDescriptor(stream, 'isTTY'),
);
const owner = generateKeyPair();
beforeEach(() => {
  dir = mkdtempSync(join(realpathSync(tmpdir()), 'sealbridge-worker-output-'));
  writeFileSync(join(dir, 'worker.private.json'), JSON.stringify(owner), { mode: 0o600 });
  captured.options = undefined;
  captured.token = '';
  captured.starts = 0;
  captured.owners = [];
  captured.onStart = undefined;
  vi.useFakeTimers();
  vi.setSystemTime(protocolTestNow('2026-01-01T00:00:00.000Z'));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubGlobal(
    'fetch',
    vi.fn(() => {
      throw new Error('OFFLINE_TEST');
    }),
  );
});
afterEach(() => {
  [process.stdout, process.stderr].forEach((stream, i) => {
    if (ttyDescriptors[i]) Object.defineProperty(stream, 'isTTY', ttyDescriptors[i]!);
    else Reflect.deleteProperty(stream, 'isTTY');
  });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});
function start(extra: string[] = [], share = 'token', fetcher?: typeof fetch) {
  return networkCommand(
    'worker',
    [
      'start',
      '--share',
      share,
      '--allow-local-pc',
      '--key',
      join(dir, 'worker.private.json'),
      '--relay',
      'https://relay.example',
      '--contacts',
      join(dir, 'contacts.json'),
      ...extra,
    ],
    {
      identityOptions: { env: { SEALBRIDGE_DATA_DIR: join(dir, 'data') }, home: dir },
      fetch: fetcher,
    },
  );
}

it.each(['token', 'link'])(
  'shares bilingual worker %s invitations with actual values and unchanged stdout',
  async (share) => {
    for (const stream of [process.stdout, process.stderr])
      Object.defineProperty(stream, 'isTTY', { configurable: true, value: true });
    const handler = createRelayFetchHandler();
    const fetcher: typeof fetch = (input, init) => handler(new Request(input, init));
    await start(['--name', 'Alice アリス', '--invite-ttl', '600'], share, fetcher);
    const invite = parseAndVerifyInviteToken(captured.token);
    const link = stdout().trim().split('\n').at(-1)!;
    expect(link).toMatch(
      share === 'link' ? /^https:\/\/sealbridge.app\/j#/ : /^https:\/\/sealbridge.app\/i#/,
    );
    const message = vi
      .mocked(console.error)
      .mock.calls.map(([value]) => String(value))
      .find((value) => value.includes('invites you'))!;
    for (const line of message.split('\n')) {
      expect(line).toContain('Alice アリス');
      expect(line).toContain(invite.expiresAt);
      expect(line).toContain(link);
    }
    expect(message).toContain('use limit: 1');
    expect(message).toContain('利用上限: 1 回');
    expect(vi.mocked(console.log).mock.calls).toHaveLength(share === 'link' ? 1 : 2);
  },
);

it.each([false, true])(
  'updates worker share text after link renewal (fallback: %s)',
  async (fallback) => {
    for (const stream of [process.stdout, process.stderr])
      Object.defineProperty(stream, 'isTTY', { configurable: true, value: true });
    const handler = createRelayFetchHandler();
    let renewed = false;
    const fetcher: typeof fetch = (input, init) => {
      if (renewed && fallback && new URL(String(input)).pathname === '/v1/capabilities')
        return Promise.resolve(new Response('{}', { status: 200 }));
      return handler(new Request(input, init));
    };
    let first = '';
    captured.onStart = async () => {
      first = stdout().trim();
      await claimInviteLink(first, { fetch: fetcher });
      renewed = true;
      await vi.advanceTimersByTimeAsync(5000);
      await vi.waitFor(() => expect(stdout().trim().split('\n')).toHaveLength(2));
    };
    await start(['--name', 'Alice', '--invite-ttl', '600'], 'link', fetcher);
    const next = stdout().trim().split('\n')[1];
    expect(next).not.toBe(first);
    expect(next).toContain(fallback ? '/i#' : '/j#');
    const messages = vi
      .mocked(console.error)
      .mock.calls.map(([value]) => String(value))
      .filter((value) => value.includes('invites you'));
    expect(messages).toHaveLength(2);
    const event = vi
      .mocked(console.error)
      .mock.calls.map(([value]) => String(value))
      .find((value) => value.startsWith('{') && value.includes('invite_refreshed'))!;
    for (const line of messages[1].split('\n')) {
      expect(line).toContain(next);
      expect(line).toContain(JSON.parse(event).expiresAt);
      expect(line).not.toContain(first);
    }
    expect(stderr().includes('INVITE_LINK_UNSUPPORTED_RELAY')).toBe(fallback);
  },
);

it.each(['none', 'file'])(
  'does not leak human share text through worker %s output',
  async (kind) => {
    for (const stream of [process.stdout, process.stderr])
      Object.defineProperty(stream, 'isTTY', { configurable: true, value: true });
    await start(['--invite-output', kind === 'file' ? 'file:' + join(dir, 'invite.txt') : 'none']);
    metadataOnly();
    expect(stderr()).not.toContain('invites you');
  },
);
function stdout() {
  return vi
    .mocked(console.log)
    .mock.calls.map((args) => args.join(' ') + '\n')
    .join('');
}

it.each([false, true])(
  'starts the suggested worker on the requester identity (migrated: %s)',
  async (migrated) => {
    vi.stubEnv('OPENAI_API_KEY', 'test-only-no-network');
    const identityOptions = { env: { SEALBRIDGE_DATA_DIR: join(dir, 'data') }, home: dir };
    const requester = await resolveStoredIdentity('requester', identityOptions);
    await resolveStoredIdentity('worker', identityOptions);
    if (migrated) await migrateWorkerIdentity(identityOptions, false);
    const steps = acceptNextSteps(
      {
        workerRef: 'saved:ref',
        alias: 'reviewer',
        displayName: 'Bob',
        ownerDid: owner.did,
        agentDid: owner.did,
        relayUrl: 'https://relay.example',
        importedAt: '',
        effectiveExpiresAt: '',
        status: 'current',
      },
      false,
    );
    const args = (migrated ? steps.startMigratedWorker : steps.startWorker).args!;
    const handler = createRelayFetchHandler();
    await networkCommand('worker', [...args.slice(1), '--contacts', join(dir, 'contacts.json')], {
      identityOptions,
      fetch: (input, init) => handler(new Request(input, init)),
    });
    expect(captured.owners).toContain(requester.did);
    expect(captured.starts).toBe(captured.owners.length);
  },
);
function stderr() {
  return vi
    .mocked(console.error)
    .mock.calls.map((args) => args.join(' ') + '\n')
    .join('');
}
function events() {
  return stderr()
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}
function metadataOnly() {
  expect(stdout()).toBe('');
  expect(stderr().includes(captured.token)).toBe(false);
  expect(stderr()).not.toContain('https://sealbridge.app/i#');
  expect(stderr()).not.toContain('acp-invite:');
}

it.each([undefined, 'stdout'])(
  'preserves both default stdout lines exactly (%j)',
  async (route) => {
    await start(route ? ['--invite-output', route] : []);
    expect(
      stdout() === captured.token + '\nhttps://sealbridge.app/i#' + captured.token + '\n',
    ).toBe(true);
    expect(vi.mocked(console.log).mock.calls).toHaveLength(2);
    expect(captured.starts).toBe(1);
  },
);

it('suppresses invitation stdout and emits exact invitation metadata', async () => {
  await start(['--invite-output', 'none', '--invite-ttl', '120']);
  metadataOnly();
  const invite = parseAndVerifyInviteToken(captured.token);
  expect(events()).toEqual([
    {
      event: 'invite_ready',
      inviteDigest: 'sha256:' + createHash('sha256').update(captured.token).digest('hex'),
      expiresAt: invite.expiresAt,
      workerDid: owner.did,
      relay: 'https://relay.example',
    },
  ]);
  expect(invite.expiresAt).toBe(new Date(Date.now() + 120_000).toISOString());
  expect(fetch).not.toHaveBeenCalled();
});

it('reuses the existing data root and role key bytes with invitation suppression', async () => {
  const args = () => [
    'start',
    '--share',
    'token',
    '--allow-local-pc',
    '--relay',
    'https://relay.example',
    '--contacts',
    join(dir, 'contacts.json'),
    '--invite-output',
    'none',
  ];
  const application = {
    identityOptions: {
      home: dir,
      env: { ACP_DATA_DIR: join(dir, 'legacy-data') },
      keyStore: 'file' as const,
    },
  };
  await networkCommand('worker', args(), application);
  const keyFile = join(dir, 'legacy-data', 'identities', 'worker.private.json');
  const bytes = readFileSync(keyFile);
  const workerDid = captured.options!.owner.did;
  await networkCommand('worker', args(), application);
  expect(readFileSync(keyFile).equals(bytes)).toBe(true);
  expect(captured.options!.owner.did).toBe(workerDid);
  expect(captured.starts).toBe(2);
  metadataOnly();
  expect(fetch).not.toHaveBeenCalled();
});

it('retains explicit keychain failure without creating a file identity', async () => {
  const root = join(dir, 'keychain-data');
  await expect(
    networkCommand(
      'worker',
      [
        'start',
        '--share',
        'token',
        '--allow-local-pc',
        '--relay',
        'https://relay.example',
        '--invite-output',
        'none',
      ],
      {
        identityOptions: {
          home: dir,
          env: { SEALBRIDGE_DATA_DIR: root, SEALBRIDGE_KEY_STORE: 'keychain' },
          keyringLoader: async () => {
            throw new Error('backend fixture detail');
          },
        },
      },
    ),
  ).rejects.toThrow('KEY_STORE_UNAVAILABLE');
  expect(existsSync(root)).toBe(false);
  expect(captured.starts).toBe(0);
  expect(captured.options).toBeUndefined();
  expect(stdout()).toBe('');
  expect(stderr()).toBe('');
});

it('writes only the token and newline to an exclusively created private file', async () => {
  const file = join(dir, 'invite.txt');
  await start(['--invite-output', 'file:' + file]);
  expect(readFileSync(file, 'utf8') === captured.token + '\n').toBe(true);
  if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
  metadataOnly();
  await expect(start(['--invite-output', 'file:' + file])).rejects.toThrow(
    'INVITE_OUTPUT_UNAVAILABLE',
  );
  expect(readFileSync(file, 'utf8') === captured.token + '\n').toBe(true);
  expect(captured.starts).toBe(1);
  expect(events()).toHaveLength(1);
});

it.skipIf(process.platform === 'win32')(
  'writes to a private descriptor without closing or changing its permissions',
  async () => {
    const file = join(dir, 'fd.txt'),
      fd = openSync(file, 'wx', 0o600);
    try {
      await start(['--invite-output', 'fd:' + fd]);
      expect(readFileSync(file, 'utf8') === captured.token + '\n').toBe(true);
      expect(fstatSync(fd).isFile()).toBe(true);
      if (process.platform !== 'win32') expect(fstatSync(fd).mode & 0o777).toBe(0o600);
      metadataOnly();
    } finally {
      closeSync(fd);
    }
  },
);

it('rejects fd output on Windows before identity creation or worker startup', async () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const root = join(dir, 'unsupported-data');
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  try {
    await expect(
      networkCommand(
        'worker',
        ['start', '--share', 'token', '--allow-local-pc', '--invite-output', 'fd:3', '--publish'],
        {
          identityOptions: { home: dir, env: { SEALBRIDGE_DATA_DIR: root } },
        },
      ),
    ).rejects.toThrow('INVITE_OUTPUT_FD_UNSUPPORTED_PLATFORM');
    // Direct callers must also get the platform error, without attempting I/O.
    expect(() => deliverInvite({ kind: 'fd', fd: 3 }, 'fixture')).toThrow(
      'INVITE_OUTPUT_FD_UNSUPPORTED_PLATFORM',
    );
    expect(existsSync(root)).toBe(false);
    expect(captured.options).toBeUndefined();
    expect(captured.starts).toBe(0);
    expect(stdout()).toBe('');
    expect(stderr()).toBe('');
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    Object.defineProperty(process, 'platform', platform);
  }
});

it('delivers to an inherited pipe independently of child stdout and stderr', async () => {
  await start(['--invite-output', 'none']);
  const fixture = join(dir, 'child-invite.txt');
  writeFileSync(fixture, captured.token, { mode: 0o600 });
  const child = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import { readFileSync } from 'node:fs';
    import { deliverInvite, parseInviteOutput } from './cli/dist/invite-output.js';
    try {
      deliverInvite(parseInviteOutput('fd:3'), readFileSync(process.argv[1], 'utf8'));
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  `,
      fixture,
    ],
    { stdio: ['ignore', 'pipe', 'pipe', 'pipe'], encoding: 'utf8', timeout: 5000 },
  );
  expect(child.error).toBeUndefined();
  if (process.platform === 'win32') {
    expect(child.status).toBe(1);
    expect(child.stdout).toBe('');
    expect(child.stderr).toBe('INVITE_OUTPUT_FD_UNSUPPORTED_PLATFORM\n');
    expect(child.output[3]).toBe('');
    return;
  }
  expect(child.status).toBe(0);
  expect(child.stdout).toBe('');
  expect(child.stderr).toBe('');
  expect(child.output[3] === captured.token + '\n').toBe(true);
});

it.each([
  '',
  'file:',
  'file: ',
  'fd:0',
  'fd:1',
  'fd:2',
  'fd:03',
  'fd:-1',
  'fd:3.5',
  'fd:2147483648',
  'fd:9007199254740992',
  'other',
  true,
])('rejects an invalid invite route (%j)', async (value) => {
  await expect(
    start(['--invite-output', ...(typeof value === 'string' ? [value] : [])]),
  ).rejects.toThrow('INVALID_INVITE_OUTPUT');
  expect(captured.options).toBeUndefined();
  expect(captured.starts).toBe(0);
  expect(stdout()).toBe('');
  expect(stderr()).toBe('');
});

it('reports descriptor failure without a stdout fallback or ready event', async () => {
  await expect(start(['--invite-output', 'fd:2147483647'])).rejects.toThrow(
    process.platform === 'win32'
      ? 'INVITE_OUTPUT_FD_UNSUPPORTED_PLATFORM'
      : 'INVITE_OUTPUT_UNAVAILABLE',
  );
  expect(captured.starts).toBe(0);
  expect(stdout()).toBe('');
  expect(stderr()).toBe('');
});

it('requires an existing file destination directory', async () => {
  const file = join(dir, 'absent', 'invite.txt');
  await expect(start(['--invite-output', 'file:' + file])).rejects.toThrow(
    'INVITE_OUTPUT_UNAVAILABLE',
  );
  expect(existsSync(file)).toBe(false);
  expect(captured.starts).toBe(0);
  expect(stdout()).toBe('');
  expect(stderr()).toBe('');
});

it.skipIf(process.platform === 'win32')(
  'rejects linked destinations and non-private directories and descriptor files',
  async () => {
    const file = join(dir, 'original.txt'),
      link = join(dir, 'link.txt');
    writeFileSync(file, 'original', { mode: 0o600 });
    symlinkSync(file, link);
    await expect(start(['--invite-output', 'file:' + link])).rejects.toThrow(
      'INVITE_OUTPUT_UNAVAILABLE',
    );
    expect(readFileSync(file, 'utf8')).toBe('original');
    chmodSync(file, 0o644);
    const fd = openSync(file, 'a');
    try {
      expect(() => deliverInvite(parseInviteOutput('fd:' + fd), 'fixture')).toThrow(
        'INVITE_OUTPUT_UNAVAILABLE',
      );
    } finally {
      closeSync(fd);
    }
    chmodSync(dir, 0o755);
    await expect(start(['--invite-output', 'file:' + join(dir, 'unused.txt')])).rejects.toThrow(
      'INVITE_OUTPUT_UNAVAILABLE',
    );
    expect(existsSync(join(dir, 'unused.txt'))).toBe(false);
    expect(stdout()).toBe('');
    expect(stderr()).toBe('');
  },
);

it('retains event, reason and diagnostic keys while omitting extra object fields', async () => {
  await start(['--invite-output', 'none']);
  const detail = {
    field: 'task.scope',
    expected: digest('expected'),
    actual: digest('actual'),
    hint: 'Select an advertised skill and task type, or omit both for direct delegation.',
  };
  captured.options!.onEvent!('REJECTED', 'task_output', {
    code: 'TASK_SCOPE_REJECTED',
    detail,
    inviteToken: captured.token,
    privateKey: owner.privateKey,
    input: 'RAW_TASK_CONTENT',
    event: captured.token,
    taskId: captured.token,
    reasonJa: captured.token,
    authToken: 'relay-auth-fixture',
    jwk: { d: 'private-jwk-fixture' },
  } as Parameters<NonNullable<WorkerNodeOptions['onEvent']>>[2]);
  captured.options!.onEvent!('REJECTED', 'task_output', {
    code: 'PROPOSAL_REJECTED',
    reason: 'requester ' + owner.did + ' is not allowed',
  } as { code: string });
  expect(events()[1]).toMatchObject({
    event: 'REJECTED',
    taskId: 'task_output',
    code: 'TASK_SCOPE_REJECTED',
    detail,
  });
  expect(Object.keys(events()[1]).sort()).toEqual(['code', 'detail', 'event', 'taskId']);
  expect(events()[2]).toEqual({
    event: 'REJECTED',
    taskId: 'task_output',
    code: 'PROPOSAL_REJECTED',
    reason: 'requester ' + owner.did + ' is not allowed',
  });
  metadataOnly();
  for (const value of [
    owner.privateKey,
    'RAW_TASK_CONTENT',
    'relay-auth-fixture',
    'private-jwk-fixture',
  ])
    expect(stderr().includes(value)).toBe(false);
});

it('replaces free-form event and status values while retaining diagnostic keys', async () => {
  await start(['--invite-output', 'none']);
  const values = [
    captured.token,
    'https://sealbridge.app/i#' + captured.token,
    'Bearer relay-auth-fixture',
    JSON.stringify({ kty: 'OKP', d: 'private-jwk-fixture' }),
    'raw task content',
  ];
  for (const value of values) {
    captured.options!.onStatus!('unavailable', new Error(value));
    captured.options!.onEvent!('REJECTED', value, {
      code: value,
      reason: value,
      detail: { field: value, expected: value, actual: value, hint: value },
    } as { code: string });
  }
  metadataOnly();
  for (const value of values) expect(stderr().includes(value)).toBe(false);
  for (const event of events().filter((e) => e.detail))
    expect(event.detail).toEqual({
      field: '[redacted]',
      expected: '[redacted]',
      actual: '[redacted]',
      hint: '[redacted]',
    });
});

it('preserves existing status error messages and Japanese reasons', async () => {
  await start(['--invite-output', 'none']);
  captured.options!.onStatus!('connected');
  captured.options!.onStatus!('unavailable', new Error('RELAY_REJECTED: 403'));
  const error = new RelayAuthRecoveryExhaustedError('receive', 3, 1000);
  captured.options!.onStatus!('unavailable', error);
  expect(events()[1]).toEqual({ status: 'connected' });
  expect(events()[2]).toMatchObject({
    status: 'unavailable',
    error: 'RELAY_REJECTED: 403',
    reasonJa: expect.any(String),
  });
  expect(events()[3]).toMatchObject({
    status: 'unavailable',
    error: error.message,
    reasonJa: expect.any(String),
  });
  metadataOnly();
});

it('prints interrupted handshake phases and keeps real execution failure guidance', async () => {
  await start(['--invite-output', 'none']);
  captured.options!.onEvent!('INTERRUPTED', 'task_interrupted', {
    code: 'TASK_INTERRUPTED',
    phase: 'ACCEPT_ACK_WAIT',
  });
  captured.options!.onEvent!('REJECTED', 'task_failed', { code: 'EXECUTION_FAILED' });
  expect(events()[1]).toEqual({
    event: 'INTERRUPTED',
    taskId: 'task_interrupted',
    code: 'TASK_INTERRUPTED',
    phase: 'ACCEPT_ACK_WAIT',
    reasonJa: expect.any(String),
  });
  expect(events()[1].reasonJa).toContain('\u4f9d\u983c\u5074');
  expect(events()[1].reasonJa).not.toMatch(/\u30a4\u30f3\u30b9\u30c8\u30fc\u30eb|\u8a8d\u8a3c/);
  expect(events()[2].reasonJa).toContain('CLI');
  expect(events()[1].reasonJa).not.toBe(events()[2].reasonJa);
  captured.options!.onEvent!('INTERRUPTED', 'task_redacted', {
    code: 'TASK_INTERRUPTED',
    phase: 'PRIVATE_PHASE',
  } as unknown as Parameters<NonNullable<WorkerNodeOptions['onEvent']>>[2]);
  expect(events()[3]).not.toHaveProperty('phase');
  expect(stderr()).not.toContain('PRIVATE_PHASE');
  expect(events()[2]).toEqual({
    event: 'REJECTED',
    taskId: 'task_failed',
    code: 'EXECUTION_FAILED',
    reasonJa: expect.any(String),
  });
});
