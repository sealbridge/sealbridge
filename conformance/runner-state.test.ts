// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtemp, realpath, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import {
  runSandbox,
  createSandboxWrapper,
  sanitizedEnvironment,
} from '../packages/sandbox/src/index.js';
import {
  parseBoundaryText,
  createSandboxMessagePolicy,
} from '../packages/sandbox/src/message-policy.js';

// Local JSONL transport exercise only: it does not attest an OCI runtime or OS boundary.
async function runJsonl(code: string, timeoutMs = 2000): Promise<unknown> {
  // Node resolves the entry script to its real path; task.json must use the same root.
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'runner-state-')));
  try {
    await writeFile(join(dir, 'runner.cjs'), createSandboxWrapper('jsonl'));
    await writeFile(
      join(dir, 'task.json'),
      JSON.stringify({ code, input: { answer: 42 }, timeoutMs }),
    );
    return await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [join(dir, 'runner.cjs'), join(dir, 'task.json')], {
        cwd: dir,
        env: sanitizedEnvironment(dir),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let text = '';
      let pending = '';
      const timer = setTimeout(() => child.kill(), 3000);
      child.stdout.on('data', (chunk: Buffer) => {
        text += chunk.toString();
        pending += chunk.toString();
        let newline;
        while ((newline = pending.indexOf('\n')) >= 0) {
          const frame = JSON.parse(pending.slice(0, newline));
          pending = pending.slice(newline + 1);
          if (frame.type === 'tool' && frame.name === 'echo')
            child.stdin.write(JSON.stringify({ id: frame.id, value: frame.args }) + '\n');
        }
      });
      child.stderr.resume();
      child.on('error', reject);
      child.on('close', () => {
        clearTimeout(timer);
        try {
          const frames = text
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line));
          const last = frames.at(-1);
          if (last?.type !== 'done') throw new Error('MISSING_RESULT');
          resolve(last);
        } catch (error) {
          reject(error);
        }
      });
    });
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}

describe('runner state', () => {
  it('accepts primitive JSON text and rejects harmless nonstrings without coercion', () => {
    expect(parseBoundaryText('{"value":42}')).toEqual({ value: 42 });
    for (const value of [null, undefined, 1, {}, [], runInNewContext('new String("{}")')])
      expect(() => parseBoundaryText(value)).toThrow('SANDBOX_BOUNDARY');
    expect(() => parseBoundaryText('invalid')).toThrow('SANDBOX_BOUNDARY');
  });
  it('returns ordinary input and tool results', async () => {
    await expect(
      runSandbox({
        code: 'return await callTool("echo", input);',
        input: { answer: 42 },
        timeoutMs: 2000,
        allowedTools: ['echo'],
        maxToolInvocations: 1,
        onTool: async (_name, args) => args,
      }),
    ).resolves.toEqual({ answer: 42 });
  });
  it('keeps bookkeeping out of task globals', async () => {
    const code =
      'const seen=[typeof queue,typeof waiters,typeof serial,typeof finished,typeof result]; globalThis.queue=[];globalThis.finished=true;globalThis.result="unused";return seen;';
    const expected = Array(5).fill('undefined');
    await expect(runSandbox({ code, timeoutMs: 2000, onTool: async () => null })).resolves.toEqual(
      expected,
    );
    await expect(runJsonl(code)).resolves.toEqual({ type: 'done', value: expected });
  });
  it('uses strict task evaluation in both transports', async () => {
    const code = 'return (function(){return this===undefined;})();';
    await expect(runSandbox({ code, timeoutMs: 2000, onTool: async () => null })).resolves.toBe(
      true,
    );
    await expect(runJsonl(code)).resolves.toEqual({ type: 'done', value: true });
  });
  it('reports exceptions using fixed text in both transports', async () => {
    const code = 'throw {note:"ordinary task error"};';
    await expect(runSandbox({ code, timeoutMs: 2000, onTool: async () => null })).rejects.toThrow(
      'SANDBOX_TASK_FAILED',
    );
    await expect(runJsonl(code)).resolves.toEqual({ type: 'done', error: 'SANDBOX_TASK_FAILED' });
  });
  it('returns ordinary JSONL input', async () => {
    await expect(runJsonl('return input;')).resolves.toEqual({
      type: 'done',
      value: { answer: 42 },
    });
  });
  it('returns an ordinary JSONL tool response', async () => {
    await expect(runJsonl('return await callTool("echo", input);')).resolves.toEqual({
      type: 'done',
      value: { answer: 42 },
    });
  });
  it('stops simple computation at the deadline', async () => {
    const started = Date.now();
    await expect(
      runSandbox({ code: 'let n=0;while(true){n+=1;}', timeoutMs: 100, onTool: async () => null }),
    ).rejects.toThrow(/SANDBOX_(TIMEOUT|TASK_FAILED)/);
    expect(Date.now() - started).toBeLessThan(2500);
    await expect(runJsonl('let n=0;while(true){n+=1;}', 100)).resolves.toEqual({
      type: 'done',
      error: 'SANDBOX_TASK_FAILED',
    });
  });
});

describe('parent message policy', () => {
  const tool = (id = 1, name = 'echo', args: unknown = {}) => ({ type: 'tool', id, name, args });
  it('rejects unapproved tools, invalid args, repeated ids and excess calls', () => {
    expect(() => createSandboxMessagePolicy({ allowedTools: [] })(tool())).toThrow(
      'SANDBOX_TOOL_DENIED',
    );
    expect(() => createSandboxMessagePolicy({})(tool(1, 'echo', []))).toThrow('SANDBOX_PROTOCOL');
    const validate = createSandboxMessagePolicy({ allowedTools: ['echo'], maxToolInvocations: 1 });
    validate(tool());
    expect(() => validate(tool())).toThrow('SANDBOX_PROTOCOL');
    expect(() => validate(tool(2))).toThrow('SANDBOX_TOOL_LIMIT');
  });
  it('rejects negative, fractional and excessive usage', () => {
    for (const inputTokens of [-1, 0.5, Infinity])
      expect(() =>
        createSandboxMessagePolicy({})(tool(1, '$usage', { inputTokens, outputTokens: 0 })),
      ).toThrow('SANDBOX_USAGE_INVALID');
    const validate = createSandboxMessagePolicy({ maxInputTokens: 1, maxOutputTokens: 1 });
    validate(tool(1, '$usage', { inputTokens: 1, outputTokens: 1 }));
    expect(() => validate(tool(2, '$usage', { inputTokens: 1, outputTokens: 0 }))).toThrow(
      'SANDBOX_USAGE_LIMIT',
    );
  });
  it('uses task-local counters and fixed child errors', () => {
    const policy = { allowedTools: ['echo'], maxToolInvocations: 1 };
    createSandboxMessagePolicy(policy)(tool());
    expect(createSandboxMessagePolicy(policy)(tool())).toEqual(tool());
    expect(createSandboxMessagePolicy({})({ type: 'done', error: 'ordinary error' })).toEqual({
      type: 'done',
      error: 'SANDBOX_TASK_FAILED',
    });
    expect(() => createSandboxMessagePolicy({})(null)).toThrow('SANDBOX_PROTOCOL');
    expect(() => createSandboxMessagePolicy({})({ type: 'done', error: {} })).toThrow(
      'SANDBOX_PROTOCOL',
    );
  });
});
