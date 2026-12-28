# Invitations and local roles

[日本語](invite-and-roles.ja.md)

An invite is a way to create a connection between two parties; it does not assign
the worker/requester role. The signed invite payload has no role field. Importing
or previewing an invite alone grants neither connection consent nor task approval.

Whether a side accepts work depends on local configuration: a worker must be
running with the addressed identity, and `config auto-accept` controls which work
can open automatically, subject to the per-peer admission choice below. A local alias selects a peer; it does not start a worker
or grant permission. DIDs identify parties. Display names are informational and
can be duplicated. Aliases are chosen and stored locally, not assigned remotely.

## What ships today

MCP `acp_create_invite` refuses normal and shared (`maxUses`) invites in the default unmigrated configuration with `isError: true` and `error: INVITE_REQUESTER_LISTENER_REQUIRED`. It creates no token or shared-invite limit. Plain `worker start` listens on a different worker key and cannot receive requester-key invites. To mint, explicitly configure `options.owner` or `mcp-server --key <file>`, or use a migrated owner gateway. After minting with an explicit requester identity, serve it using `sealbridge worker start --also-requester` with the same data root and key-store settings and usual adapter/relay options; optionally add `--requester-auto-accept read-only` or `--requester-auto-accept write`, otherwise owner approval is required. Alternatively use `sealbridge invite create` for a worker-key invite that plain `worker start` can serve. Minting starts no listener and cannot detect one. Signing identity, shared limits and protocol versions are unchanged.

Without migration, entry points retain the separate worker and requester keys.
CLI `invite create` signs with the worker key. MCP `acp_create_invite` signs with
the server owner (requester by default); receiving it requires a worker with that
owner identity. Explicit MCP owners and same-owner workers keep working.

After explicit `worker migrate --apply`, the existing requester key is the public
owner. A **new** delegate key identifies the execution agent. The owner signs the
invite and agent card; the delegate co-signs the existing agent-card delegation
statement. `worker start` runs a trusted owner gateway with that delegated agent.
MCP `acp_create_invite`, CLI `invite create`, and startup invites now advertise the
same owner/delegate pair. Invite creation alone still starts no receiver.

The gateway authenticates to the relay, decrypts owner-addressed input, and signs
session envelopes, approvals and bilateral audit entries with the owner key.
The execution adapter receives task context, not either private key. The separate
delegate key cannot sign as the owner, read the owner's relay inbox, or decrypt
owner-addressed envelopes. This is an execution identity under a trusted local
gateway, not permission for a delegate-only process to use the owner's inbox.
The gateway remains trusted with the owner key; this adds no OS sandbox boundary.
The hosted relay authenticates the inbox recipient DID and provides no alternate
DID inbox authorization. Keeping the owner gateway avoids a relay change/deploy
and requires no protocol bump or invite role field.

### Explicit migration and revocation

Stop old workers and other processes writing these stores before applying. Never
run old and new processes concurrently against the same writable connection,
held-task, delivery or audit store. With existing file-backed requester and worker
identities in the same data root:

```sh
sealbridge worker migrate --dry-run
sealbridge worker migrate --apply
sealbridge worker start # retain your usual adapter/approval/relay options
```

Omitting `--apply` is also a dry run. It reads and reports the plan without
creating files, directories, keys or network requests. Apply backs up the original
key bytes and source paths in `<data-root>/worker-delegation/backups/<uuid>/`
before creating the delegate. Original keys are never replaced or deleted.
The new key lives at `worker-delegation/<uuid>.private.json`; an owner-signed
`active.json` selects it only after backup and key writes complete. Activation is
atomic and exclusive. Repeating migration preserves keys and backup bytes.
An interrupted attempt may leave an unselected new key/backup; it cannot activate
a partial binding. A busy migration lock is never stolen automatically.
Keychain migration is not supported by this command; it fails before writes.
A missing worker identity fails before writes. A worker-key-only folder keeps working
without migration. To opt in, run `sealbridge worker migrate --create-owner` to
preview, then `sealbridge worker migrate --create-owner --apply`. This backs up
the original worker key before creating a separate requester owner key and a new
delegate. It never repurposes or replaces the worker key; old invites retain their
identity. Without this option, a missing requester key produces these exact commands.
If interrupted after owner creation, the new owner key is retained for a retry.

Connection records are **not moved or re-signed**: the legacy worker inbox stays
running alongside the owner inbox, using the original worker key and per-key
records. Thus old worker invitations, connection consent, and the Muse procedure
keep their target and acceptance rules. New owner connections use the owner's
existing per-key store; worker-side consent is not silently granted to the owner.
Use `connections ... --role requester` and `tasks ... --role requester` to inspect
owner-side records; existing `--role worker` selects the retained legacy store.
Explicit `--key FILE` keeps selecting that exact identity, bypassing migration.
Explicit legacy audit/inbox paths insert `.legacy` before `.jsonl`:
`audit.jsonl` becomes `audit.legacy.jsonl`, and `inbox.jsonl` becomes
`inbox.legacy.jsonl` (paths without `.jsonl` gain `.legacy.jsonl`). Owner paths
keep the supplied names. Separate files avoid sharing per-identity task journals
and audit chains. After opting into migration, configure notification watchers to
follow both `inbox.jsonl` and `inbox.legacy.jsonl`, or the glob `inbox*.jsonl`.
Unmigrated watchers need no change. `audit-verify` detects JSON/JSONL by content,
so it also verifies historical `audit.jsonl.legacy` files. A one-shot worker stops both listeners after one attempt.

```sh
sealbridge worker revoke-delegate --dry-run
sealbridge worker revoke-delegate --apply
```

Revocation backs up the activation before publishing an owner-signed local
revocation marker. Running CLI gateways check activation/revocation before
admitting work. Future default starts and invite creation fail closed; they do not
fall back to a legacy identity. Repeating revocation is safe. It does not delete
keys, revoke unrelated historical worker invites, or cancel already running work;
stop the worker to end that work. Revocation is local gateway authorization, not
a new wire-level revocation type.

To recover after revocation, stop the worker, then run:

```sh
sealbridge worker migrate              # dry-run recovery plan
sealbridge worker migrate --apply      # back up, then issue a fresh delegate
sealbridge worker start                # retain your usual options
```

Recovery backs up the original owner/worker keys, prior activation, delegate key
and revocation evidence before publishing a new owner-signed activation. Only
activation metadata is atomically replaced; keys and signed revocations remain.
Every recovery generates a fresh delegate. Revoked delegates remain rejected even
if an old activation is restored. A subsequent revoke/recover cycle retains earlier
revocations, including the original `revoked.json` format. Backup/write failure
leaves the revoked activation in place; no manual deletion or editing is needed.
Existing owner-addressed invites remain routable; invites advertising the revoked
delegate must be reissued to advertise the new execution identity.

The `invite open` reciprocal invite still advertises requester-as-agent. A migrated
gateway also accepts that owner-as-agent identity, preserving old MCP and return
invites. Opening an invite does not create a receiver or bilateral requesting.

## Two-way connections and local names

The Muse path remains unchanged: Muse creates an invite, Grok Bot imports it
locally and delegates to the running Muse worker. `accept` is still a local-only
import (apart from resolving an existing short link); it sends no connection
exchange and grants no connection consent or task approval.

Connection records are created during the existing signed connection exchange:

- `connections confirm-invite <peerRef-or-workerRef>` asks for separate local
  owner consent and saves an outgoing pending offer before sending it. The
  creator records a connected peer when its running receiver validates, inspects
  and redeems that invite offer. The importing side records connected when it
  receives and verifies the signed acceptance; the final ACK completes delivery.
  Keep a receiver or `connections sync --role requester --relay <URL>` running
  on the importing side to consume a late acceptance.
- The first delegate over an invite can carry the same offer after the existing
  separate connection-consent prompt. Its creator records the connection when
  the validated task redeems the invite, and the requester records the reverse
  connection when it consumes the signed connection acceptance. Interactive CLI
  `delegate` asks about sending before asking for connection consent. When CLI,
  MCP or the SDK asks for connection consent, a refusal stops the delegation before
  the task or offer is sent. MCP returns `CONNECTION_CONSENT_REJECTED` and the peer
  DID. Multi-worker calls that require connection consent wait for all applicable
  approvals before sending. A refusal or connection-review timeout cancels the
  whole call. MCP hosts without connection forms can use the invite task path when
  send approval is disabled. For an explicit one-off send, use CLI `--no-connect`.
  Answer any connection prompt separately when using `--auto-approve` or `--auto-accept`.

If an older CLI or MCP version sent a task after you declined connection consent,
ask the receiving worker's owner to run `sealbridge connections list --role worker`
with the identity that received the task. The worker's owner can find your DID
and remove its local connection by running
`sealbridge connections disconnect <requester-DID> --role worker` and confirming
in the terminal. If the requester has a separate connection record, its owner
can use the same commands with `--role requester` and the worker's DID.

Non-interactive CLI `delegate --to` / `--invite` treats an explicit send to an invite peer as connection consent. Only after verifying a signed task ACCEPT matching the invite owner/agent DIDs does it record the importer connection. Read and write acceptance remain `off`; use `connections allow <connection-name>` with the name shown in the recording notice or `connections list` to opt in. The connection uses the name saved with `accept --alias`, or a name derived from the peer display name when no explicit saved alias exists. The notice and `connections list` show the actual name. If another DID already uses the saved alias, a derived name is used and the notice/JSON explains the collision. `--no-connect` skips recording for one-off sends. Unreachable peers, DID mismatches and `CONNECTION_TARGET_CONFLICT` create no record. Repeats preserve existing records, aliases and allow settings. Recording emits a bilingual stderr notice and JSON `connectionRecorded: {peerOwnerDid, message}`. `accept` alone remains local import only.

Connection recording is best-effort: a store failure does not abort accepted work. Bilingual stderr and JSON `connectionRecordWarning` with code `CONNECTION_RECORD_FAILED` advise re-running delegate or using TTY/MCP confirmation to record it. No `connectionRecorded` is emitted on failure. Successful notices use the local alias/name when available (JSON retains the DID). Redirecting only stderr also makes the CLI non-interactive; stdin and stderr must both be TTYs.

The CLI inspects signed connection-request metadata separately from task content,
including in a headless worker. This lets an issuer redeem its own invitation and
send the signed acceptance. It neither completes task inspection nor grants task
execution; offers without a redeemable invite still require owner consent.

Once that exchange is accepted, both sides have their own connection record.
Either side can send work, including the original invite creator, if the other
side runs a worker for the addressed identity and accepts that work. Connection
consent does not start a worker or grant task execution permission. Task review
and creator auto-accept behavior are unchanged; new importer connections require per-peer opt-in.

Records stay in the existing owner-signed **per-key connection store**, under the
DID that participated in the exchange. With separate unmigrated keys, a creator's
record belongs to its worker key, and the importer's record belongs to its
requester key. Default unmigrated `worker start` listens only on its worker key,
as before. To explicitly receive return work on an existing separate requester key,
start it with `--also-requester`. Automatic acceptance on that additional listener
is **off**: it inherits neither `--auto-accept` nor the folder's auto-accept config.
The owner can separately opt in with `--requester-auto-accept read-only|write`
for connections without a per-peer override, or with `connections allow` for a
selected connected peer. No requester key is created.
`--also-requester` is incompatible with `--key` and migrated owner setups (the
migrated gateway already receives owner-addressed work). Explicit audit/inbox paths use
`*.requester.jsonl`; original worker paths remain unchanged. `--key FILE` selects
only that identity. Migrated owner/delegate setups use the owner store and retain
the legacy listener and `*.legacy.jsonl` paths. No records are copied, moved or
rewritten on read, and no migration is required.

```sh
sealbridge connections list
sealbridge connections list --role requester
sealbridge connections alias <peer-DID-or-current-alias> reviewer
sealbridge delegate --to reviewer --title "Review" --description "Review input" --input-file input.json
```

`connections list` includes the local alias, `peerOwnerDid`, `localOwnerDid` and
connection state for both existing local identities. Use `--role worker`,
`--role requester` or `--key FILE` to narrow the store. The historical top-level
`role` and `localOwnerDid` describe the selected/default identity (worker by default);
`scope: "all"` marks the aggregate listing, whose rows each identify their local owner.
Renaming is local only;
use the peer DID plus a role/key if a name is ambiguous. It sends no protocol
message and changes no peer DID or connection consent.

New importer records prefer the explicitly chosen saved invitation alias (including case). Existing records and owner renames remain unchanged. On a different-DID saved-alias collision, use the display-name default with a numeric suffix if needed and report the actual name.

Without an explicitly chosen saved alias, the default is derived from the retained peer display name: lowercase,
replace runs outside ASCII letters/digits with `-`, trim edge hyphens, and take
at most 64 characters; an empty result uses `peer`. Renames accept 1–64 lowercase
ASCII letters/digits, `_` or `-`, starting with a letter/digit. Identical display
names can produce identical defaults: they are **ambiguous**, never silently
numbered or picked. Display names and aliases are not identifiers; DIDs identify
peers. Explicit renames are owner-signed in a separate
`<data-root>/connection-aliases/<sha256-local-owner-DID>.json` sidecar. Keeping
aliases outside connection records lets older strict store readers continue to
share the original format.

Display names are peer-controlled. Confirm the intended peer DID before using a
derived alias, and rename it locally if helpful; ambiguity always fails closed.
If an alias-store lock survives a crash, the error identifies its exact path.
Check that no alias writer is alive before manually removing that lock; the CLI
does not delete a possibly active writer's lock automatically.

### `--to` resolution and compatibility

1. Invite links/tokens and literal `did:...` values keep their existing meaning.
   `saved:...` references always use the invite store with its expiry checks.
2. A plain `--to <name>` searches connection aliases across existing local
   requester/worker stores (or just `--key FILE`). A unique connected match selects
   the peer DID, its recorded relay/agent DID, and the local signing identity
   owning that connection. It works without publishing to the relay directory.
3. Only connected aliases participate in conflicts with saved invite aliases;
   pending/blocked aliases do not shadow a saved invitation. If the saved alias
   and connected aliases all identify the **same peer DID**, keep the original
   invite-store resolution and confirmation checks while current. Once the saved invite expires, a unique connected match for that same DID is used instead. Explicit saved references still fail on expiry. A connected
   alias identifying a **different peer DID** fails `CONNECTION_TARGET_CONFLICT`.
   Without a saved alias, multiple connected matches fail `CONNECTION_ALIAS_AMBIGUOUS`.
   Rename the connection or use an explicit DID / `saved:...` reference to disambiguate.
4. With no connection match, the existing invite-store alias/reference resolution
   runs unchanged. An unknown `--to` name fails with `CONNECTION_NOT_FOUND`; a pending or
   blocked connection alias fails with `CONNECTION_NOT_CONNECTED`.

`peerRef` remains the role-neutral spelling of `workerRef`, with the same saved
reference value. Existing MCP arguments and TypeScript options are unchanged.
`--peer-ref` and `--invite` explicitly retain invite-store resolution, including
expiry checks. Combined selectors must still contain exactly equal values;
unequal values fail before sending. `--to <workerRef>` remains supported.

## Per-peer acceptance (Q2)

A connection newly established on the **importer** side through verified invitation
acceptance now records local `acceptance: "off"`. `accept` itself still only saves
an invitation. The creator keeps its current policy and Muse needs no extra step:
Grok Bot can import and delegate to Muse exactly as before.

The connection uses the name saved with `accept --alias`, or a name derived from the peer display name when no explicit saved alias exists. The notice and `connections list` show the actual name. If another DID already uses the saved alias, a derived name is used and the notice/JSON explains the collision.

```sh
sealbridge connections allow buddy             # read-only
sealbridge connections allow buddy write       # explicit writes
sealbridge connections disallow buddy          # owner approval again
sealbridge connections list
```

These commands change only the selected local connected peer's signed record.
They send no message and change no DID. Unknown names fail `CONNECTION_NOT_FOUND`;
ambiguous names fail `CONNECTION_ALIAS_AMBIGUOUS`. Select the peer DID and
`--role requester|worker` or `--key FILE` to disambiguate. A blocked/pending peer
cannot be allowed. Names and display names never establish identity.

`connections list` adds `acceptance`: `off`, `read-only`, `write`, or
`folder-policy` (no per-peer override); existing output fields remain available.
The override is checked afresh on each task. Its composition is:

- Existing records without the optional field retain exactly their previous
  `config auto-accept` invited/connected/anyone and read-only/write behavior,
  including explicit off. Reading never migrates or rewrites them.
- For new importer connections, `off` takes precedence over every folder audience
  and work setting, `--auto-accept`, `--requester-auto-accept`, and legacy trust
  grants. Such tasks need inspection and live owner approval; otherwise they end
  with `PENDING_OWNER_APPROVAL`. Connection consent does not approve execution.
- `allow` is an explicit peer-specific opt-in. It replaces enabled/audience/work
  with enabled/connected/read-only (or explicit write), including when the folder
  policy is off. All folder budget, rate, size and other admission limits remain.
  Read-only still requires the existing host/adapter read-only checks. Other peers
  are unaffected. `disallow` restores owner approval even with a broad folder rule.
- A listener must still be running for the addressed identity. In unmigrated
  folders `--also-requester` remains required for a separate requester listener;
  that listener does not inherit the main worker's policy. Its explicit
  `--requester-auto-accept` applies to peers without an override, while `allow`
  opts in just the selected peer. Migrated gateways already receive owner input.

No protocol status or field is advertised. Old records need no migration. The
optional local field is validated by the updated store reader; do not run older
strict writers concurrently against a store using the new field.

## Before sending (Q3)

`delegate --to <connection-name>` prints to stderr that the work **may** wait for
the peer owner's approval. The connection record establishes identity/routing,
not the peer's current admission policy. Even an inviter cannot know whether the
importer later ran `allow` or `disallow`; no remote acceptance certainty is claimed.
The warning does not block sending. `--quiet-approval-warning` suppresses stderr
for scripts. Result JSON retains its existing fields and adds `acceptanceWarning`
with code `PEER_APPROVAL_MAY_BE_REQUIRED` and a message, even when suppressed.
Explicit invite/saved selectors keep their existing behavior and no new warning.

## MCP peer listing and name targeting (PR5)

Call `acp_list_connections {}` to see existing requester and worker connections
(an explicitly configured MCP owner/key restricts the scope). Listing creates no
identity, sends nothing, and returns `{count, connections}` with existing lifecycle
fields plus `alias`, `localOwnerDid`, `peerOwnerDid`, optional `peerDisplayName`,
`state`, `inviteCreator`, `acceptance`, `allowsWork`, `allowedWork`, and an optional
`acceptanceWarning`. Display names and aliases are not identifiers; DIDs remain
authoritative. `acceptance` is the local override (`off`, `read-only`, `write`, or
legacy `folder-policy`); `allowedWork` applies that override to the local folder
policy, subject to owner limits and a running worker. It makes no claim about
the remote policy. `inviteCreator` is `local` for a redeemed local invite, `peer`
when a peer invitation remains imported, or `unknown` when provenance is unavailable.
No tokens or private keys are returned; legacy records are not rewritten.

```json
{
  "name": "acp_delegate_task",
  "arguments": { "to": "review-bot", "title": "Review", "input": { "text": "Example" } }
}
```

The new optional string `to` uses the same runtime resolver as CLI `delegate --to`.
It accepts an exact local connection alias, DID, invitation, or saved reference/alias.
It is exclusive with `workerRef`, `peerRef`, `workerDid`, and `inviteToken`; all old
arguments retain their behavior. Unknown names return `CONNECTION_NOT_FOUND`;
ambiguous names return `CONNECTION_ALIAS_AMBIGUOUS`; both include English/Japanese
guidance to list names with the CLI or MCP. Different-DID invite/connection conflicts
return `CONNECTION_TARGET_CONFLICT`. An active saved alias retains invitation
checks; an expired same-DID alias can use its connected peer. Explicit saved
references keep their expiry checks. The matching local connection key signs the
send, including in unmigrated folders; explicit MCP owner selection limits key scope.

Connection sends add the same Q3 `acceptanceWarning` object as the CLI, including
on terminal approval holds. The warning never blocks sending or promises remote
acceptance; active invitation paths retain their existing behavior. `acp_list_connections`
includes this advisory for connected rows. Existing MCP output fields remain intact.
`acp_list_connection_requests {}` returns the same metadata for pending rows only.
Both tools are read-only, idempotent, local-only and non-destructive; their input
schema is an empty object. MCP alias/allow/disallow tools are deferred; use the
explicit local CLI commands to change names or owner consent.

## Later work

The [README guide](../../README.md) and real-process Muse ↔ Grok Bot tests cover
both identity layouts and the two-way permission lifecycle. Desktop remains later
work. The invite/role series does not bump the protocol version or change the
invitation payload.

Explicit invitation names are recorded as `aliasExplicit: true` only when the owner supplies an alias. Automatically generated import aliases and older entries without that marker keep display-name-derived connection defaults. Reimporting with the same alias explicitly records that choice; it never renames an existing connection. In accept JSON, `aliasExplicit: false` means the intent marker could not be saved; check whether its value is `true`, rather than whether the key exists.

If a saved invitation alias collides with a connection for a different DID, `delegate --to <alias>` fails with `CONNECTION_TARGET_CONFLICT`. Use `delegate --invite <alias>` to select the saved invitation explicitly; the recording notice shows the actual fallback connection name.
