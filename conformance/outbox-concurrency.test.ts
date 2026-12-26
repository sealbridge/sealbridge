// SPDX-License-Identifier: Apache-2.0
import { afterEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { waitForRelayRetry } from '../packages/relay/src/retry.js';
import { InMemoryRelay, RelayAdmissionError } from '../packages/relay/src/index.js';
import { parseJsonl, verifyAudit } from '../packages/ledger/src/index.js';
import {
  PolicyAutoApprovalProvider,
  RequesterClient,
  WorkerNode,
} from '../packages/runtime/src/index.js';
import { WorkerTrustStore, workerIntakePath } from '../packages/runtime/src/worker-trust-store.js';
import { ProtocolPeerStore } from '../packages/runtime/src/protocol-peer-store.js';
import { DeliveryStore } from '../packages/runtime/src/delivery-store.js';
import { retryDeliveryBusy } from '../packages/runtime/src/delivery-retry.js';
import { outboxFixture } from './outbox-fixture.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  cleanups.splice(0).forEach((fn) => fn());
});
function fixture() {
  const f = outboxFixture();
  cleanups.push(f.cleanup);
  return f;
}

it('observes admission by a second gateway before its recovery lease expires', async () => {
  const f = fixture(),
    p = f.prepare();
  let markSending!: () => void;
  let releaseSend!: () => void;
  const sending = new Promise<void>((resolve) => (markSending = resolve));
  const release = new Promise<void>((resolve) => (releaseSend = resolve));
  const a = f.restart(f.owner, {
    now: Date.now,
    sleep: (ms, signal) => {
      releaseSend();
      return waitForRelayRetry(ms, signal);
    },
  });
  const b = f.restart(f.owner, {
    now: Date.now,
    resolveTransport: () => ({
      ...f.relay,
      send: async (envelope) => {
        markSending();
        await release;
        await f.relay.send(envelope);
      },
    }),
  });
  // An existing batch without a live owner is still eligible for recovery.
  const [id] = a.enqueue(p.frames, p.context);
  const drain = b.drainDue();
  try {
    await sending;
    await a.sendPrepared(id, AbortSignal.timeout(2_000));
    expect(a.store.read('outbox', id)?.state).toBe('admitted');
    expect(f.posted).toEqual(p.frames);
  } finally {
    releaseSend();
    await drain;
  }
});

it('recovers a crashed sender batch when its original leases expire', async () => {
  const f = fixture(),
    p = f.prepare(true);
  const outbox = new URL('../packages/runtime/dist/outbox.js', import.meta.url).href;
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { GatewayDeliveryService } from ${JSON.stringify(outbox)};
       let input = '';
       for await (const chunk of process.stdin) input += chunk;
       const { owner, identityOptions, frames, context } = JSON.parse(input);
       const service = new GatewayDeliveryService(owner, { identityOptions, resolveTransport() {} });
       await service.enqueuePrepared(frames, context, undefined, { live: true });
       process.send('published');
       process.on('message', () => process.disconnect());`,
    ],
    { stdio: ['pipe', 'ignore', 'inherit', 'ipc'] },
  );
  const exit = once(child, 'exit');
  try {
    const ready = once(child, 'message', { signal: AbortSignal.timeout(10_000) });
    child.stdin!.end(JSON.stringify({ owner: f.owner, identityOptions: f.identityOptions, ...p }));
    expect((await ready)[0]).toBe('published');
    const first = f.service.store.read('outbox', p.first.payload.envelopeId)!;
    expect(first.lease?.until).toBe(first.createdAt + 60_000);
    expect(f.service.store.committed(first.batchId).map((r) => r.lease)).toEqual([
      first.lease,
      first.lease,
    ]);
    f.setNow(first.nextAttemptAt);
    await f.service.start();
    await f.service.drainDue();
    expect(f.posted).toEqual([]);
    child.send('exit');
    expect(await exit).toEqual([0, null]);
    f.setNow(first.lease!.until - 1);
    await f.service.drainDue();
    expect(f.posted).toEqual([]);
    f.setNow(first.lease!.until);
    await f.service.drainDue();
    expect(f.posted).toEqual(p.frames);
    await f.service.drainDue();
    expect(f.posted).toEqual(p.frames);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exit;
  }
});

it('retries a live send quickly before starting the persistent backoff', async () => {
  const f = fixture(),
    p = f.prepare(true);
  const attempts: string[] = [];
  const firstAttemptLeases: Array<{ holderId: string; until: number } | undefined> = [];
  const service = f.restart(f.owner, {
    resolveTransport: () => ({
      ...f.relay,
      send(envelope) {
        attempts.push(envelope.payload.envelopeId);
        if (attempts.length <= 4)
          firstAttemptLeases.push(service.store.read('outbox', envelope.payload.envelopeId)!.lease);
        if (attempts.length <= 5) throw new Error('RELAY_REJECTED: 503');
        return f.relay.send(envelope);
      },
    }),
  });
  const [first, audit] = await service.enqueuePrepared(p.frames, p.context, undefined, {
    live: true,
  });
  await f.service.drainDue();
  expect(f.posted).toEqual([]);
  const reservation = service.store.read('outbox', first)!.lease;
  await service.sendPrepared(first);
  await service.sendPrepared(audit);
  expect(attempts).toEqual([first, first, first, first, first, first, audit]);
  expect(f.sleeps).toEqual([250, 500, 1_000, 60_000, 300_000]);
  expect(f.posted).toEqual(p.frames);
  expect(reservation?.until).toBe(f.epoch + 60_000);
  expect(firstAttemptLeases).toEqual(Array(4).fill(reservation));
});

it.each(['admission', 'terminal rejection'] as const)(
  'commits %s when the lease expires after relay send',
  async (outcome) => {
    const f = fixture(),
      p = f.prepare(),
      rejected = new Error('RELAY_REJECTED: 400');
    let sends = 0;
    const service = f.restart(f.owner, {
      resolveTransport: () => ({
        ...f.relay,
        send(envelope) {
          if (++sends === 1)
            f.setNow(service.store.read('outbox', envelope.payload.envelopeId)!.lease!.until);
          if (outcome === 'terminal rejection') throw rejected;
          return f.relay.send(envelope);
        },
        getDeliveryStatusPin: () => (sends === 1 ? f.peer.did : undefined),
      }),
    });
    const [id] = await service.enqueuePrepared(p.frames, p.context, undefined, { live: true });
    if (outcome === 'admission') {
      await service.sendPrepared(id);
      expect(service.store.read('outbox', id)).toMatchObject({
        state: 'admitted',
        relayDid: f.peer.did,
      });
      expect(f.posted).toEqual(p.frames);
    } else {
      await expect(service.sendPrepared(id)).rejects.toBe(rejected);
      expect(service.store.read('outbox', id)?.state).toBe('closed');
    }
    expect(sends).toBe(1);
  },
);

it('renews the second reserved frame lease when its send starts', async () => {
  const f = fixture(),
    p = f.prepare(true);
  const service = f.restart(f.owner, {
    resolveTransport: () => ({
      ...f.relay,
      send(envelope) {
        if (envelope.payload.seq === 0) f.setNow(f.epoch + 59_950);
        else {
          const lease = service.store.read('outbox', envelope.payload.envelopeId)!.lease!;
          expect(lease.holderId).toBe(reservation.holderId);
          expect(lease.until - f.now()).toBe(60_000);
        }
        return f.relay.send(envelope);
      },
    }),
  });
  const [first, second] = await service.enqueuePrepared(p.frames, p.context, undefined, {
    live: true,
  });
  const reservation = service.store.read('outbox', second)!.lease!;
  await service.sendPrepared(first);
  await service.sendPrepared(second);
  expect(f.posted).toEqual(p.frames);
  expect(f.sleeps).toEqual([]);
});

it('closes a due frame when transport resolution reaches its delivery deadline', async () => {
  const f = fixture(),
    p = f.prepare();
  const service = f.restart(f.owner, {
    resolveTransport: () => {
      f.setNow(p.context.deliveryDeadline);
      return f.relay;
    },
  });
  const [id] = service.enqueue(p.frames, p.context);
  await service.drainDue();
  expect(f.posted).toEqual([]);
  expect(service.store.read('outbox', id)).toMatchObject({
    state: 'closed',
    lastError: 'OUTBOX_DEADLINE_EXPIRED',
  });
});

it('keeps the existing signed batch and lease fields and recovers an unleased batch', async () => {
  const f = fixture(),
    live = f.prepare(),
    legacy = f.prepare();
  const [id] = await f.service.enqueuePrepared(live.frames, live.context, undefined, {
    live: true,
  });
  const record = f.service.store.read('outbox', id)!;
  expect(Object.keys(f.service.store.read('batches', record.batchId)!).sort()).toEqual([
    'batchId',
    'committed',
    'createdAt',
    'envelopeIds',
    'localOwnerDid',
    'messageId',
    'version',
  ]);
  expect(record.lease).toEqual({ holderId: expect.any(String), until: f.epoch + 60_000 });
  f.service.enqueue(legacy.frames, legacy.context);
  await f.restart().drainDue();
  expect(f.posted).toEqual(legacy.frames);
});

it('waits through a predecessor backoff without taking the signer lock', async () => {
  const f = fixture(),
    p = f.prepare(true),
    abort = new Error('stop waiting');
  const service = f.restart(f.owner, {
    resolveTransport: () => ({
      ...f.relay,
      send: () => {
        throw new Error('RELAY_REJECTED: 503');
      },
    }),
    sleep: async (ms) => {
      f.sleeps.push(ms);
      throw abort;
    },
  });
  const [, audit] = service.enqueue(p.frames, p.context);
  await service.drainDue();
  const transaction = vi.spyOn(service.store, 'transaction');
  await expect(service.sendPrepared(audit)).rejects.toBe(abort);
  expect(f.sleeps).toEqual([60_000]);
  expect(transaction).not.toHaveBeenCalled();
});

it('uses the durable delay when the relay retry hint exceeds the quick delay', async () => {
  const f = fixture(),
    p = f.prepare();
  let attempts = 0;
  const service = f.restart(f.owner, {
    resolveTransport: () => ({
      ...f.relay,
      send(envelope) {
        if (++attempts === 1) throw new RelayAdmissionError(429, 75_000);
        return f.relay.send(envelope);
      },
    }),
  });
  const [id] = await service.enqueuePrepared(p.frames, p.context, undefined, { live: true });
  await service.sendPrepared(id);
  expect(f.sleeps).toEqual([75_000]);
  expect(f.posted).toEqual(p.frames);
});

it('checks send policy again after a quick retry waits', async () => {
  const f = fixture(),
    p = f.prepare(),
    refused = new Error('POLICY_REFUSED');
  let posts = 0;
  const service = f.restart(f.owner, {
    assertSendAllowed() {
      if (posts) throw refused;
    },
    resolveTransport: () => ({
      ...f.relay,
      send() {
        posts++;
        throw new Error('RELAY_REJECTED: 503');
      },
    }),
  });
  const [id] = await service.enqueuePrepared(p.frames, p.context, undefined, { live: true });
  await expect(service.sendPrepared(id)).rejects.toBe(refused);
  expect(posts).toBe(1);
  expect(f.sleeps).toEqual([250]);
  expect(service.store.read('outbox', id)?.state).toBe('closed');
});

it('clamps the quick retry to the lease and uses a new claim after expiry', async () => {
  const f = fixture(),
    p = f.prepare();
  const holders: string[] = [];
  const service = f.restart(f.owner, {
    resolveTransport: () => ({
      ...f.relay,
      send(envelope) {
        const lease = service.store.read('outbox', envelope.payload.envelopeId)!.lease!;
        holders.push(lease.holderId);
        expect(lease.until).toBeGreaterThan(f.now());
        if (holders.length === 1) {
          f.setNow(lease.until - 50);
          throw new Error('RELAY_REJECTED: 503');
        }
        return f.relay.send(envelope);
      },
    }),
  });
  const [id] = await service.enqueuePrepared(p.frames, p.context, undefined, { live: true });
  await service.sendPrepared(id);
  expect(f.sleeps).toEqual([50]);
  expect(holders).toHaveLength(2);
  expect(holders[1]).not.toBe(holders[0]);
  expect(f.posted).toEqual(p.frames);
});

it('stops quick retries when another holder owns the frame', async () => {
  const f = fixture(),
    p = f.prepare(),
    stop = new Error('stop waiting for the other holder');
  let attempts = 0;
  let waits = 0;
  const other = f.restart();
  const service = f.restart(f.owner, {
    resolveTransport: () => ({
      ...f.relay,
      send() {
        attempts++;
        throw new Error('RELAY_REJECTED: 503');
      },
    }),
    sleep: async () => {
      if (++waits > 1) throw stop;
      const record = other.store.read('outbox', p.first.payload.envelopeId)!;
      f.setNow(record.lease!.until);
      // Simulate another gateway claiming the expired lease while the retry sleeps.
      other.store.transaction(() =>
        other.store.write('outbox', record.envelopeId, {
          ...record,
          lease: { holderId: '0ef35358-b05e-4dac-aa41-417395ab64f4', until: f.now() + 60_000 },
          attemptCount: record.attemptCount + 1,
        }),
      );
    },
  });
  const [id] = await service.enqueuePrepared(p.frames, p.context, undefined, { live: true });
  const transaction = vi.spyOn(service.store, 'transaction');
  await expect(service.sendPrepared(id)).rejects.toBe(stop);
  expect(attempts).toBe(1);
  expect(transaction).toHaveBeenCalledTimes(1);
  expect(service.store.read('outbox', id)?.state).toBe('pending');
});

it('retries an atomic replacement between private-file stat and open without treating valid bytes as corruption', () => {
  const f = fixture(),
    p = f.prepare(),
    [id] = f.service.enqueue(p.frames, p.context);
  const path = f.service.store.path('outbox', id),
    original = f.service.store.read('outbox', id)!;
  let replace = true;
  const store = new DeliveryStore(f.owner, {
    ...f.identityOptions,
    fs: {
      ...fs,
      openSync: ((file, ...args) => {
        if (String(file) === path && replace) {
          replace = false;
          f.service.store.transaction(() =>
            f.service.store.write('outbox', id, { ...original, attemptCount: 2 }),
          );
        }
        return fs.openSync(file, ...args);
      }) as typeof fs.openSync,
    },
  });
  expect(store.read('outbox', id)?.attemptCount).toBe(2);
  expect(replace).toBe(false);
  // A stable malformed signature still fails closed.
  fs.writeFileSync(path, '{}');
  expect(() => store.read('outbox', id)).toThrow('OUTBOX_STORE_INVALID');
});

it('retries a Windows record read sharing refusal without hiding stable corruption', () => {
  const f = fixture(),
    p = f.prepare(),
    [id] = f.service.enqueue(p.frames, p.context);
  const path = f.service.store.path('outbox', id);
  let refusals = 1;
  const store = new DeliveryStore(f.owner, {
    ...f.identityOptions,
    fs: {
      ...fs,
      openSync: ((file, ...args) => {
        if (String(file) === path && refusals-- > 0)
          throw Object.assign(new Error('sharing violation'), { code: 'EPERM', syscall: 'open' });
        return fs.openSync(file, ...args);
      }) as typeof fs.openSync,
    },
  });
  // Keep host-native paths; simulate only the Windows read-contention policy.
  Object.defineProperty(store, 'platform', { value: 'win32' });
  expect(store.path('outbox', id)).toBe(path);
  expect(store.read('outbox', id)?.envelopeId).toBe(id);
  fs.writeFileSync(path, '{}');
  expect(() => store.read('outbox', id)).toThrow('OUTBOX_STORE_INVALID');
});

it('bounds persistent Windows record read contention and leaves signed bytes untouched', () => {
  const f = fixture(),
    p = f.prepare(),
    [id] = f.service.enqueue(p.frames, p.context);
  const path = f.service.store.path('outbox', id),
    bytes = fs.readFileSync(path);
  let calls = 0;
  const store = new DeliveryStore(f.owner, {
    ...f.identityOptions,
    fs: {
      ...fs,
      openSync: ((file, ...args) => {
        if (String(file) === path) {
          calls++;
          throw Object.assign(new Error('sharing violation'), { code: 'EACCES', syscall: 'open' });
        }
        return fs.openSync(file, ...args);
      }) as typeof fs.openSync,
    },
  });
  Object.defineProperty(store, 'platform', { value: 'win32' });
  expect(store.path('outbox', id)).toBe(path);
  expect(() => store.read('outbox', id)).toThrow('OUTBOX_STORE_BUSY');
  expect(calls).toBeGreaterThan(1);
  expect(calls).toBeLessThanOrEqual(10);
  expect(fs.readFileSync(path)).toEqual(bytes);
});

it('keeps admitted live task batches available while another gateway runs maintenance', async () => {
  const f = fixture(),
    p = f.prepare(),
    [id] = f.service.enqueue(p.frames, p.context);
  await f.service.drainDue();
  const other = new DeliveryStore(f.owner, { ...f.identityOptions, now: f.now });
  const read = f.service.store.read.bind(f.service.store);
  let maintained = false;
  vi.spyOn(f.service.store, 'read').mockImplementation(((kind, envelopeId) => {
    const record = read(kind, envelopeId);
    if (kind === 'outbox' && !maintained) {
      maintained = true;
      other.maintain();
    }
    return record;
  }) as typeof f.service.store.read);
  await expect(f.service.sendPrepared(id)).resolves.toBeUndefined();
  expect(maintained).toBe(true);
  const record = other.read('outbox', id)!;
  expect(record.state).toBe('admitted');
  f.service.finishBatch(record.batchId);
  expect(other.read('outbox', id)).toBeUndefined();
});

it('removes unconsumed admitted task batches at their original delivery deadline', async () => {
  const f = fixture(),
    p = f.prepare(),
    [id] = f.service.enqueue(p.frames, p.context);
  await f.service.drainDue();
  f.setNow(p.context.deliveryDeadline);
  f.service.store.maintain();
  expect(f.service.store.read('outbox', id)).toBeUndefined();
  expect(f.service.store.ids('batches')).toEqual([]);
});

it('treats batch marker removal during an unlocked snapshot as completed cleanup', () => {
  const f = fixture(),
    p = f.prepare(true),
    ids = f.service.enqueue(p.frames, p.context);
  const batch = f.service.store.read('outbox', ids[0])!.batchId;
  const reader = new DeliveryStore(f.owner, f.identityOptions),
    read = reader.read.bind(reader);
  let prune = true;
  vi.spyOn(reader, 'read').mockImplementation(((
    kind: Parameters<typeof reader.read>[0],
    id: string,
  ) => {
    const result = read(kind, id);
    if (kind === 'batches' && prune) {
      prune = false;
      f.service.store.transaction(() => {
        for (const envelopeId of ids)
          f.service.store.write('outbox', envelopeId, {
            ...f.service.store.read('outbox', envelopeId)!,
            state: 'admitted',
            admittedAt: f.now(),
          });
        f.service.store.finishBatch(batch);
      });
    }
    return result;
  }) as typeof reader.read);
  expect(reader.committed(batch)).toEqual([]);
});

it('treats a record published and pruned within one unlocked read as absent', () => {
  const f = fixture(),
    p = f.prepare(),
    [id] = f.service.enqueue(p.frames, p.context);
  const path = f.service.store.path('outbox', id),
    record = f.service.store.read('outbox', id)!;
  f.service.store.transaction(() => {
    f.service.store.remove('batches', record.batchId);
    f.service.store.remove('outbox', id);
  });
  let published = false,
    pruned = false;
  const reader = new DeliveryStore(f.owner, {
    ...f.identityOptions,
    fs: {
      ...fs,
      lstatSync: ((file, ...args) => {
        if (String(file) === path && !published) {
          try {
            return fs.lstatSync(file, ...args);
          } catch (error) {
            // Publish after the first absent observation, before readOnce starts.
            f.service.store.transaction(() => f.service.store.write('outbox', id, record));
            published = true;
            throw error;
          }
        }
        return fs.lstatSync(file, ...args);
      }) as typeof fs.lstatSync,
      readSync: ((
        fd: number,
        buffer: Buffer,
        offset: number,
        length: number,
        position: number | null,
      ) => {
        const count = fs.readSync(fd, buffer, offset, length, position);
        if (count && !pruned) {
          pruned = true;
          f.service.store.transaction(() => f.service.store.remove('outbox', id));
        }
        return count;
      }) as typeof fs.readSync,
    },
  });
  expect(reader.read('outbox', id)).toBeUndefined();
  expect({ published, pruned }).toEqual({ published: true, pruned: true });
});

it.each(['OUTBOX_STORE_BUSY', 'OUTBOX_STORE_INVALID'])(
  'contains %s from status enumeration and retries on the next drain',
  async (code) => {
    const f = fixture(),
      errors: Error[] = [];
    const service = f.restart(f.owner, { onError: (error) => errors.push(error) });
    await service.start();
    const status = vi.spyOn(service.store, 'statusOutbox').mockImplementationOnce(() => {
      throw new Error(code);
    });
    await expect(service.drainStatuses()).resolves.toBeUndefined();
    expect(errors.map((e) => e.message)).toEqual([code]);
    await expect(service.drainStatuses()).resolves.toBeUndefined();
    expect(status).toHaveBeenCalledTimes(2);
  },
);

it('waits asynchronously for a busy publication lock without repeating relay sends', async () => {
  const f = fixture(),
    p = f.prepare(),
    lock = join(f.service.store.root, '.lock');
  f.service.store.transaction(() => {});
  fs.writeFileSync(lock, '', { mode: 0o600 });
  const pending = f.service.enqueuePrepared(p.frames, p.context);
  const timer = setTimeout(() => fs.unlinkSync(lock), 150);
  try {
    const ids = await pending;
    expect(ids).toEqual([p.first.payload.envelopeId]);
    expect(f.posted).toEqual([]);
    await f.service.sendPrepared(ids[0]);
    expect(f.posted).toHaveLength(1);
  } finally {
    clearTimeout(timer);
  }
});

it('aborts a busy lock wait immediately on delivery shutdown and preserves the other writer lock', async () => {
  const f = fixture(),
    p = f.prepare(),
    lock = join(f.service.store.root, '.lock');
  f.service.store.transaction(() => {});
  fs.writeFileSync(lock, '', { mode: 0o600 });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const result = f.service.enqueuePrepared(p.frames, p.context).catch((error: unknown) => error);
    // The service is idle, so the timer is the retry wait for the held lock.
    await expect
      .poll(() => vi.getTimerCount(), { timeout: 5000, message: 'Lock retry never started' })
      .toBe(1);
    f.service.stop();
    // Allow the rejection to propagate without firing the retry timer.
    const outcome = await Promise.race([
      result,
      new Promise((resolve) => setImmediate(resolve, 'retry still pending after shutdown')),
    ]);
    expect(outcome).toMatchObject({ message: 'OUTBOX_STOPPED' });
    expect(fs.existsSync(lock)).toBe(true);
  } finally {
    try {
      f.service.stop();
      await vi.runOnlyPendingTimersAsync();
    } finally {
      vi.useRealTimers();
    }
  }
});

it('bounds a stuck lock retry and never retries stable invalid data', async () => {
  const operation = vi.fn(() => {
    throw new Error('OUTBOX_STORE_BUSY');
  });
  const start = performance.now();
  await expect(retryDeliveryBusy(operation)).rejects.toThrow('OUTBOX_STORE_BUSY');
  expect(performance.now() - start).toBeGreaterThanOrEqual(4900);
  expect(performance.now() - start).toBeLessThan(6500);
  expect(operation.mock.calls.length).toBeLessThan(100);
  const invalid = vi.fn(() => {
    throw new Error('OUTBOX_STORE_INVALID');
  });
  await expect(retryDeliveryBusy(invalid)).rejects.toThrow('OUTBOX_STORE_INVALID');
  expect(invalid).toHaveBeenCalledTimes(1);
});

it('SIGTERM stops a real worker during a busy lock wait with a clean exit', async () => {
  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      fileURLToPath(new URL('./fixtures/outbox-lock-worker.mjs', import.meta.url)),
    ],
    { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] },
  );
  const closed = once(child, 'close');
  let stderr = '';
  child.stderr!.on('data', (chunk) => {
    stderr += chunk;
  });
  try {
    const [ready] = await Promise.race([
      once(child, 'message'),
      closed.then(() => {
        throw new Error(stderr);
      }),
    ]);
    expect(ready).toMatchObject({ waiting: true });
    const stopped = once(child, 'message'),
      start = performance.now();
    if (process.platform === 'win32') child.send('SIGTERM');
    else child.kill('SIGTERM');
    expect((await stopped)[0]).toMatchObject({ stopped: true, preservedLock: true });
    expect((await closed)[0], stderr).toBe(0);
    // Includes OS scheduling and process teardown. The in-process test freezes the retry timer.
    expect(performance.now() - start).toBeLessThan(1500);
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    await closed;
  }
});

it('keeps a concurrent publication visible while opening unpublished temporary files', async () => {
  const f = fixture(),
    first = f.prepare();
  f.service.enqueue(first.frames, first.context);
  const other = f.restart(),
    next = f.prepare();
  await other.prepare();
  const io = other.store.io;
  // Use a separate injected store so the interception models another process's
  // publication between the before/after directory stamps of temporary creation.
  let publish = true;
  const reader = new DeliveryStore(f.owner, {
    ...f.identityOptions,
    fs: {
      ...io,
      openSync: ((file, ...args) => {
        if (publish && String(file).endsWith('.tmp')) {
          publish = false;
          f.service.enqueue(next.frames, next.context);
        }
        return io.openSync(file, ...args);
      }) as typeof fs.openSync,
    },
  });
  await reader.prepare();
  const record = reader.read('outbox', first.first.payload.envelopeId)!;
  const staged = await reader.prepareWrites([{ kind: 'outbox', id: record.envelopeId, record }]);
  try {
    await reader.prepare();
    expect(reader.pending(next.context.messageId).map((r) => r.envelopeId)).toEqual([
      next.first.payload.envelopeId,
    ]);
  } finally {
    reader.discardWrites(staged);
  }
});

it('resumes a partially published batch after a Windows sharing violation without duplicate frames', async () => {
  const f = fixture(),
    p = f.prepare(true);
  let fail = true;
  const service = f.restart(f.owner, {
    identityOptions: {
      ...f.identityOptions,
      fs: {
        ...fs,
        renameSync: (from, to) => {
          if (fail && String(to).includes(join('messages', ''))) {
            fail = false;
            throw Object.assign(new Error('sharing violation'), {
              code: 'EPERM',
              syscall: 'rename',
            });
          }
          fs.renameSync(from, to);
        },
      },
    },
  });
  // Resolve real paths on the host OS, then simulate only the store's Windows
  // sharing-violation policy. Windows path normalization on POSIX escapes f.root.
  Object.defineProperty(service.store, 'platform', { value: 'win32' });
  expect(service.store.root).toBe(f.service.store.root);
  const ids = await service.enqueuePrepared(p.frames, p.context);
  expect(fail).toBe(false);
  expect(ids).toEqual(p.frames.map((frame) => frame.payload.envelopeId));
  expect(
    service.store.committed(service.store.read('outbox', ids[0])!.batchId).map((r) => r.envelopeId),
  ).toEqual(ids);
  for (const id of ids) await service.sendPrepared(id);
  expect(f.posted).toEqual(p.frames);
});

it.each([false, true])(
  'persists verified recovery after checkpoint ACK failure, preserving changed local prefixes; changed=%s',
  async (changed) => {
    const f = fixture(),
      relay = new InMemoryRelay(),
      send = relay.send.bind(relay);
    let fail = true,
      executions = 0,
      changedBytes = '';
    relay.send = (envelope) => {
      if (fail && envelope.payload.eventType === 'CHECKPOINT_ACK') {
        fail = false;
        if (changed) {
          const bytes = fs.readFileSync(requesterAudit, 'utf8');
          changedBytes = bytes + bytes.trim().split('\n').at(-1)! + '\n';
          fs.writeFileSync(requesterAudit, changedBytes);
        }
        throw new Error('TEST_LOST_CHECKPOINT_ACK');
      }
      return send(envelope);
    };
    const workerAudit = join(f.root, 'worker.jsonl'),
      requesterAudit = join(f.root, 'requester.jsonl');
    const worker = new WorkerNode({
      owner: f.owner,
      relay,
      auditPath: workerAudit,
      timeoutMs: 5000,
      checkPeer: () => 'trusted',
      autoAccept: { version: 1, enabled: true, from: 'anyone', work: 'write', limits: {} },
      approvalProvider: new PolicyAutoApprovalProvider(f.owner),
      adapter: {
        id: 'echo',
        name: 'Echo',
        skills: [],
        executeTask: async (context) => {
          executions++;
          return context.input;
        },
      },
    });
    const client = new RequesterClient({
      owner: f.peer,
      relay,
      auditPath: requesterAudit,
      timeoutMs: 5000,
      approvalProvider: new PolicyAutoApprovalProvider(f.peer),
    });
    const controller = new AbortController();
    const request = client.delegate({
      to: worker.invite(),
      title: 'Echo',
      description: 'Recover a sealed checkpoint',
      input: { ok: true },
      signal: controller.signal,
    });
    const running = worker.start({ once: true });
    try {
      if (changed) {
        await expect(Promise.all([request, running])).rejects.toThrow('AUDIT_PREFIX_MISMATCH');
        expect(fs.readFileSync(requesterAudit, 'utf8')).toBe(changedBytes);
        expect(executions).toBe(1);
        return;
      }
      const [result] = await Promise.all([request, running]);
      expect(fail).toBe(false);
      expect(executions).toBe(1);
      expect(result.state).toBe('SETTLED');
      for (const path of [workerAudit, requesterAudit])
        expect(
          verifyAudit(parseJsonl(fs.readFileSync(path, 'utf8')), { taskId: result.taskId }).valid,
          path,
        ).toBe(true);
    } finally {
      controller.abort();
      worker.stop();
      client.stopDelivery();
      await Promise.allSettled([request, running]);
    }
  },
);

it.each(['open', 'rename'])(
  'retries a Windows %s sharing refusal after a slow initial flush without changing consent',
  (syscall) => {
    const f = fixture(),
      path = workerIntakePath(f.owner.did, f.identityOptions);
    let fail = true;
    const violation = () => {
      fail = false;
      throw Object.assign(new Error('sharing violation'), { code: 'EPERM', syscall });
    };
    const store = new WorkerTrustStore(f.owner, {
      path,
      platform: 'win32',
      fs: {
        ...fs,
        fsyncSync: (fd) => {
          fs.fsyncSync(fd);
          // Model the slow first durability flush seen on Windows CI. It must not
          // consume a contention budget before the injected rename refusal occurs.
          if (fail && syscall === 'rename')
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 75);
        },
        writeFileSync: ((file, ...args) => {
          if (fail && syscall === 'open' && String(file) === path + '.lock') violation();
          return fs.writeFileSync(file, ...args);
        }) as typeof fs.writeFileSync,
        renameSync: (from, to) => {
          if (fail && syscall === 'rename' && String(to) === path) violation();
          fs.renameSync(from, to);
        },
      },
    });
    store.block(f.peer.did);
    expect(fail).toBe(false);
    expect(store.connectionState(f.peer.did)).toBe('blocked');
    expect(store.listConnections()).toEqual([{ peerOwnerDid: f.peer.did, state: 'blocked' }]);
    expect(fs.existsSync(path + '.lock')).toBe(false);
  },
);

it('keeps unchanged protocol observations serialized without rewriting or flushing coordination locks', () => {
  const f = fixture(),
    fsync = vi.fn(fs.fsyncSync),
    rename = vi.fn(fs.renameSync);
  const store = new ProtocolPeerStore(f.owner, {
    ...f.identityOptions,
    now: f.now,
    fs: { ...fs, fsyncSync: fsync, renameSync: rename },
  });
  const policy = {
    releasedAt: '2026-11-03T12:22:18Z',
    sendLegacyUntilDays: 90,
    receiveLegacyUntilDays: 180,
  } as const;
  const initial = store.observePolicy(policy),
    before = fs.readFileSync(store.path, 'utf8');
  // Actual state still receives its original flushed atomic publication.
  expect(fsync).toHaveBeenCalledTimes(1);
  expect(rename).toHaveBeenCalledTimes(1);
  fsync.mockClear();
  rename.mockClear();
  expect(store.observePolicy(policy)).toEqual(initial);
  expect(fs.readFileSync(store.path, 'utf8')).toBe(before);
  expect(fsync).not.toHaveBeenCalled();
  expect(rename).not.toHaveBeenCalled();
  // A held lock still excludes even a no-op; no unlocked floor/policy bypass.
  fs.writeFileSync(store.path + '.lock', '', { mode: 0o600 });
  try {
    expect(() => store.observePolicy(policy)).toThrow('PROTOCOL_STORE_BUSY');
  } finally {
    fs.unlinkSync(store.path + '.lock');
  }
});

it('yields and retries a contended protocol observation without sending or losing the committed floor', async () => {
  const f = fixture(),
    store = new ProtocolPeerStore(f.owner, { ...f.identityOptions, now: f.now });
  const policy = {
    releasedAt: '2026-11-03T12:22:18Z',
    sendLegacyUntilDays: 90,
    receiveLegacyUntilDays: 180,
  } as const;
  const expected = store.observePolicy(policy),
    bytes = fs.readFileSync(store.path, 'utf8');
  fs.writeFileSync(store.path + '.lock', '', { mode: 0o600 });
  const pending = retryDeliveryBusy(
    () => store.observePolicy(policy),
    undefined,
    'PROTOCOL_STORE_BUSY',
  );
  const timer = setTimeout(() => fs.unlinkSync(store.path + '.lock'), 150);
  try {
    expect(await pending).toEqual(expected);
    expect(fs.readFileSync(store.path, 'utf8')).toBe(bytes);
    expect(f.posted).toEqual([]);
  } finally {
    clearTimeout(timer);
    if (fs.existsSync(store.path + '.lock')) fs.unlinkSync(store.path + '.lock');
  }
});
