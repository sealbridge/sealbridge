// SPDX-License-Identifier: Apache-2.0
import vm from 'node:vm';
import { afterEach, expect, it, vi } from 'vitest';
import {
  createSandboxWrapper,
  resolveSandboxEvaluationTimeoutMs,
  runSandbox,
} from '../packages/sandbox/src/index.js';
import { SandboxAgentAdapter } from '../packages/runtime-local/src/sandbox.js';

afterEach(() => vi.unstubAllEnvs());

// Execute the production wrapper with the real VM, but deterministic host time
// and transport. Delayed evaluation models a descheduled child without relying
// on machine speed or changing the production timeout implementation.
function wrapper(
  options: {
    code?: string;
    timeoutMs?: number;
    evaluationTimeoutMs?: number;
    delayMs?: number;
  } = {},
) {
  let now = 0;
  let poll = () => {};
  let reply = (_message: unknown) => {};
  const evaluations: number[] = [];
  const remainingAtEvaluation: number[] = [];
  const sent: unknown[] = [];
  const process = {
    send: (message: unknown) => sent.push(message),
    disconnect: vi.fn(),
    exit: vi.fn(),
    on: (_event: string, handler: typeof reply) => {
      reply = handler;
    },
  };
  class Script extends vm.Script {
    override runInContext(context: vm.Context, runOptions: vm.RunningScriptOptions = {}) {
      evaluations.push(runOptions.timeout!);
      remainingAtEvaluation.push((options.timeoutMs ?? 5000) - now);
      const delay = options.delayMs ?? 0;
      now += delay;
      if (delay > runOptions.timeout!) throw new Error('Script execution timed out');
      return super.runInContext(context, runOptions);
    }
  }
  vm.runInNewContext(createSandboxWrapper(), {
    require: (name: string) => {
      if (name === 'node:vm') return { createContext: vm.createContext, Script };
      if (name === 'node:fs')
        return {
          readFileSync: () =>
            JSON.stringify({
              code: options.code ?? 'return input;',
              input: { ok: true },
              timeoutMs: options.timeoutMs ?? 5000,
              evaluationTimeoutMs: options.evaluationTimeoutMs,
            }),
        };
      if (name === 'node:path') return { join: (...parts: string[]) => parts.join('/') };
      if (name === 'node:perf_hooks') return { performance: { now: () => now } };
      throw new Error('Unexpected module: ' + name);
    },
    __dirname: '/task',
    process,
    setInterval: (callback: typeof poll) => {
      poll = callback;
      return 1;
    },
    clearInterval: vi.fn(),
  });
  return {
    poll: () => poll(),
    reply: (message: unknown) => reply(message),
    advance: (milliseconds: number) => {
      now += milliseconds;
    },
    evaluations,
    remainingAtEvaluation,
    sent,
    process,
  };
}

it('allows slow evaluations above the former 100 ms limit', () => {
  const child = wrapper({ delayMs: 150 });
  child.poll();
  expect(child.evaluations.length).toBeGreaterThan(0);
  expect(child.evaluations.every((limit) => limit === 1000)).toBe(true);
  expect(child.sent).toEqual([{ type: 'done', value: { ok: true } }]);
  expect(child.process.disconnect).toHaveBeenCalledOnce();
});

it('preserves tool requests, response microtasks and completion with slow evaluations', () => {
  const child = wrapper({ code: "return await callTool('echo', input);", delayMs: 150 });
  child.poll();
  expect(child.sent).toEqual([{ type: 'tool', id: 1, name: 'echo', args: { ok: true } }]);
  child.reply({ id: 1, value: { answer: 42 } });
  child.poll();
  expect(child.sent[1]).toEqual({ type: 'done', value: { answer: 42 } });
  expect(child.evaluations.every((limit) => limit === 1000)).toBe(true);
});

it('caps every evaluation by remaining monotonic task time without resetting it', () => {
  const child = wrapper({ timeoutMs: 700, delayMs: 150 });
  child.poll();
  expect(child.evaluations.length).toBeGreaterThan(0);
  expect(child.evaluations).toEqual(
    child.remainingAtEvaluation.map((left) => Math.min(1000, left)),
  );
  expect(child.evaluations.at(-1)).toBeLessThan(child.evaluations[0]);
  expect(child.sent).toEqual([{ type: 'done', value: { ok: true } }]);
});

it('refuses another evaluation after the task deadline', () => {
  const child = wrapper({ code: 'await new Promise(()=>{});', timeoutMs: 500 });
  child.advance(501);
  child.poll();
  expect(child.remainingAtEvaluation.every((left) => left > 0)).toBe(true);
  expect(child.sent).toEqual([{ type: 'done', error: 'SANDBOX_TASK_FAILED' }]);
  expect(child.process.exit).toHaveBeenCalledWith(1);
});

it('honors a tighter owner-selected limit', () => {
  const child = wrapper({ evaluationTimeoutMs: 300 });
  child.poll();
  expect(child.evaluations.length).toBeGreaterThan(0);
  expect(child.evaluations.every((limit) => limit === 300)).toBe(true);
  expect(child.sent).toEqual([{ type: 'done', value: { ok: true } }]);
});

it.each([0, -1, 1.5, NaN, Infinity, 1001, '', 'abc', '0', '-1', 'NaN', 'Infinity', '1001'])(
  'rejects invalid owner limits before starting a worker: %s',
  (value) => {
    expect(() => resolveSandboxEvaluationTimeoutMs(value)).toThrow(
      'INVALID_SANDBOX_EVALUATION_TIMEOUT',
    );
    vi.stubEnv('SEALBRIDGE_SANDBOX_EVALUATION_TIMEOUT_MS', String(value));
    expect(() => new SandboxAgentAdapter()).toThrow('INVALID_SANDBOX_EVALUATION_TIMEOUT');
  },
);

it('captures the owner limit at construction, independently of later environment changes', () => {
  vi.stubEnv('SEALBRIDGE_SANDBOX_EVALUATION_TIMEOUT_MS', '250');
  const adapter = new SandboxAgentAdapter();
  vi.stubEnv('SEALBRIDGE_SANDBOX_EVALUATION_TIMEOUT_MS', '900');
  expect(adapter.evaluationTimeoutMs).toBe(250);
  expect(resolveSandboxEvaluationTimeoutMs()).toBe(1000);
  expect(resolveSandboxEvaluationTimeoutMs(1)).toBe(1);
});

it.each([
  `const until = Date.now() + 150;
   while (Date.now() < until) {}
   return input;`,
  `await callTool('echo', {});
   const until = Date.now() + 150;
   while (Date.now() < until) {}
   return input;`,
])('completes ordinary initial or response work longer than 100 ms', async (code) => {
  await expect(
    runSandbox({ code, input: { ok: true }, timeoutMs: 5000, onTool: async () => null }),
  ).resolves.toEqual({ ok: true });
});

it.each(['while(true){}', "await callTool('echo', {}); while(true){}"])(
  'still interrupts synchronous guest loops: %s',
  async (code) => {
    await expect(
      runSandbox({ code, timeoutMs: 5000, evaluationTimeoutMs: 100, onTool: async () => null }),
    ).rejects.toThrow(/^SANDBOX_TASK_FAILED$/);
  },
);

it('retains the parent deadline for a guest that never completes', async () => {
  await expect(
    runSandbox({ code: 'await new Promise(()=>{});', timeoutMs: 500, onTool: async () => null }),
  ).rejects.toThrow('SANDBOX_TIMEOUT');
});
