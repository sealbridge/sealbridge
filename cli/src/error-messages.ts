// SPDX-License-Identifier: Apache-2.0
import { literalJson, literalValue } from './literal-output.js';
import { connectionTargetGuidance } from '@acp/runtime';
import { LOCAL_DISTRIBUTION } from './distribution.js';
import { LOCAL_PC_DISABLED_JA, LOCAL_PC_MIGRATION_JA } from './local-pc.js';
const reasons: [RegExp, string][] = [
  [
    /\b(APP_CONFIG|IDENTITY|INVITE_STORE|PROTOCOL_STORE|QUARANTINE|PASSKEY_STATE)_BUSY\b/,
    'ローカルファイルの読み取り・書き込みが競合しています。更新の完了を待って操作をやり直してください。このエラーだけを根拠にロック・設定・鍵を削除しないでください。タスクは自動再送されません。',
  ],
  [
    /\b(APP_CONFIG|IDENTITY|INVITE_STORE|PROTOCOL_STORE|QUARANTINE|OUTBOX_STORE|PASSKEY_STATE)_INVALID\b/,
    'ローカルファイルの内容・署名または安全性を検証できません。保存内容とアクセス権を確認してください。競合としての自動再試行や鍵の作り直しは行いません。',
  ],
  [
    /\bAPP_CONFIG_UNWRITABLE\b/,
    '設定を保存できません。実行アカウントの書き込み権限とファイルを開いているプログラムを確認してください。Windows の一時的な共有制限に対する再試行には上限があります。',
  ],
  [
    /\b(APP_CONFIG|IDENTITY)_UNREADABLE\b/,
    'ローカルファイルを読み取れません。アクセス権とファイルを使用中のプログラムを確認してください。ファイルが存在しないことや破損を意味するものではありません。',
  ],
  [
    /INTAKE_STORE_BUSY/,
    '受付ストアの読み取り・書き込みが競合しています。別のプロセスによる置き換えや更新が終わってから、操作をやり直してください。タスクは自動再送されません。',
  ],
  [
    /INTAKE_STORE_INVALID/,
    '受付ストアの内容・署名またはファイルの安全性を検証できません。データディレクトリの権限と保存内容を確認してください。',
  ],
  [
    /LOCAL_EXECUTION_ROOT_FORBIDDEN/,
    'worker または gateway は専用の非 root ユーザーで起動してください。CI・コンテナ・WSL では非 root ユーザーを選び、そのユーザーがデータディレクトリへ書き込めるようにしてください。Claude/Codex の開発 worker を sudo で起動しないでください。公式イメージは USER node を使用します。運用者が起動環境で SEALBRIDGE_ALLOW_ROOT_LOCAL_EXECUTION=1 を明示した場合だけ root 実行を許可します。この設定は保存されず、タスクを承認するものではありません。',
  ],
  [
    /INVITE_REQUESTER_LISTENER_REQUIRED/,
    'この MCP 招待の発行を拒否しました。requester ID 宛てです。options.owner または mcp-server --key <file> で受信 ID を明示してから発行してください。通常の worker start では受信しません。同じデータルート・鍵ストアで --also-requester を追加してください。自動受付を選ぶ場合は --requester-auto-accept read-only または --requester-auto-accept write も指定します。代わりに sealbridge invite create で worker 鍵の招待を発行するか、移行済み所有者ゲートウェイを使ってください。',
  ],
  [
    /INVITE_LINK_MAX_USES_UNSUPPORTED/,
    '短い /j リンクの主張は1回だけです。共用招待には --share token または長い /i リンクを使ってください。',
  ],
  [/INVALID_INVITE_MAX_USES/, '最大使用人数は1〜1000の整数で指定してください。'],
  [
    /INVITE_USES_EXHAUSTED/,
    'この共用招待は最大使用人数に達しました。相手に新しい招待を依頼してください。',
  ],
  [
    /WORKER_TERMINAL/,
    '常駐ワーカーを終了します。通信を継続できない設定・鍵・証明書などの問題です。併記した理由コードを確認してください。',
  ],
  [
    /RELAY_PROXY_AUTH_FAILED/,
    'HTTP プロキシの認証に失敗しました。プロキシの認証設定を確認してください。',
  ],
  [
    /RELAY_PROXY_REFUSED/,
    'HTTP プロキシが中継器への CONNECT を拒否しました。プロキシの接続先許可を確認してください。',
  ],
  [
    /RELAY_PROXY_UNSUPPORTED/,
    'プロキシ URL は http:// のみ対応しています。プロキシ設定を確認してください。',
  ],
  [
    /RELAY_PROXY_TLS_FAILED/,
    'プロキシ経由の TLS 検証に失敗しました。中継器の証明書と信頼する CA を確認してください。',
  ],
  [
    /RELAY_PROXY_UNAVAILABLE/,
    'HTTP プロキシに接続できません。プロキシの接続設定を確認してください。',
  ],
  [
    /ISOLATION_LEVEL_UNSUPPORTED|ISOLATION_LEVEL_MISMATCH/,
    '要求された隔離レベルに対応できないため、実行または納品を拒否しました。',
  ],
  [
    /LOCAL_PC_CONSENT_REQUIRES_TERMINAL/,
    'sealbridge-local config local-pc on は stdin と stderr が TTY の対話式端末で実行してください。非対話では毎回 --allow-local-pc を付けてください。',
  ],
  [
    /LOCAL_PC_EXECUTION_REQUIRES_OPT_IN/,
    LOCAL_DISTRIBUTION
      ? 'ローカルPCでの実行には許可が必要です。対話式端末で sealbridge-local config local-pc on を実行するか、端末で初回起動時に確認してください。非対話では毎回 --allow-local-pc を付けてください。'
      : LOCAL_PC_DISABLED_JA + '\n' + LOCAL_PC_MIGRATION_JA,
  ],
  [
    /ACCESS_MODE_REMOVED/,
    '旧モードの指定は廃止しました。connections と一般の --max-*、--allow-task-type を使ってください。',
  ],
  [
    /INSPECTION_INCOMPLETE|INSPECTION_UNAVAILABLE/,
    '単体 CLI の tasks list/show で個別タスクを確認してください。表示完了で検査記録を保存します。tasks approve/reject は終端の保留内容だけを閉じます。新しいタスクは対話式ワーカーで改めて確認・承認してください。requests list は依頼者ごとの保留情報です。接続申し込みは connections review list で確認してください。接続審査だけではタスクを検査・開封しません。所有者の確認には別途対話式 TTY が必要です。--auto-accept は検査や接続同意を代替しません。',
  ],
  [
    /CONNECTION_NOT_PENDING/,
    'この ID に一致する審査可能な署名付き接続申し込みはありません。通常のタスクが作るのはタスク由来の保留項目だけで、審査可能な接続申し込みではありません。同じ役割・鍵で connections review list を確認し、一覧の ID を使ってください。空なら招待・接続フロー（connections confirm-invite）で署名付き申し込みを交換してください。接続審査だけではタスクを検査・開封しません。所有者の確認には対話式 TTY が必要で、--auto-accept は検査や接続同意を代替しません。',
  ],
  [
    /CONNECTION_REQUIRED/,
    'この操作には選択した所有者 DID の接続が必要です。connections を確認してください。',
  ],
  [
    /CONNECTION_OPENING_REQUIRED/,
    'limited の依頼には検査と所有者が開く操作が必要です。alwaysAsk:true にしてください。',
  ],
  [
    /PROTOCOL_VERSION_UNSUPPORTED|PROTOCOL_DOWNGRADE_REFUSED/,
    '相手の署名済み対応版とリリース方針を確認してください。別の版へ自動で再送しません。',
  ],
  [/PROTOCOL_RELEASE_UNSET/, '公開リリース前に保守者がリリース時刻を設定してください。'],
  [
    /SETUP_HOST_REQUIRED|SETUP_HOST_UNSUPPORTED|SETUP_INVALID_ARGUMENT/,
    'setup --help を確認し、対応ホストを --host で指定してください。',
  ],
  [
    /SETUP_RUNTIME_UNSTABLE/,
    '永続的な場所にインストールするか、ビルド済みチェックアウトから実行してください。',
  ],
  [
    /SETUP_APPROVAL_MODE_CONFLICT/,
    '既存の Sealbridge 登録は承認モードが異なります。--update-existing --dry-run で確認し、--update-existing でバックアップ付きで置換してください。従来の自動承認は --no-require-approval で選択できます。',
  ],
  [
    /SETUP_ENTRY_CONFLICT/,
    '既存の Sealbridge 登録が異なります。--update-existing --dry-run で確認し、--update-existing でその登録だけをバックアップ付きで置換してください。',
  ],
  [/SETUP_/, 'ホストの設定画面を閉じ、設定とバックアップを確認してから再実行してください。'],
  [
    /PENDING_OWNER_APPROVAL/,
    'タスクの検査と実行承認は接続同意とは別です。tasks list/show で内容を確認し、接続同意は connections review list または招待フローで確認してください。終端の保留タスクは実行されません。自動再試行せず、新しいタスクを明示的に送信し、対話式ワーカーで改めて承認してください。',
  ],
  [
    /RELAY_AUTH_RECOVERY_EXHAUSTED.*clock matches/,
    'この端末の時計は中継器の Date とほぼ一致しています。nonce の再利用や鍵と DID の不一致も確認してください。常駐ワーカーは unavailable のまま再接続します。',
  ],
  [
    /RELAY_AUTH_RECOVERY_EXHAUSTED.*behind/,
    'この端末の時計は中継器より遅れています。診断の秒数を確認し、時計を同期してください。常駐ワーカーは再接続を続けます。',
  ],
  [
    /RELAY_AUTH_RECOVERY_EXHAUSTED.*ahead/,
    'この端末の時計は中継器より進んでいます。診断の秒数を確認し、時計を同期してください。常駐ワーカーは再接続を続けます。',
  ],
  [
    /RELAY_AUTH_RECOVERY_EXHAUSTED/,
    '認証の回復時間を使い切りました。中継器の Date がなく時計の差は不明です。時計の同期、nonce の再利用、鍵と DID の一致を確認してください。常駐ワーカーは再接続を続けます。',
  ],
  [
    /ADAPTER_PROXY_NOT_USED/,
    'Codex からタスク用プロキシへの認証済みリクエストを確認できないため、成果物を返せません。プロバイダー設定とワーカーログを確認してください。',
  ],
  [
    /CODEX_PROXY_/,
    'Codex のプロキシ設定を確認できません。@openai/codex の 0.163.0 以降をインストールし、プロバイダー設定を変更する追加オプションを外して再実行してください。',
  ],
  [
    /AGENT_AUTH_REQUIRED|AUTH|CREDENTIAL|UNAUTHORIZED|FORBIDDEN/,
    '認証を利用できません。ホスト側の API キー設定とログイン状態を確認して再実行してください。',
  ],
  [
    /INVITE_LINK_TOKEN_REQUIRED/,
    '招待リンクにトークンがありません。# 以降を含む完全なリンクを相手に依頼してください。',
  ],
  [
    /INVITE_EXPIRED|TOKEN_REVOKED/,
    '招待の期限が切れたか失効しています。相手に新しい招待を依頼してください。',
  ],
  [
    /INVITE_STDIN_REQUIRES_PIPE/,
    '--stdin はパイプまたはファイルから入力してください。端末では --paste を使ってください。',
  ],
  [/INVITE_INPUT_TOO_LARGE/, '標準入力は 68 KiB 以内にして、招待リンクを 1 件だけ渡してください。'],
  [
    /INVITE_INPUT_EMPTY|INVITE_INPUT_MULTIPLE_LINES/,
    '標準入力に完全な招待リンクを 1 行だけ渡してください。',
  ],
  [/INVITE_INPUT_TIMEOUT/, '標準入力を 10 秒以内に完了し、パイプを閉じて EOF を送ってください。'],
  [
    /OUTBOX_STORE_BUSY/,
    'ローカルの outbox が使用中です。提案の形式が不正なのではありません。別プロセスの書き込みか、届かなかった通知で索引が止まっています。書き込みが終わってから新しいタスクを送ってください。',
  ],
  [
    /TIMEOUT|TIMED_OUT|DEADLINE/,
    '待機または実行の制限時間を超えました。相手の稼働状況と時間制限の設定を確認してください。',
  ],
  [
    /ABORT|CANCEL/,
    '処理が中断されました。相手の稼働状況と中断理由を確認してから再実行してください。',
  ],
  [
    /APPROVAL|HITL|VERIFICATION_REJECTED/,
    '所有者の承認が得られませんでした。依頼内容と承認画面を確認し、所有者が操作してください。',
  ],
  [
    /BUDGET|QUOTA|LIMIT/,
    '設定された予算または利用上限に達しました。依頼を小さくするか、所有者と上限を確認してください。',
  ],
  [
    /^TASK_INTERRUPTED$/,
    '相手からの応答を待つ間にセッションが中断しました。依頼側が終了した可能性があります。',
  ],
  [
    /EXECUTION_FAILED|ADAPTER_|CLAUDE_TASK_FAILED|CODEX_/,
    'AI の実行に失敗しました。CLI のインストール、認証、ワーカーのログを確認してください。',
  ],
  [
    /RELAY_REQUIRED/,
    '接続先の中継器がありません。完全な招待リンクを使うか --relay を指定してください。',
  ],
  [
    /ENOENT|EACCES|EPERM/,
    'ファイルまたはコマンドを利用できません。指定したパスとアクセス権を確認してください。',
  ],
  [
    /^INVALID_OR_REPLAYED_SESSION_ENVELOPE$/,
    '相手の応答を確認できませんでした。相手はすでに作業を終えている場合があります。相手に状況を確認してから送り直してください。新しい依頼として送ると、同じ作業がもう一度行われる場合があります。',
  ],
  [
    /INVALID|MISSING|CONFLICTING|Missing |Unexpected |Duplicate |Unknown option/,
    '入力または設定が正しくありません。ファイル内容とオプションを --help で確認してください。',
  ],
  [
    /RELAY|CONNECT|ECONN|FETCH|NETWORK/i,
    '中継器に接続できません。URL、ネットワーク、相手の稼働状況を確認してください。',
  ],
];

const nextSteps: [RegExp, string][] = [
  [
    /^INVALID_OR_REPLAYED_SESSION_ENVELOPE$/,
    'Could not validate the reply. The recipient may have completed the work. Check with them before resending. Sending a new request may repeat the work.',
  ],
  [
    /\b(APP_CONFIG|IDENTITY|INVITE_STORE|PROTOCOL_STORE|QUARANTINE|PASSKEY_STATE)_BUSY\b/,
    'A local file is busy with a concurrent read or write. Retry the operation after the update finishes. Do not delete locks, settings or keys based on this error alone. Tasks are not resent automatically.',
  ],
  [
    /\b(APP_CONFIG|IDENTITY|INVITE_STORE|PROTOCOL_STORE|QUARANTINE|OUTBOX_STORE|PASSKEY_STATE)_INVALID\b/,
    'The local file contents, signature or safety could not be validated. Check stored contents and access permissions. This is not automatically retried as contention and keys are not recreated.',
  ],
  [
    /\bAPP_CONFIG_UNWRITABLE\b/,
    'The configuration could not be saved. Check the account write permissions and programs holding the file open. Retries for temporary Windows sharing restrictions are bounded.',
  ],
  [
    /\b(APP_CONFIG|IDENTITY)_UNREADABLE\b/,
    'The local file could not be read. Check access permissions and programs using it. This does not mean the file is absent or corrupt.',
  ],
  [
    /INTAKE_STORE_BUSY/,
    'The intake store is busy with a concurrent read or write. Try the operation again after the other process finishes replacing or updating it. Tasks are not resent automatically.',
  ],
  [
    /INTAKE_STORE_INVALID/,
    'The intake store contents, signature or file safety could not be validated. Check the data directory permissions and stored contents.',
  ],
  [
    /INVITE_REQUESTER_LISTENER_REQUIRED/,
    'Invite creation refused: this MCP invite targets the requester identity. Use options.owner or mcp-server --key <file> to make the receiving identity explicit before minting. Then with the same data root and key store, add --also-requester to worker start; optionally add --requester-auto-accept read-only or --requester-auto-accept write. Alternatively issue a worker-key invite with sealbridge invite create, or use a migrated owner gateway.',
  ],
  [
    /INVITE_LINK_MAX_USES_UNSUPPORTED/,
    'Short /j links support one claim only. Use --share token or a long /i link for shared invitations.',
  ],
  [/INVALID_INVITE_MAX_USES/, 'Maximum users must be an integer from 1 to 1000.'],
  [
    /INVITE_USES_EXHAUSTED/,
    'This shared invitation has reached its maximum number of users. Ask the issuer for a new invitation.',
  ],
  [
    /RELAY_PROXY_AUTH_FAILED/,
    'HTTP proxy authentication failed. Check the configured proxy credentials.',
  ],
  [
    /RELAY_PROXY_REFUSED/,
    'The HTTP proxy refused CONNECT to the relay. Check proxy destination permissions.',
  ],
  [
    /RELAY_PROXY_UNSUPPORTED/,
    'Only http:// proxy URLs are supported. Check the proxy configuration.',
  ],
  [
    /RELAY_PROXY_TLS_FAILED/,
    'TLS verification through the proxy failed. Check the relay certificate and trusted CA configuration.',
  ],
  [
    /RELAY_PROXY_UNAVAILABLE/,
    'The HTTP proxy is unavailable. Check the proxy connection settings.',
  ],
  [
    /OUTBOX_STORE_BUSY/,
    'The local outbox index is busy (OUTBOX_STORE_BUSY). The proposal envelope is not invalid. Another process wrote the store, or an undelivered notification left the prepared index stale. Send a new task after that write finishes.',
  ],
  [
    /INSPECTION_INCOMPLETE|INSPECTION_UNAVAILABLE/,
    'Use sealbridge tasks list/show for individual held-task inspection in the standalone CLI. Display completion records an inspection receipt. tasks approve/reject close a terminal held attempt only. Explicitly submit a fresh task for live interactive worker owner approval. Use sealbridge requests list for peer intake metadata. For signed connection offers, check sealbridge connections review list; connection review does not inspect or open tasks. Human confirmation separately requires an interactive TTY; --auto-accept does not provide inspection or connection consent.',
  ],
  [
    /CONNECTION_NOT_PENDING/,
    'No reviewable signed connection offer matches this ID. A plain task creates only a pending task-derived item, not a reviewable connection offer. Run sealbridge connections review list with the same role/key and use a listed ID. If the list is empty, use the invitation/connect flow (connections confirm-invite) to exchange a signed offer. Connection review does not inspect or open tasks. Human confirmation requires an interactive TTY; --auto-accept does not provide inspection or connection consent.',
  ],
];

export function japaneseErrorReason(message: string): string | undefined {
  const guidance = connectionTargetGuidance(message.replace(/^Error: /, '').split(':')[0]);
  if (guidance) return guidance;
  return reasons.find(([pattern]) => pattern.test(message))?.[1];
}
function pendingGate(error: unknown): string {
  // PeerRejectedError already includes the wire reason in its message. Project only known gates.
  try {
    const message = error instanceof Error ? error.message : '';
    if (!message.startsWith('PEER_REJECTED: ')) return '';
    const body = JSON.parse(message.slice('PEER_REJECTED: '.length)) as { reason?: unknown };
    if (typeof body.reason !== 'string') return '';
    if (body.reason.startsWith('Task inspection is incomplete.'))
      return 'Task inspection is incomplete; connection consent alone does not approve execution. ';
    if (body.reason.startsWith('Connection consent is missing.'))
      return 'Connection consent is missing; task inspection and live approval remain separate. ';
    if (body.reason.startsWith('This task attempt is terminal pending.'))
      return 'This attempt is terminal pending; review cannot resume it. ';
  } catch {
    /* A peer's free-form text is not CLI guidance. */
  }
  return '';
}
export function formatCliError(error: unknown): string {
  const pending = error as {
    code?: string;
    pendingId?: string;
    pendingStoreError?: string;
    originalTaskId?: string;
    nextStep?: string;
  } | null;
  if (pending?.code === 'PENDING_OWNER_APPROVAL')
    return literalJson({
      error: pending.code,
      retryable: false,
      pendingId: pending.pendingId,
      originalTaskId: pending.originalTaskId,
      pendingStoreError: pending.pendingStoreError,
      nextStep:
        pendingGate(error) +
        (pending.nextStep ??
          'Use tasks list/show for task inspection and connections review list for connection consent. Explicitly submit a fresh task for live worker owner approval. Do not retry automatically.'),
    });
  const message = String(error);
  const detail = error instanceof Error ? error.message : message;
  const nextStep = nextSteps.find(([pattern]) => pattern.test(detail))?.[1];
  const reason = japaneseErrorReason(detail);
  return literalValue(message) + (nextStep ? '\n' + nextStep : '') + (reason ? '\n' + reason : '');
}
