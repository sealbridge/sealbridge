import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const phaseEvents = {
  'shell started': 'shell-started',
  'function loaded': 'function-loaded',
  'runtime check started': 'runtime-check-started',
  'runtime check completed': 'runtime-check-completed',
  'PATH lookup started': 'path-lookup-started',
  'PATH lookup completed': 'path-lookup-completed',
  'Node version query started': 'node-version-query-started',
  'Node version query completed': 'node-version-query-completed',
  'Node executable query started': 'node-executable-query-started',
  'Node executable query completed': 'node-executable-query-completed',
} as const;
type PhaseEvent = (typeof phaseEvents)[keyof typeof phaseEvents];
const markers = new Map<string, PhaseEvent>(
  Object.entries(phaseEvents).map(([phase, event]) => [`[installer phase] ${phase}`, event]),
);
const maxMarkerLength = Math.max(...[...markers.keys()].map((marker) => marker.length)) + 1;

type Event =
  | PhaseEvent
  | 'launch'
  | 'spawn-return'
  | 'spawn'
  | 'first-stdout'
  | 'first-stderr'
  | 'deadline'
  | 'forced-termination'
  | 'termination-close'
  | 'spawn-error'
  | 'exit'
  | 'close';
type Entry = {
  event: Event;
  ms: number;
  pid?: number;
  code?: number | null;
  signal?: NodeJS.Signals | null;
};
export class ProcessTimeline {
  constructor(private readonly onShellStarted?: () => void) {}

  private readonly start = performance.now();
  private line = '';
  private discardLine = false;
  private readonly observedPhases = new Set<PhaseEvent>();
  readonly entries: Entry[] = [];
  // Match complete, exact fixed lines across stream chunks. Oversized/unknown
  // lines are discarded, never copied into diagnostic events. Each phase is
  // recorded at most once, bounding diagnostic growth even for noisy output.
  observeStderr(chunk: string) {
    for (const character of chunk) {
      if (character === '\n') {
        if (!this.discardLine) {
          const event = markers.get(this.line.replace(/\r$/, ''));
          if (event && !this.observedPhases.has(event)) {
            this.observedPhases.add(event);
            this.record(event);
            if (event === 'shell-started') this.onShellStarted?.();
          }
        }
        this.line = '';
        this.discardLine = false;
      } else if (!this.discardLine) {
        this.line += character;
        if (this.line.length > maxMarkerLength) {
          this.line = '';
          this.discardLine = true;
        }
      }
    }
  }
  record(event: Event, pid?: number, code?: number | null, signal?: NodeJS.Signals | null) {
    this.entries.push({
      event,
      ms: Math.round(performance.now() - this.start),
      ...(pid === undefined ? {} : { pid }),
      ...(code === undefined ? {} : { code }),
      ...(signal === undefined ? {} : { signal }),
    });
  }
}

// An absent witness does not prove script entry never happened: witness I/O can
// itself fail. Observation must not turn an otherwise successful probe into failure.
export type MarkerWitness = 'absent' | 'before-emission' | 'after-emission' | 'unavailable';
export const shellMarker = `try { [IO.File]::WriteAllText($env:SEALBRIDGE_TEST_MARKER, 'before-emission') } catch {}
[Console]::Error.WriteLine('[installer phase] shell started')
try { [IO.File]::WriteAllText($env:SEALBRIDGE_TEST_MARKER, 'after-emission') } catch {}`;

export async function withMarkerWitness<T>(
  run: (marker: string) => Promise<T>,
): Promise<T & { witness: MarkerWitness }> {
  const directory = await mkdtemp(join(tmpdir(), 'sealbridge-marker-'));
  const marker = join(directory, 'witness');
  try {
    const result = await run(marker);
    let witness: MarkerWitness = 'unavailable';
    try {
      const value = await readFile(marker, 'utf8');
      if (value === 'before-emission' || value === 'after-emission') witness = value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') witness = 'absent';
    }
    return { ...result, witness };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export type TimeoutPhase = 'shell startup' | 'probe execution';

// Deliberately serialize no streams, command/arguments, environment or Error text.
export function processDetails(result: {
  timedOut: boolean;
  timeoutPhase?: TimeoutPhase;
  status: number | null;
  signal: NodeJS.Signals | null;
  error?: Error;
  timeline: ProcessTimeline;
  witness?: MarkerWitness;
}) {
  return JSON.stringify({
    timedOut: result.timedOut,
    timeoutPhase: result.timeoutPhase,
    exit: result.status,
    signal: result.signal,
    spawnError: result.error !== undefined,
    witness: result.witness,
    timeline: result.timeline.entries,
  });
}
