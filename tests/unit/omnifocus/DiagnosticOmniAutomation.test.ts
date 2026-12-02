import { describe, it, expect, vi, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { OmniAutomation } from '../../../src/omnifocus/OmniAutomation.js';
import { DiagnosticOmniAutomation } from '../../../src/omnifocus/DiagnosticOmniAutomation.js';

vi.mock('node:child_process', () => ({
  spawn: vi.fn(),
}));

function makeMockProcess() {
  return Object.assign(new EventEmitter(), {
    stdin: { write: vi.fn(), end: vi.fn() },
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
  });
}

/**
 * OMN-321: DiagnosticOmniAutomation (used by SystemTool) spawns osascript on
 * its own path. It must share the SAME process-wide queue as OmniAutomation,
 * or a diagnostics call becomes a side door around the serialization.
 */
describe('DiagnosticOmniAutomation shares the osascript queue (OMN-321)', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('does not spawn a diagnostic script while a regular script is still running', async () => {
    const procRegular = makeMockProcess();
    const procDiag = makeMockProcess();
    vi.mocked(spawn)
      .mockReturnValueOnce(procRegular as any)
      .mockReturnValueOnce(procDiag as any);

    const regular = new OmniAutomation(100000, 1000);
    const diag = new DiagnosticOmniAutomation(100000, 1000);

    const pRegular = regular.execute('JSON.stringify({ kind: "regular" })');
    const pDiag = diag.execute('JSON.stringify({ kind: "diag" })');

    await new Promise((r) => setImmediate(r));
    expect(spawn).toHaveBeenCalledTimes(1);

    procRegular.stdout.emit('data', JSON.stringify({ kind: 'regular' }));
    procRegular.emit('close', 0);
    await expect(pRegular).resolves.toEqual({ kind: 'regular' });

    await new Promise((r) => setImmediate(r));
    expect(spawn).toHaveBeenCalledTimes(2);

    procDiag.stdout.emit('data', JSON.stringify({ kind: 'diag' }));
    procDiag.emit('close', 0);
    await expect(pDiag).resolves.toEqual({ kind: 'diag' });
  });
});

/** OMN-404: the diagnostic executor's rejections carry stderr/code, never the script text. */
describe('DiagnosticOmniAutomation error details never carry the script (OMN-404)', () => {
  const MARKER = 'DIAG_SECRET_SCRIPT_MARKER';

  afterEach(() => {
    vi.clearAllMocks();
  });

  const rejection = async (drive: (p: ReturnType<typeof makeMockProcess>) => void) => {
    const proc = makeMockProcess();
    vi.mocked(spawn).mockReturnValueOnce(proc as any);
    const pending = new DiagnosticOmniAutomation(100000, 1000).execute(`JSON.stringify("${MARKER}")`);
    const captured = pending.then(
      () => {
        throw new Error('expected rejection');
      },
      (e: { details?: Record<string, unknown> }) => e,
    );
    await new Promise((r) => setImmediate(r));
    const sent = String(proc.stdin.write.mock.calls[0]?.[0] ?? '');
    expect(sent).toContain(MARKER); // the script really was sent
    drive(proc);
    const err = await captured;
    return { details: err.details ?? {}, sent };
  };

  it.each([
    [
      'non-zero exit',
      (p: ReturnType<typeof makeMockProcess>) => (p.stderr.emit('data', 'boom'), p.emit('close', 1, null)),
    ],
    ['spawn error', (p: ReturnType<typeof makeMockProcess>) => p.emit('error', new Error('spawn ENOENT'))],
    [
      'malformed JSON',
      (p: ReturnType<typeof makeMockProcess>) => (p.stdout.emit('data', '{not json'), p.emit('close', 0, null)),
    ],
  ])('%s: no script key, no script text', async (_name, drive) => {
    const { details } = await rejection(drive);
    expect('script' in details).toBe(false);
    expect(JSON.stringify(details)).not.toContain(MARKER);
  });
});
