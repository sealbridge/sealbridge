// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, realpath, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import type { Json } from '@acp/core';
import { resolveNodePermissionArgs } from './permission.js';
import type { NodePermissionProbe } from './permission.js';
export { sanitizedCommandEnvironment } from './command-environment.js';
export type {
  NodePermissionFlag,
  NodePermissionProbe,
  ResolvedNodePermission,
  SandboxBoundaryMetadata,
} from './permission.js';
export {
  OCI_CONTAINER_BOUNDARY,
  detectNodePermissionFlag,
  prefersStableNodePermissionFlag,
  resolveNodePermissionArgs,
  subprocessSandboxBoundary,
} from './permission.js';
export interface SandboxOptions {
  code: string;
  input?: Json;
  timeoutMs: number;
  /** Owner-selected VM evaluation limit, 1..1000 ms; never supplied by task input. */
  evaluationTimeoutMs?: number;
  onTool: (name: string, args: Record<string, unknown>) => Promise<unknown>;
  onUsage?: (inputTokens: number, outputTokens: number) => void;
  signal?: AbortSignal;
}
export const DEFAULT_SANDBOX_EVALUATION_TIMEOUT_MS = 1000;
export const MAX_SANDBOX_EVALUATION_TIMEOUT_MS = 1000;
export function resolveSandboxEvaluationTimeoutMs(value?: number | string): number {
  if (value === undefined) return DEFAULT_SANDBOX_EVALUATION_TIMEOUT_MS;
  const parsed = typeof value === 'string' && /^[0-9]+$/.test(value) ? Number(value) : value;
  if (
    typeof parsed !== 'number' ||
    !Number.isSafeInteger(parsed) ||
    parsed < 1 ||
    parsed > MAX_SANDBOX_EVALUATION_TIMEOUT_MS
  )
    throw new Error('INVALID_SANDBOX_EVALUATION_TIMEOUT: expected an integer from 1 to 1000 ms');
  return parsed;
}
// The parent process is the only one that holds owner keys and tool handlers.
// Task values cross that process boundary as JSON. Inside the child, `node:vm`
// evaluates task source in a null-prototype context. Node.js documents that
// `node:vm` is not a security mechanism: code that escapes the context runs as
// this child. `--permission` / `--experimental-permission` can deny filesystem,
// child-process, worker, and addon access. They do not deny network syscalls
// (`fetch`, `node:net`, `node:http`, `node:https`, `node:dns`, `node:dgram`).
// Deleting the Web globals below only hides those names in the wrapper.
export function createSandboxWrapper(transport: 'ipc' | 'jsonl' = 'ipc'): string {
  const channel =
    transport === 'jsonl'
      ? String.raw`const send=m=>process.stdout.write(JSON.stringify(m)+'\n');process.disconnect=()=>process.stdin.destroy();require('node:readline').createInterface({input:process.stdin}).on('line',l=>process.emit('message',JSON.parse(l)));`
      : 'const send = message => process.send(message);';
  const taskPath =
    transport === 'jsonl'
      ? `const taskPath = process.argv[2]; if (taskPath !== require('node:path').join(__dirname, 'task.json')) throw new Error('OCI_INPUT_PATH_INVALID');`
      : `const taskPath = require('node:path').join(__dirname, 'task.json');`;
  const readTask =
    transport === 'jsonl'
      ? String.raw`const saved = fs.lstatSync(taskPath, {bigint:true});
if (!saved.isFile() || saved.isSymbolicLink() || saved.ino === 0n) throw new Error('OCI_INPUT_FILE_INVALID');
const fd = fs.openSync(taskPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
let config;
try {
  const opened = fs.fstatSync(fd, {bigint:true});
  if (!opened.isFile() || opened.dev !== saved.dev || opened.ino !== saved.ino || opened.birthtimeNs !== saved.birthtimeNs) throw new Error('OCI_INPUT_FILE_INVALID');
  config = JSON.parse(fs.readFileSync(fd, 'utf8'));
} finally { fs.closeSync(fd); }`
      : `const config = JSON.parse(fs.readFileSync(taskPath, 'utf8'));`;
  return String.raw`
${channel}
${taskPath}
const vm = require('node:vm');
const fs = require('node:fs');
const { performance } = require('node:perf_hooks');
try { delete globalThis.fetch; } catch { /* name may be non-configurable */ }
try { delete globalThis.WebSocket; } catch { /* name may be non-configurable */ }
${readTask}
const deadline = performance.now() + config.timeoutMs;
const evaluationTimeoutMs = config.evaluationTimeoutMs ?? 1000;
if (!Number.isSafeInteger(evaluationTimeoutMs) || evaluationTimeoutMs < 1 || evaluationTimeoutMs > 1000) throw new Error('INVALID_SANDBOX_EVALUATION_TIMEOUT');
const context = vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false }, microtaskMode: 'afterEvaluate' });
function evaluate(script) {
  const remaining = Math.floor(deadline - performance.now());
  if (remaining < 1) throw new Error('SANDBOX_TIMEOUT');
  return script.runInContext(context, { timeout: Math.min(evaluationTimeoutMs, remaining) });
}
const bootstrap = 'globalThis.queue=[]; globalThis.waiters=new Map(); globalThis.serial=0; globalThis.finished=false; globalThis.callTool=(name,args)=>new Promise((resolve,reject)=>{const id=++serial;waiters.set(id,{resolve,reject});queue.push({id,name,args});}); globalThis.reportUsage=(inputTokens,outputTokens)=>callTool("$usage",{inputTokens,outputTokens}); globalThis.input=JSON.parse(' + JSON.stringify(JSON.stringify(config.input)) + ');';
evaluate(new vm.Script(bootstrap));
evaluate(new vm.Script('(async()=>{'+config.code+'})().then(value=>{globalThis.result=JSON.stringify({value:value===undefined?null:value});globalThis.finished=true;},error=>{globalThis.result=JSON.stringify({error:String(error)});globalThis.finished=true;});'));
// Compile once and keep queue serialization and conditional result access inside
// the same bounded evaluation; only JSON text crosses into the host.
const readState = new vm.Script('(()=>{const queued=JSON.stringify(queue.splice(0));const done=!!finished;return JSON.stringify({queued,finished:done,result:done?result:null});})()');
const timer = setInterval(()=>{
 try {
   const state=JSON.parse(evaluate(readState));
   const queued=JSON.parse(state.queued);
   for(const req of queued)send({type:'tool',...req});
   if(state.finished){clearInterval(timer);send({type:'done',...JSON.parse(state.result)});process.disconnect();}
 } catch(e){send({type:'done',error:String(e)});process.exit(1);}
},5);
process.on('message',msg=>{
 try { const data=JSON.stringify(msg); evaluate(new vm.Script('{const r=JSON.parse('+JSON.stringify(data)+');const w=waiters.get(r.id);if(w){waiters.delete(r.id);r.error?w.reject(new Error(r.error)):w.resolve(r.value);}}')); }
 catch(e){send({type:'done',error:String(e)});process.exit(1);}
});
`;
}
export const sandboxWrapper = createSandboxWrapper();
export function sanitizedEnvironment(directory: string): NodeJS.ProcessEnv {
  // Build an allowlist from scratch: NODE_OPTIONS, proxy auth, cloud credentials,
  // provider keys, SSH sockets and inherited PATH never enter the worker.
  return { LANG: 'C.UTF-8', TZ: 'UTC', HOME: directory, TMPDIR: directory };
}
/**
 * Argv after `process.execPath` for a `subprocess_restricted` child.
 * Permission-model flags come from `resolveNodePermissionArgs`. `--no-addons`
 * stays even when this Node binary supports neither permission flag.
 */
export function buildRestrictedSubprocessArgv(
  directory: string,
  entry: string,
  probe?: NodePermissionProbe,
): string[] {
  return [
    ...resolveNodePermissionArgs(directory, probe).args,
    '--no-addons',
    '--disable-proto=throw',
    '--max-old-space-size=64',
    entry,
  ];
}
/** SIGTERM, then SIGKILL if the child is still alive. `killed` is true after either signal. */
export function terminateSubprocess(subprocess: {
  exitCode: number | null;
  kill: (signal?: NodeJS.Signals) => boolean;
}): void {
  if (subprocess.exitCode !== null) return;
  subprocess.kill('SIGTERM');
  const timer = setTimeout(() => {
    if (subprocess.exitCode === null) subprocess.kill('SIGKILL');
  }, 40);
  timer.unref?.();
}
/**
 * `subprocess_restricted` runner. Separate OS process, sanitized environment,
 * scratch directory, timeout then SIGKILL, and an output byte cap. Node's
 * permission model is applied when `detectNodePermissionFlag` finds a flag.
 * `node:vm` inside the child is not a security mechanism, and the permission
 * model does not block network syscalls. Untrusted code needs `oci_container`.
 */
export async function runSandbox(options: SandboxOptions): Promise<Json> {
  const evaluationTimeoutMs = resolveSandboxEvaluationTimeoutMs(options.evaluationTimeoutMs);
  if (
    !Number.isSafeInteger(options.timeoutMs) ||
    options.timeoutMs < 1 ||
    options.timeoutMs > 604800000
  )
    throw new Error('INVALID_TIMEOUT');
  // macOS tmpdir() is /var/folders/..., a symlink to /private/var/folders/...
  // Node's permission model realpath's the entry script and then stats '/var'
  // unless --allow-fs-read already names the physical directory.
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'acp-task-')));
  let child: ChildProcess | undefined;
  let exited = Promise.resolve();
  try {
    await writeFile(join(directory, 'runner.cjs'), sandboxWrapper, { mode: 0o600 });
    await writeFile(
      join(directory, 'task.json'),
      JSON.stringify({
        code: options.code,
        input: options.input ?? null,
        timeoutMs: options.timeoutMs,
        evaluationTimeoutMs,
      }),
      { mode: 0o600 },
    );
    return await new Promise<Json>((resolve, reject) => {
      const subprocess = spawn(
        process.execPath,
        buildRestrictedSubprocessArgv(directory, join(directory, 'runner.cjs')),
        {
          cwd: directory,
          env: sanitizedEnvironment(directory),
          stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        },
      );
      child = subprocess;
      // `close` means stdio and the process handle are gone, so Windows can release cwd.
      exited = new Promise((resolveExit) => {
        const finished = () => resolveExit();
        subprocess.once('close', finished);
      });
      let done = false,
        requests = 0,
        stderr = '';
      const finish = (error?: Error, result?: Json) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', abort);
        terminateSubprocess(subprocess);
        error ? reject(error) : resolve(result ?? null);
      };
      const abort = () => finish(new Error('SANDBOX_HALTED: ' + String(options.signal?.reason)));
      const timer = setTimeout(() => finish(new Error('SANDBOX_TIMEOUT')), options.timeoutMs);
      options.signal?.addEventListener('abort', abort, { once: true });
      if (options.signal?.aborted) abort();
      subprocess.stderr?.on('data', (b: Buffer) => {
        stderr = (stderr + b.toString()).slice(-4096);
      });
      // Requests arrive from another OS process. The child has no tool handlers,
      // capability counters, private keys or credentials, and cannot skip CapGuard.
      let serial = Promise.resolve();
      subprocess.on('message', (message: unknown) => {
        serial = serial
          .then(async () => {
            if (done) return;
            const m = message as {
              type: string;
              id: number;
              name: string;
              args: Record<string, unknown>;
              error?: string;
              value?: Json;
            };
            // Output byte cap for one IPC message from the child.
            if (JSON.stringify(m).length > 1048576)
              return finish(new Error('SANDBOX_MESSAGE_LIMIT'));
            if (m.type === 'done') return finish(m.error ? new Error(m.error) : undefined, m.value);
            if (m.type !== 'tool' || ++requests > 10000)
              return finish(new Error('SANDBOX_PROTOCOL'));
            try {
              let value: unknown = null;
              if (m.name === '$usage') {
                if (!options.onUsage) throw new Error('USAGE_ADAPTER_REQUIRED');
                options.onUsage(m.args.inputTokens as number, m.args.outputTokens as number);
              } else value = await options.onTool(m.name, m.args);
              if (!done && subprocess.connected) subprocess.send({ id: m.id, value });
            } catch (error) {
              finish(error instanceof Error ? error : new Error(String(error)));
            }
          })
          .catch((e) => finish(e as Error));
      });
      subprocess.on('error', (e) => finish(e));
      subprocess.on('close', (code) => {
        // `exit` can precede the last IPC message. Even at `close`, received
        // messages may still be queued behind an asynchronous tool handler.
        // Drain them before deciding that the child failed to return a result.
        void serial.then(() => {
          if (!done) finish(new Error('SANDBOX_EXIT: ' + code + ' ' + stderr));
        });
      });
    });
  } finally {
    try {
      if (child) terminateSubprocess(child);
      // Wait until the child has actually exited, then give Windows a short retry window.
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 250))]);
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // EBUSY, EPERM, and EACCES while deleting the temp dir must not replace the result.
    }
  }
}

export * from './container.js';
