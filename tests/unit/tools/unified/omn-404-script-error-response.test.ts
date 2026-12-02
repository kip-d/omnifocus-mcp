/**
 * OMN-404 (AUDIT #81): a failed read script must put its own error text in the
 * client-visible message, for every read handler that executes a script.
 * Before the fix four handlers (task list, task count, task id lookup, project
 * id lookup) replaced `result.error` with a fixed string.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { OmniFocusReadTool } from '../../../../src/tools/unified/OmniFocusReadTool.js';
import { CacheManager } from '../../../../src/cache/CacheManager.js';
import { createScriptError, SCRIPT_ERROR_CONTEXT } from '../../../../src/omnifocus/script-result-types.js';

vi.mock('../../../../src/cache/CacheManager');
vi.mock('../../../../src/omnifocus/OmniAutomation');

const CAUSE = 'Script timed out after 1ms (signal SIGTERM)';

describe('OMN-404: read handlers carry the script error text to the client', () => {
  let tool: OmniFocusReadTool;
  let execJsonSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    const cache = { get: vi.fn().mockReturnValue(null), set: vi.fn(), invalidate: vi.fn() } as unknown as CacheManager;
    tool = new OmniFocusReadTool(cache);
    execJsonSpy = vi.fn();
    vi.spyOn(tool as unknown as { execJson: unknown }, 'execJson' as never).mockImplementation(execJsonSpy as never);
  });

  // Built the way production builds it (executeJson returns createScriptError).
  const failure = () => createScriptError(CAUSE, SCRIPT_ERROR_CONTEXT.EXECUTION_ERROR, { stderr: 'killed' });

  const cases: Array<{ name: string; query: Record<string, unknown>; code: string; context: string }> = [
    {
      name: 'tasks list',
      query: { type: 'tasks', filters: { flagged: true }, limit: 5 },
      code: 'SCRIPT_ERROR',
      context: 'Failed to get tasks',
    },
    {
      name: 'tasks list (mode: today)',
      query: { type: 'tasks', mode: 'today' },
      code: 'SCRIPT_ERROR',
      context: 'Failed to get tasks (mode: today)',
    },
    {
      name: 'tasks smart_suggest phase 1',
      query: { type: 'tasks', mode: 'smart_suggest', limit: 2 },
      code: 'SCRIPT_ERROR',
      context: 'Failed to get tasks (mode: smart_suggest)',
    },
    {
      name: 'tasks count',
      query: { type: 'tasks', filters: { flagged: true }, countOnly: true },
      code: 'SCRIPT_ERROR',
      context: 'Failed to count tasks',
    },
    {
      name: 'task id lookup',
      query: { type: 'tasks', filters: { id: 'task-abc' } },
      code: 'SCRIPT_ERROR',
      context: 'Failed to find task with ID: task-abc',
    },
    {
      name: 'project id lookup',
      query: { type: 'projects', filters: { id: 'proj-abc' } },
      code: 'SCRIPT_ERROR',
      context: 'Failed to find project with ID: proj-abc',
    },
    {
      name: 'projects list',
      query: { type: 'projects' },
      code: 'SCRIPT_ERROR',
      context: 'Failed to query projects',
    },
    {
      name: 'projects count',
      query: { type: 'projects', countOnly: true },
      code: 'SCRIPT_ERROR',
      context: 'Failed to count projects',
    },
    { name: 'tags list', query: { type: 'tags' }, code: 'SCRIPT_ERROR', context: 'Failed to list tags' },
    {
      name: 'tags count',
      query: { type: 'tags', countOnly: true },
      code: 'SCRIPT_ERROR',
      context: 'Failed to count tags',
    },
    {
      name: 'perspectives list',
      query: { type: 'perspectives' },
      code: 'SCRIPT_ERROR',
      context: 'Failed to list perspectives',
    },
    { name: 'folders list', query: { type: 'folders' }, code: 'SCRIPT_ERROR', context: 'Failed to query folders' },
    {
      name: 'folders count',
      query: { type: 'folders', countOnly: true },
      code: 'SCRIPT_ERROR',
      context: 'Failed to count folders',
    },
  ];

  it.each(cases)('$name: message names the handler context AND the script cause', async ({ query, code, context }) => {
    execJsonSpy.mockResolvedValue(failure());

    const result = (await tool.execute({ query })) as any;

    expect(result.success).toBe(false);
    expect(result.error.code).toBe(code);
    expect(result.error.message).toContain(CAUSE);
    expect(result.error.message).toContain(context);
  });

  it('smart_suggest phase 2 failure names the cause too', async () => {
    const yesterday = new Date(Date.now() - 86_400_000).toISOString();
    execJsonSpy.mockResolvedValueOnce({
      success: true,
      data: {
        tasks: [{ id: 'best', flagged: true, available: true, dueDate: yesterday }],
        metadata: { total_matched: 1 },
      },
    });
    execJsonSpy.mockResolvedValueOnce(failure());

    const result = (await tool.execute({ query: { type: 'tasks', mode: 'smart_suggest', limit: 2 } })) as any;

    expect(result.success).toBe(false);
    expect(result.error.code).toBe('SCRIPT_ERROR');
    expect(result.error.message).toContain(CAUSE);
    expect(result.error.message).toContain('Failed to fetch smart_suggest shortlist details');
  });

  it('does not repeat the context when the script already prefixed its own error (tags)', async () => {
    execJsonSpy.mockResolvedValue(createScriptError('Failed to list tags: TypeError: x', 'ctx', { stderr: 's' }));
    const result = (await tool.execute({ query: { type: 'tags' } })) as any;
    expect(result.error.message).toBe('Failed to list tags: TypeError: x');
  });

  it('keeps stderr from the script error in details', async () => {
    execJsonSpy.mockResolvedValue(failure());
    const result = (await tool.execute({ query: { type: 'tasks', filters: { flagged: true } } })) as any;
    expect(result.error.details.stderr).toBe('killed');
  });
});
