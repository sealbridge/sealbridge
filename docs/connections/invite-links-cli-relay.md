# Short invitation links

`invite create --max-uses N` adds an issuer-local limit for a reusable invitation
token (or long `/i#acp-invite:` link). It does not change the relay: short `/j`
links remain single-claim, including when their inner token is shared. Use token
output for a shared code intended for multiple owners.

[Invitations and local roles](invite-and-roles.md)

`sealbridge invite create` defaults to a short link. To require a short link,
use a relay with `inviteLinks: 1` capability and explicitly select `--share link`:

```sh
sealbridge invite create --share link --qr none
```

The link is printed to stdout. Stderr contains its six-digit verification
number, `linkRef`, and expiry. Compare the verification number with the recipient
over a separate conversation. The default link lifetime is 24 hours; use
`--link-expires-in` for 300–259200 seconds. Unless explicitly overridden with
`--expires-in`, the inner token expires 24 hours after the link.

With both stdout and stderr attached to a terminal, `invite create --share link`
and `worker start` also print English and Japanese share messages on stderr.
They use the locally selected sender name, the actual effective expiration,
the usage limit and the exact invitation link. Share them only with the intended
recipient. Short links allow one claim; worker startup invitations allow one
new peer. Worker link refreshes print a new message with the new link and expiry.
The copy tells the recipient to run `sealbridge accept --paste` and paste only
the link after installing Sealbridge.
The original stdout lines and metadata stay unchanged. Share messages are omitted
when either stream is redirected or invitation output is `none`, `file:` or `fd:`;
those destinations do not leak the invitation through this extra human output.

`--output file:/absolute/private/directory/invitation.txt` and POSIX `--output
fd:N` follow the worker invitation destination rules. Files must be new, and
their parent directories must already be private. `--png` and `--svg` write new
0600 QR files under the same directory rules. QR contents include the link key;
terminal QR output is limited to TTY stderr. Redirected stderr receives only
metadata and the terminal-only notice. Windows uses inherited ACLs; the CLI does
not inspect them. Descriptor output remains POSIX-only.

To import a link without placing it in a command argument, use:

```sh
sealbridge accept --paste --alias colleague
```

`--stdin` also accepts one link through a pipe or file. Both
`https://sealbridge.app/j#v=1&k=…` and `sealbridge://join#v=1&k=…` work. A
nondefault relay is encoded as the optional `r` host field. Only short links
contact the relay; the import result reports `relayContacted` and the
verification number. `--no-network` refuses short links before relay access or
identity creation, while existing long tokens and `/i#acp-invite:` links remain
offline. Short-link `accept` retains the existing immediate connection handshake:
it claims and saves the invitation, signs local connection consent and sends an
offer. Its `connectionState` reports whether the peer has connected or is still
pending. Long-token import only saves locally, without an offer or connection
consent. Neither flow starts work or grants incoming work permission.

Accept stdout remains one token-free JSON result, with an additive `nextSteps`
object containing bilingual explanations, command strings and argument arrays.
Interactive stderr also shows the peer and owner DID, saved invitation name,
connection/import status, six-digit verification number and these suggestions.
Compare the verification number with the sender through a separate conversation.
Command strings use PowerShell quoting
on Windows and POSIX shell quoting elsewhere; applications should use the argument
arrays. Worker suggestions use validated, normalized relay addresses. Values
unsuitable for command guidance produce a bilingual warning instead of a command
or argument array. Human-readable fields use consistent terminal formatting.
The examples suggest an interactive `delegate --to <alias>` using a
`changes.diff` file. `invites list` shows the saved name used by the suggested
`delegate` and `connections confirm-invite` commands, even when the connection
has a different name. Short links already request a connection; the confirmation
suggestion explains the locally saved long-invitation path.
Before enabling reverse requests, wait for a connected record
and inspect `connections list --role requester`. The suggested `connections allow <owner-DID>
read-only --role requester` uses the DID to avoid an alias collision. Worker startup
must listen on the same requester identity: the example uses `--also-requester`
for unmigrated installations, with a separate command for an already migrated
owner gateway. The Codex example requires an installed Codex CLI and
`OPENAI_API_KEY` configured in the worker host environment, and explicitly opts
into local PC access; existing owner approval settings still apply.
These are suggestions only: accept runs none of the displayed commands, starts
no worker and adds no permissions beyond its existing connection behavior.

日本語: 対話端末では、招待を作成した側の名前・実際の有効期限・利用上限・リンクを含む
英日両方の共有文を表示します。共有文は標準エラーに出し、リダイレクト時や別の招待出力先では
表示しません。短いリンクの `accept` は従来どおり接続への同意を記録して申し込み、
接続済みか保留中かを表示します。長いトークンの取り込みはローカル保存だけです。
結果の JSON に追加する `nextSteps` と対話端末の案内は、依頼・逆向きの読み取り許可・
ワーカー起動の提案だけです。表示したコマンドは実行せず、作業の許可や起動も行いません。
同じアカウント・データディレクトリで実行し、逆向きの依頼には依頼者 ID で待ち受ける
ワーカーが必要です。名前の衝突を避けるため、許可コマンドでは持ち主 DID を使います。
共有文では `sealbridge accept --paste` を案内し、リンクだけを貼り付けます。
受け取り後は接続先の持ち主 DID と6桁の確認番号を表示し、別の連絡手段での照合を案内します。
依頼・接続確認の提案には、接続名と異なる場合も `invites list` にある実際の保存名を使います。
逆向きの許可の前には `connections list --role requester` を確認します。

The CLI checks relay capabilities. Explicit `--share link` does not fall back;
the default may fall back to a long link with a warning. Its unsupported-relay
message explains that an older relay and a relay deliberately refusing the
operation cannot be distinguished.

```sh
sealbridge invite links list
sealbridge invite links cancel LINK_REF
```

These commands use the same worker identity and data root as creation; supply
`--key` when creation used an explicit key file. The local signed index retains
only the ID, relay, invite digest, owner, and expiry. Cancellation writes a
signed local token revocation before requesting relay cancellation. Running CLI
workers using that identity and data root reread these revocations at admission.
Other hosts do not learn this local record automatically. Cancellation does not
disconnect an already established connection.

The relay stores ciphertext and a hash of the claim tag. Each link has one
winning claim nonce, with recovery for that same nonce for at most 120 seconds
and never beyond link expiry. The CLI retries an interrupted reply once with
that same nonce. Other claimants receive the same 404 response for absent,
expired, claimed, cancelled, locked, malformed, or wrong-tag requests. Three
wrong tags lock an unused link. Owner-authenticated status returns `unused`,
`claimed` with its time, `expired`, `cancelled`, or `locked_out`, without a
claimant IP.

Hosted state uses `InviteDurableObject`: one object per ID, one admission
coordinator per owner DID, and one rolling-limit coordinator per hashed IP.
Owner limits are 20 unused links and 50 creations per rolling day. Claim IP
limits are 10 per minute, 60 per hour, and 10 failures per hour. Counters survive
object restarts and do not rely on isolate-local maps. An optional
`RATE_LIMITER` can refuse additional requests. Alarms remove ciphertext on
expiry, cancellation, lockout, or the end of claim recovery. The local relay
uses the same state machine with in-memory storage and timers; process restart
does not retain its links.

The `/j` page provides click-only app, copy, and sharing actions. It treats the
fragment as opaque text, does not claim a link, and retains `connect-src 'none'`
and `Referrer-Policy: no-referrer`. The existing `/i` page remains available.

Hosted relay and site updates are separate operator actions. The example
Wrangler configuration includes the new binding and migration, but this change
does not deploy them. Manifest versions, invite token signatures and contents,
and connection request formats remain unchanged. Pairing codes, Desktop work,
and Desktop owner notifications are outside this batch.
