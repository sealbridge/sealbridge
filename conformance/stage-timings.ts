// SPDX-License-Identifier: Apache-2.0
// Test-only diagnostics: elapsed time per task stage, printed only when a test fails.
// Records relay routes, plaintext routing event types, side labels and HTTP status codes.
// Never records keys, tokens, DIDs, envelope bodies or encrypted payloads.
import { performance } from 'node:perf_hooks';
import { onTestFailed } from 'vitest';

type Side = (recipientDid: string) => string;

export class StageTimings {
  private readonly start = performance.now();
  private readonly marks: string[] = [];
  private readonly emptyPolls = new Map<string, number>();

  /** Call inside a test: the timeline is printed only if that test fails. */
  constructor(private readonly label: string) {
    onTestFailed(() => this.report());
  }

  mark(stage: string): void {
    this.marks.push(`${this.elapsed()}ms ${stage}`);
  }

  /** Wraps a relay fetch so envelope traffic appears as stage marks. */
  wrapFetch(fetcher: typeof fetch, side: Side): typeof fetch {
    return async (input, init) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      const method = (
        init?.method ?? (input instanceof Request ? input.method : 'GET')
      ).toUpperCase();
      const path = url.pathname.replace(/^\/v1(?=\/)/, '');
      let sent: string | undefined;
      if (method === 'POST' && path === '/envelopes') {
        try {
          const payload = JSON.parse(String(init?.body)).payload;
          sent = `send ${String(payload.eventType)} -> ${side(String(payload.recipientDid))}`;
        } catch {
          sent = 'send (unparsed envelope)';
        }
      }
      const recipient = url.searchParams.get('recipient');
      const who = recipient === null ? 'unknown' : side(recipient);
      let response: Response;
      try {
        response = await fetcher(input, init);
      } catch (error) {
        this.mark(`${sent ?? `${method} ${path} (${who})`} threw ${errorCode(error)}`);
        throw error;
      }
      if (sent !== undefined) this.mark(`${sent} status ${response.status}`);
      else if (method === 'GET' && path === '/envelopes') await this.recordReceive(response, who);
      else if (method === 'GET' && path === '/stream')
        this.mark(`open stream (${who}) status ${response.status}`);
      else if (method === 'DELETE' && path.startsWith('/envelopes'))
        this.mark(`ack (${who}) status ${response.status}`);
      else if (path !== '/health') this.mark(`${method} ${path} status ${response.status}`);
      return response;
    };
  }

  private async recordReceive(response: Response, who: string): Promise<void> {
    let types: string[] = [];
    try {
      const body = (await response.clone().json()) as {
        envelopes?: { payload?: { eventType?: unknown } }[];
      };
      types = (body.envelopes ?? []).map((envelope) => String(envelope.payload?.eventType));
    } catch {
      this.mark(`receive (${who}) status ${response.status} (unparsed)`);
      return;
    }
    if (types.length === 0) {
      this.emptyPolls.set(who, (this.emptyPolls.get(who) ?? 0) + 1);
      return;
    }
    this.mark(`receive (${who}) status ${response.status}: ${types.join(',')}`);
  }

  /** Prints the timeline to stderr; call only from a failure hook. */
  report(): void {
    this.mark('test failed');
    const polls = [...this.emptyPolls].map(([who, n]) => `${who}=${n}`).join(' ') || 'none';
    const lines = [`[stage-timings] ${this.label}`, ...this.marks.map((line) => `  ${line}`)];
    lines.push(`  empty receive polls: ${polls}`);
    process.stderr.write(`${lines.join('\n')}\n`);
  }

  /** Records a promise outcome as a stage mark without changing it. */
  async track<T extends { state?: unknown }>(stage: string, promise: Promise<T>): Promise<T> {
    try {
      const value = await promise;
      this.mark(`${stage} returned ${String(value.state)}`);
      return value;
    } catch (error) {
      this.mark(`${stage} rejected ${errorCode(error)}`);
      throw error;
    }
  }

  private elapsed(): string {
    return (performance.now() - this.start).toFixed(0).padStart(6);
  }
}

function errorCode(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string') return `${error.name} ${code}`;
    // Bare protocol codes such as TASK_TIMEOUT carry no secrets; other messages are omitted.
    return /^[A-Z][A-Z0-9_]{2,63}$/.test(error.message)
      ? `${error.name} ${error.message}`
      : error.name;
  }
  return typeof error;
}
