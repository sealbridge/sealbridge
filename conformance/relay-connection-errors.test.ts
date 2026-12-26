// SPDX-License-Identifier: Apache-2.0
// A frame that ws refuses must end that one connection, not the process.
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { SLOW_TEST_TIMEOUT } from './slow-test-diagnostics.js';

vi.setConfig({ testTimeout: SLOW_TEST_TIMEOUT });

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function start(...args: string[]) {
  const child: ChildProcess = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      fileURLToPath(new URL('./relay-connection-errors-child.ts', import.meta.url)),
      ...args,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let stdout = '';
  let stderr = '';
  child.stdout!.on('data', (chunk) => (stdout += chunk));
  child.stderr!.on('data', (chunk) => (stderr += chunk));
  const closed = once(child, 'close');
  cleanups.push(async () => {
    child.kill();
    await closed;
  });
  return {
    child,
    closed,
    output: () => stdout,
    errors: () => stderr,
    async line(): Promise<string> {
      await vi.waitFor(() => expect(stdout, stderr).toContain('\n'), {
        timeout: SLOW_TEST_TIMEOUT / 2,
        interval: 20,
      });
      return stdout.split('\n')[0]!;
    },
  };
}

/** A header that only declares its length is enough to exceed a limit. */
function declaredLength(bytes: number, masked: boolean) {
  const header = Buffer.alloc(masked ? 14 : 10);
  header.set([0x81, masked ? 0xff : 0x7f]);
  header.writeBigUInt64BE(BigInt(bytes), 2);
  return header;
}

const upgradeRequest = (port: number) =>
  Buffer.from(
    `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\n` +
      'Connection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
      'Sec-WebSocket-Version: 13\r\n\r\n',
  );

/** Sends one refused frame and returns the close code the relay answered with. */
async function refusedPeer(port: number, frame: Buffer, withUpgrade: boolean) {
  const socket = net.connect(port, '127.0.0.1');
  cleanups.push(() => socket.destroy());
  let received = Buffer.alloc(0);
  let sent = withUpgrade;
  socket.on('error', () => {});
  socket.on('data', (chunk) => {
    received = Buffer.concat([received, chunk]);
    if (!sent && received.includes('\r\n\r\n')) {
      sent = true;
      socket.write(frame);
    }
  });
  const ended = once(socket, 'close');
  socket.write(withUpgrade ? Buffer.concat([upgradeRequest(port), frame]) : upgradeRequest(port));
  await ended;
  const body = received.subarray(received.indexOf('\r\n\r\n') + 4);
  return body[0] === 0x88 ? body.readUInt16BE(2) : undefined;
}

async function ask(socket: WebSocket) {
  const reply = once(socket, 'message');
  socket.send(JSON.stringify({ method: 'unknown' }));
  return JSON.parse(String((await reply)[0])) as { error: string };
}

async function open(url: string) {
  const socket = new WebSocket(url.replace(/^http/, 'ws') + '/ws');
  cleanups.push(() => socket.terminate());
  await once(socket, 'open');
  return socket;
}

describe('relay server', () => {
  const unmasked = Buffer.from([0x81, 0x02, 0x68, 0x69]);
  const oversize = declaredLength(1048577, true);
  it.each([
    ['an unmasked frame', unmasked, false, 1002],
    ['a message declared over 1 MiB', oversize, false, 1009],
    ['an unmasked frame sent with the upgrade', unmasked, true, 1002],
    ['an oversize declaration sent with the upgrade', oversize, true, 1009],
  ])('closes only the peer that sends %s', async (_name, frame, withUpgrade, code) => {
    const relay = start('relay', '0');
    const url = await relay.line();
    const other = await open(url);

    expect(await refusedPeer(Number(new URL(url).port), frame, withUpgrade)).toBe(code);

    // An exit would follow the close frame, so wait for proof from the same process.
    expect(await ask(other)).toMatchObject({ error: 'INVALID_REQUEST' });
    expect(await ask(await open(url))).toMatchObject({ error: 'INVALID_REQUEST' });
    expect(relay.child.exitCode, relay.errors()).toBeNull();
  });

  it('rejects startup on a busy port without an uncaught error', async () => {
    const busy = net.createServer();
    busy.listen(0, '127.0.0.1');
    await once(busy, 'listening');
    cleanups.push(() => new Promise((resolve) => busy.close(resolve)));
    const relay = start('relay', String((busy.address() as net.AddressInfo).port));
    const [code] = await relay.closed;
    expect(code, relay.errors()).toBe(0);
    expect(relay.output()).toBe('rejected EADDRINUSE\n');
  });
});

/** A relay that completes the handshake and then breaks the protocol. */
async function breakingRelay(frame: Buffer, when: 'with-upgrade' | 'after-first-message') {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('data', (request) => {
      const key = /sec-websocket-key: (\S+)/i.exec(String(request))![1];
      const accept = createHash('sha1')
        .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
        .digest('base64');
      const response = Buffer.from(
        'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n' +
          `Connection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      if (when === 'with-upgrade') socket.write(Buffer.concat([response, frame]));
      else {
        socket.write(response);
        socket.once('data', () => socket.write(frame));
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanups.push(() => {
    for (const socket of sockets) socket.destroy();
    return new Promise((resolve) => server.close(resolve));
  });
  return `ws://127.0.0.1:${(server.address() as net.AddressInfo).port}/ws`;
}

describe('WebSocket relay client', () => {
  const masked = Buffer.from([0x81, 0x82, 0, 0, 0, 0, 0x68, 0x69]);
  it.each([
    // The frame may land before or after ready() resolves, depending on TCP delivery.
    ['idle, masked frame', 'idle', masked, 'with-upgrade', /^(rejected RELAY_CLOSED\n)?alive\n$/],
    [
      'idle, oversize declaration',
      'idle',
      declaredLength(104857601, false),
      'with-upgrade',
      /^(rejected RELAY_CLOSED\n)?alive\n$/,
    ],
    [
      'awaiting a reply',
      'request',
      masked,
      'after-first-message',
      /^rejected RELAY_TIMEOUT\nalive\n$/,
    ],
    [
      'subscribed',
      'subscribe',
      masked,
      'after-first-message',
      /^rejected Invalid WebSocket frame: MASK must be clear\nalive\n$/,
    ],
  ] as const)(
    'survives a refused frame while %s',
    async (_name, operation, frame, when, output) => {
      const client = start('client', await breakingRelay(frame, when), operation);
      const [code] = await client.closed;
      expect(code, client.errors()).toBe(0);
      expect(client.output()).toMatch(output);
    },
  );
});
