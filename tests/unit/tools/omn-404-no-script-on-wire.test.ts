/**
 * OMN-404 (decision a, #137): no error response from any tool carries a `script`
 * key in its details, at any depth; `stderr` stays.
 *
 * These tests run the REAL OmniAutomation.executeJson against a mocked `osascript`
 * child process, so the error details are built by production code, not by a fixture.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { OmniAutomation } from '../../../src/omnifocus/OmniAutomation.js';
import { OmniFocusReadTool } from '../../../src/tools/unified/OmniFocusReadTool.js';
import { OmniFocusWriteTool } from '../../../src/tools/unified/OmniFocusWriteTool.js';
import { OmniFocusAnalyzeTool } from '../../../src/tools/unified/OmniFocusAnalyzeTool.js';
import type { CacheManager } from '../../../src/cache/CacheManager.js';

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: vi.fn(),
}));

const STDERR = 'osascript: killed by SIGTERM marker';

function keysDeep(value: unknown, seen = new Set<unknown>()): string[] {
  if (value === null || typeof value !== 'object' || seen.has(value)) return [];
  seen.add(value);
  const own = Object.keys(value as object);
  return [...own, ...own.flatMap((k) => keysDeep((value as Record<string, unknown>)[k], seen))];
}

/** Make every osascript spawn exit non-zero with `STDERR`. */
const written: string[] = [];

function failEveryScript(): void {
  written.length = 0;
  vi.mocked(spawn).mockImplementation((() => {
    const proc = Object.assign(new EventEmitter(), {
      stdin: { write: vi.fn((chunk: string) => void written.push(String(chunk))), end: vi.fn() },
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
    });
    setImmediate(() => {
      proc.stderr.emit('data', STDERR);
      proc.emit('close', 1, null);
    });
    return proc;
  }) as never);
}

/**
 * The wrapped script the child received, JSON-escaped (the response is compared via
 * JSON.stringify, which escapes quotes and newlines). Asserts it is real so a content
 * check cannot pass vacuously.
 */
function sentScript(): string {
  const script = written.join('');
  expect(script.length).toBeGreaterThan(200);
  return JSON.stringify(script).slice(1, -1);
}

describe('OMN-404: error responses never carry the generated script', () => {
  let cache: CacheManager;
  let restoredSpy = false;

  beforeEach(() => {
    cache = {
      get: vi.fn().mockReturnValue(null),
      set: vi.fn(),
      invalidate: vi.fn(),
      invalidateAfterWrite: vi.fn(),
      clear: vi.fn(),
    } as unknown as CacheManager;
    // setup-unit.ts stubs executeJson on the prototype; this suite needs the real one.
    restoredSpy = false;
    if (vi.isMockFunction(OmniAutomation.prototype.executeJson)) {
      vi.mocked(OmniAutomation.prototype.executeJson).mockRestore();
      restoredSpy = true;
    }
    failEveryScript();
  });

  afterEach(() => {
    if (restoredSpy) {
      vi.spyOn(OmniAutomation.prototype, 'executeJson').mockImplementation(
        vi.fn(async () => ({ success: true as const, data: {} as unknown })) as never,
      );
    }
    vi.mocked(spawn).mockReset();
  });

  it('read tool: failure message names the exit cause, details keep stderr, no script key anywhere', async () => {
    const tool = new OmniFocusReadTool(cache);
    const res = (await tool.execute({ query: { type: 'tasks', filters: { flagged: true }, limit: 3 } })) as any;

    expect(res.success).toBe(false);
    expect(res.error.message).toContain(`Script execution failed with code 1: ${STDERR}`);
    expect(res.error.details.stderr).toBe(STDERR);
    expect(keysDeep(res.error)).not.toContain('script');
    // Content, not key names: the script must not appear under ANY key.
    expect(JSON.stringify(res)).not.toContain(sentScript());
  });

  it('write tool: failure details keep stderr, no script key anywhere', async () => {
    const tool = new OmniFocusWriteTool(cache);
    const res = (await tool.execute({
      mutation: { operation: 'create', target: 'task', data: { name: 'OMN-404 probe' } },
    })) as any;

    expect(res.success).toBe(false);
    expect(keysDeep(res.error)).not.toContain('script');
    expect(JSON.stringify(res.error)).toContain(STDERR);
    expect(JSON.stringify(res)).not.toContain(sentScript());
  });

  it('analyze tool: failure details keep stderr, no script key anywhere', async () => {
    const tool = new OmniFocusAnalyzeTool(cache);
    const res = (await tool.execute({
      analysis: { type: 'recurring_tasks', params: { operation: 'analyze' } },
    })) as any;

    expect(res.success).toBe(false);
    expect(keysDeep(res.error)).not.toContain('script');
    expect(JSON.stringify(res.error)).toContain(STDERR);
    expect(JSON.stringify(res)).not.toContain(sentScript());
  });
});
