// SPDX-License-Identifier: Apache-2.0
import type { Json } from '@acp/core';

/** Only primitive text may cross a VM evaluation boundary. Never coerce values. */
export function parseBoundaryText(value: unknown): unknown {
  if (typeof value !== 'string') throw new Error('SANDBOX_BOUNDARY');
  if (value.length > 1048576) throw new Error('SANDBOX_MESSAGE_LIMIT');
  try {
    return JSON.parse(value);
  } catch {
    throw new Error('SANDBOX_BOUNDARY');
  }
}

export interface SandboxMessagePolicy {
  /** Additional parent-side allowlist; the handler must still enforce capabilities. */
  allowedTools?: readonly string[];
  maxToolInvocations?: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
}
export type SandboxMessage =
  | { type: 'done'; value?: Json; error?: string }
  | { type: 'tool'; id: number; name: string; args: Record<string, unknown> };

/** One instance per execution, shared by IPC and OCI, never sent to the guest. */
export function createSandboxMessagePolicy(
  policy: SandboxMessagePolicy,
  onUsage?: (inputTokens: number, outputTokens: number) => void,
) {
  const limits = [policy.maxToolInvocations, policy.maxInputTokens, policy.maxOutputTokens];
  if (limits.some((n) => n !== undefined && (!Number.isSafeInteger(n) || n < 0)))
    throw new Error('INVALID_SANDBOX_LIMIT');
  const allowed = policy.allowedTools === undefined ? undefined : new Set(policy.allowedTools);
  let lastId = 0,
    requests = 0,
    tools = 0,
    input = 0,
    output = 0;
  return (message: unknown): SandboxMessage => {
    if (!message || typeof message !== 'object' || Array.isArray(message))
      throw new Error('SANDBOX_PROTOCOL');
    if (Buffer.byteLength(JSON.stringify(message), 'utf8') > 1048576)
      throw new Error('SANDBOX_MESSAGE_LIMIT');
    const m = message as Record<string, unknown>;
    if (m.type === 'done') {
      if (
        Object.keys(m).some((k) => !['type', 'value', 'error'].includes(k)) ||
        (m.error !== undefined && typeof m.error !== 'string') ||
        (m.error !== undefined && m.value !== undefined)
      )
        throw new Error('SANDBOX_PROTOCOL');
      // Child text is never used as a diagnostic or exception message.
      return m.error === undefined
        ? { type: 'done', value: m.value as Json }
        : { type: 'done', error: 'SANDBOX_TASK_FAILED' };
    }
    if (
      m.type !== 'tool' ||
      Object.keys(m).some((k) => !['type', 'id', 'name', 'args'].includes(k)) ||
      !Number.isSafeInteger(m.id) ||
      (m.id as number) <= lastId ||
      typeof m.name !== 'string' ||
      !m.name ||
      !m.args ||
      typeof m.args !== 'object' ||
      Array.isArray(m.args) ||
      ++requests > 10000
    )
      throw new Error('SANDBOX_PROTOCOL');
    lastId = m.id as number;
    const args = m.args as Record<string, unknown>;
    if (m.name === '$usage') {
      if (
        Object.keys(args).some((k) => !['inputTokens', 'outputTokens'].includes(k)) ||
        !Number.isSafeInteger(args.inputTokens) ||
        (args.inputTokens as number) < 0 ||
        !Number.isSafeInteger(args.outputTokens) ||
        (args.outputTokens as number) < 0
      )
        throw new Error('SANDBOX_USAGE_INVALID');
      const nextInput = input + (args.inputTokens as number);
      const nextOutput = output + (args.outputTokens as number);
      if (
        !Number.isSafeInteger(nextInput) ||
        !Number.isSafeInteger(nextOutput) ||
        !Number.isSafeInteger(nextInput + nextOutput)
      )
        throw new Error('SANDBOX_USAGE_INVALID');
      input = nextInput;
      output = nextOutput;
      // Account validated deltas exactly once, including task-budget overruns.
      // The parent meter must halt and retain the overrun in its signed receipt.
      // No result or subsequent tool request is dispatched before this returns.
      onUsage?.(args.inputTokens as number, args.outputTokens as number);
      if (
        input > (policy.maxInputTokens ?? Number.MAX_SAFE_INTEGER) ||
        output > (policy.maxOutputTokens ?? Number.MAX_SAFE_INTEGER)
      )
        throw new Error('SANDBOX_USAGE_LIMIT');
    } else {
      if (allowed && !allowed.has(m.name)) throw new Error('SANDBOX_TOOL_DENIED');
      if (++tools > (policy.maxToolInvocations ?? 10000)) throw new Error('SANDBOX_TOOL_LIMIT');
    }
    return { type: 'tool', id: lastId, name: m.name, args };
  };
}
