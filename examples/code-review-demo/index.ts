// SPDX-License-Identifier: Apache-2.0
import { mkdtempSync, readFileSync, rmSync, lstatSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { autoAcceptPolicy, digest, generateKeyPair, signApproval, validateSchema } from '@acp/core';
import { parseJsonl, verifyAudit } from '@acp/ledger';
import { InMemoryRelay } from '@acp/relay';
import {
  buildTaskManifest,
  HeldRequestReview,
  HostBackend,
  RequesterClient,
  WorkerNode,
  WorkerTrustStore,
  workerIntakePath,
} from '@acp/runtime';
import type { BeforeProposeContext, ApprovalProvider, Delivery } from '@acp/runtime';
import { diff, messages } from './sample.js';

type Language = keyof typeof messages;
type SendPrompt = (
  action: BeforeProposeContext,
  peer: string,
  language: Language,
) => {
  summary: string;
  prompt: string;
};

function confirmRejected(path: string, taskId: string): void {
  const text = readFileSync(path, 'utf8');
  try {
    parseJsonl(text);
  } catch (error) {
    if (!(error instanceof Error) || !error.message.startsWith('MISSING_OR_MISPLACED_CHECKPOINT;'))
      throw error;
    const entries = text
      .trim()
      .split(/\r?\n/)
      .filter((line) => line.trim())
      .map((line) => {
        const record = JSON.parse(line);
        validateSchema('audit-file-record', record);
        if (!record.entry || record.entry.body.taskId !== taskId) throw error;
        return record.entry;
      });
    if (entries.at(-1)?.body.eventType !== 'VERIFY_REJECT') throw error;
    return;
  }
  throw new Error('Expected an unfinished audit with a recorded VERIFY_REJECT');
}

export async function runCodeReviewDemo(
  language: Language,
  sendPrompt: SendPrompt,
  cliName: string,
): Promise<number> {
  const m = messages[language];
  const interactive = Boolean(process.stdin.isTTY && process.stderr.isTTY);
  const interrupt = new AbortController();
  const onInterrupt = () => interrupt.abort();
  const signal = interrupt.signal;
  let root: string | undefined;
  let exitCode = 0;
  const out = console.log;

  async function ask(prompt: string, promptSignal: AbortSignal) {
    if (!interactive) return true;
    const terminal = createInterface({ input: process.stdin, output: process.stderr });
    terminal.once('SIGINT', onInterrupt);
    let onAbort!: () => void;
    try {
      const answer = await new Promise<string>((resolve, reject) => {
        onAbort = () => reject(promptSignal.reason);
        terminal.once('close', () => resolve(''));
        promptSignal.addEventListener('abort', onAbort, { once: true });
        if (promptSignal.aborted) onAbort();
        else terminal.question(prompt, resolve);
      });
      return answer.trim().toLowerCase() === 'y';
    } finally {
      promptSignal.removeEventListener('abort', onAbort);
      terminal.close();
    }
  }

  process.on('SIGINT', onInterrupt);
  try {
    out(m.intro + '\n');
    if (!interactive) out(m.auto + '\n');
    out(m.diff + '\n\n' + diff + '\n\n' + m.preview + '\n');
    root = mkdtempSync(join(tmpdir(), 'sealbridge-code-review-demo-'));
    const identityOptions = { env: { SEALBRIDGE_DATA_DIR: root } };
    const alice = generateKeyPair();
    const bob = generateKeyPair();
    const bobName = language === 'ja' ? 'Bob（デモ）' : 'Bob (demo)';
    const relayUrl = 'https://demo.invalid';
    const relay = new InMemoryRelay();
    const aliceAudit = join(root, 'alice.jsonl');
    const bobAudit = join(root, 'bob.jsonl');
    const task = { title: 'Code review', description: 'Review this diff', input: { diff } };
    const manifest = buildTaskManifest({ ...task, ownerDid: alice.did, workerDid: bob.did });
    const intake = new WorkerTrustStore(bob, { path: workerIntakePath(bob.did, identityOptions) });
    intake.recordAcceptedInviteTask(
      { peerOwnerDid: alice.did, relayUrl },
      'demo-connection',
      digest('demo-local-consent'),
      digest('demo-remote-acceptance'),
      manifest,
    );
    intake.setConnectionAcceptance(alice.did, 'read-only');
    const sample = { source: 'prewritten-sample', review: m.finding };
    const workspacePrefix = join(root, 'workspace-');
    const worker = new WorkerNode({
      executionBackend: new (class extends HostBackend {
        override prepare() {
          return mkdtemp(workspacePrefix);
        }
      })(),
      owner: bob,
      name: bobName,
      relay,
      relayUrl,
      identityOptions,
      auditPath: bobAudit,
      intakeStore: intake,
      heldReview: new HeldRequestReview(bob, identityOptions),
      autoAccept: autoAcceptPolicy(),
      ownerApprovalProvider: {
        async approve() {
          throw new Error('Unexpected owner approval');
        },
      },
      adapter: {
        id: 'prewritten-sample',
        name: 'Prewritten sample',
        skills: [{ id: 'review', name: 'Code review', taskTypes: ['json'] }],
        taskAccess: 'read-only',
        async executeTask() {
          return sample;
        },
      },
    });
    let rejected = false;
    const approvalProvider: ApprovalProvider = {
      async approve(request) {
        if (request.gate === 'final_verification') {
          const result = (request.target as Delivery).artifact.payload.data;
          if (digest(result) !== digest(sample)) throw new Error('Unexpected sample review');
          out(m.received + '\n\n' + m.review + '\n\n' + sample.review);
          out('\n' + m.signature + '\nsource: ' + sample.source);
          rejected = !(await ask(m.accept, AbortSignal.any([signal, request.signal ?? signal])));
        }
        return signApproval(
          request.taskId,
          request.gate,
          request.target,
          alice,
          rejected ? 'REJECTED' : 'APPROVED',
        );
      },
    };
    const requester = new RequesterClient({
      owner: alice,
      relay,
      identityOptions,
      approvalProvider,
      auditPath: aliceAudit,
    });
    const notSent = new Error('Demo send declined');
    let work: ReturnType<WorkerNode['start']> | undefined;
    try {
      await worker.register();
      await requester.delegate({
        ...task,
        to: bob.did,
        manifest,
        signal,
        beforePropose: async (action) => {
          out(m.send + '\n\n' + m.connection + '\n');
          const { summary, prompt } = sendPrompt(action, bobName, language);
          out(summary);
          if (!(await ask(prompt, action.signal))) throw notSent;
          work = worker.start({ once: true, signal });
          void work.catch(() => undefined);
        },
      });
      await work;
      for (const path of [aliceAudit, bobAudit]) {
        const result = verifyAudit(parseJsonl(readFileSync(path, 'utf8')));
        if (!result.valid) throw new Error(result.reason);
      }
      out('\n' + m.audit + '\n\n' + m.auditValid);
    } catch (error) {
      if (error === notSent && !work) {
        out(m.unsent);
      } else if (
        rejected &&
        error instanceof Error &&
        error.message === 'VERIFICATION_REJECTED: Error: APPROVAL_REQUIRED: final_verification'
      ) {
        try {
          await work;
          throw new Error('Expected the worker to reject the result');
        } catch (failure) {
          if (!(failure instanceof Error) || failure.message !== 'VERIFICATION_REJECTED')
            throw failure;
        }
        for (const path of [aliceAudit, bobAudit]) confirmRejected(path, manifest.taskId);
        out('\n' + m.audit + '\n\n' + m.rejected);
      } else {
        throw error;
      }
    } finally {
      worker.stop();
      await work?.catch(() => undefined);
    }
  } catch (error) {
    if (signal.aborted) exitCode = 130;
    else {
      console.error(m.failed + ': ' + String(error).replace(/\s+/g, ' '));
      exitCode = 1;
    }
  } finally {
    if (signal.aborted) exitCode = 130;
    if (root) {
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3 });
        if (lstatSync(root, { throwIfNoEntry: false })) throw new Error('Directory still exists');
        out('\n' + m.clean);
      } catch {
        console.error(m.cleanupFailed + ': ' + root);
        exitCode = 1;
      }
    }
    process.removeListener('SIGINT', onInterrupt);
  }
  if (exitCode === 0) {
    out('\n' + m.next(cliName));
  }
  return exitCode;
}
