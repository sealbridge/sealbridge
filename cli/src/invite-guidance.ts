// SPDX-License-Identifier: Apache-2.0
import type { SavedInvite } from '@acp/runtime';
import { normalizeRelayUrl } from '@acp/runtime';
import { terminalText as coreTerminalText, validateRelayEndpointUrl } from '@acp/core';
import type { InviteOutput } from './invite-output.js';
import { cliName } from './distribution.js';

export function terminalText(value: string): string {
  return coreTerminalText(value);
}

const omitted = {
  en: 'Command omitted because a saved value is not suitable for command guidance. Check the saved invitation settings.',
  ja: '保存値をコマンドの案内に使用できないため、コマンドを省略しました。保存した招待の設定を確認してください。',
};

function guidanceRelay(value: string, allowPrivateRelay: boolean): string | undefined {
  try {
    if (coreTerminalText(value) !== value || /[\s\\]/u.test(value)) return;
    validateRelayEndpointUrl(value, { allowPrivateRelay });
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
    if (url.search || url.hash || (url.port && Number(url.port) < 1)) return;
    if (
      !url.hostname.startsWith('[') &&
      (url.hostname.length > 253 ||
        !url.hostname
          .replace(/\.$/, '')
          .split('.')
          .every((label) => label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label)))
    )
      return;
    if (!/^[\p{L}\p{N} ._~/-]*$/u.test(decodeURIComponent(url.pathname))) return;
    const normalized = normalizeRelayUrl(value);
    validateRelayEndpointUrl(normalized, { allowPrivateRelay });
    return normalized;
  } catch {
    return undefined;
  }
}

/** Presentation only: never resolve identities, contact a relay or run a command. */
export function shareMessage(name: string, link: string, expiresAt: string, maxUses: number) {
  // Keep locally chosen names on one terminal line, including terminal/bidi controls.
  const sender = terminalText(name);
  link = terminalText(link);
  expiresAt = terminalText(expiresAt);
  return {
    en: `${sender} invites you to request a code review from their AI agent (expires ${expiresAt}; use limit: ${maxUses}). After installing Sealbridge, run ${cliName} accept --paste and paste only the link. Send only to the intended recipient: ${link}`,
    ja: `${sender} さんから、AI エージェントにコードレビューを頼める招待です（有効期限: ${expiresAt}・利用上限: ${maxUses} 回）。Sealbridge の導入後に ${cliName} accept --paste を実行し、リンクだけを貼り付けてください。この相手だけに送ってください: ${link}`,
  };
}

/** Do not copy bearer material into redirected diagnostics or alternate output modes. */
export function printShareMessage(
  output: InviteOutput,
  name: string,
  link: string,
  expiresAt: string,
  maxUses: number,
): void {
  if (output.kind !== 'stdout' || !process.stdout.isTTY || !process.stderr.isTTY) return;
  const message = shareMessage(name, link, expiresAt, maxUses);
  console.error(message.en + '\n' + message.ja);
}

export function guidanceCommand(
  args: string[] | undefined,
  platform = process.platform,
): {
  command?: string;
  args?: string[];
  warning?: typeof omitted;
} {
  // Curly quotation marks are shell delimiters on PowerShell too.
  if (
    !args ||
    [cliName, ...args].some(
      (value) =>
        coreTerminalText(value) !== value ||
        /[\u2018-\u201f]/u.test(value) ||
        (platform === 'win32' && value.includes('"')),
    )
  )
    return { warning: omitted };
  const quote = (value: string) =>
    /^[A-Za-z0-9_./:=-]+$/.test(value)
      ? value
      : platform === 'win32'
        ? "'" + value.replace(/'/g, "''") + "'"
        : "'" + value.replace(/'/g, "'\"'\"'") + "'";
  return { command: [cliName, ...args].map(quote).join(' '), args };
}

export function acceptNextSteps(saved: SavedInvite, allowPrivateRelay: boolean) {
  const validAlias = /^(?:[A-Za-z0-9][A-Za-z0-9_-]{0,63}|saved:[a-f0-9]{64})$/.test(saved.alias);
  const validOwnerDid = /^did:key:z[1-9A-HJ-NP-Za-km-z]+$/.test(saved.ownerDid);
  const network = allowPrivateRelay ? ['--allow-private-relay'] : [];
  const relay = guidanceRelay(saved.relayUrl, allowPrivateRelay);
  const worker =
    relay === undefined
      ? undefined
      : ['worker', 'start', '--adapter', 'codex', '--allow-local-pc', '--relay', relay, ...network];
  return {
    notice: {
      en: 'Suggestions only; no commands below were run. Importing does not authorize work. Use the same local account and data directory.',
      ja: '以下は提案だけで、コマンドは実行していません。取り込みは作業を許可しません。同じローカルアカウントとデータディレクトリを使ってください。',
    },
    listInvites: {
      ...guidanceCommand(['invites', 'list']),
      en: 'Check the saved invitation names. The request below uses this invitation’s saved name.',
      ja: '保存した招待名を確認できます。以下の依頼には、この招待の保存名を使います。',
    },
    delegate: {
      ...guidanceCommand(
        validAlias
          ? [
              'delegate',
              '--to',
              saved.alias,
              '--title',
              'Code review',
              '--description',
              'Review this diff',
              '--input-file',
              'changes.diff',
              ...network,
            ]
          : undefined,
      ),
      en: 'Save the diff as changes.diff and run in an interactive terminal. Check the recipient, title and combined size of the input, description and output schema at the send prompt. The recipient’s agent and its model provider will read this content.',
      ja: '差分を changes.diff に保存し、対話端末で実行してください。送信確認で宛先・題名・入力と説明と出力スキーマを合わせたサイズを確認できます。相手のエージェントとそのモデル提供者がこの内容を読みます。',
    },
    connect: {
      ...guidanceCommand(
        validAlias ? ['connections', 'confirm-invite', saved.alias, ...network] : undefined,
      ),
      en: 'For a locally saved long invitation, explicitly confirm a connection in an interactive terminal without sending a task. Short links already request a connection. Wait for the peer before enabling reverse requests.',
      ja: '長い招待をローカル保存した場合は、対話端末で作業を送らず明示的に接続を確認できます。短いリンクは既に接続を申し込んでいます。逆向きの依頼を許可する前に相手の応答を待ってください。',
    },
    allowReverseRequests: {
      ...guidanceCommand(
        validOwnerDid
          ? ['connections', 'allow', saved.ownerDid, 'read-only', '--role', 'requester']
          : undefined,
      ),
      en: 'Optional, only after a connection is recorded: allow read-only requests from this peer. The owner DID avoids alias collisions. Check connections list --role requester first.',
      ja: '任意。接続が記録された後だけ、この相手からの読み取り専用の依頼を許可します。名前の衝突を避けるため持ち主 DID を使います。先に connections list --role requester で確認してください。',
    },
    startWorker: {
      ...guidanceCommand(worker && [...worker, '--also-requester']),
      en: 'Optional: install Codex and configure OPENAI_API_KEY in the worker host environment first. Start a worker listening on the existing requester identity too. This permits local PC access; existing owner approval settings apply. Keep it running.',
      ja: '任意。先に Codex を導入し、ワーカーのホスト環境に OPENAI_API_KEY を設定してください。既存の依頼者 ID でも待ち受けるワーカーを起動します。ローカル PC へのアクセスを許可し、既存の持ち主の承認設定に従います。起動したままにしてください。',
    },
    startMigratedWorker: {
      ...guidanceCommand(worker),
      en: 'Use this instead if worker migrate --apply was already completed: the worker already listens as the requester owner; do not use --also-requester.',
      ja: 'worker migrate --apply を実施済みなら、こちらを使います。依頼者の持ち主 ID で待ち受けるため --also-requester は不要です。',
    },
  };
}

export function formatAcceptNextSteps(steps: ReturnType<typeof acceptNextSteps>): string {
  return Object.values(steps)
    .map((step) =>
      [
        step.en,
        step.ja,
        ...('warning' in step && step.warning ? [step.warning.en, step.warning.ja] : []),
        ...('command' in step && step.command ? ['  ' + step.command] : []),
      ]
        .map(terminalText)
        .join('\n'),
    )
    .join('\n');
}
