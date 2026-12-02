// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, realpath, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import type { Json } from '@acp/core';
import { resolveNodePermissionArgs } from './permission.js';
import type { NodePermissionProbe } from './permission.js';
import { createSandboxMessagePolicy, parseBoundaryText } from './message-policy.js';
import type { SandboxMessagePolicy } from './message-policy.js';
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
export interface SandboxOptions extends SandboxMessagePolicy {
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
'use strict';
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
const parseText = ${parseBoundaryText.toString()};
function evaluate(script) {
  const remaining = Math.floor(deadline - performance.now());
  if (remaining < 1) throw new Error('SANDBOX_TIMEOUT');
  return script.runInContext(context, { timeout: Math.min(evaluationTimeoutMs, remaining) });
}
// Compile the task separately: its lexical scope cannot see bridge state.
const taskScript = new vm.Script('"use strict";\n(async()=>{\n'+config.code+'\n})');
const bootstrap = new vm.Script('"use strict";(()=>{'+
  'const stringify=JSON.stringify,parse=JSON.parse,apply=Reflect.apply,then=Promise.prototype.then,PromiseType=Promise;'+
  'const push=Array.prototype.push,splice=Array.prototype.splice,get=Map.prototype.get,set=Map.prototype.set,remove=Map.prototype.delete;'+
  'const queue=[],waiters=new Map();let serial=0,finished=false,result=null;'+
  'const fail=()=>{result={error:"SANDBOX_TASK_FAILED"};finished=true;};'+
  'const callTool=(name,args)=>new PromiseType((resolve,reject)=>{const id=++serial;apply(set,waiters,[id,{resolve,reject}]);apply(push,queue,[{id,name,args}]);});'+
  'Object.defineProperties(globalThis,{callTool:{value:callTool},reportUsage:{value:(inputTokens,outputTokens)=>callTool("$usage",{inputTokens,outputTokens})},input:{value:parse('+JSON.stringify(JSON.stringify(config.input))+')}});'+
  'return {start:task=>{apply(then,task(),[value=>{try{result={value:parse(stringify(value===undefined?null:value))};finished=true;}catch{fail();}},fail]);return "null";},'+
  'poll:()=>stringify({queued:apply(splice,queue,[0]),finished,result}),'+
  'reply:text=>{const r=parse(text),w=apply(get,waiters,[r.id]);if(w){apply(remove,waiters,[r.id]);if(r.error)w.reject("SANDBOX_TOOL_FAILED");else w.resolve(r.value);}return "null";}};'+
'})()');
// Read these references before any task code runs. No guest values are inspected here.
const bridge = evaluate(bootstrap);
const start = bridge.start, poll = bridge.poll, reply = bridge.reply;
const invokeScript = new vm.Script('(()=>{"use strict";const fn=globalThis.__sandboxInvoke,arg=globalThis.__sandboxArgument;delete globalThis.__sandboxInvoke;delete globalThis.__sandboxArgument;return fn(arg);})()');
function invoke(fn, argument) {
  // The temporary entry is removed before task microtasks run; a conflicting
  // guest property causes fixed-message failure, never a fallback path.
  Object.defineProperties(context, {__sandboxInvoke:{value:fn,configurable:true},__sandboxArgument:{value:argument,configurable:true}});
  return parseText(evaluate(invokeScript));
}
const fail = () => {send({type:'done',error:'SANDBOX_TASK_FAILED'});process.exit(1);};
try { invoke(start,evaluate(taskScript)); } catch { fail(); }
const timer = setInterval(()=>{
 try {
   const state=invoke(poll);
   for(const req of state.queued)send({type:'tool',id:req.id,name:req.name,args:req.args});
   if(state.finished){clearInterval(timer);send({type:'done',...state.result});process.disconnect();}
 } catch { fail(); }
},5);
process.on('message',msg=>{
 try { invoke(reply,JSON.stringify(msg)); }
 catch { fail(); }
});
`;
}
export const sandboxWrapper = createSandboxWrapper();
export function sanitizedEnvironment(directory: string): NodeJS.ProcessEnv {
  // Build an allowlist from scratch: NODE_OPTIONS, proxy auth, cloud credentials,
  // provider keys, SSH sockets and inherited PATH never enter the worker.
  // Windows temporary-file APIs prefer TEMP/TMP; TMPDIR alone is insufficient.
  // All home/temp selectors point to this task, never an inherited user location.
  return {
    LANG: 'C.UTF-8',
    TZ: 'UTC',
    HOME: directory,
    TMPDIR: directory,
    TEMP: directory,
    TMP: directory,
  };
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
  const validateMessage = createSandboxMessagePolicy(options, options.onUsage);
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
      let done = false;
      const finish = (error?: Error, result?: Json) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', abort);
        terminateSubprocess(subprocess);
        error ? reject(error) : resolve(result ?? null);
      };
      const abort = () => finish(new Error('SANDBOX_HALTED'));
      const timer = setTimeout(() => finish(new Error('SANDBOX_TIMEOUT')), options.timeoutMs);
      options.signal?.addEventListener('abort', abort, { once: true });
      if (options.signal?.aborted) abort();
      subprocess.stderr?.resume();
      // Requests arrive from another OS process. The child has no tool handlers,
      // capability counters, private keys or credentials, and cannot skip CapGuard.
      let serial = Promise.resolve();
      let pendingBytes = 0;
      subprocess.on('message', (message: unknown) => {
        if (done) return;
        const size = Buffer.byteLength(JSON.stringify(message), 'utf8');
        pendingBytes += size;
        if (pendingBytes > 1048576) return finish(new Error('SANDBOX_MESSAGE_LIMIT'));
        serial = serial
          .then(async () => {
            if (done) return;
            const m = validateMessage(message);
            if (m.type === 'done') return finish(m.error ? new Error(m.error) : undefined, m.value);
            try {
              let value: unknown = null;
              if (m.name === '$usage') {
                if (!options.onUsage) throw new Error('USAGE_ADAPTER_REQUIRED');
                // The message validator already accounted this validated delta.
              } else value = await options.onTool(m.name, m.args);
              const response = JSON.stringify({ id: m.id, value });
              if (Buffer.byteLength(response, 'utf8') > 1048576)
                throw new Error('SANDBOX_MESSAGE_LIMIT');
              if (!done && subprocess.connected) subprocess.send(JSON.parse(response));
            } catch (error) {
              finish(error instanceof Error ? error : new Error('SANDBOX_TOOL_FAILED'));
            }
          })
          .catch((e) => finish(e instanceof Error ? e : new Error('SANDBOX_PROTOCOL')))
          .finally(() => {
            pendingBytes -= size;
          });
      });
      subprocess.on('error', (e) => finish(e));
      subprocess.on('close', (code) => {
        // `exit` can precede the last IPC message. Even at `close`, received
        // messages may still be queued behind an asynchronous tool handler.
        // Drain them before deciding that the child failed to return a result.
        void serial.then(() => {
          if (!done) finish(new Error('SANDBOX_EXIT: ' + code));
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
