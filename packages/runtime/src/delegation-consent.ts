// SPDX-License-Identifier: Apache-2.0
import { parseAndVerifyInviteToken } from '@acp/core';

export class DelegationConsentError extends Error {
  readonly sent = false;
  constructor(
    readonly code:
      | 'CONNECTION_CONSENT_REJECTED'
      | 'CONNECTION_CONSENT_TIMEOUT'
      | 'APPROVAL_REJECTED'
      | 'APPROVAL_TIMEOUT'
      | 'APPROVAL_REVIEW_TOO_LARGE'
      | 'APPROVAL_FAILED'
      | 'CONNECTION_CONSENT_FAILED'
      | 'INVITE_EXPIRED',
    readonly peerOwnerDid: string,
    cause: unknown,
  ) {
    super(code, { cause });
  }
}

export function parseBatchInvite(token: string, allowPrivateRelay?: boolean) {
  const now = Date.now();
  const invite = parseAndVerifyInviteToken(token, now, { allowPrivateRelay, allowExpired: true });
  if (Math.min(Date.parse(invite.expiresAt), Date.parse(invite.agentCard.payload.expiresAt)) <= now)
    throw new DelegationConsentError('INVITE_EXPIRED', invite.ownerDid, undefined);
  return invite;
}

/** Release the batch only after each candidate has reached consent or exited preparation. */
export class DelegationConsent {
  private readonly controller = new AbortController();
  private release!: () => void;
  private readonly ready = new Promise<void>((resolve) => {
    this.release = resolve;
  });
  private readonly pending: Set<number>;
  readonly reviewing = new Map<number, { peer: string; connection: boolean }>();
  error?: Error;
  readonly signal = this.controller.signal;

  constructor(
    count: number,
    private readonly validate: () => void,
  ) {
    this.pending = new Set(Array.from({ length: count }, (_, index) => index));
  }

  arrive(index: number): Promise<void> {
    if (!this.signal.aborted && this.pending.size === 1 && this.pending.has(index)) {
      try {
        this.validate();
      } catch (error) {
        this.cancel(error);
      }
    }
    this.pending.delete(index);
    if (this.pending.size === 0) this.release();
    return this.ready;
  }

  cancel(reason: unknown): void {
    if (this.signal.aborted || this.pending.size === 0) return;
    if (reason instanceof Error && reason.message === 'TASK_TIMEOUT') {
      const active = this.reviewing.values().next().value;
      if (active)
        reason = new DelegationConsentError(
          active.connection ? 'CONNECTION_CONSENT_TIMEOUT' : 'APPROVAL_TIMEOUT',
          active.peer,
          reason,
        );
    }
    if (reason instanceof Error) this.error = reason;
    this.controller.abort(reason);
    this.release();
  }
}
