// SPDX-License-Identifier: Apache-2.0
import { ChildProcess } from 'node:child_process';
import dgram from 'node:dgram';
import dns from 'node:dns';
import net from 'node:net';
import { basename } from 'node:path';
import { createRequire, syncBuiltinESMExports } from 'node:module';

const loopback = new Set(['localhost', '127.0.0.1', '::1']);
const blocked = (host) =>
  Object.assign(new Error('TEST_EXTERNAL_NETWORK_BLOCKED: ' + host), {
    code: 'TEST_EXTERNAL_NETWORK_BLOCKED',
  });
const isNode = (file) => file === process.execPath || /^node(?:\.exe)?$/i.test(basename(file));

export function installChildNetworkGuard(preload) {
  const childProcess = createRequire(process.cwd() + '/test.cjs')('node:child_process');
  const syncMethods = ['spawnSync', 'execFileSync'];
  const originals = syncMethods.map((name) => childProcess[name]);
  syncMethods.forEach((name, index) => {
    childProcess[name] = function (file, args, options) {
      if (isNode(file)) {
        if (!Array.isArray(args)) {
          options = args ?? options;
          args = [];
        }
        const env = { ...(options?.env ?? process.env) };
        const key = Object.keys(env).find((name) => /^NODE_OPTIONS$/i.test(name)) ?? 'NODE_OPTIONS';
        if (!env[key]?.includes(preload)) env[key] = [env[key], preload].filter(Boolean).join(' ');
        options = { ...options, env };
      }
      return originals[index].call(this, file, args, options);
    };
  });
  const spawn = ChildProcess.prototype.spawn;
  ChildProcess.prototype.spawn = function (options) {
    if (isNode(options.file)) {
      const envPairs = [...options.envPairs];
      const index = envPairs.findIndex((pair) => /^NODE_OPTIONS=/i.test(pair));
      if (index === -1) envPairs.push('NODE_OPTIONS=' + preload);
      else if (!envPairs[index].includes(preload)) envPairs[index] += ' ' + preload;
      options = { ...options, envPairs };
    }
    return spawn.call(this, options);
  };
  syncBuiltinESMExports();
  return () => {
    ChildProcess.prototype.spawn = spawn;
    syncMethods.forEach((name, index) => {
      childProcess[name] = originals[index];
    });
    syncBuiltinESMExports();
  };
}

const preload = process.env.NODE_OPTIONS?.split(' ').find((option) =>
  option.startsWith('--import=data:text/javascript;base64,'),
);
if (preload) {
  const otherOptions = process.env.NODE_OPTIONS.replace(preload, '').trim();
  if (otherOptions) process.env.NODE_OPTIONS = otherOptions;
  else delete process.env.NODE_OPTIONS;
  installChildNetworkGuard(preload);

  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    const normalized = Array.isArray(args[0]) ? args[0] : net._normalizeArgs(args);
    const options = normalized[0];
    if (options.path) {
      if (process.platform === 'win32' && /^\\\\(?!\.\\pipe\\)/i.test(options.path))
        throw blocked(options.path);
    } else {
      const host = options.host ?? 'localhost';
      if (!loopback.has(host)) throw blocked(host);
      // Pin localhost before a custom lookup can return another address.
      if (host === 'localhost')
        options.lookup = (name, lookupOptions, callback) => {
          const address = lookupOptions.family === 6 ? '::1' : '127.0.0.1';
          const result = { address, family: lookupOptions.family === 6 ? 6 : 4 };
          if (lookupOptions.all) callback(null, [result]);
          else callback(null, result.address, result.family);
        };
    }
    return connect.call(this, normalized);
  };

  const lookup = dns.lookup;
  dns.lookup = function (hostname, ...args) {
    if (!loopback.has(hostname)) throw blocked(hostname);
    return lookup.call(this, hostname, ...args);
  };
  const lookupPromise = dns.promises.lookup;
  dns.promises.lookup = async function (hostname, ...args) {
    if (!loopback.has(hostname)) throw blocked(hostname);
    return lookupPromise.call(this, hostname, ...args);
  };
  // Resolver queries always contact a DNS server. Loopback lookups above
  // still use the ordinary localhost / numeric-address lookup API.
  for (const resolver of [
    dns,
    dns.promises,
    dns.Resolver.prototype,
    dns.promises.Resolver.prototype,
  ]) {
    for (const key of Object.getOwnPropertyNames(resolver)) {
      if (key.startsWith('resolve') || key === 'reverse' || key === 'lookupService')
        resolver[key] = (hostname) => {
          throw blocked(hostname);
        };
    }
  }

  const createSocket = dgram.createSocket;
  dgram.createSocket = function (options, listener) {
    return createSocket.call(
      this,
      {
        ...(typeof options === 'string' ? { type: options } : options),
        lookup(hostname, family, callback) {
          if (!loopback.has(hostname)) return callback(blocked(hostname));
          const address =
            hostname === 'localhost' ? (family === 6 ? '::1' : '127.0.0.1') : hostname;
          callback(null, address, address === '::1' ? 6 : 4);
        },
      },
      listener,
    );
  };
  syncBuiltinESMExports();
}
