// SPDX-License-Identifier: Apache-2.0
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { literalJson, literalText, literalValue } from '../cli/src/literal-output.js';
import { approvalSummary } from '../cli/src/approval-summary.js';
import { formatCliError } from '../cli/src/error-messages.js';
import { digest, generateKeyPair, terminalText } from '../packages/core/src/index.js';
import {
  McpFormApprovalProvider,
  InteractiveCliApprovalProvider,
} from '../packages/runtime/src/approval-providers.js';
import { PassThrough } from 'node:stream';
const sample = 'alpha\t beta\r\ngamma\u0085delta\u2028epsilon\u2029zeta\u2066eta\u2069';
const noControls = (text: string) => assert.doesNotMatch(text, /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);

test('terminal text replaces the same display controls that literal JSON escapes', () => {
  const controls = '\u0000\t\n\u001b\u007f\u009b\u202e\u2028\u2029\u{e0001}';
  const plain = '日本語 😀  ';
  const value = plain + controls + plain;
  assert.equal(terminalText(value), plain + ' '.repeat([...controls].length) + plain);

  const json = literalJson(value);
  assert.equal(JSON.parse(json), value);
  assert.equal(json.replace(/\\(?:u[0-9a-f]{4}|[tn])/g, '').slice(1, -1), plain + plain);
});

test('terminal text preserves isolated surrogates', () => {
  const value = '\ud800 \udc00';
  assert.equal(terminalText(value), value);
});

test('JSON keeps nested values, types, property names and structure', () => {
  const value = { [sample]: [sample, 2, true, false, null, { empty: '' }] };
  const text = literalJson(value);
  noControls(text);
  assert.deepEqual(JSON.parse(text), value);
  assert.equal(text.split('\n').length, 1);
});
for (const [name, value] of [
  ['control', '\u0000\u001b\u007f\u0085'],
  ['format', '\u200e\u2066\u2069\u{e0001}'],
  ['line separator', '\u2028'],
  ['paragraph separator', '\u2029'],
]) {
  test(`${name} characters are visible and reversible`, () => {
    const text = literalValue(value);
    noControls(text);
    assert.match(text, /\\[un]/);
    assert.equal(JSON.parse(text), value);
  });
}
test('quotes, backslashes and multilingual text preserve boundaries', () => {
  const value = '日本語 "hello" \\u2028 😀';
  assert.equal(JSON.parse(literalValue(value)), value);
  assert.ok(literalValue(value).startsWith('"'));
  assert.ok(literalValue(value).endsWith('"'));
  assert.equal(literalValue(undefined), 'undefined');
});
test('pretty layout has only serializer-generated line breaks', () => {
  const value = { value: sample };
  const text = literalText(value);
  assert.equal(text.split('\n').length, 3);
  noControls(text.replaceAll('\n', ''));
  assert.deepEqual(JSON.parse(text), value);
});
test('Title and From each occupy one labeled line', () => {
  const text = approvalSummary({
    taskId: 'task',
    gate: 'contract_acceptance',
    details: {
      manifest: { requester: { ownerDid: sample }, task: { title: sample }, budget: {} },
      input: {},
    },
  } as never);
  for (const label of ['Title', 'From']) {
    const line = text.split('\n').find((line) => line.startsWith(label + ': '));
    assert.equal(JSON.parse(line!.slice(label.length + 2)), sample);
    noControls(line!);
  }
});
test('Review result occupies one labeled line', () => {
  const text = approvalSummary({
    taskId: 'task',
    gate: 'final_verification',
    target: {
      artifact: { payload: { data: sample } },
    },
  } as never);
  assert.equal(text.split('\n').length, 5);
  assert.equal(JSON.parse(text.split('\n')[3].slice('Review result: '.length)), sample);
});
test('Action and Details each occupy one labeled line', () => {
  const text = approvalSummary({
    taskId: sample,
    gate: 'side_effect',
    target: sample,
    details: { value: sample },
  } as never);
  const lines = text.split('\n');
  assert.equal(lines.length, 5);
  lines.forEach(noControls);
  assert.equal(JSON.parse(lines[2].slice('Action: '.length)), sample);
  assert.deepEqual(JSON.parse(lines[3].slice('Details: '.length)), { value: sample });
});
test('board approvals use the shared formatter', () => {
  const source = readFileSync(new URL('../cli/src/board.ts', import.meta.url), 'utf8');
  assert.match(source, /formatRequest: approvalSummary/);
});

test('every contract summary value is quoted on its labeled line', () => {
  const text = approvalSummary({
    taskId: sample,
    gate: 'contract_acceptance',
    target: {},
    details: {
      workerAutomation: { notice: sample },
      from: sample,
      manifest: {
        requester: { ownerDid: sample },
        task: { title: sample },
        budget: {
          maxWallClockSeconds: sample,
          maxInputTokens: sample,
          maxOutputTokens: sample,
          maxToolInvocations: sample,
        },
      },
      input: { [sample]: sample },
      capabilities: [sample],
    },
  });
  const lines = text.split('\n');
  lines.forEach(noControls);
  for (const label of ['Task', 'From', 'Title']) {
    assert.equal(
      lines.find((line) => line.startsWith(label + ': ')),
      `${label}: ${literalValue(sample)}`,
    );
  }
  assert.equal(lines[0], 'Approval: "contract_acceptance"');
  assert.equal(lines[2], literalValue(sample));
  assert.ok(lines.includes(`Time limit: ${literalValue(sample)} seconds`));
  assert.ok(
    lines.includes(
      `Budget: input ${literalValue(sample)} tokens; output ${literalValue(sample)} tokens; tools ${literalValue(sample)}`,
    ),
  );
});

test('gate, task and attestation do not introduce extra summary lines', () => {
  const text = approvalSummary({
    taskId: sample,
    gate: 'final_verification',
    target: {
      artifact: { payload: { data: sample } },
      attestation: { payload: { effectiveIsolationLevel: sample } },
    },
  });
  const lines = text.split('\n');
  assert.equal(lines.length, 5);
  lines.forEach(noControls);
  assert.equal(lines[2], `Attested isolation level: ${literalValue(sample)}`);
  const other = approvalSummary({
    taskId: sample,
    gate: sample,
    target: sample,
    details: sample,
  } as never);
  assert.equal(other.split('\n')[0], `Approval: ${literalValue(sample)}`);
});

test('interactive approval writes literal summary and rejects a negative answer', async () => {
  const input = new PassThrough(),
    output = new PassThrough();
  let written = '';
  output.on('data', (chunk) => {
    written += chunk.toString();
  });
  const provider = new InteractiveCliApprovalProvider(generateKeyPair(), {
    input,
    output,
    formatRequest: approvalSummary,
  });
  const pending = provider.approve({
    taskId: sample,
    gate: 'final_verification',
    target: { artifact: { payload: { data: sample } } },
  });
  input.write('n\n');
  const receipt = await pending;
  assert.equal(receipt.payload.decision, 'REJECTED');
  assert.ok(written.includes(`Review result: ${literalValue(sample)}`));
  noControls(written.replaceAll('\n', ''));
});

test('default interactive review preserves pretty JSON and readable text', async () => {
  const input = new PassThrough(),
    output = new PassThrough();
  let written = '';
  output.on('data', (chunk) => {
    written += chunk.toString();
  });
  const text = '日本語 "quoted" \\path ' + sample + '\u0000\u001b\u007f\u200e\u{e0001}';
  const request = {
    taskId: text,
    gate: 'final_verification' as const,
    target: { [text]: [text, 3, true, false, null] },
    details: { text },
  };
  const provider = new InteractiveCliApprovalProvider(generateKeyPair(), { input, output });
  const pending = provider.approve(request);
  input.write('n\n');
  assert.equal((await pending).payload.decision, 'REJECTED');
  const prompt = '\nApprove [y/N]? ';
  assert.ok(written.endsWith(prompt));
  const review = written.slice(0, -prompt.length);
  const expected = {
    taskId: request.taskId,
    gate: request.gate,
    targetDigest: digest(request.target),
    target: request.target,
    details: request.details,
  };
  assert.deepEqual(JSON.parse(review), expected);
  assert.equal(review, literalText(expected));
  assert.ok(review.startsWith('{\n  "taskId":'));
  assert.equal(review.split('\n').length, JSON.stringify(expected, null, 2).split('\n').length);
  assert.ok(review.includes('日本語'));
  noControls(review.replaceAll('\n', ''));
  for (const escaped of ['\\u001b', '\\u0085', '\\u2028', '\\u2029', '\\u2066', '\\udb40\\udc01'])
    assert.ok(review.includes(escaped));
});

test('explicit interactive formatter retains its exact output and request', async () => {
  const input = new PassThrough(),
    output = new PassThrough();
  let written = '';
  output.on('data', (chunk) => {
    written += chunk.toString();
  });
  const request = { taskId: 'task', gate: 'final_verification' as const, target: { value: 1 } };
  const custom = '日本語 custom\t\n\u2066';
  let calls = 0;
  const provider = new InteractiveCliApprovalProvider(generateKeyPair(), {
    input,
    output,
    formatRequest: (received) => {
      assert.equal(received, request);
      calls++;
      return custom;
    },
  });
  const pending = provider.approve(request);
  input.write('n\n');
  await pending;
  assert.equal(calls, 1);
  assert.equal(written, custom + '\nApprove [y/N]? ');
});

test('peer rejection is reversible literal text, including Japanese and nested controls', () => {
  const reason = '日本語の拒否 ' + sample + ' "quoted" \\path';
  const error = new Error('PEER_REJECTED: ' + JSON.stringify({ reason }));
  const text = formatCliError(error);
  noControls(text);
  assert.equal(JSON.parse(text), String(error));
  assert.ok(text.includes('日本語の拒否'));
  assert.equal(JSON.parse(JSON.parse(text).slice('Error: PEER_REJECTED: '.length)).reason, reason);
});

test('MCP form uses its own JSON review path, independently of CLI formatting', async () => {
  let message = '';
  const provider = new McpFormApprovalProvider(generateKeyPair(), {
    available: () => true,
    request: async (params) => {
      message = (params as { message: string }).message;
      return { action: 'cancel' };
    },
  });
  await assert.rejects(
    provider.approve({ taskId: 'task', gate: 'final_verification', target: { data: sample } }),
    /APPROVAL_REJECTED/,
  );
  const review = JSON.parse(message.slice('Review this Sealbridge action:\n'.length));
  assert.equal(review.target.data, sample);
  // This tests data preservation, not a particular host's rendering behavior.
  assert.ok(!message.includes('Review result:'));
});
