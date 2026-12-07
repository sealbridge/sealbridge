# Local storage read and publication errors

[日本語](local-storage-errors.ja.md)

`APP_CONFIG_BUSY` or `IDENTITY_BUSY` can mean that a private file was repeatedly
replaced during inspection. Reads retry only a detected file-identity change,
with at most four attempts and a 50 ms retry window. Every attempt repeats the
path, file type, ownership and mode checks before reading bounded content.
No file is deleted or repaired by this retry.

Invite, protocol-peer, held-request, delivery and passkey readers preserve this
distinction as `INVITE_STORE_BUSY`, `PROTOCOL_STORE_BUSY`, `QUARANTINE_BUSY`,
`OUTBOX_STORE_BUSY` and `PASSKEY_STATE_BUSY`. Other direct callers may report
`IDENTITY_BUSY`. Wait for the writer to finish and retry the operation. A BUSY
read alone does not justify deleting a lock, a configuration or an identity.

Malformed content, invalid signatures and unsafe files still fail as INVALID;
they are not retried as replacement contention. An unreadable file is not a
missing file. Inspect permissions and the relevant file without replacing keys
or granting broader access.

On Windows, configuration publication retries rename refusals `EPERM`, `EACCES`
and `EBUSY` with at most eight total attempts (one initial attempt and up to seven
retries) within a 100 ms retry window. Each attempt checks
that the configuration is still valid and unchanged. Persistent `EPERM` or
`EACCES` reports `APP_CONFIG_UNWRITABLE`; persistent `EBUSY` reports
`APP_CONFIG_BUSY`. A permission refusal cannot reliably distinguish a temporary
sharing restriction from a permanent ACL denial, so a bounded retry does not
establish which cause occurred. Check the account's access and any program
holding the file before retrying. Windows ACL verification is unchanged.

Retry windows limit additional attempts, not the duration of a blocking operating
system call. These changes do not add retry behavior to independent store writers.
