// SPDX-License-Identifier: Apache-2.0
export class DelegationConsentError extends Error {
  constructor(
    readonly code:
      'CONNECTION_CONSENT_REJECTED' | 'CONNECTION_CONSENT_TIMEOUT' | 'APPROVAL_REJECTED',
    readonly peerOwnerDid: string,
    cause: unknown,
  ) {
    super(code, { cause });
  }
}

/** Release the batch only after each candidate has reached consent or exited preparation. */
export class DelegationConsent {
  private readonly controller = new AbortController();
  private release!: () => void;
  private readonly ready = new Promise<void>((resolve) => {
    this.release = resolve;
  });
  private readonly pending: Set<number>;
  error?: Error;
  readonly signal = this.controller.signal;

  constructor(count: number) {
    this.pending = new Set(Array.from({ length: count }, (_, index) => index));
  }

  arrive(index: number): Promise<void> {
    this.pending.delete(index);
    if (this.pending.size === 0) this.release();
    return this.ready;
  }

  cancel(reason: unknown): void {
    if (this.signal.aborted || this.pending.size === 0) return;
    if (reason instanceof Error) this.error = reason;
    this.controller.abort(reason);
    this.release();
  }
}
