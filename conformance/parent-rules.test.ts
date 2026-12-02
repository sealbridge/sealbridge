// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { CapabilityGuard, createCapability, generateKeyPair } from '../packages/core/src/index.js';
import type { BudgetSpec } from '../packages/core/src/index.js';
import { QuotaMeter, verifyUsage } from '../packages/runtime/src/quota.js';
import { createSandboxMessagePolicy } from '../packages/sandbox/src/message-policy.js';
import { runSandbox } from '../packages/sandbox/src/index.js';

const fixture = JSON.parse(readFileSync('conformance/capability-attenuation.json', 'utf8'));
function setup() {
  const owner = generateKeyPair(),
    worker = generateKeyPair();
  const token = createCapability({ ...fixture.parent, audience: worker.did, maxCalls: 1 }, owner);
  const context = {
    rootDid: owner.did,
    audience: worker.did,
    taskId: token.payload.taskId,
    now: Date.parse('2027-01-01T00:00:00Z'),
  };
  return { guard: new CapabilityGuard(), token, context };
}
it('rejects a different task or audience in the parent authorization function', () => {
  const { guard, token, context } = setup();
  const args = { uri: 'mcp://alice/docs/a' };
  expect(() =>
    guard.authorize([token], { ...context, taskId: 'task_other000' }, 'docs/read', args, args.uri),
  ).toThrow(/CAPABILITY_VIOLATION/);
  expect(() =>
    guard.authorize(
      [token],
      { ...context, audience: generateKeyPair().did },
      'docs/read',
      args,
      args.uri,
    ),
  ).toThrow(/CAPABILITY_VIOLATION/);
});
it('rejects an ungranted tool or resource without invoking a backend', () => {
  const { guard, token, context } = setup();
  expect(() => guard.authorize([token], context, 'docs/write', {}, 'mcp://alice/docs/a')).toThrow(
    /CAPABILITY_VIOLATION/,
  );
  expect(() =>
    guard.authorize(
      [token],
      context,
      'docs/read',
      { uri: 'mcp://alice/other/a' },
      'mcp://alice/other/a',
    ),
  ).toThrow(/CAPABILITY_VIOLATION/);
});
it('rejects exhausted calls and revoked tasks', () => {
  const { guard, token, context } = setup();
  const args = { uri: 'mcp://alice/docs/a' };
  guard.authorize([token], context, 'docs/read', args, args.uri);
  expect(() => guard.authorize([token], context, 'docs/read', args, args.uri)).toThrow(/maxCalls/);
  guard.revokeTask(context.taskId);
  expect(() => guard.authorize([token], context, 'docs/read', args, args.uri)).toThrow(/revoked/);
});

const budget: BudgetSpec = {
  costBearer: 'worker_byok',
  maxInputTokens: 2,
  maxOutputTokens: 2,
  maxToolInvocations: 1,
  maxWallClockSeconds: 5,
  onOverrun: 'request_hitl_amendment',
};

it('rejects invalid usage without accounting or affecting another task', () => {
  const owner = generateKeyPair();
  const meter = new QuotaMeter('task_usage001', budget, owner.did);
  const account = vi.fn((input: number, output: number) => meter.record(input, output));
  const validate = createSandboxMessagePolicy(budget, account);
  const invalid = [
    { inputTokens: -1, outputTokens: 0 },
    { inputTokens: 0.5, outputTokens: 0 },
    { inputTokens: Number.MAX_SAFE_INTEGER + 1, outputTokens: 0 },
    { inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 1 },
    { inputTokens: 1, outputTokens: 0, extra: true },
    { inputTokens: '1', outputTokens: 0 },
  ];
  try {
    for (const [index, args] of invalid.entries())
      expect(() => validate({ type: 'tool', id: index + 1, name: '$usage', args })).toThrow(
        'SANDBOX_USAGE_INVALID',
      );
    expect(account).not.toHaveBeenCalled();
    expect(meter.controller.signal.aborted).toBe(false);
    expect(meter.receipt(owner).payload).toMatchObject({
      inputTokens: 0,
      outputTokens: 0,
      halted: false,
    });
  } finally {
    meter.close();
  }
});

it('accounts a valid task overrun once and halts before a tool or successful receipt', async () => {
  const owner = generateKeyPair();
  const meter = new QuotaMeter('task_usage002', budget, owner.did);
  const other = new QuotaMeter('task_usage003', budget, owner.did);
  const account = vi.fn((input: number, output: number) => meter.record(input, output));
  const onTool = vi.fn(async () => null);
  try {
    await expect(
      runSandbox({
        code: 'await reportUsage(1,0); await reportUsage(2,0); return await callTool("echo",{});',
        timeoutMs: 5000,
        ...budget,
        allowedTools: ['echo'],
        signal: meter.controller.signal,
        onUsage: account,
        onTool,
      }),
    ).rejects.toThrow(/^(SANDBOX_HALTED|BUDGET_EXCEEDED)$/);
    expect(account.mock.calls).toEqual([
      [1, 0],
      [2, 0],
    ]);
    expect(onTool).not.toHaveBeenCalled();
    expect(meter.controller.signal.aborted).toBe(true);
    const receipt = meter.receipt(owner);
    expect(receipt.payload).toMatchObject({
      inputTokens: 3,
      outputTokens: 0,
      totalTokens: 3,
      halted: true,
    });
    expect(verifyUsage(receipt, owner.did, meter.taskId, budget)).toBe(false);
    expect(other.controller.signal.aborted).toBe(false);
    expect(other.receipt(owner).payload).toMatchObject({
      inputTokens: 0,
      outputTokens: 0,
      halted: false,
    });
  } finally {
    meter.close();
    other.close();
  }
});

it('does not account repeated usage IDs or unsafe cumulative totals', () => {
  const account = vi.fn();
  const validate = createSandboxMessagePolicy({}, account);
  const message = {
    type: 'tool',
    id: 1,
    name: '$usage',
    args: { inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 0 },
  };
  validate(message);
  expect(() => validate(message)).toThrow('SANDBOX_PROTOCOL');
  expect(() => validate({ ...message, id: 2, args: { inputTokens: 1, outputTokens: 0 } })).toThrow(
    'SANDBOX_USAGE_INVALID',
  );
  expect(account).toHaveBeenCalledTimes(1);
});
