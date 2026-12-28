// SPDX-License-Identifier: Apache-2.0
import { literalJson, literalValue } from './literal-output.js';
import { PasskeyApprovalBroker, PasskeyApprovalProvider } from '@acp/runtime';
import { requireNonRootLocalExecution } from '@acp/runtime-local';
import { createEventNotifier, isLocalNotificationTarget } from './notify.js';
import { resolveInviteLink, shareInvite, sharedInviteConsumed } from '@acp/runtime';
import { printShareMessage, terminalText } from './invite-guidance.js';
import { workerIdentityCommand } from './worker-identity.js';
import { cliName } from './distribution.js';
import {
  createInviteCommand,
  inviteLinksCommand,
  SHORT_INVITE_USAGE,
  linkRevocations,
} from './invite-links.js';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { inviteShareCommand } from './invite-share.js';
import { connectionHumanReview } from './connections.js';
import { createInterface } from 'node:readline';
import { connectionTarget, connectionAcceptanceWarning } from '@acp/runtime';
import { publicSettingsFlags, publicProfileSummary } from './public-settings.js';
import type { KeyPair, Schema } from '@acp/core';
import {
  autoAcceptPolicy,
  digest,
  inviteLinkVerificationNumber,
  discoverAgentCards,
  isInviteTarget,
  parseAndVerifyInviteToken,
} from '@acp/core';
import type { RelayTransport } from '@acp/relay';
import { startLocalRelay, HttpRelayClient } from '@acp/relay';
import {
  WorkerNode,
  ConnectionAliases,
  delegatedWorkerIdentity,
  HeldRequestReview,
  LiveProtocol,
  ProtocolPeerStore,
  WorkerTrustStore,
  workerIntakePath,
  resolveStoredIdentity,
  inspectStoredIdentity,
  selectApplicationRelay,
  normalizeRelayUrl,
  readApplicationConfig,
  RequesterClient,
  RequesterPendingStore,
  InviteStore,
  PolicyAutoApprovalProvider,
  InteractiveCliApprovalProvider,
} from '@acp/runtime';
import type {
  InviteStoreOptions,
  DelegateOptions,
  AgentAdapter,
  ApprovalProvider,
  WorkerAcceptancePolicy,
  SessionTimeoutOptions,
} from '@acp/runtime';
import {
  CommandAgentAdapter,
  ClaudeCodeAdapter,
  CodexCliAdapter,
  OpenAICompatibleAdapter,
  SandboxAgentAdapter,
  assertCliAuthentication,
} from '@acp/adapters';
import {
  ensureLocalPcOptIn,
  auditLocalPcOptIn,
  LOCAL_PC_WARNING,
  localPcWarning,
} from './local-pc.js';
import { createWakeHook } from './wake-hook.js';
import { createReceiveHook } from './receive-hook.js';
import { contactsPath, loadContacts, contactsApproval, addContact } from './contacts.js';
import { readTaskInputFile } from './task-input.js';
import { approvalSummary } from './approval-summary.js';
import { relayAuthOptions, RELAY_AUTH_HELP } from './relay-auth.js';
import { parseInviteOutput, deliverInvite } from './invite-output.js';
import { emitWorkerJson, inviteDigest } from './worker-json.js';
import { cliWorkerInspection, literalText } from './task-review.js';
const REPEATABLE = new Set(['--allowed-peer', '--allow-requester', '--allow-task-type']);
const reportWorkerAutomation: NonNullable<DelegateOptions['beforePropose']> = async ({
  workerAutomation,
}) => {
  if (workerAutomation)
    console.error(workerAutomation.notice + '\n' + literalJson(workerAutomation.policy));
};
const delegateNotSent = () => new Error('Delegation not sent. 依頼は送信されませんでした。');

async function confirmDelegation(
  summary: string,
  prompt: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const input = process.stdin;
  const output = process.stderr;
  if (input.readableEnded || input.destroyed || signal?.aborted) return false;
  const terminal = createInterface({ input, output, terminal: true });
  let cancel!: () => void;
  try {
    const answer = await new Promise<string | undefined>((resolve) => {
      cancel = () => resolve(undefined);
      signal?.addEventListener('abort', cancel, { once: true });
      process.once('SIGINT', cancel);
      terminal.once('SIGINT', cancel);
      terminal.once('close', cancel);
      output.write(summary + '\n');
      terminal.question(prompt, resolve);
    });
    if (answer === undefined) output.write('\n');
    return answer?.trim().toLowerCase() === 'y';
  } finally {
    signal?.removeEventListener('abort', cancel);
    process.removeListener('SIGINT', cancel);
    // Closing inside readline's callback can leave piped stdin active on Unix.
    terminal.close();
  }
}

async function confirmTaskSend(
  action: Parameters<typeof reportWorkerAutomation>[0],
  peerName: string | undefined,
): Promise<void> {
  await reportWorkerAutomation(action);
  const recipient = [peerName, action.manifest.worker?.ownerDid]
    .filter((value) => value !== undefined)
    .map(literalValue)
    .join(' ');
  const summary = [
    'Recipient / 宛先: ' + recipient,
    'Title / 題名: ' + literalValue(action.manifest.task.title),
    'Input, description and output schema / 入力・説明・出力スキーマ: ' +
      Buffer.byteLength(
        JSON.stringify({
          input: action.input,
          description: action.manifest.task.description,
          outputSchema: action.manifest.io.outputSchema,
        }),
      ) +
      ' bytes / バイト',
    'The recipient’s agent and its model provider will read this content.',
    '相手のエージェントとそのモデル提供者がこの内容を読みます。',
  ].join('\n');
  const approved = await confirmDelegation(
    summary,
    'Send delegation? / 依頼を送信しますか？ [y/N] ',
    action.signal,
  );
  if (!approved) throw delegateNotSent();
}

const LLM_ADAPTERS = new Set(['claude', 'codex', 'openai']);
// One stdin answer must decide only the task/gate currently displayed.
let approvalQueue: Promise<unknown> = Promise.resolve();
function flags(args: string[]): Map<string, string | true> {
  const out = new Map<string, string | true>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith('--')) throw new Error('Unexpected argument: ' + arg);
    const next = args[i + 1];
    const value = next !== undefined && !next.startsWith('--') ? args[++i] : true;
    if (REPEATABLE.has(arg)) {
      if (typeof value !== 'string' || value.trim() === '') throw new Error('Missing ' + arg);
      const previous = out.get(arg);
      out.set(arg, (typeof previous === 'string' && previous ? previous + ',' : '') + value);
      continue;
    }
    if (out.has(arg)) throw new Error('Duplicate option: ' + arg);
    out.set(arg, value);
  }
  return out;
}
function text(f: Map<string, string | true>, name: string, fallback?: string): string {
  const value = f.get('--' + name) ?? fallback;
  if (typeof value !== 'string') throw new Error('Missing --' + name);
  return value;
}
function approval(
  key: KeyPair,
  automatic: boolean,
  acceptance?: WorkerAcceptancePolicy,
  verbose = false,
): ApprovalProvider {
  if (automatic) return new PolicyAutoApprovalProvider(key, undefined, { acceptance });
  const interactive = new InteractiveCliApprovalProvider(key, {
    output: process.stderr,
    formatRequest: verbose
      ? (request) =>
          literalText({
            taskId: request.taskId,
            gate: request.gate,
            target: request.target,
            details: request.details ?? null,
          })
      : approvalSummary,
  });
  return {
    kind: 'human',
    approve(request) {
      const pending = approvalQueue
        .catch(() => {})
        .then(() => {
          if (request.signal?.aborted) throw new Error('APPROVAL_ABORTED');
          return interactive.approve(request);
        });
      approvalQueue = pending;
      return pending;
    },
  };
}
function optionalCount(parsed: Map<string, string | true>, name: string): number | undefined {
  if (!parsed.has('--' + name)) return undefined;
  const raw = text(parsed, name);
  if (!/^[1-9]\d*$/.test(raw))
    throw new Error('INVALID_' + name.toUpperCase().replaceAll('-', '_'));
  const value = Number(raw);
  if (!Number.isSafeInteger(value))
    throw new Error('INVALID_' + name.toUpperCase().replaceAll('-', '_'));
  return value;
}
function sessionTimeouts(parsed: Map<string, string | true>): SessionTimeoutOptions {
  return {
    executionTimeoutMs: optionalCount(parsed, 'execution-timeout-ms'),
    taskTimeoutMs: optionalCount(parsed, 'task-timeout-ms'),
    waitTimeoutMs: optionalCount(parsed, 'wait-timeout-ms'),
    connectTimeoutMs: optionalCount(parsed, 'connect-timeout-ms'),
    transportIdleTimeoutMs: optionalCount(parsed, 'transport-idle-timeout-ms'),
    heartbeatIntervalMs: optionalCount(parsed, 'heartbeat-interval-ms'),
  };
}
const DELEGATE_USAGE =
  'Usage: ' +
  cliName +
  ' delegate ' +
  '(--to <invite|link|did|alias|workerRef> | --invite <invite|link|did|alias|workerRef> | --peer-ref <peerRef> | --discover <skill> | --task-type <type>) ' +
  '--title <text> --description <text> (--input <json> | --input-file <path>) ' +
  '[--relay <url>] [--key <file>] [--output-schema <json_or_file>] ' +
  '[--audit <file>] [--out <file>] [--auto-approve] [--allow-private-relay] [--require-isolated-execution]';
const WORKER_IDENTITY_HELP = `
  worker migrate [--create-owner] [--dry-run | --apply]  Migrate or recover after revocation with a fresh delegate; default is dry-run.
  worker revoke-delegate [--dry-run | --apply]  Revoke the local delegated execution identity.
  --create-owner  Explicitly create a missing requester owner key (migration only).`;
const WORKER_USAGE =
  'Usage: ' +
  cliName +
  ' worker start [--adapter sandbox|command|claude|codex|openai] [options] | public --settings <file> [options]';
const RELAY_USAGE = 'Usage: ' + cliName + ' relay start [--port <n>] [--host <address>] [options]';
const INVITE_USAGE =
  'Usage: ' +
  cliName +
  ' invite create [--key <file>] [--relay <url>] [--name <text>] [--expires-in <seconds>]\n' +
  '       ' +
  cliName +
  ' invite open|share|request-reissue|reissue --file <invite> [options]';
const DISCOVER_USAGE =
  'Usage: ' +
  cliName +
  ' discover [--relay <url>] [--skill <id>] [--task-type <type>] [--did <did>] [--allow-private-relay]';
// Validate option names and required values before identities or stores are opened.
function checkNetworkOptions(command: string, parsed: Map<string, string | true>): void {
  const boolean = new Set([
    '--tty-approval',
    '--require-isolated-execution',
    '--no-connect',
    '--quiet-approval-warning',
    '--also-requester',
    '--allow-private-relay',
    '--yes',
    '--auto-accept',
    '--auto-approve',
    '--once',
    '--publish',
    '--preview',
    '--verbose',
    '--allow-local-pc',
  ]);
  const timeouts = [
    '--execution-timeout-ms',
    '--task-timeout-ms',
    '--wait-timeout-ms',
    '--connect-timeout-ms',
    '--transport-idle-timeout-ms',
    '--heartbeat-interval-ms',
  ];
  const options: Record<string, string[]> = {
    invite: ['--name', '--expires-in'],
    discover: ['--skill', '--task-type', '--did'],
    relay: [
      '--allow-local-pc',
      '--port',
      '--host',
      '--notification-key',
      '--notification-ttl-ms',
      '--envelope-ttl-ms',
      '--max-queue-size',
      '--max-queue-bytes',
      '--max-envelope-bytes',
      '--max-envelopes-per-sender',
      '--wake-command',
      '--wake-relay',
      '--wake-max-attempts',
      '--wake-retry-base-ms',
      '--wake-timeout-ms',
    ],
    worker: [
      '--tty-approval',
      '--notify',
      '--share',
      '--also-requester',
      '--requester-auto-accept',
      '--allow-local-pc',
      ...timeouts,
      '--adapter',
      '--cmd',
      '--model',
      '--endpoint',
      '--name',
      '--invite-ttl',
      '--invite-output',
      '--contacts',
      '--allowed-peer',
      '--allow-requester',
      '--allow-task-type',
      '--skill',
      '--task-type',
      '--max-input-tokens',
      '--max-output-tokens',
      '--max-tool-invocations',
      '--max-wall-clock-seconds',
      '--max-concurrent-tasks',
      '--max-requests-per-minute',
      '--max-tasks-per-day',
      '--wake-channel',
      '--audit',
      '--audit-interruption-format',
      '--inbox',
      '--on-receive',
      '--yes',
      '--auto-accept',
      '--auto-approve',
      '--once',
      '--publish',
      '--preview',
      '--verbose',
    ],
    delegate: [
      '--require-isolated-execution',
      '--no-connect',
      '--quiet-approval-warning',
      ...timeouts,
      '--to',
      '--invite',
      '--peer-ref',
      '--discover',
      '--task-type',
      '--title',
      '--description',
      '--input',
      '--input-file',
      '--output-schema',
      '--save-contact',
      '--contacts',
      '--audit',
      '--out',
      '--yes',
      '--auto-accept',
      '--auto-approve',
      '--verbose',
    ],
  };
  const known = new Set([
    '--key',
    '--relay',
    '--allow-private-relay',
    '--relay-auth-retries',
    '--relay-auth-recovery-timeout-ms',
    ...options[command],
  ]);
  for (const [name, value] of parsed) {
    if (!known.has(name)) throw new Error('Unknown option: ' + name);
    if (name === '--require-isolated-execution' && value !== true)
      throw new Error(
        'INVALID_REQUIRE_ISOLATED_EXECUTION: pass --require-isolated-execution without a value',
      );
    if (name === '--no-connect' && value !== true)
      throw new Error('INVALID_NO_CONNECT: pass --no-connect without a value');
    if (name === '--allow-local-pc' && value !== true)
      throw new Error('INVALID_ALLOW_LOCAL_PC: pass --allow-local-pc without a value');
    if (!boolean.has(name) && typeof value !== 'string') throw new Error('Missing ' + name);
  }
  if (command === 'worker' || command === 'delegate') sessionTimeouts(parsed);
  if (command === 'worker') {
    if (parsed.has('--also-requester') && parsed.get('--also-requester') !== true)
      throw new Error('INVALID_ALSO_REQUESTER');
    if (
      parsed.has('--requester-auto-accept') &&
      (!parsed.has('--also-requester') ||
        !['read-only', 'write'].includes(text(parsed, 'requester-auto-accept')))
    )
      throw new Error(
        'INVALID_REQUESTER_AUTO_ACCEPT: requires --also-requester and read-only|write',
      );
    if (parsed.has('--also-requester') && parsed.has('--key'))
      throw new Error('CONFLICTING_REQUESTER_LISTENER_OPTIONS');
    optionalCount(parsed, 'max-tasks-per-day');
    if (
      parsed.has('--audit-interruption-format') &&
      parsed.get('--audit-interruption-format') !== '1'
    )
      throw new Error('UNSUPPORTED_AUDIT_INTERRUPTION_FORMAT');
  }
}
const TIMEOUT_HELP = `Timeout options (positive integer milliseconds):
  --execution-timeout-ms <n>       Execution/AI-step wall-clock limit; delegate proposes this budget (default: 60000).
  --task-timeout-ms <n>            Overall task, including approvals and settlement (default: 600000).
  --wait-timeout-ms <n>            Each peer/owner approval wait phase (default: 600000).
  --connect-timeout-ms <n>         Relay connection/request timeout (default: 45000).
  --transport-idle-timeout-ms <n>  Authenticated peer idle watchdog during execution (default: 90000).
  --heartbeat-interval-ms <n>      Worker liveness interval (default: 15000).
Worker execution limit defaults to the agreed budget. Heartbeats do not renew task or execution deadlines.`;
const REVIEW_HELP = `
  --input-file <path>            Delegate: JSON object, or text/diff wrapped as { "diff": contents }.
                                 Use exactly one of --input <json> and --input-file.
  --to <invite|link|did|alias|workerRef>  Delegate: resolves local connection aliases, invitation links and saved invitation references.
  --invite <invite|link|did|alias|workerRef>  Delegate: invitation selector; bypasses connection-alias resolution. Combined target values must match.
  --no-connect                  Delegate: one-off send; do not record an importer-side connection.
  --peer-ref <peerRef>          Delegate: role-neutral alias of --to; values must match if combined.
  --name <text>                 Worker: display name in the signed agent card.
  --invite-ttl <seconds>          Worker invite lifetime (default: 86400 / 24h; range: 1–2592000).
                                 Startup prints both the token and a ready-to-share HTTPS link.
  --invite-output <destination>  Worker: stdout (default), none, file:<path>, or fd:<n> (POSIX only, n > 2).
                                 File: unused path in an existing private directory; token + newline.
                                 FD: inherited pipe/socket or private file; remains open. No stdout copy.
                                 Stderr invite_ready JSON contains metadata only in every mode.
  --audit-interruption-format 1  Worker-only PROPOSE interruption terminals (default: 1); requires updated audit readers.
  --tty-approval              Explicitly use legacy terminal approval instead of passkey links.
  --notify <command|URL>       Send content-free JSON worker events to command stdin or a webhook; off by default.
  --allow-local-pc              Required for local adapters (including sandbox), --on-receive and local command --notify.
                                 Explicit opt-in only; never auto-approves tasks.
  --verbose                     Full approval JSON instead of concise summaries (default: off).
Claude/Codex workers require a host ANTHROPIC_API_KEY / OPENAI_API_KEY.
With --tty-approval and interactive stdin/stderr, workers display the full validated task as literal JSON before the live owner approval prompt.
Use tasks list/show/approve/reject for individual terminal held attempts; connection consent stays on connections.
Use config auto-accept [off | invited|connected|anyone read-only|write] for automatic admission.
Default: read-only from connected peers. Other limited tasks need inspection and live owner approval.
Task HOME is fresh: host CLI login directories are not exposed. --cmd overrides manage their own authentication.`;
function allowRequesterDids(parsed: Map<string, string | true>): string[] {
  const raw = parsed.get('--allow-requester');
  if (raw === undefined) return [];
  if (typeof raw !== 'string') throw new Error('Missing --allow-requester');
  const dids = raw
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  if (dids.length === 0) throw new Error('Missing --allow-requester');
  return dids;
}
function workerAcceptance(parsed: Map<string, string | true>): WorkerAcceptancePolicy {
  return {
    allowedRequesterDids: allowRequesterDids(parsed),
    maxInputTokens: optionalCount(parsed, 'max-input-tokens'),
    maxOutputTokens: optionalCount(parsed, 'max-output-tokens'),
    maxToolInvocations: optionalCount(parsed, 'max-tool-invocations'),
    maxWallClockSeconds: optionalCount(parsed, 'max-wall-clock-seconds'),
    maxConcurrentTasks: optionalCount(parsed, 'max-concurrent-tasks'),
    maxTasksPerRequesterPerMinute: optionalCount(parsed, 'max-requests-per-minute'),
    publishToRegistry: parsed.has('--publish'),
  };
}

export async function networkCommand(
  command: string,
  args: string[],
  application: {
    identityOptions?: InviteStoreOptions;
    fetch?: typeof fetch;
    pendingRequest?: DelegateOptions;
    pendingRelayUrl?: string;
    transportFactory?: (url: string, owner: KeyPair) => RelayTransport;
    onDelegated?: () => void;
    connectionReview?: (summary: string) => Promise<boolean>;
  } = {},
): Promise<void> {
  if (command === 'worker' && ['migrate', 'revoke-delegate'].includes(args[0]))
    return workerIdentityCommand(args[0], args.slice(1), application.identityOptions);
  if (args.includes('--help') || args.includes('-h')) {
    if (command === 'invite') {
      if (['open', 'share', 'request-reissue', 'reissue'].includes(args[0]))
        return inviteShareCommand(args[0], args.slice(1), application.identityOptions);
      console.log(SHORT_INVITE_USAGE + '\n' + INVITE_USAGE);
      return;
    }
    if (command === 'discover') {
      console.log(DISCOVER_USAGE);
      return;
    }
    console.log(
      command === 'relay'
        ? RELAY_USAGE +
            '\n\n' +
            `Relay notification options:
  --tty-approval              Explicitly use legacy terminal approval instead of passkey links.
  --notify <command|URL>       Send content-free JSON worker events to command stdin or a webhook; off by default.
  --allow-local-pc              Required for --wake-command; worker local command --notify also requires it. Does not approve tasks.
  --wake-command <command>       Opt-in wake hook, signed routing JSON on stdin (default: off).
  --wake-relay <url>             Advertised relay URL; required with --wake-command.
  --wake-max-attempts <n>        Maximum wake attempts (default: 5).
  --wake-retry-base-ms <n>       Exponential retry base, capped at 60000ms (default: 1000).
  --wake-timeout-ms <n>          Per-attempt timeout (default: 5000).
  --notification-key <file>      Persistent signing key (default: ephemeral local identity).
  --notification-ttl-ms <n>      Wake registration/dedup and expiry notice retention (default: 3600000).
  --envelope-ttl-ms <n>          Undelivered envelope TTL (default: 86400000).
  --max-queue-size <n>           Queued envelopes per recipient (default: 256).
  --max-queue-bytes <n>          Queued JSON bytes per recipient (default: 4194304).
  --max-envelope-bytes <n>       Signed envelope JSON bytes (default: 262144).
  --max-envelopes-per-sender <n> Queued envelopes per sender and recipient (default: queue size).`
        : (command === 'delegate'
            ? DELEGATE_USAGE +
              '\nWith stdin and stderr on a terminal, review the recipient, title and combined size of the input, description and output schema before sending. Declining either the send or connection prompt cancels delegation. --auto-approve skips send and final verification prompts. A connection prompt still requires your answer. Noninteractive delegation requires --auto-approve.' +
              '\nstdin と stderr が端末の場合、送信前に宛先・題名・入力と説明と出力スキーマを合わせたサイズを確認します。送信確認か接続確認を断ると依頼を中止します。--auto-approve は送信確認と最終検収を省きます。接続確認には回答が必要です。非対話環境では --auto-approve が必要です。'
            : WORKER_USAGE + WORKER_IDENTITY_HELP) +
            '\n\n' +
            TIMEOUT_HELP +
            '\n' +
            RELAY_AUTH_HELP +
            REVIEW_HELP +
            `
  --allowed-peer <did>          Worker: hard peer perimeter (repeatable/comma-separated).
  --also-requester             Explicitly listen on an existing unmigrated requester key too; automatic acceptance is off there.
  --requester-auto-accept read-only|write  With --also-requester, explicitly accept that work from connected peers only.
  requests list|show|approve|discard|deny  Local review; approve records limited connection consent.
  tasks list|show|approve|reject  Individual terminal held-task review; fresh tasks need live owner approval.
  --quiet-approval-warning      Delegate: suppress advisory peer-approval stderr; result JSON retains the warning.
  connections list|alias|allow|disallow|request|approve|reject|withdraw|disconnect|block|unblock|confirm-invite|prior-approved|connect-prior|sync
                                 Separate human connection consent; tasks use their own inspection and live approval.
  --allow-task-type <type>       Repeatable/comma-separated advertised task types.
  --wake-channel <name>          Worker: register an operator channel on startup (default: off).
                                 The local relay CLI provides channel "default".`,
    );
    return;
  }
  if (
    args.some(
      (a) =>
        a === '--open' ||
        a.startsWith('--open=') ||
        a === '--access-mode' ||
        a.startsWith('--open-') ||
        a.startsWith('--access-mode=') ||
        a === '--allow-any-requester' ||
        a.startsWith('--allow-any-requester='),
    )
  )
    throw new Error(
      'ACCESS_MODE_REMOVED: Use connections; replace old budget flags with --max-input-tokens, --max-output-tokens, --max-tool-invocations, --max-wall-clock-seconds, --allow-task-type and --max-requests-per-minute.',
    );
  if (command === 'delegate' && args.length === 0 && !application.pendingRequest)
    throw new Error(DELEGATE_USAGE);
  const sub = ['relay', 'worker', 'invite'].includes(command) ? args.shift() : undefined;
  if (command === 'worker' && sub === 'public') {
    const index = args.indexOf('--settings');
    if (index < 0 || !args[index + 1]) throw new Error('Missing --settings');
    const settings = JSON.parse(readFileSync(args[index + 1], 'utf8'));
    args.splice(index, 2);
    if (
      args.some(
        (a) =>
          [
            '--open',
            '--publish',
            '--auto-accept',
            '--auto-approve',
            '--yes',
            '--allow-any-requester',
            '--access-mode',
          ].includes(a) ||
          a.startsWith('--open-') ||
          a === '--max-tasks-per-day',
      )
    )
      throw new Error('CONFLICTING_PUBLIC_SETTINGS');
    const generated = publicSettingsFlags(settings);
    for (const flag of [
      '--max-input-tokens',
      '--max-output-tokens',
      '--max-tool-invocations',
      '--max-wall-clock-seconds',
      '--max-requests-per-minute',
    ]) {
      const existing = args.indexOf(flag),
        setting = generated.indexOf(flag);
      if (existing >= 0 && setting >= 0) {
        generated[setting + 1] = String(
          Math.min(Number(args[existing + 1]), Number(generated[setting + 1])),
        );
        args.splice(existing, 2);
      }
    }
    return networkCommand('worker', ['start', ...args, ...generated], application);
  }
  if (command === 'invite' && sub === 'links') return inviteLinksCommand(args, application);
  if (command === 'invite' && sub === 'create') return createInviteCommand(args, application);
  if (command === 'invite' && sub !== 'create')
    return inviteShareCommand(sub ?? '', args, application.identityOptions);
  if ((command === 'relay' || command === 'worker') && sub !== 'start')
    throw new Error(command === 'worker' ? WORKER_USAGE : RELAY_USAGE);
  const f = flags(args);
  const inviteOutput =
    command === 'worker' ? parseInviteOutput(f.get('--invite-output')) : undefined;
  const authRecovery = relayAuthOptions(f);
  checkNetworkOptions(command, f);
  const needsLocalPc =
    (command === 'worker' &&
      (['sandbox', 'command', 'claude', 'codex'].includes(text(f, 'adapter', 'sandbox')) ||
        f.has('--on-receive') ||
        isLocalNotificationTarget(f.has('--notify') ? text(f, 'notify') : undefined))) ||
    (command === 'relay' && f.has('--wake-command'));
  if (command === 'worker' && needsLocalPc)
    requireNonRootLocalExecution(
      !['sandbox', 'command', 'claude', 'codex'].includes(text(f, 'adapter', 'sandbox')),
    );
  if (needsLocalPc)
    await ensureLocalPcOptIn(f.get('--allow-local-pc'), application.identityOptions);
  if (command === 'delegate' && f.has('--peer-ref')) {
    const peerRef = text(f, 'peer-ref');
    if (f.has('--to') && text(f, 'to') !== peerRef)
      throw new Error('CONFLICTING_TARGET_OPTIONS: --to and --peer-ref must match');
    f.set('--to', peerRef);
  }
  if (command === 'delegate' && f.has('--invite')) {
    const invite = text(f, 'invite');
    if (f.has('--to') && text(f, 'to') !== invite)
      throw new Error('CONFLICTING_TARGET_OPTIONS: --to and --invite must match');
    f.set('--to', invite);
  }
  const allowPrivateRelay = f.has('--allow-private-relay');
  if (command === 'relay') {
    const port = Number(text(f, 'port', '8787'));
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('INVALID_PORT');
    if (needsLocalPc || f.has('--allow-local-pc')) process.stderr.write(LOCAL_PC_WARNING + '\n');
    const relay = await startLocalRelay({
      port,
      host: text(f, 'host', '127.0.0.1'),
      relayOptions: {
        envelopeTtlMs: optionalCount(f, 'envelope-ttl-ms'),
        maxQueueSize: optionalCount(f, 'max-queue-size'),
        maxQueueBytesPerRecipient: optionalCount(f, 'max-queue-bytes'),
        maxEnvelopeBytes: optionalCount(f, 'max-envelope-bytes'),
        maxEnvelopesPerSender: optionalCount(f, 'max-envelopes-per-sender'),
        notificationTtlMs: optionalCount(f, 'notification-ttl-ms'),
        notificationKey: f.has('--notification-key')
          ? (JSON.parse(readFileSync(text(f, 'notification-key'), 'utf8')) as KeyPair)
          : undefined,
        ...(f.has('--wake-command')
          ? {
              wake: {
                relay: text(f, 'wake-relay'),
                channels: { default: createWakeHook(text(f, 'wake-command')) },
                maxAttempts: optionalCount(f, 'wake-max-attempts'),
                retryBaseMs: optionalCount(f, 'wake-retry-base-ms'),
                timeoutMs: optionalCount(f, 'wake-timeout-ms'),
              },
            }
          : {}),
      },
    });
    console.log(literalJson({ relay: relay.url }));
    await new Promise<void>((resolve) => {
      const stop = () => resolve();
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
    });
    await relay.close();
    return;
  }
  const { relays: fallbackCandidates } = readApplicationConfig({
    ...application.identityOptions,
    allowPrivateRelay,
  });
  const selectedRelay = (inviteRelay?: string) =>
    selectApplicationRelay({
      configured: f.has('--relay') ? text(f, 'relay') : undefined,
      inviteRelay,
      fallbackCandidates,
      allowPrivateRelay,
    }).relay as string;
  if (command === 'discover') {
    const client = new HttpRelayClient(selectedRelay(), application.fetch ?? fetch, undefined, {
      allowPrivateRelay,
    });
    console.log(
      literalJson(
        discoverAgentCards(await client.discover(), {
          ...(f.has('--skill') ? { skillId: text(f, 'skill') } : {}),
          ...(f.has('--task-type') ? { taskType: text(f, 'task-type') } : {}),
          ...(f.has('--did') ? { did: text(f, 'did') } : {}),
        }),
        null,
        2,
      ),
    );
    return;
  }
  const getKey = () =>
    resolveStoredIdentity(command === 'delegate' ? 'requester' : 'worker', {
      ...application.identityOptions,
      explicitKeyPath: f.has('--key') ? text(f, 'key') : undefined,
    });
  const automatic = ['yes', 'auto-accept', 'auto-approve'].some((name) => f.has('--' + name));
  if (command === 'worker') {
    const notifier = createEventNotifier(f.has('--notify') ? text(f, 'notify') : undefined, {
      fetch: application.fetch,
      onError: (code) => console.error(literalJson({ event: 'notification_failed', code })),
    });
    const onInboxRecord = f.has('--on-receive')
      ? createReceiveHook(text(f, 'on-receive'))
      : undefined;
    if (onInboxRecord && !f.has('--inbox')) throw new Error('--on-receive requires --inbox');
    const shareMode = text(f, 'share', 'link');
    if (!['link', 'token'].includes(shareMode)) throw new Error('INVALID_INVITE_SHARE');
    const adapterName = text(f, 'adapter', 'sandbox');
    const inviteTtl = optionalCount(f, 'invite-ttl') ?? 86400;
    if (inviteTtl > 2592000) throw new Error('INVALID_INVITE_TTL: expected 1–2592000 seconds');
    const acceptance = workerAcceptance(f);
    const allowedTaskTypes = f.has('--allow-task-type')
      ? [
          ...new Set(
            text(f, 'allow-task-type')
              .split(',')
              .map((value) => value.trim()),
          ),
        ]
      : undefined;
    if (allowedTaskTypes?.some((value) => !value)) throw new Error('INVALID_ALLOW_TASK_TYPE');
    if (
      allowedTaskTypes &&
      f.has('--task-type') &&
      !allowedTaskTypes.includes(text(f, 'task-type'))
    )
      throw new Error('CONFLICTING_TASK_TYPE');
    let adapter: AgentAdapter;
    switch (adapterName) {
      case 'command':
        adapter = new CommandAgentAdapter({ command: text(f, 'cmd') });
        break;
      case 'claude':
        adapter = new ClaudeCodeAdapter(f.has('--cmd') ? { command: text(f, 'cmd') } : {});
        break;
      case 'codex':
        adapter = new CodexCliAdapter(f.has('--cmd') ? { command: text(f, 'cmd') } : {});
        break;
      case 'openai':
        adapter = new OpenAICompatibleAdapter({
          model: text(f, 'model', 'gpt-4o-mini'),
          ...(f.has('--endpoint') ? { endpoint: text(f, 'endpoint') } : {}),
        });
        break;
      case 'sandbox':
        adapter = new SandboxAgentAdapter(text(f, 'cmd', 'return input;'));
        break;
      default:
        throw new Error('UNKNOWN_ADAPTER');
    }
    if (f.has('--skill') || f.has('--task-type')) {
      const skillId = text(f, 'skill', adapter.skills[0]?.id ?? 'json-task');
      adapter.skills = [
        {
          id: skillId,
          name: skillId,
          ...(f.has('--task-type') ? { taskTypes: [text(f, 'task-type')] } : {}),
        },
      ];
    }
    if (allowedTaskTypes)
      adapter.skills = adapter.skills.map((skill) => ({ ...skill, taskTypes: allowedTaskTypes }));
    const relayUrl = selectedRelay();
    const delegated = !f.has('--key')
      ? await delegatedWorkerIdentity(application.identityOptions)
      : undefined;
    if (delegated && f.has('--also-requester')) throw new Error('REQUESTER_LISTENER_ALREADY_OWNER');
    const makeWorker = (key: KeyPair, agentKey?: KeyPair, suffix?: 'legacy' | 'requester') => {
      const requesterListener = suffix === 'requester';
      const listenerAutomatic = requesterListener ? f.has('--requester-auto-accept') : automatic;
      const contactFile = f.has('--contacts') ? text(f, 'contacts') : contactsPath();
      const localAcceptance = { ...acceptance };
      const explicitAcceptance = { ...localAcceptance };
      localAcceptance.allowedRequesterDids = [
        ...new Set([
          ...(localAcceptance.allowedRequesterDids ?? []),
          ...loadContacts(contactFile, key.did)
            .filter((c) => c.allow && !c.revoked)
            .map((c) => c.ownerDid),
        ]),
      ];
      const intakeStore = new WorkerTrustStore(key, {
        path: workerIntakePath(key.did, application.identityOptions),
        fs: application.identityOptions?.fs,
        platform: application.identityOptions?.platform,
      });
      const autoAccept = requesterListener
        ? autoAcceptPolicy({
            version: 1,
            enabled: listenerAutomatic,
            from: 'connected',
            work: f.get('--requester-auto-accept') ?? 'read-only',
            limits: {},
          })
        : autoAcceptPolicy(
            readApplicationConfig({ ...application.identityOptions, allowPrivateRelay: true })
              .autoAccept,
          );
      if (listenerAutomatic && !autoAccept.enabled)
        console.error(
          'AUTO_ACCEPT_SETTINGS_CONFLICT: --auto-accept does not override the disabled owner rule; use config auto-accept to change that rule.',
        );
      if (
        autoAccept.enabled &&
        autoAccept.work === 'read-only' &&
        adapter.taskAccess !== 'read-only'
      )
        console.error(
          'AUTO_ACCEPT_ADAPTER_MISMATCH: this adapter is not read-only; tasks require owner approval.',
        );
      if (adapterName === 'claude' || adapterName === 'codex')
        assertCliAuthentication(adapterName, f.has('--cmd') ? { command: text(f, 'cmd') } : {});
      const workerRelay = new HttpRelayClient(relayUrl, application.fetch ?? fetch, key, {
        allowPrivateRelay,
        ...authRecovery,
        requestTimeoutMs: optionalCount(f, 'connect-timeout-ms'),
      });
      const approvalBroker = f.has('--tty-approval')
        ? undefined
        : new PasskeyApprovalBroker(key, {
            ...application.identityOptions,
            relay: relayUrl,
            fetch: application.fetch,
            allowPrivateRelay,
            ...(adapterName === 'openai'
              ? {
                  paid: {
                    model: f.has('--endpoint') ? '' : (adapter.billingModel ?? ''),
                    maxMonthlyUsd: autoAccept.limits.maxMonthlyUsd,
                  },
                }
              : {}),
            onEnrollment: (state) => {
              if (!state.registered)
                console.error(literalJson({ event: 'passkey_required', ...state }));
            },
            onRegistered: (credentialId) => {
              console.error(
                literalJson({
                  event: 'passkey_registered',
                  credentialId,
                  workerDid: agentKey?.did ?? key.did,
                }),
              );
              notifier.emit({
                event: 'passkey_registered',
                timestamp: new Date().toISOString(),
                workerDid: agentKey?.did ?? key.did,
              });
            },
            onLink: (link) => {
              console.error(
                literalJson({
                  event: 'approval_needed',
                  approvalId: link.id,
                  taskId: link.taskId,
                  expiresAt: link.expiresAt,
                  kind: link.kind,
                }),
              );
              notifier.emit({
                event: 'approval_needed',
                timestamp: new Date().toISOString(),
                workerDid: agentKey?.did ?? key.did,
                taskId: link.taskId,
                held: true,
              });
            },
          });
      const remoteApproval = approvalBroker
        ? contactsApproval(
            contactFile,
            key,
            false,
            explicitAcceptance,
            new PasskeyApprovalProvider(approvalBroker),
          )
        : undefined;
      const worker = new WorkerNode({
        revocation: linkRevocations(key, application.identityOptions),
        ...authRecovery,
        ...(f.has('--max-tasks-per-day')
          ? {
              dailyLimit: {
                path: join(dirname(contactsPath()), 'daily-tasks.json'),
                maxTasks: optionalCount(f, 'max-tasks-per-day')!,
              },
            }
          : {}),
        intakeStore,
        ...(f.has('--allowed-peer')
          ? {
              allowedPeerDids: text(f, 'allowed-peer')
                .split(',')
                .map((d) => d.trim())
                .filter(Boolean),
            }
          : {}),
        adapterKind: LLM_ADAPTERS.has(adapterName) ? 'llm' : 'non-llm',
        automaticApproval: listenerAutomatic,
        autoAccept,
        ownerApprovalProvider:
          remoteApproval ??
          (process.stdin.isTTY && process.stderr.isTTY
            ? contactsApproval(
                contactFile,
                key,
                false,
                explicitAcceptance,
                approval(key, false, undefined, f.has('--verbose')),
              )
            : undefined),
        checkPeer: (did) => {
          if (agentKey) delegated!.assertActive();
          const contact = loadContacts(contactFile, key.did).find((c) => c.ownerDid === did);
          if (contact?.revoked) throw new Error('CONTACT_REVOKED');
          if (listenerAutomatic && contact && !contact.allow)
            throw new Error('CONTACT_NOT_ALLOWED');
          if (contact?.allow) return 'trusted';
        },
        identityOptions: application.identityOptions ?? {},
        deliveryOptions: {
          identityOptions: application.identityOptions,
          resolveTransport: (url) => {
            if (normalizeRelayUrl(url) !== normalizeRelayUrl(relayUrl))
              throw new Error('RELAY_ENDPOINT_MISMATCH');
            return workerRelay;
          },
        },
        heldReview: new HeldRequestReview(key, {
          ...application.identityOptions,
          provider: cliWorkerInspection(
            f.has('--tty-approval') && process.stdin.isTTY && process.stderr.isTTY
              ? (text) =>
                  new Promise<void>((resolve, reject) => {
                    process.stderr.write(text + '\n', (error) =>
                      error ? reject(error) : resolve(),
                    );
                  })
              : undefined,
          ),
        }),
        protocolPeers: new ProtocolPeerStore(key, application.identityOptions),
        connectionReview: connectionHumanReview(undefined, 'worker'),
        onConnectionEvent: (event) => {
          console.error(literalJson(event));
          notifier.emit({
            event: 'new_connection',
            timestamp: new Date().toISOString(),
            workerDid: agentKey?.did ?? key.did,
            peerOwnerDid: event.peerOwnerDid,
          });
        },
        ...sessionTimeouts(f),
        owner: key,
        agentKey,
        acceptOwnerAgent: !!agentKey,
        relay: workerRelay,
        inviteTtlSeconds: inviteTtl,
        relayUrl,
        adapter,
        name: text(f, 'name', adapter.name),
        approvalProvider:
          remoteApproval ??
          contactsApproval(
            contactFile,
            key,
            false,
            explicitAcceptance,
            approval(key, false, undefined, f.has('--verbose')),
          ),
        auditPath: f.has('--audit')
          ? suffix
            ? text(f, 'audit').replace(/(?:\.jsonl)?$/, '.' + suffix + '.jsonl')
            : text(f, 'audit')
          : undefined,
        auditInterruptionFormat: 1,
        inboxPath: f.has('--inbox')
          ? suffix
            ? text(f, 'inbox').replace(/(?:\.jsonl)?$/, '.' + suffix + '.jsonl')
            : text(f, 'inbox')
          : undefined,
        onInboxRecord,
        onStatus: (status, error) => emitWorkerJson({ status, error }),
        onEvent: (event, taskId, error) => {
          emitWorkerJson({
            event,
            taskId,
            code: error?.code,
            detail: error?.detail,
            phase: error?.phase,
            reason: (error as { reason?: string } | undefined)?.reason,
          });
          const notification =
            event === 'TASK_RECEIVED'
              ? 'task_received'
              : event === 'APPROVAL_NEEDED' || error?.code === 'PENDING_OWNER_APPROVAL'
                ? 'approval_needed'
                : event === 'SETTLED'
                  ? 'completed'
                  : undefined;
          if (notification)
            notifier.emit({
              event: notification,
              timestamp: new Date().toISOString(),
              workerDid: agentKey?.did ?? key.did,
              taskId,
              status: event,
              ...(notification === 'approval_needed'
                ? { held: error?.code === 'PENDING_OWNER_APPROVAL' }
                : {}),
              ...(error?.code ? { code: error.code } : {}),
            });
        },
        ...localAcceptance,
        allowPrivateRelay,
      });
      return { worker, workerRelay };
    };
    const key = delegated?.owner ?? (await getKey());
    const { worker, workerRelay } = makeWorker(key, delegated?.agentKey);
    const legacyKey = delegated?.legacyKey;
    const legacy =
      legacyKey && legacyKey.did !== key.did
        ? makeWorker(legacyKey, undefined, 'legacy')
        : undefined;
    if (f.has('--preview')) {
      console.log(
        literalJson(
          publicProfileSummary(
            worker.agentCard,
            acceptance.maxTasksPerRequesterPerMinute,
            optionalCount(f, 'max-tasks-per-day'),
            automatic,
            {
              maxInputTokens: acceptance.maxInputTokens,
              maxOutputTokens: acceptance.maxOutputTokens,
              maxToolInvocations: acceptance.maxToolInvocations,
              maxWallClockSeconds: acceptance.maxWallClockSeconds,
            },
          ),
          null,
          2,
        ),
      );
      return;
    }
    // A separate requester inbox is an explicit opt-in, never inferred from key existence.
    const requesterKey = f.has('--also-requester')
      ? (await inspectStoredIdentity('requester', application.identityOptions)).key
      : undefined;
    if (f.has('--also-requester') && !requesterKey) throw new Error('REQUESTER_IDENTITY_REQUIRED');
    const reciprocal =
      requesterKey && requesterKey.did !== key.did
        ? makeWorker(requesterKey, undefined, 'requester')
        : undefined;
    const listeners = [worker, legacy?.worker, reciprocal?.worker].filter(
      (node): node is WorkerNode => !!node,
    );
    if (needsLocalPc || f.has('--allow-local-pc')) {
      const isolation =
        adapterName === 'sandbox'
          ? 'task_policy_dependent (determined at execution; hooks use host_adapter)'
          : ['command', 'claude', 'codex'].includes(adapterName)
            ? 'workspace_process'
            : 'host_http_adapter';
      process.stderr.write(
        localPcWarning(isolation) +
          (f.has('--on-receive') ? ' Receive hooks use host_adapter.' : '') +
          '\n',
      );
      auditLocalPcOptIn(
        (f.has('--audit')
          ? text(f, 'audit')
          : workerIntakePath(key.did, application.identityOptions)) + '.events.jsonl',
        key,
        !f.has('--audit'),
        isolation,
        f.has('--on-receive'),
      );
    }
    if (f.has('--wake-channel')) await workerRelay.registerWake(key.did, text(f, 'wake-channel'));
    if (acceptance.publishToRegistry) await worker.register();
    const token = worker.invite(inviteTtl);
    const invite = parseAndVerifyInviteToken(token, Date.now(), { allowPrivateRelay });
    let shared =
      shareMode === 'link'
        ? await shareInvite(token, key, {
            ...application.identityOptions,
            fetch: application.fetch,
            fallback: true,
            relayPolicy: { allowPrivateRelay },
          })
        : undefined;
    deliverInvite(inviteOutput!, shared?.link ?? token, !!shared);
    if (shared?.warning) console.error(terminalText(shared.warning));
    if (shared) console.error(literalJson({ verificationNumber: shared.verificationNumber }));
    printShareMessage(
      inviteOutput!,
      invite.agentCard.payload.name,
      shared?.link ?? 'https://sealbridge.app/i#' + token,
      shared?.expiresAt ??
        new Date(
          Math.min(Date.parse(invite.expiresAt), Date.parse(invite.agentCard.payload.expiresAt)),
        ).toISOString(),
      1,
    );
    let refreshing = false;
    const rotation = shared?.linkRef
      ? setInterval(() => {
          if (refreshing) return;
          refreshing = true;
          void (async () => {
            if (
              !shared ||
              !(await sharedInviteConsumed(shared, key, {
                fetch: application.fetch,
                allowPrivateRelay,
              }))
            )
              return;
            const next = await shareInvite(worker.invite(inviteTtl), key, {
              ...application.identityOptions,
              fetch: application.fetch,
              fallback: true,
              relayPolicy: { allowPrivateRelay },
            });
            const output =
              inviteOutput!.kind === 'file'
                ? {
                    kind: 'file' as const,
                    path: inviteOutput!.path + '.' + (next.linkRef ?? Date.now()),
                  }
                : inviteOutput!;
            deliverInvite(output, next.link, true);
            if (next.warning) console.error(terminalText(next.warning));
            printShareMessage(output, invite.agentCard.payload.name, next.link, next.expiresAt, 1);
            shared = next;
            console.error(
              literalJson({
                event: 'invite_refreshed',
                verificationNumber: next.verificationNumber,
                expiresAt: next.expiresAt,
                ...(output.kind === 'file' ? { outputFile: output.path } : {}),
              }),
            );
          })()
            .catch(() => emitWorkerJson({ event: 'INVITE_REFRESH_FAILED' }))
            .finally(() => {
              refreshing = false;
            });
        }, 5000)
      : undefined;
    rotation?.unref();
    emitWorkerJson({
      event: 'invite_ready',
      inviteDigest: inviteDigest(token),
      expiresAt: invite.expiresAt,
      workerDid: invite.agentDid,
      relay: relayUrl,
    });
    const stop = () => {
      for (const node of listeners) node.stop();
    };
    let stoppedBySignal = false;
    const stopFromSignal = () => {
      stoppedBySignal = true;
      stop();
    };
    process.once('SIGINT', stopFromSignal);
    process.once('SIGTERM', stopFromSignal);
    try {
      for (const node of listeners) await node.startDelivery();
      if (listeners.length > 1) {
        const run = (node: WorkerNode) => node.start({ once: f.has('--once') }).finally(stop);
        const results = await Promise.allSettled(listeners.map(run));
        const failure = results.find((r) => r.status === 'rejected');
        if (failure?.status === 'rejected') throw failure.reason;
      } else await worker.start({ once: f.has('--once') });
    } catch (error) {
      if (stoppedBySignal) return;
      if (!f.has('--once'))
        emitWorkerJson({
          event: 'WORKER_EXIT',
          status: 'unavailable',
          code: 'WORKER_TERMINAL',
          error,
        });
      throw error;
    } finally {
      if (rotation) clearInterval(rotation);
      await notifier.drain();
      if (listeners.length > 1) stop();
      for (const node of listeners) node.stopDelivery();
      process.removeListener('SIGINT', stopFromSignal);
      process.removeListener('SIGTERM', stopFromSignal);
    }
    return;
  }
  if (command === 'delegate') {
    if (f.has('--input') && f.has('--input-file'))
      throw new Error('INVALID_INPUT_OPTIONS: use exactly one of --input and --input-file');
    const input = application.pendingRequest
      ? application.pendingRequest.input
      : f.has('--input-file')
        ? readTaskInputFile(text(f, 'input-file'))
        : JSON.parse(text(f, 'input'));
    let outputSchema: Schema = {};
    if (f.has('--output-schema')) {
      const value = text(f, 'output-schema');
      outputSchema = JSON.parse(
        value.trim().startsWith('{') ? value : readFileSync(value, 'utf8'),
      ) as Schema;
    }
    const title = application.pendingRequest?.title ?? text(f, 'title');
    const description = application.pendingRequest?.description ?? text(f, 'description');
    const target = application.pendingRequest
      ? (application.pendingRequest.to ?? '')
      : text(f, 'to', f.has('--discover') || f.has('--task-type') ? '' : undefined);
    if (f.has('--save-contact')) text(f, 'to');
    const interactive = !!(process.stdin.isTTY && process.stderr.isTTY);
    if (!automatic && !interactive)
      throw new Error(
        'APPROVAL_REQUIRED: delegate requires stdin/stderr TTY or --auto-approve before sending. 非対話環境では送信前に --auto-approve を明示してください。',
      );
    const connection =
      !f.has('--peer-ref') && !f.has('--invite') && !application.pendingRequest
        ? await connectionTarget(target, {
            ...application.identityOptions,
            explicitKeyPath: f.has('--key') ? text(f, 'key') : undefined,
          })
        : undefined;
    const acceptanceWarning = connection ? connectionAcceptanceWarning() : undefined;
    if (acceptanceWarning && !f.has('--quiet-approval-warning'))
      console.error(acceptanceWarning.message);
    const key = connection?.key ?? (await getKey());
    const workerRef =
      application.pendingRequest?.workerRef ??
      (!connection && target && !isInviteTarget(target) && !target.startsWith('did:')
        ? target
        : undefined);
    const to = await resolveInviteLink(
      connection?.connection.peerOwnerDid ??
        (workerRef
          ? (
              await InviteStore.open(key, {
                ...application.identityOptions,
                relayPolicy: { allowPrivateRelay },
              })
            ).resolve(workerRef).inviteToken
          : target),
      { fetch: application.fetch, relayPolicy: { allowPrivateRelay } },
    );
    const invite = isInviteTarget(to)
      ? parseAndVerifyInviteToken(to, Date.now(), { allowPrivateRelay })
      : undefined;
    const connectionRelay =
      connection && 'relayUrl' in connection.connection
        ? connection.connection.relayUrl
        : undefined;
    const relay = selectedRelay(invite?.relayUrl ?? connectionRelay ?? application.pendingRelayUrl);
    if (f.has('--save-contact'))
      addContact(
        f.has('--contacts') ? text(f, 'contacts') : contactsPath(),
        key,
        text(f, 'to'),
        text(f, 'save-contact'),
        allowPrivateRelay,
      );
    const noticeName =
      connection?.connection.alias ??
      (invite
        ? new ConnectionAliases(key, application.identityOptions).list([
            {
              peerOwnerDid: invite.ownerDid,
              peerDisplayName: invite.agentCard.payload.name,
              state: 'connected' as const,
            },
          ])[0].alias
        : undefined);
    let connectionRecorded: { peerOwnerDid: string; alias: string; message: string } | undefined;
    let connectionRecordWarning:
      { code: string; peerOwnerDid: string; message: string } | undefined;
    const client = new RequesterClient({
      ...authRecovery,
      ...sessionTimeouts(f),
      owner: key,
      identityOptions: application.identityOptions ?? {},
      protocolPeers: new ProtocolPeerStore(key, application.identityOptions),
      connectionReview: f.has('--no-connect')
        ? undefined
        : connectionHumanReview(
            interactive
              ? (summary) =>
                  application.connectionReview?.(summary) ??
                  confirmDelegation(summary, 'Confirm owner decision [y/N]? ')
              : application.connectionReview,
          ),
      connectAcceptedInvite:
        !f.has('--no-connect') &&
        !application.connectionReview &&
        !interactive &&
        !application.pendingRequest,
      onConnectionRecordWarning: (warning) => {
        connectionRecordWarning = warning;
        console.error(literalValue(warning.message));
      },
      onConnectionEvent: (event) => {
        const localName = event.alias ?? noticeName ?? event.peerOwnerDid;
        const renderNotice = (name: string, warning?: string) =>
          (warning ? warning + '\n' : '') +
          'Connection recorded. Work from this peer is not allowed. To allow read-only work, run: ' +
          cliName +
          ' connections allow ' +
          name +
          '\n接続を記録しました。相手からの作業は許可されていません。読み取り専用の作業を許可するには: ' +
          cliName +
          ' connections allow ' +
          name;
        const message = renderNotice(localName, event.aliasWarning?.message);
        connectionRecorded = {
          ...event,
          alias: localName,
          peerOwnerDid: event.peerOwnerDid,
          message,
        };
        console.error(
          renderNotice(
            literalValue(localName),
            event.aliasWarning ? literalValue(event.aliasWarning.message) : undefined,
          ),
        );
      },
      pendingStore: new RequesterPendingStore(key, application.identityOptions),
      pendingRelayUrl: relay,
      deliveryOptions: {
        identityOptions: application.identityOptions,
        resolveTransport: (url, owner) =>
          application.transportFactory?.(url, owner) ??
          new HttpRelayClient(url, application.fetch ?? fetch, owner, {
            allowPrivateRelay,
            ...authRecovery,
            requestTimeoutMs: optionalCount(f, 'connect-timeout-ms'),
          }),
      },
      relay:
        application.transportFactory?.(relay, key) ??
        new HttpRelayClient(relay as string, application.fetch ?? fetch, key, {
          allowPrivateRelay,
          ...authRecovery,
          requestTimeoutMs: optionalCount(f, 'connect-timeout-ms'),
        }),
      approvalProvider: approval(key, automatic, undefined, f.has('--verbose')),
      auditPath: f.has('--audit') ? text(f, 'audit') : undefined,
      allowPrivateRelay,
    });
    await client.startDelivery();
    let result;
    try {
      result = await client.delegate({
        ...sessionTimeouts(f),
        ...(f.has('--discover') || f.has('--task-type')
          ? {
              discover: {
                ...(f.has('--discover') ? { skillId: text(f, 'discover') } : {}),
                ...(f.has('--task-type') ? { taskType: text(f, 'task-type') } : {}),
              },
            }
          : {}),
        title,
        description,
        input,
        outputSchema,
        ...application.pendingRequest,
        ...(f.has('--require-isolated-execution') ? { requireIsolatedExecution: true } : {}),
        beforePropose:
          interactive && !f.has('--auto-approve')
            ? (action) =>
                confirmTaskSend(
                  action,
                  connection?.connection.peerDisplayName ?? invite?.agentCard.payload.name,
                )
            : reportWorkerAutomation,
        to,
        ...(workerRef ? { workerRef } : {}),
        ...Object.fromEntries(
          Object.entries(sessionTimeouts(f)).filter(([, value]) => value !== undefined),
        ),
      });
    } catch (error) {
      if (interactive && error instanceof Error && error.message === 'CONNECTION_CONSENT_REJECTED')
        throw delegateNotSent();
      throw error;
    } finally {
      client.stopDelivery();
    }
    application.onDelegated?.();
    if (f.has('--out'))
      writeFileSync(text(f, 'out'), JSON.stringify(result.deliverable, null, 2) + '\n', {
        flag: 'wx',
        mode: 0o600,
      });
    console.log(
      literalJson({
        taskId: result.taskId,
        state: result.state,
        deliverable: result.deliverable,
        audit: 'VALID',
        ...(invite
          ? {
              peerName: invite.agentCard.payload.name,
              verificationNumber: inviteLinkVerificationNumber(digest(invite)),
            }
          : {}),
        ...(acceptanceWarning ? { acceptanceWarning } : {}),
        ...(connectionRecorded ? { connectionRecorded } : {}),
        ...(connectionRecordWarning ? { connectionRecordWarning } : {}),
      }),
    );
    return;
  }
  throw new Error('UNKNOWN_NETWORK_COMMAND');
}
