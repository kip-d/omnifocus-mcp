/**
 * Unit tests for OmniFocusReadTool routing logic.
 *
 * Tests task ID lookup, project query routing (inline AST execution),
 * and error handling.
 * Uses execJson spy to control script results without OmniAutomation dependency.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { OmniFocusReadTool, isNarrowLookupFilter } from '../../../../src/tools/unified/OmniFocusReadTool.js';
import { CacheManager } from '../../../../src/cache/CacheManager.js';
import type { ScriptResult } from '../../../../src/omnifocus/script-result-types.js';
import { MODE_INJECTED_FIELDS } from '../../../../src/tools/tasks/task-query-pipeline.js';

vi.mock('../../../../src/cache/CacheManager');
vi.mock('../../../../src/omnifocus/OmniAutomation');

describe('OmniFocusReadTool', () => {
  let tool: OmniFocusReadTool;
  let execJsonSpy: ReturnType<typeof vi.fn>;
  let mockCache: CacheManager;

  beforeEach(() => {
    vi.clearAllMocks();

    mockCache = {
      get: vi.fn().mockReturnValue(null),
      set: vi.fn(),
      invalidate: vi.fn(),
    } as unknown as CacheManager;

    tool = new OmniFocusReadTool(mockCache);

    // Spy on execJson to control script results directly
    execJsonSpy = vi.fn();
    vi.spyOn(tool as any, 'execJson').mockImplementation(execJsonSpy);
  });

  describe('ID lookup fast path', () => {
    it('returns task with field projection for successful ID lookup', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {
          tasks: [{ id: 'task-abc', name: 'Test Task', completed: false, flagged: true, blocked: false }],
        },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'tasks', filters: { id: 'task-abc' }, fields: ['id', 'name'] },
      })) as any;

      expect(result.success).toBe(true);
      expect(result.data.tasks).toHaveLength(1);
      expect(result.data.tasks[0].id).toBe('task-abc');
      expect(result.data.tasks[0].name).toBe('Test Task');
      // Field projection: flagged should be excluded
      expect(result.data.tasks[0].flagged).toBeUndefined();
      expect(result.metadata.mode).toBe('id_lookup');
      // Narrow lookup → no dashboard-style summary (OMN-19 rule, matches executeProjectIdLookup).
      expect('summary' in result).toBe(false); // OMN-220: pin key-absence, not just `=== undefined`
    });

    it('returns NOT_FOUND error when task does not exist', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: { tasks: [] },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'tasks', filters: { id: 'nonexistent-id' } },
      })) as any;

      expect(result.success).toBe(false);
      expect(result.error.code).toBe('NOT_FOUND');
      expect(result.error.message).toContain('nonexistent-id');
    });

    it('returns ID_MISMATCH error when wrong task is returned', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {
          tasks: [{ id: 'wrong-id', name: 'Wrong Task', completed: false, flagged: false, blocked: false }],
        },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'tasks', filters: { id: 'expected-id' } },
      })) as any;

      expect(result.success).toBe(false);
      expect(result.error.code).toBe('ID_MISMATCH');
      expect(result.error.message).toContain('expected-id');
      expect(result.error.message).toContain('wrong-id');
    });

    it('returns SCRIPT_ERROR when script execution fails', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: false,
        error: 'OmniFocus not running',
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'tasks', filters: { id: 'any-id' } },
      })) as any;

      expect(result.success).toBe(false);
      expect(result.error.code).toBe('SCRIPT_ERROR');
      expect(result.error.message).toContain('any-id');
    });
  });

  // ─── Project query (inline AST execution) ─────────────────────────

  describe('project query routing', () => {
    it('returns projects from direct AST execution', async () => {
      const mockProjects = [
        { id: 'p1', name: 'Project 1', status: 'active' },
        { id: 'p2', name: 'Project 2', status: 'onHold' },
      ];

      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: { projects: mockProjects, metadata: { total_available: 2 } },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'projects' },
      })) as any;

      expect(result.success).toBe(true);
      expect(result.data.projects).toHaveLength(2);
      expect(result.data.projects[0].id).toBe('p1');
      expect(result.data.projects[1].id).toBe('p2');
    });

    it('applies field projection to project results', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {
          projects: [{ id: 'p1', name: 'Test Project', status: 'active', note: 'some note', flagged: false }],
          metadata: { total_available: 1 },
        },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'projects', fields: ['name', 'status'] },
      })) as any;

      expect(result.success).toBe(true);
      const proj = result.data.projects[0];
      expect(proj.id).toBe('p1'); // id always included
      expect(proj.name).toBe('Test Project');
      expect(proj.status).toBe('active');
      // Fields not requested should be stripped
      expect(proj.note).toBeUndefined();
      expect(proj.flagged).toBeUndefined();
    });

    it('handles script errors for project queries', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: false,
        error: 'OmniFocus not running',
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'projects' },
      })) as any;

      expect(result.success).toBe(false);
      expect(result.error.code).toBe('SCRIPT_ERROR');
    });

    it('passes limit to AST builder', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: { projects: [], metadata: { total_available: 0 } },
      } satisfies ScriptResult);

      await tool.execute({
        query: { type: 'projects', limit: 10 },
      });

      // Verify execJson was called (script contains the limit)
      expect(execJsonSpy).toHaveBeenCalledTimes(1);
      const scriptArg = execJsonSpy.mock.calls[0][0] as string;
      expect(scriptArg).toContain('10'); // limit embedded in script
    });

    it('caches project results and returns from cache on hit', async () => {
      const cachedData = {
        projects: [{ id: 'cached-1', name: 'Cached Project' }],
      };
      (mockCache.get as ReturnType<typeof vi.fn>).mockReturnValue(cachedData);

      const result = (await tool.execute({
        query: { type: 'projects' },
      })) as any;

      expect(result.success).toBe(true);
      expect(result.data.projects).toEqual(cachedData.projects);
      expect(result.metadata.from_cache).toBe(true);
      // execJson should not be called when cache hits
      expect(execJsonSpy).not.toHaveBeenCalled();
    });

    it('stores results in cache after fresh query', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {
          projects: [{ id: 'p1', name: 'Fresh', status: 'active' }],
          metadata: { total_available: 1 },
        },
      } satisfies ScriptResult);

      await tool.execute({
        query: { type: 'projects' },
      });

      expect(mockCache.set).toHaveBeenCalledWith(
        'projects',
        expect.any(String),
        expect.objectContaining({ projects: expect.any(Array) }),
      );
    });

    it('parses date strings into Date objects', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {
          projects: [
            {
              id: 'p1',
              name: 'Dated Project',
              dueDate: '2025-12-31T17:00:00.000Z',
              completionDate: null,
              nextReviewDate: '2025-06-15T00:00:00.000Z',
            },
          ],
          metadata: { total_available: 1 },
        },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'projects', details: true },
      })) as any;

      expect(result.success).toBe(true);
      const proj = result.data.projects[0];
      // Dates should be parsed into Date objects
      expect(proj.dueDate).toBeInstanceOf(Date);
      expect(proj.nextReviewDate).toBeInstanceOf(Date);
      // OMN-81: completionDate now survives projection (was previously stripped
      // because ProjectFieldEnum erroneously had `completedDate`, a name with
      // no OmniJS Project property, causing silent total failure). After the
      // rename, completionDate is in the enum + DETAIL_PROJECT_FIELDS, so
      // details:true includes it; OMN-80's null-preservation now applies to
      // the consumer-visible field.
      expect(proj.completionDate).toBeNull();
    });

    // OMN-80: regression — null dueDate from the script must NOT be silently
    // converted to undefined. The pre-fix bug at parseProjects() lines 688-691
    // (`x ? new Date(x) : undefined`) lost the explicit-null signal; fixed to
    // preserve it (`x ? new Date(x) : null`).
    it('OMN-80: explicit null dueDate survives parsing as null (not undefined)', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {
          projects: [{ id: 'p_nulldue', name: 'No Due Date Project', dueDate: null, lastReviewDate: null }],
          metadata: { total_available: 1 },
        },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'projects', details: true },
      })) as any;

      expect(result.success).toBe(true);
      const proj = result.data.projects[0];
      expect(proj.dueDate).toBeNull();
      expect(proj.lastReviewDate).toBeNull();
    });

    // OMN-81: completionDate is now the canonical name (was completedDate,
    // which the OmniJS Project class doesn't have → script always emitted
    // null → user-facing silent total failure). After the rename + adding
    // completionDate to DETAIL_PROJECT_FIELDS, completed projects' dates
    // survive end-to-end.
    it('OMN-81: explicit fields:["completionDate"] returns the parsed Date', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {
          projects: [{ id: 'p_done', name: 'Done Project', completionDate: '2026-04-01T17:00:00.000Z' }],
          metadata: { total_available: 1 },
        },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'projects', fields: ['completionDate'] },
      })) as any;

      expect(result.success).toBe(true);
      const proj = result.data.projects[0];
      expect(proj.completionDate).toBeInstanceOf(Date);
      // AUDIT #80: the mocked row proves only the parse. This proves the script
      // the handler built can emit the field at all.
      const script = execJsonSpy.mock.calls[0][0] as string;
      expect(script).toMatch(/\bcompletionDate\s*:/);
    });

    it('OMN-81: completionDate is included in details:true output', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {
          projects: [{ id: 'p_done', name: 'Done Project', completionDate: '2026-04-01T17:00:00.000Z' }],
          metadata: { total_available: 1 },
        },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'projects', details: true },
      })) as any;

      expect(result.success).toBe(true);
      const proj = result.data.projects[0];
      expect(proj.completionDate).toBeInstanceOf(Date);
      // AUDIT #80: the mocked row proves only the parse. This proves the script
      // the handler built can emit the field at all.
      const script = execJsonSpy.mock.calls[0][0] as string;
      expect(script).toMatch(/\bcompletionDate\s*:/);
    });
  });

  // ─── projects filter wiring (OMN-156 typed transform; OMN-161 folded into the union) ──────────────

  describe('projects filter wiring', () => {
    it('projects query with flagged filter reaches the script builder (was silently dropped, V7)', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: { projects: [], metadata: { total_available: 0 } },
      } satisfies ScriptResult);

      await tool.execute({
        query: { type: 'projects', filters: { flagged: true } },
      });

      expect(execJsonSpy).toHaveBeenCalledTimes(1);
      const script = execJsonSpy.mock.calls[0][0] as string;
      // buildFilteredProjectsScript receives flagged:true — the generated script
      // must reference project.flagged (not just match all)
      expect(script).toMatch(/project\.flagged/i);
    });
  });

  // ─── OMN-19: summary suppression on narrow lookups ─────────────
  // Linear OMN-19 — trim review/bottleneck summary from project lookup responses.
  // Decision: heuristic over explicit param. Skip summary iff the caller
  // provided a narrow lookup filter (name-search or id). Broad browses
  // (no filter, status-only, folder-only) still return the summary, which
  // is useful for weekly-review workflows. See Linear issue for the full
  // Option 1 / 2 / 3 trade-off.
  describe('OMN-19 summary suppression on narrow lookups', () => {
    const projectsPayload = {
      success: true as const,
      data: {
        projects: [{ id: 'p1', name: 'OmniFocus MCP', status: 'active' }],
        metadata: { total_available: 1 },
      },
    };

    it('strips summary when name.contains filter is present (lookup-by-name)', async () => {
      execJsonSpy.mockResolvedValueOnce(projectsPayload satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'projects', filters: { name: { contains: 'OmniFocus' } } },
      })) as any;

      expect(result.success).toBe(true);
      expect('summary' in result).toBe(false); // OMN-220: pin key-absence, not just `=== undefined`
    });

    // OMN-131: an unsupported NOT payload used to compile to an EMPTY filter —
    // the query silently returned ALL tasks. It must reject before any script
    // reaches OmniFocus.
    it('OMN-131: NOT:{tags:{any}} rejects with InvalidParams instead of matching everything', async () => {
      await expect(
        tool.execute({
          query: { type: 'tasks', filters: { NOT: { tags: { any: ['someday'] } } } },
        }),
      ).rejects.toThrow(/Invalid parameters/);
      expect(execJsonSpy).not.toHaveBeenCalled();
    });

    // OMN-365: `limit:'0x10'` used to silently coerce to 16 via bare
    // `Number(val)`. coerceNumber's decimal-only-string regex now leaves a hex
    // string unconverted, so z.number() rejects the STRING "0x10" outright.
    // Asserts the client-visible McpError text through tool.execute() — the
    // validation entry point — not a schema-level safeParse check.
    it('OMN-365: limit:"0x10" rejects with InvalidParams instead of silently coercing to 16', async () => {
      await expect(
        tool.execute({
          query: { type: 'tasks', limit: '0x10' },
        } as any),
      ).rejects.toThrow(/Invalid parameters: query\.limit: Expected number, received string/);
      expect(execJsonSpy).not.toHaveBeenCalled();
    });

    // OMN-142: a projects name filter must compile to a name-only predicate.
    // The old path routed name → search → ProjectFilter.text, which also
    // matched project NOTE content.
    it('OMN-142: name filter generates a name-only project predicate (no note match)', async () => {
      execJsonSpy.mockResolvedValueOnce(projectsPayload satisfies ScriptResult);

      await tool.execute({
        query: { type: 'projects', filters: { name: { contains: 'OmniFocus' } } },
      });

      const script = execJsonSpy.mock.calls[0][0] as string;
      expect(script).toMatch(/project\.name[^\n]*omnifocus/i);
      expect(script).not.toMatch(/project\.note[^\n]*omnifocus/i);
    });

    // OMN-142 adjacent guard: filters.text on projects keeps full-text
    // semantics (name OR note).
    it('OMN-142: text filter still matches project notes', async () => {
      execJsonSpy.mockResolvedValueOnce(projectsPayload satisfies ScriptResult);

      await tool.execute({
        query: { type: 'projects', filters: { text: { contains: 'OmniFocus' } } },
      });

      const script = execJsonSpy.mock.calls[0][0] as string;
      expect(script).toMatch(/project\.name[^\n]*omnifocus/i);
      expect(script).toMatch(/project\.note[^\n]*omnifocus/i);
    });

    it('strips summary when id filter is present (lookup-by-id)', async () => {
      execJsonSpy.mockResolvedValueOnce(projectsPayload satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'projects', filters: { id: 'p1' } },
      })) as any;

      expect(result.success).toBe(true);
      expect('summary' in result).toBe(false); // OMN-220: pin key-absence, not just `=== undefined`
    });

    it('preserves summary for broad browses (no narrow filter)', async () => {
      execJsonSpy.mockResolvedValueOnce(projectsPayload satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'projects' },
      })) as any;

      expect(result.success).toBe(true);
      expect(result.summary).toBeDefined();
      expect(result.summary.total_projects).toBe(1);
    });

    it('preserves summary for status-only browses (dashboard-like)', async () => {
      execJsonSpy.mockResolvedValueOnce(projectsPayload satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'projects', filters: { status: 'active' } },
      })) as any;

      expect(result.success).toBe(true);
      expect(result.summary).toBeDefined();
    });

    it('strips summary on cache hit when narrow lookup', async () => {
      (mockCache.get as ReturnType<typeof vi.fn>).mockReturnValue({
        projects: [{ id: 'cached-1', name: 'Cached Project', status: 'active' }],
      });

      const result = (await tool.execute({
        query: { type: 'projects', filters: { name: { contains: 'Cached' } } },
      })) as any;

      expect(result.success).toBe(true);
      expect(result.metadata.from_cache).toBe(true);
      expect('summary' in result).toBe(false); // OMN-220: pin key-absence, not just `=== undefined`
    });
  });

  // ─── OMN-223: task summary suppression on narrow lookups ───────
  // Extends the OMN-19 rule (projects: name || text || id → no summary) to the
  // task main query path. OMN-219 covered only the id fast path; text/name task
  // lookups still emitted the full dashboard summary — inconsistent with projects.
  describe('OMN-223 task summary suppression on narrow lookups', () => {
    const tasksPayload = {
      success: true as const,
      data: {
        tasks: [{ id: 't1', name: 'Review budget', completed: false, flagged: false, blocked: false }],
        metadata: { total_matched: 1 },
      },
    };

    it('strips summary when text.contains filter is present (lookup-by-text)', async () => {
      execJsonSpy.mockResolvedValueOnce(tasksPayload satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'tasks', filters: { text: { contains: 'budget' } } },
      })) as any;

      expect(result.success).toBe(true);
      expect('summary' in result).toBe(false); // OMN-220: pin key-absence, not just `=== undefined`
    });

    it('strips summary when name.contains filter is present (lookup-by-name)', async () => {
      execJsonSpy.mockResolvedValueOnce(tasksPayload satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'tasks', filters: { name: { contains: 'budget' } } },
      })) as any;

      expect(result.success).toBe(true);
      expect('summary' in result).toBe(false); // OMN-220: pin key-absence, not just `=== undefined`
    });

    it('strips summary on mode:"search" with a text filter', async () => {
      execJsonSpy.mockResolvedValueOnce(tasksPayload satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'tasks', mode: 'search', filters: { text: { contains: 'budget' } } },
      })) as any;

      expect(result.success).toBe(true);
      expect('summary' in result).toBe(false); // OMN-220: pin key-absence, not just `=== undefined`
    });

    it('preserves summary for broad browses (no narrow filter)', async () => {
      execJsonSpy.mockResolvedValueOnce(tasksPayload satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'tasks' },
      })) as any;

      expect(result.success).toBe(true);
      expect(result.summary).toBeDefined();
      expect(result.summary.total_count).toBe(1);
    });

    it('preserves summary for flagged-only browses (dashboard-like)', async () => {
      execJsonSpy.mockResolvedValueOnce(tasksPayload satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'tasks', filters: { flagged: true } },
      })) as any;

      expect(result.success).toBe(true);
      expect(result.summary).toBeDefined();
    });

    it('preserves summary for mode-only browses (mode:"overdue")', async () => {
      execJsonSpy.mockResolvedValueOnce(tasksPayload satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'tasks', mode: 'overdue' },
      })) as any;

      expect(result.success).toBe(true);
      expect(result.summary).toBeDefined();
    });
  });

  // ─── OMN-229: OR-branch narrow-lookup summary suppression ──────
  // Extends the OMN-19/OMN-223 rule to OR-composed filters. QueryCompiler
  // routes OR conditions into filter.orBranches rather than merging them into
  // top-level text/name, so an OR-composed narrow lookup (e.g. text.contains
  // 'meeting' OR text.contains 'budget') used to keep the full summary. Rule:
  // an OR filter narrows iff EVERY branch narrows.
  describe('OMN-229 OR-branch narrow-lookup summary suppression', () => {
    const tasksPayload = {
      success: true as const,
      data: {
        tasks: [{ id: 't1', name: 'Review budget', completed: false, flagged: false, blocked: false }],
        metadata: { total_matched: 1 },
      },
    };

    const projectsPayload = {
      success: true as const,
      data: {
        projects: [{ id: 'p1', name: 'OmniFocus MCP', status: 'active' }],
        metadata: { total_available: 1 },
      },
    };

    it('strips summary for tasks when OR composes two text-narrow branches', async () => {
      execJsonSpy.mockResolvedValueOnce(tasksPayload satisfies ScriptResult);

      const result = (await tool.execute({
        query: {
          type: 'tasks',
          filters: {
            OR: [{ text: { contains: 'meeting' } }, { text: { contains: 'budget' } }],
          },
        },
      })) as any;

      expect(result.success).toBe(true);
      expect('summary' in result).toBe(false); // OMN-220: pin key-absence, not just `=== undefined`
    });

    it('strips summary for projects when OR composes two text-narrow branches', async () => {
      execJsonSpy.mockResolvedValueOnce(projectsPayload satisfies ScriptResult);

      const result = (await tool.execute({
        query: {
          type: 'projects',
          filters: {
            OR: [{ text: { contains: 'meeting' } }, { name: { contains: 'budget' } }],
          },
        },
      })) as any;

      expect(result.success).toBe(true);
      expect('summary' in result).toBe(false); // OMN-220: pin key-absence, not just `=== undefined`
    });

    it('preserves summary when one OR branch is broad-only (e.g. {flagged: true})', async () => {
      execJsonSpy.mockResolvedValueOnce(tasksPayload satisfies ScriptResult);

      const result = (await tool.execute({
        query: {
          type: 'tasks',
          filters: {
            OR: [{ text: { contains: 'budget' } }, { flagged: true }],
          },
        },
      })) as any;

      expect(result.success).toBe(true);
      expect(result.summary).toBeDefined();
    });

    it('preserves summary for projects when one OR branch is broad-only (e.g. {flagged: true})', async () => {
      execJsonSpy.mockResolvedValueOnce(projectsPayload satisfies ScriptResult);

      const result = (await tool.execute({
        query: {
          type: 'projects',
          filters: {
            OR: [{ name: { contains: 'budget' } }, { flagged: true }],
          },
        },
      })) as any;

      expect(result.success).toBe(true);
      expect(result.summary).toBeDefined();
    });

    // Nested OR branches aren't reachable through the public schema today (one
    // level only), but TaskFilter/ProjectFilter.orBranches is recursive by type
    // — pin the predicate's own recursion directly against the compiled shape.
    it('treats a nested OR branch (every sub-branch narrow) as narrow', () => {
      expect(
        isNarrowLookupFilter({
          orBranches: [{ text: 'meeting' }, { orBranches: [{ name: 'budget' }, { id: 't1' }] }],
        }),
      ).toBe(true);
    });

    it('treats a nested OR branch with a broad-only leaf as not narrow', () => {
      expect(
        isNarrowLookupFilter({
          orBranches: [{ text: 'meeting' }, { orBranches: [{ name: 'budget' }, {}] }],
        }),
      ).toBe(false);
    });
  });

  // ─── OMN-40: project id-lookup correctness ─────────────────────

  describe('OMN-40 project id-lookup', () => {
    it('returns the requested project for id filter (was previously ignored)', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {
          projects: [{ id: 'h1Y_Mpkz5fL', name: 'Personal/Miscellaneous', status: 'active' }],
          metadata: { total_available: 1 },
        },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'projects', filters: { id: 'h1Y_Mpkz5fL' } },
      })) as any;

      expect(result.success).toBe(true);
      expect(result.data.projects).toHaveLength(1);
      expect(result.data.projects[0].id).toBe('h1Y_Mpkz5fL');
      expect(result.metadata.mode).toBe('id_lookup');
    });

    it('returns NOT_FOUND when the id does not match any project', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: { projects: [], metadata: { total_available: 0 } },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'projects', filters: { id: 'nonexistent-id' } },
      })) as any;

      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('NOT_FOUND');
    });

    it('returns ID_MISMATCH if the script returns a project with a different id (defensive)', async () => {
      // This shouldn't happen with Project.byIdentifier(), but the mismatch
      // check guards against future script-builder bugs of the same shape.
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {
          projects: [{ id: 'wrong-id', name: 'Some Other Project', status: 'active' }],
          metadata: { total_available: 1 },
        },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'projects', filters: { id: 'requested-id' } },
      })) as any;

      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('ID_MISMATCH');
    });

    it('uses Project.byIdentifier() in the script (O(1) lookup, not iteration)', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {
          projects: [{ id: 'p1', name: 'P', status: 'active' }],
          metadata: { total_available: 1 },
        },
      } satisfies ScriptResult);

      await tool.execute({ query: { type: 'projects', filters: { id: 'p1' } } });

      const scriptArg = execJsonSpy.mock.calls[0][0] as string;
      expect(scriptArg).toContain('Project.byIdentifier');
    });
  });

  // ─── Thin-by-default project field resolution ──────────────────

  describe('thin-by-default project field resolution', () => {
    it('uses MINIMAL_PROJECT_FIELDS when no fields or details specified', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {
          projects: [
            {
              id: 'p1',
              name: 'Proj',
              status: 'active',
              flagged: false,
              note: 'big note here',
              folderPath: 'Work/Projects',
              sequential: true,
              lastReviewDate: '2026-01-01T00:00:00.000Z',
              nextReviewDate: '2026-03-01T00:00:00.000Z',
            },
          ],
          metadata: { total_available: 1 },
        },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'projects' },
      })) as any;

      expect(result.success).toBe(true);
      const proj = result.data.projects[0];
      expect(proj.id).toBeDefined();
      expect(proj.name).toBeDefined();
      // Detail fields should be stripped by post-hoc projection
      expect(proj.folderPath).toBeUndefined();
      expect(proj.sequential).toBeUndefined();
      expect(proj.lastReviewDate).toBeUndefined();
      expect(proj.nextReviewDate).toBeUndefined();
      expect(proj.note).toBeUndefined();
    });

    it('includes all fields when details=true', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {
          projects: [
            {
              id: 'p1',
              name: 'Proj',
              status: 'active',
              note: 'a note',
              folderPath: 'some/path',
              sequential: true,
              lastReviewDate: '2026-01-01T00:00:00.000Z',
              nextReviewDate: '2026-03-01T00:00:00.000Z',
            },
          ],
          metadata: { total_available: 1 },
        },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'projects', details: true },
      })) as any;

      expect(result.success).toBe(true);
      const proj = result.data.projects[0];
      // All fields should be present
      expect(proj.id).toBeDefined();
      expect(proj.name).toBeDefined();
      expect(proj.folderPath).toBe('some/path');
      expect(proj.sequential).toBe(true);
    });
  });

  // ─── Tag listing (inlined from TagsTool) ─────────────────────────

  describe('tag listing', () => {
    it('returns tags from direct AST execution', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {
          ok: true,
          v: 'ast',
          items: [
            { id: 'tag1', name: 'Work' },
            { id: 'tag2', name: 'Personal' },
          ],
          summary: { total: 2 },
        },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'tags' },
      })) as any;

      expect(result.success).toBe(true);
      expect(result.data.tags).toHaveLength(2);
      expect(result.data.tags[0].id).toBe('tag1');
      expect(result.data.tags[1].id).toBe('tag2');
    });

    it('handles script errors for tag queries', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: false,
        error: 'OmniFocus not running',
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'tags' },
      })) as any;

      expect(result.success).toBe(false);
      expect(result.error.code).toBe('SCRIPT_ERROR');
    });

    it('caches tag results and returns from cache on hit', async () => {
      const cachedResponse = {
        success: true,
        data: { tags: [{ id: 'cached-tag', name: 'Cached' }] },
      };
      (mockCache.get as ReturnType<typeof vi.fn>).mockReturnValue(cachedResponse);

      const result = (await tool.execute({
        query: { type: 'tags' },
      })) as any;

      // Cached response returned as-is
      expect(result.success).toBe(true);
      expect(result.data.tags).toEqual(cachedResponse.data.tags);
      // execJson should not be called when cache hits
      expect(execJsonSpy).not.toHaveBeenCalled();
    });

    it('stores results in cache after fresh query', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {
          ok: true,
          v: 'ast',
          items: [{ id: 'tag1', name: 'Fresh Tag' }],
          summary: { total: 1 },
        },
      } satisfies ScriptResult);

      await tool.execute({
        query: { type: 'tags' },
      });

      expect(mockCache.set).toHaveBeenCalledWith('tags', expect.any(String), expect.any(Object));
    });

    it('handles empty tag list', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {
          ok: true,
          v: 'ast',
          items: [],
          summary: { total: 0 },
        },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'tags' },
      })) as any;

      expect(result.success).toBe(true);
      expect(result.data.tags).toHaveLength(0);
    });
  });

  // ─── Thin-by-default field resolution ─────────────────────────

  describe('thin-by-default field resolution', () => {
    it('generates script with MINIMAL_FIELDS when no fields or details specified', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: { tasks: [{ id: 't1', name: 'Test' }] },
      } satisfies ScriptResult);

      await tool.execute({
        query: { type: 'tasks' },
      });

      // Script should use minimal fields — should NOT contain 'note' projection
      const scriptArg = execJsonSpy.mock.calls[0][0] as string;
      expect(scriptArg).toContain('task.name');
      expect(scriptArg).toContain('task.flagged');
      expect(scriptArg).not.toContain('estimatedMinutes');
      expect(scriptArg).not.toContain('parentTaskId');
    });

    it('generates script with DEFAULT_FIELDS when details=true', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: { tasks: [{ id: 't1', name: 'Test', note: 'full note', estimatedMinutes: 30 }] },
      } satisfies ScriptResult);

      await tool.execute({
        query: { type: 'tasks', details: true },
      });

      const scriptArg = execJsonSpy.mock.calls[0][0] as string;
      // Should have detail fields
      expect(scriptArg).toContain('estimatedMinutes');
      expect(scriptArg).toContain('parentTaskId');
      // Note should be full (no substring truncation)
      expect(scriptArg).not.toContain('substring');
    });

    it('uses exact user fields when explicitly provided', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: { tasks: [{ id: 't1', name: 'Test', note: 'some note' }] },
      } satisfies ScriptResult);

      await tool.execute({
        query: { type: 'tasks', fields: ['id', 'name', 'note'] },
      });

      const scriptArg = execJsonSpy.mock.calls[0][0] as string;
      expect(scriptArg).toContain('task.name');
      // Note should be present but truncated (user didn't set details=true)
      expect(scriptArg).toContain('substring');
    });

    it('does not truncate note when details=true with explicit fields', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: { tasks: [{ id: 't1', note: 'full' }] },
      } satisfies ScriptResult);

      await tool.execute({
        query: { type: 'tasks', fields: ['id', 'note'], details: true },
      });

      const scriptArg = execJsonSpy.mock.calls[0][0] as string;
      expect(scriptArg).not.toContain('substring');
    });

    it('uses DEFAULT_FIELDS for ID lookup (detail view)', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: { tasks: [{ id: 'task-abc', name: 'Test', completed: false }] },
      } satisfies ScriptResult);

      await tool.execute({
        query: { type: 'tasks', filters: { id: 'task-abc' } },
      });

      const scriptArg = execJsonSpy.mock.calls[0][0] as string;
      // ID lookup should have full fields
      expect(scriptArg).toContain('estimatedMinutes');
      // And no truncation
      expect(scriptArg).not.toContain('substring');
    });

    it('includes fields_mode in metadata', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: { tasks: [{ id: 't1', name: 'Test' }] },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'tasks' },
      })) as any;

      expect(result.metadata.fields_mode).toBe('minimal');
    });

    it('reports fields_mode as detailed when details=true', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: { tasks: [{ id: 't1', name: 'Test' }] },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'tasks', details: true },
      })) as any;

      expect(result.metadata.fields_mode).toBe('detailed');
    });

    it('reports fields_mode as explicit when fields are provided', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: { tasks: [{ id: 't1', name: 'Test' }] },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'tasks', fields: ['id', 'name'] },
      })) as any;

      expect(result.metadata.fields_mode).toBe('explicit');
    });

    it('merges today mode extra fields into MINIMAL_FIELDS', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {
          tasks: [{ id: 't1', name: 'Test', dueDate: '2026-03-01T17:00:00.000Z', reason: 'due_soon' }],
        },
      } satisfies ScriptResult);

      await tool.execute({
        query: { type: 'tasks', mode: 'today' },
      });

      const scriptArg = execJsonSpy.mock.calls[0][0] as string;
      // OMN-232: pin against the exported MODE_INJECTED_FIELDS source of truth
      // rather than repeating the literals, so this test fails if the splice
      // site in OmniFocusReadTool drifts from the constant it's meant to use.
      for (const field of MODE_INJECTED_FIELDS) {
        expect(scriptArg).toContain(field);
      }
      // But not all detail fields (note shouldn't be there)
      expect(scriptArg).not.toContain('estimatedMinutes');
    });
  });

  // ─── Inbox + Sort (OMN-335 slice 2: embedded in-script) ──────────────────

  describe('inbox mode with user-specified sort', () => {
    it('sorts via buildInboxScript (sort-before-slice), not post-hoc (OMN-335 slice 2)', async () => {
      // buildInboxScript now embeds the sort itself (slice 2, D1): it sorts the
      // FULL inbox match population before slicing to limit/offset, so execJson
      // (mocked here) returns already-sorted rows — unlike the pre-slice-2 world,
      // where inbox sort was a post-hoc re-sort of whatever DB order the script
      // returned. Pin both the pass-through order AND the script shape so a
      // regression back to post-hoc-only sorting is caught even if this mock
      // data happened to already look sorted.
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {
          tasks: [
            { id: 't1', name: 'Apple', dueDate: '2026-02-15T17:00:00.000Z' },
            { id: 't2', name: 'Banana', dueDate: '2026-03-01T17:00:00.000Z' },
            { id: 't3', name: 'Cherry', dueDate: null },
          ],
        },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: {
          type: 'tasks',
          filters: { project: null },
          sort: [{ field: 'name', direction: 'asc' }],
        },
      })) as any;

      expect(result.success).toBe(true);
      const names = result.data.tasks.map((t: any) => t.name);
      expect(names).toEqual(['Apple', 'Banana', 'Cherry']);
      expect(result.metadata.sort_applied).toBe(true);

      const script = execJsonSpy.mock.calls[0][0] as string;
      expect(script).toContain('inbox.forEach');
      expect(script).toContain('allResults.sort(');
    });
  });

  // ─── Perspectives listing (inlined from PerspectivesTool) ──────────

  describe('perspectives listing', () => {
    it('returns perspectives sorted by name', async () => {
      // Mock buildScript on the omniAutomation instance
      (tool as any).omniAutomation.buildScript = vi.fn().mockReturnValue('mock-perspectives-script');

      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {
          items: [
            { name: 'Projects', isBuiltIn: true },
            { name: 'Custom View', isBuiltIn: false },
            { name: 'Inbox', isBuiltIn: true },
          ],
          metadata: { count: 3 },
        },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'perspectives' },
      })) as any;

      expect(result.success).toBe(true);
      expect(result.data.perspectives).toHaveLength(3);
      // Verify sorted by name
      const names = result.data.perspectives.map((p: any) => p.name);
      expect(names).toEqual(['Custom View', 'Inbox', 'Projects']);
    });

    it('pages the name-sorted list with limit and offset, and says when more remain', async () => {
      (tool as any).omniAutomation.buildScript = vi.fn().mockReturnValue('mock-perspectives-script');
      const items = ['Delta', 'Alpha', 'Charlie', 'Bravo'].map((name) => ({ name, type: 'custom' }));
      const page = async (paging: Record<string, number>) => {
        (tool as any).execJson = vi.fn().mockResolvedValue({ success: true, data: { items: [...items] } });
        const result: any = await tool.execute({ query: { type: 'perspectives', ...paging } });
        return { names: result.data.perspectives.map((p: any) => p.name), ...result.metadata };
      };

      expect(await page({ limit: 2, offset: 1 })).toMatchObject({
        names: ['Bravo', 'Charlie'],
        total_count: 4,
        returned_count: 2,
        offset: 1,
        truncated: true,
      });
      expect(await page({ offset: 2 })).toMatchObject({ names: ['Charlie', 'Delta'], total_count: 4 });
      const all = await page({});
      expect(all.names).toHaveLength(4);
      expect(all.truncated).toBeUndefined();
    });

    it('handles perspectives property in script response', async () => {
      (tool as any).omniAutomation.buildScript = vi.fn().mockReturnValue('mock-perspectives-script');

      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {
          perspectives: [
            { name: 'Flagged', isBuiltIn: true },
            { name: 'Review', isBuiltIn: true },
          ],
        },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'perspectives' },
      })) as any;

      expect(result.success).toBe(true);
      expect(result.data.perspectives).toHaveLength(2);
    });

    it('OMN-155: default query builds the script with includeFull:false (counts-only)', async () => {
      const buildScriptSpy = vi.fn().mockReturnValue('mock-perspectives-script');
      (tool as any).omniAutomation.buildScript = buildScriptSpy;

      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: { items: [] },
      } satisfies ScriptResult);

      await tool.execute({ query: { type: 'perspectives' } });

      expect(buildScriptSpy).toHaveBeenCalledTimes(1);
      expect(buildScriptSpy.mock.calls[0][1]).toEqual({ includeFull: false });
    });

    it('OMN-155: details:true builds the script with includeFull:true (full rules)', async () => {
      const buildScriptSpy = vi.fn().mockReturnValue('mock-perspectives-script');
      (tool as any).omniAutomation.buildScript = buildScriptSpy;

      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: { items: [] },
      } satisfies ScriptResult);

      await tool.execute({ query: { type: 'perspectives', details: true } });

      expect(buildScriptSpy).toHaveBeenCalledTimes(1);
      expect(buildScriptSpy.mock.calls[0][1]).toEqual({ includeFull: true });
    });

    it('returns empty array when no perspectives found', async () => {
      (tool as any).omniAutomation.buildScript = vi.fn().mockReturnValue('mock-perspectives-script');

      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {},
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'perspectives' },
      })) as any;

      expect(result.success).toBe(true);
      expect(result.data.perspectives).toHaveLength(0);
    });

    it('handles script errors for perspective queries', async () => {
      (tool as any).omniAutomation.buildScript = vi.fn().mockReturnValue('mock-perspectives-script');

      execJsonSpy.mockResolvedValueOnce({
        success: false,
        error: 'OmniFocus not running',
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'perspectives' },
      })) as any;

      expect(result.success).toBe(false);
      expect(result.error.code).toBe('SCRIPT_ERROR');
    });

    it('handles thrown errors gracefully', async () => {
      (tool as any).omniAutomation.buildScript = vi.fn().mockReturnValue('mock-perspectives-script');

      execJsonSpy.mockRejectedValueOnce(new Error('Connection timeout'));

      const result = (await tool.execute({
        query: { type: 'perspectives' },
      })) as any;

      expect(result.success).toBe(false);
      expect(result.error.code).toBe('UNKNOWN_ERROR');
      expect(result.error.message).toBe('Connection timeout');
    });
  });

  // OMN-35: coverage for previously-untested execute()-path branches. All
  // characterization tests — same execJsonSpy + mockCache harness used above.
  // Bug 6 (null→undefined in parseProjects) is split to OMN-80 as a separate
  // behavior change.

  describe('folder query (OMN-35 gap 1)', () => {
    it('fresh query: runs script, returns folders, caches, sets total_folders metadata', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {
          folders: [
            { id: 'f1', name: 'Work' },
            { id: 'f2', name: 'Personal' },
          ],
        },
      } satisfies ScriptResult);

      const result = (await tool.execute({ query: { type: 'folders' } })) as any;

      expect(result.success).toBe(true);
      expect(result.data.folders).toHaveLength(2);
      expect(result.metadata.total_folders).toBe(2);
      expect(result.metadata.from_cache).not.toBe(true);
      expect(mockCache.set).toHaveBeenCalledWith('folders', 'folders_list_basic', { folders: expect.any(Array) });
    });

    it('cache hit: returns cached folders, does NOT call execJson, from_cache:true', async () => {
      (mockCache.get as ReturnType<typeof vi.fn>).mockReturnValueOnce({
        folders: [{ id: 'f1', name: 'Cached' }],
      });

      const result = (await tool.execute({ query: { type: 'folders' } })) as any;

      expect(result.success).toBe(true);
      expect(result.data.folders).toEqual([{ id: 'f1', name: 'Cached' }]);
      expect(result.metadata.from_cache).toBe(true);
      expect(execJsonSpy).not.toHaveBeenCalled();
    });

    it('data.items fallback when no data.folders key (script-shape tolerance)', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: { items: [{ id: 'f9', name: 'FromItems' }] },
      } satisfies ScriptResult);

      const result = (await tool.execute({ query: { type: 'folders' } })) as any;

      expect(result.success).toBe(true);
      expect(result.data.folders).toEqual([{ id: 'f9', name: 'FromItems' }]);
    });

    it('script error: returns SCRIPT_ERROR with the script-supplied message', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: false,
        error: 'JXA folder enumeration failed',
        details: 'permission denied',
      } satisfies ScriptResult);

      const result = (await tool.execute({ query: { type: 'folders' } })) as any;

      expect(result.success).toBe(false);
      expect(result.error.code).toBe('SCRIPT_ERROR');
      // OMN-404: handler context first, then the script's own text.
      expect(result.error.message).toBe('Failed to query folders: JXA folder enumeration failed');
      expect(mockCache.set).not.toHaveBeenCalled();
    });
  });

  describe('OMN-154: folders surface total_available as total_count (R7)', () => {
    it('truncated when the 100-cap hides folders', async () => {
      const folders100 = Array.from({ length: 100 }, (_, i) => ({ id: `f${i}`, name: `Folder ${i}` }));
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {
          folders: folders100,
          metadata: { total_available: 120 },
        },
      } satisfies ScriptResult);

      const result = (await tool.execute({ query: { type: 'folders' } })) as any;

      expect(result.success).toBe(true);
      expect(result.metadata.total_count).toBe(120);
      expect(result.metadata.returned_count).toBe(100);
      expect(result.metadata.total_folders).toBe(120);
      expect(result.metadata.truncated).toBe(true);
    });

    it('complete when population fits', async () => {
      const folders30 = Array.from({ length: 30 }, (_, i) => ({ id: `f${i}`, name: `Folder ${i}` }));
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {
          folders: folders30,
          metadata: { total_available: 30 },
        },
      } satisfies ScriptResult);

      const result = (await tool.execute({ query: { type: 'folders' } })) as any;

      expect(result.success).toBe(true);
      expect(result.metadata.total_count).toBe(30);
      expect('truncated' in result.metadata).toBe(false);
    });

    it('cached folders response repeats the counts (R6)', async () => {
      const folders30 = Array.from({ length: 30 }, (_, i) => ({ id: `f${i}`, name: `Folder ${i}` }));
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {
          folders: folders30,
          metadata: { total_available: 30 },
        },
      } satisfies ScriptResult);

      const first = (await tool.execute({ query: { type: 'folders' } })) as any;

      // Capture what was stored in the cache
      const cacheSetCall = (mockCache.set as ReturnType<typeof vi.fn>).mock.calls[0];
      const cachedValue = cacheSetCall[2];

      // Second call — simulate a cache hit with the cached value (includes totalAvailable)
      (mockCache.get as ReturnType<typeof vi.fn>).mockReturnValueOnce(cachedValue);

      const second = (await tool.execute({ query: { type: 'folders' } })) as any;

      expect(second.metadata.from_cache).toBe(true);
      expect(second.metadata.total_count).toBe(first.metadata.total_count);
      // execJson only called once (for the first query; second is cache hit)
      expect(execJsonSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('countOnly through execute() (OMN-35 gap 2)', () => {
    // OMN-195: tasks countOnly must drop the summary block entirely (matching the
    // OMN-174 convention for projects/tags/folders). The breakdown fields are all
    // 0 (derived from the empty tasks[] passed to generateTaskSummary), which
    // contradicts total_count — an LLM reading breakdown.overdue:0 next to
    // total_count:67 is actively misled. metadata.total_count is the answer.
    it('drops summary entirely; metadata.total_count carries the count (OMN-195)', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: { count: 42, optimization: 'omnijs_count_no_tags', filter_description: 'flagged' },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'tasks', filters: { flagged: true }, countOnly: true },
      })) as any;

      expect(result.success).toBe(true);
      expect(result.metadata.count_only).toBe(true);
      expect(result.metadata.total_count).toBe(42);
      // OMN-195: summary must be absent — all-0 breakdown contradicts total_count
      expect('summary' in result).toBe(false); // OMN-220: pin key-absence, not just `=== undefined`
      expect(result.metadata.optimization).toBe('omnijs_count_no_tags');
    });

    it('mode:"forecast_past" + countOnly: summary absent, metadata.total_count authoritative (OMN-195)', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: { count: 67 },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'tasks', mode: 'forecast_past', countOnly: true },
      })) as any;

      expect(result.success).toBe(true);
      expect(result.metadata.count_only).toBe(true);
      expect(result.metadata.total_count).toBe(67);
      // forecast_past routes through executeCountOnly — same fix applies
      expect('summary' in result).toBe(false); // OMN-220: pin key-absence, not just `=== undefined`
    });

    it('mode:"inbox" + countOnly auto-injects inInbox into the count filter', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: { count: 7 },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'tasks', mode: 'inbox', countOnly: true },
      })) as any;

      expect(result.success).toBe(true);
      expect(result.metadata.total_count).toBe(7);
      // The inbox-mode injection lives at handleTaskQuery's executeCountOnly path:
      // filters_applied echoes the countFilter, which should now carry inInbox:true.
      expect(result.metadata.filters_applied).toMatchObject({ inInbox: true });
    });

    // OMN-367: executeCountOnly now routes through the shared isInboxRoute
    // predicate (mode==='inbox' || filter.inInbox===true) instead of a
    // hand-rolled `mode === 'inbox' && !countFilter.inInbox` check. This test
    // pins explicit mode:'inbox' WITHOUT project:null (filters.project is
    // absent, so the compiled filter carries no inInbox key at all going in) —
    // the exact case the old check's `mode === 'inbox'` half existed for.
    it("OMN-367: explicit mode:'inbox' without project:null still scopes countOnly to the inbox", async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: { count: 2 },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'tasks', mode: 'inbox', filters: { flagged: true }, countOnly: true },
      })) as any;

      expect(result.success).toBe(true);
      expect(result.metadata.total_count).toBe(2);
      expect(result.metadata.filters_applied).toMatchObject({ inInbox: true, flagged: true });
    });

    it('OMN-192: countOnly threads includeProjectRoot into the count filter via the compiled filter', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: { count: 3 },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'tasks', filters: { flagged: true }, countOnly: true, includeProjectRoot: true },
      })) as any;

      expect(result.success).toBe(true);
      // filters_applied echoes the countFilter; includeProjectRoot must reach it
      // through the compiled filter alone (no redundant executeCountOnly merge).
      expect(result.metadata.filters_applied).toMatchObject({ flagged: true, includeProjectRoot: true });
    });

    it('OMN-190: count metadata.filters_applied surfaces the script honest echo (no contradiction with filter_description)', async () => {
      // Regression guard for the review finding: the host must NOT rebuild
      // filters_applied from the pre-honesty countFilter — for a default query that
      // would yield filters_applied:{} while filter_description names three
      // exclusions (the exact OMN-172/177 contradiction OMN-190 fixes). The count
      // script emits the honest echo in data.filters_applied; the host surfaces it.
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {
          count: 5,
          filters_applied: { completed: false, dropped: false, includeProjectRoot: false },
          filter_description: 'active AND not dropped AND exclude project roots',
        },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'tasks', countOnly: true },
      })) as any;

      expect(result.success).toBe(true);
      expect(result.metadata.filters_applied).toEqual({
        completed: false,
        dropped: false,
        includeProjectRoot: false,
      });
      // filter_description and filters_applied must agree (the invariant)
      expect(result.metadata.filter_description).toBe('active AND not dropped AND exclude project roots');
    });

    it('script error during count: returns SCRIPT_ERROR', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: false,
        error: 'count script failed',
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'tasks', filters: { flagged: true }, countOnly: true },
      })) as any;

      expect(result.success).toBe(false);
      expect(result.error.code).toBe('SCRIPT_ERROR');
    });
  });

  // OMN-177: countOnly tasks queries echoed metadata.filters_applied built from
  // the branded (normalized) filter, leaking the internal __normalized__ marker
  // onto the wire. The echo must be brand-free. (Relocated out of the removed
  // export-routing block in OMN-193 — this exercises a tasks countOnly query.)
  describe('OMN-177: countOnly does not leak the __normalized__ brand', () => {
    it('strips __normalized__ from metadata.filters_applied', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {
          count: 5,
          filter_description: 'defer before 2026-12-31',
          optimization: 'omnijs_count_no_tags',
        },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'tasks', filters: { deferDate: { before: '2026-12-31' } }, countOnly: true },
      })) as any;

      expect(result.metadata.filters_applied).toBeDefined();
      expect(Object.keys(result.metadata.filters_applied)).not.toContain('__normalized__');
    });
  });

  describe('OMN-174: countOnly on projects/tags/folders', () => {
    it('projects: total_count from total_matched, no rows, count_only, not truncated', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: { projects: [], metadata: { total_matched: 203, total_available: 250 } },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'projects', filters: { status: 'active' }, countOnly: true },
      })) as any;

      expect(result.success).toBe(true);
      expect(result.metadata.count_only).toBe(true);
      expect(result.metadata.total_count).toBe(203);
      expect(result.data.projects).toEqual([]);
      // No dashboard summary on a count-only result — its breakdown would be computed
      // from the empty rows (active:0…) and contradict total_count.
      expect('summary' in result).toBe(false); // OMN-220: pin key-absence, not just `=== undefined`
      // count-only is row-less by design, NOT a truncated row set (no false notice)
      expect('truncated' in result.metadata).toBe(false);
    });

    it('projects: runs a limit:0 lite count script (no row projection / no enrichment)', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: { projects: [], metadata: { total_matched: 5 } },
      } satisfies ScriptResult);

      await tool.execute({ query: { type: 'projects', countOnly: true } });

      expect(execJsonSpy).toHaveBeenCalledTimes(1);
      const script = execJsonSpy.mock.calls[0][0] as string;
      expect(script).toContain('const limit = 0');
      // lite mode → the expensive per-project enrichment must not be emitted
      expect(script).not.toContain('proj.taskCounts');
      expect(script).not.toContain('proj.nextTask');
    });

    it('projects: countOnly agrees with a full query total_count for the same filter', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {
          projects: [{ id: 'p1', name: 'P', status: 'active' }],
          metadata: { total_matched: 42, total_available: 50 },
        },
      } satisfies ScriptResult);
      const full = (await tool.execute({ query: { type: 'projects', filters: { status: 'active' } } })) as any;

      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: { projects: [], metadata: { total_matched: 42, total_available: 50 } },
      } satisfies ScriptResult);
      const count = (await tool.execute({
        query: { type: 'projects', filters: { status: 'active' }, countOnly: true },
      })) as any;

      expect(count.metadata.total_count).toBe(full.metadata.total_count);
      expect(count.metadata.total_count).toBe(42);
    });

    it('projects: countOnly surfaces SCRIPT_ERROR on failure', async () => {
      execJsonSpy.mockResolvedValueOnce({ success: false, error: 'OF not running' } satisfies ScriptResult);
      const result = (await tool.execute({ query: { type: 'projects', countOnly: true } })) as any;
      expect(result.success).toBe(false);
      expect(result.error.code).toBe('SCRIPT_ERROR');
    });

    it('tags: total_count from population, no rows, count_only', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: { ok: true, v: 'ast', items: [], summary: { total: 17, total_matched: 17 } },
      } satisfies ScriptResult);

      const result = (await tool.execute({ query: { type: 'tags', countOnly: true } })) as any;

      expect(result.success).toBe(true);
      expect(result.metadata.count_only).toBe(true);
      expect(result.metadata.total_count).toBe(17);
      expect(result.data.tags).toEqual([]);
    });

    it('folders: total_count from total_available, no rows, total_folders, count_only', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: { folders: [], metadata: { total_available: 9 } },
      } satisfies ScriptResult);

      const result = (await tool.execute({ query: { type: 'folders', countOnly: true } })) as any;

      expect(result.success).toBe(true);
      expect(result.metadata.count_only).toBe(true);
      expect(result.metadata.total_count).toBe(9);
      expect(result.metadata.total_folders).toBe(9);
      expect(result.data.folders).toEqual([]);
      expect('truncated' in result.metadata).toBe(false);
    });

    // The shared countOnlyFromResult tail dispatches per-entity error labels; lock
    // the tags/folders error paths too (not just projects).
    it('tags: countOnly surfaces SCRIPT_ERROR on failure', async () => {
      execJsonSpy.mockResolvedValueOnce({ success: false, error: 'OF not running' } satisfies ScriptResult);
      const result = (await tool.execute({ query: { type: 'tags', countOnly: true } })) as any;
      expect(result.success).toBe(false);
      expect(result.error.code).toBe('SCRIPT_ERROR');
    });

    it('folders: countOnly surfaces SCRIPT_ERROR on failure', async () => {
      execJsonSpy.mockResolvedValueOnce({ success: false, error: 'OF not running' } satisfies ScriptResult);
      const result = (await tool.execute({ query: { type: 'folders', countOnly: true } })) as any;
      expect(result.success).toBe(false);
      expect(result.error.code).toBe('SCRIPT_ERROR');
    });
  });

  describe('OMN-133: forecast_past mode (single OR query: dueDate-past ∨ plannedDate-past, exclude blocked)', () => {
    it('runs ONE query whose OR script covers both dueDate-past and plannedDate-past, excluding blocked', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {
          tasks: [
            { id: 't1', name: 'Overdue A', dueDate: '2026-06-10T17:00:00.000Z' },
            { id: 't2', name: 'Both', dueDate: '2026-06-11T17:00:00.000Z' },
            { id: 't3', name: 'Planned past', plannedDate: '2026-06-08T08:00:00.000Z' },
          ],
          metadata: { total_matched: 3 },
        },
      } satisfies ScriptResult);

      const result = (await tool.execute({ query: { type: 'tasks', mode: 'forecast_past' } })) as any;

      expect(result.success).toBe(true);
      // Single OR query — the script does the union+dedup, not a merge in the tool.
      expect(execJsonSpy).toHaveBeenCalledTimes(1);
      const script = execJsonSpy.mock.calls[0][0] as string;
      expect(script).toContain('task.dueDate');
      expect(script).toContain('task.plannedDate');
      expect(script).toContain('Task.Status.Blocked'); // blocked:false → not-Blocked predicate
      expect(result.data.tasks.map((t: any) => t.id)).toEqual(['t1', 't2', 't3']);
      expect(result.metadata.mode).toBe('forecast_past');
      // total_count is the script's exact, limit-independent union population.
      expect(result.metadata.total_count).toBe(3);
    });

    it('surfaces SCRIPT_ERROR when the query fails', async () => {
      execJsonSpy.mockResolvedValueOnce({ success: false, error: 'OF not running' } satisfies ScriptResult);

      const result = (await tool.execute({ query: { type: 'tasks', mode: 'forecast_past' } })) as any;

      expect(result.success).toBe(false);
      expect(result.error.code).toBe('SCRIPT_ERROR');
    });

    it('rejects a top-level OR filter (the mode owns the dueDate/plannedDate OR) instead of silently dropping it', async () => {
      const result = (await tool.execute({
        query: { type: 'tasks', mode: 'forecast_past', filters: { OR: [{ flagged: true }, { flagged: false }] } },
      })) as any;

      expect(result.success).toBe(false);
      expect(result.error.code).toBe('VALIDATION_ERROR');
      // no OmniFocus query runs — the conflict is caught before execution
      expect(execJsonSpy).not.toHaveBeenCalled();
    });

    it('countOnly returns the exact union count with no rows', async () => {
      // Single count script over the OR predicate → exact union (no rows).
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: { count: 67 },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'tasks', mode: 'forecast_past', countOnly: true },
      })) as any;

      expect(result.success).toBe(true);
      expect(execJsonSpy).toHaveBeenCalledTimes(1);
      expect(result.metadata.count_only).toBe(true);
      expect(result.metadata.total_count).toBe(67);
      expect(result.data.tasks).toEqual([]);
      expect(result.metadata.mode).toBe('forecast_past');
    });
  });

  describe('sort with date fields and null values (OMN-35 gap 3)', () => {
    // Inbox route (filters: { project: null }): OMN-335 slice 2 moved this sort
    // in-script (buildInboxScript's sort-before-slice), so execJson (mocked
    // here) returns already-sorted rows, mirroring the real script's output —
    // this layer no longer re-sorts the inbox route post-hoc.

    it('dueDate asc: null dueDate sorts LAST regardless of name', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {
          tasks: [
            { id: 't_early', name: 'Apple', dueDate: '2026-01-15T17:00:00.000Z' },
            { id: 't_late', name: 'Mango', dueDate: '2026-12-01T17:00:00.000Z' },
            { id: 't_null', name: 'Zebra', dueDate: null },
          ],
        },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: {
          type: 'tasks',
          filters: { project: null },
          sort: [{ field: 'dueDate', direction: 'asc' }],
        },
      })) as any;

      expect(result.success).toBe(true);
      const ids = result.data.tasks.map((t: any) => t.id);
      expect(ids).toEqual(['t_early', 't_late', 't_null']); // null last
    });

    it('dueDate desc: null dueDate STILL sorts last (nulls-last regardless of direction)', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {
          tasks: [
            { id: 't_late', name: 'Mango', dueDate: '2026-12-01T17:00:00.000Z' },
            { id: 't_early', name: 'Apple', dueDate: '2026-01-15T17:00:00.000Z' },
            { id: 't_null', name: 'Zebra', dueDate: null },
          ],
        },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: {
          type: 'tasks',
          filters: { project: null },
          sort: [{ field: 'dueDate', direction: 'desc' }],
        },
      })) as any;

      expect(result.success).toBe(true);
      const ids = result.data.tasks.map((t: any) => t.id);
      expect(ids).toEqual(['t_late', 't_early', 't_null']); // desc by date, null still last
    });
  });

  describe('offset pagination through execute() (OMN-35 gap 4)', () => {
    it('supplied offset reaches metadata.offset', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: { tasks: [{ id: 't1', name: 'A' }] },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'tasks', offset: 50, limit: 10 },
      })) as any;

      expect(result.success).toBe(true);
      expect(result.metadata.offset).toBe(50);
    });

    it('defaults metadata.offset to 0 when not supplied', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: { tasks: [] },
      } satisfies ScriptResult);

      const result = (await tool.execute({ query: { type: 'tasks' } })) as any;

      expect(result.success).toBe(true);
      expect(result.metadata.offset).toBe(0);
    });
  });

  describe('tasks are intentionally NOT cached (OMN-35 gap 5 — regression guard)', () => {
    // Projects, tags, and folders are cached; tasks deliberately are not (they
    // change too frequently). This test exists so a future "let's cache tasks
    // for speed" change has to consciously delete this guard. Comment-linked
    // to OMN-35.
    it('two identical task queries both hit execJson; cache.set is never called with "tasks"', async () => {
      execJsonSpy.mockResolvedValue({
        success: true,
        data: { tasks: [{ id: 't1', name: 'A' }] },
      } satisfies ScriptResult);

      const query = { type: 'tasks' as const, filters: { flagged: true } };
      await tool.execute({ query });
      await tool.execute({ query });

      expect(execJsonSpy).toHaveBeenCalledTimes(2);
      const setCalls = (mockCache.set as ReturnType<typeof vi.fn>).mock.calls;
      const tasksCacheCalls = setCalls.filter((args) => args[0] === 'tasks');
      expect(tasksCacheCalls).toHaveLength(0);
    });
  });

  // OMN-82: symmetric to OMN-80 (which fixed parseProjects). parseTasks had
  // the same `x ? new Date(x) : undefined` anti-pattern across 6 task date
  // fields (dueDate, deferDate, completionDate, added, modified, dropDate).
  // Explicit `null` from the OmniJS projection must survive end-to-end as
  // `null`, distinguishable from "field absent from projection." Unlike the
  // projects path, TaskFieldEnum uses the same names as the source, so the
  // projection-stripping bug OMN-81 doesn't confound this test — fields with
  // null source values survive end-to-end with the right value.
  describe('parseTasks preserves explicit null dates (OMN-82)', () => {
    it('explicit null dueDate / deferDate / completionDate survive as null (not undefined)', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {
          tasks: [
            {
              id: 't_nulls',
              name: 'No Dates Task',
              completed: false,
              flagged: false,
              blocked: false,
              dueDate: null,
              deferDate: null,
              completionDate: null,
            },
          ],
        },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'tasks', details: true },
      })) as any;

      expect(result.success).toBe(true);
      const task = result.data.tasks[0];
      expect(task.dueDate).toBeNull();
      expect(task.deferDate).toBeNull();
      expect(task.completionDate).toBeNull();
    });

    it('non-null date strings still convert to Date instances (back-compat)', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {
          tasks: [
            {
              id: 't_dated',
              name: 'Has Due Date',
              completed: false,
              flagged: false,
              blocked: false,
              dueDate: '2026-12-31T17:00:00.000Z',
            },
          ],
        },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'tasks', details: true },
      })) as any;

      expect(result.success).toBe(true);
      const task = result.data.tasks[0];
      expect(task.dueDate).toBeInstanceOf(Date);
    });
  });

  describe('OMN-154: tasks envelope reports population', () => {
    it('total_count = script total_matched; truncated set; metadata.total_matched gone (D3)', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {
          tasks: [
            { id: 't1', name: 'Alpha', flagged: true, completed: false },
            { id: 't2', name: 'Beta', flagged: true, completed: false },
          ],
          metadata: { total_matched: 48, sorted_in_script: false },
        },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'tasks', filters: { flagged: true }, limit: 2 },
      })) as any;

      expect(result.success).toBe(true);
      expect(result.metadata.total_count).toBe(48);
      expect(result.metadata.returned_count).toBe(2);
      expect(result.metadata.truncated).toBe(true);
      expect(result.metadata.total_matched).toBeUndefined(); // D3
      expect(result.summary.total_count).toBe(48);
    });

    it('script without total_matched (defensive): falls back to echo, no truncated (R9)', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {
          tasks: [
            { id: 't1', name: 'Alpha', flagged: true, completed: false },
            { id: 't2', name: 'Beta', flagged: true, completed: false },
          ],
          // metadata without total_matched
          metadata: { sorted_in_script: false },
        },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'tasks', filters: { flagged: true }, limit: 2 },
      })) as any;

      expect(result.success).toBe(true);
      // Falls back to echo: total_count = returned count (2)
      expect(result.metadata.total_count).toBe(2);
      // No truncated flag when no population is known
      expect('truncated' in result.metadata).toBe(false);
    });

    it('offset rides into the truncation formula', async () => {
      // offset=2, limit=2, total_matched=4 → offset + returned = 2 + 2 = 4 = population → not truncated
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {
          tasks: [
            { id: 't3', name: 'Gamma', flagged: true, completed: false },
            { id: 't4', name: 'Delta', flagged: true, completed: false },
          ],
          metadata: { total_matched: 4, sorted_in_script: false },
        },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'tasks', filters: { flagged: true }, limit: 2, offset: 2 },
      })) as any;

      expect(result.success).toBe(true);
      expect(result.metadata.total_count).toBe(4);
      // offset(2) + returned(2) = population(4) → not truncated
      expect('truncated' in result.metadata).toBe(false);
    });

    it('smart_suggest mode inherits the contract (candidate count + truncated; screened_count = population)', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {
          tasks: [
            { id: 't1', flagged: true },
            { id: 't2', flagged: true },
            { id: 't3', flagged: true },
          ],
          metadata: { total_matched: 48, sorted_in_script: false },
        },
      } satisfies ScriptResult);
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {
          tasks: [
            { id: 't1', name: 'Alpha' },
            { id: 't2', name: 'Beta' },
          ],
        },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'tasks', mode: 'smart_suggest', limit: 2 },
      })) as any;

      expect(result.success).toBe(true);
      expect(result.metadata.total_count).toBe(3);
      expect(result.metadata.screened_count).toBe(48);
      expect(result.metadata.truncated).toBe(true);
    });
  });

  describe('OMN-335 slice 3: smart_suggest two-phase (screen whole population, fetch top N)', () => {
    it('phase 1 projects only the slim scoring fields, is uncapped, and reaches a late-DB-order best scorer the old capped path could not', async () => {
      // 10 zero-score filler rows, then the best scorer LAST in phase-1 array
      // order (simulating it being far down DB iteration order). The OLD
      // single-phase implementation capped phase 1 at `limit` (2) in DB order
      // BEFORE scoring, so this task could never even be scored. The new
      // phase 1 is uncapped, so it reaches it regardless of position.
      const yesterday = new Date();
      yesterday.setDate(yesterday.getDate() - 1);
      const fillerRows = Array.from({ length: 10 }, (_, i) => ({
        id: `filler${i}`,
        flagged: false,
        available: false,
      }));
      const bestRow = { id: 'late-best', flagged: true, available: true, dueDate: yesterday.toISOString() };

      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: { tasks: [...fillerRows, bestRow], metadata: { total_matched: 11 } },
      } satisfies ScriptResult);
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {
          tasks: [
            {
              id: 'late-best',
              name: 'Late best scorer',
              flagged: true,
              available: true,
              dueDate: yesterday.toISOString(),
            },
          ],
        },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'tasks', mode: 'smart_suggest', limit: 2 },
      })) as any;

      expect(result.success).toBe(true);
      expect(result.data.tasks.map((t: any) => t.id)).toContain('late-best');

      const phase1Script = execJsonSpy.mock.calls[0][0] as string;
      // Slim projection: the scoring fields are there, nothing richer (no
      // name/note/tags projection — phase 1 never needs them).
      expect(phase1Script).toContain('dueDate');
      expect(phase1Script).toContain('available');
      expect(phase1Script).toContain('estimatedMinutes');
      expect(phase1Script).not.toContain('name: task.name');
      expect(phase1Script).not.toContain('tags:');
      // Uncapped: the script's embedded `limit` is NOT the caller's requested
      // limit (2) — it's the large uncapped sentinel.
      expect(phase1Script).not.toContain('const limit = 2;');
    });

    it('phase 2 is called with exactly the selected ids (Task.byIdentifier, no flattenedTasks scan), in score order, with screen_reasons preserved under a fields projection (OMN-259 carry)', async () => {
      const yesterday = new Date();
      yesterday.setDate(yesterday.getDate() - 1);

      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {
          tasks: [
            { id: 'low', flagged: true, available: false }, // score 50
            { id: 'high', flagged: true, available: true, dueDate: yesterday.toISOString() }, // score ~140-180
          ],
          metadata: { total_matched: 2 },
        },
      } satisfies ScriptResult);
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {
          tasks: [
            { id: 'low', name: 'Low scorer' },
            { id: 'high', name: 'High scorer' },
          ],
        },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'tasks', mode: 'smart_suggest', limit: 2, fields: ['id', 'name'] },
      })) as any;

      expect(result.success).toBe(true);

      const phase2Script = execJsonSpy.mock.calls[1][0] as string;
      expect(phase2Script).toContain('high');
      expect(phase2Script).toContain('low');
      expect(phase2Script).toContain('Task.byIdentifier');
      expect(phase2Script).not.toContain('flattenedTasks');

      // Score order: 'high' (overdue+flagged+available) outranks 'low' (flagged only).
      expect(result.data.tasks.map((t: any) => t.id)).toEqual(['high', 'low']);
      // screen_reasons survive the narrow `fields` projection, as before (OMN-259 carry).
      expect(result.data.tasks[0].screen_reasons).toEqual(expect.arrayContaining(['flagged', 'available']));
    });

    it('a selected id that vanishes between phase 1 and phase 2 is dropped, not silently backfilled, and reported honestly', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {
          tasks: [
            { id: 'gone', flagged: true },
            { id: 'stays', flagged: true, available: true },
          ],
          metadata: { total_matched: 2 },
        },
      } satisfies ScriptResult);
      // Phase 2 only resolves 'stays' — 'gone' no longer exists (completed/deleted
      // between phase 1 and phase 2).
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: { tasks: [{ id: 'stays', name: 'Still here' }] },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'tasks', mode: 'smart_suggest', limit: 2 },
      })) as any;

      expect(result.success).toBe(true);
      expect(result.data.tasks).toHaveLength(1);
      expect(result.data.tasks[0].id).toBe('stays');
      expect(result.metadata.vanished_count).toBe(1);
      expect(result.summary.key_insights.some((s: string) => s.includes('vanished'))).toBe(true);
    });

    it('total_count is the ranked candidate count (not the screened population); screened_count carries the population; not truncated when every candidate is returned', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {
          tasks: [{ id: 'only-one', flagged: true }],
          // 137 actionable tasks matched the filter; only 1 scored > 0.
          metadata: { total_matched: 137 },
        },
      } satisfies ScriptResult);
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: { tasks: [{ id: 'only-one', name: 'Solo' }] },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'tasks', mode: 'smart_suggest', limit: 10 },
      })) as any;

      expect(result.success).toBe(true);
      expect(result.data.tasks).toHaveLength(1);
      expect(result.metadata.total_count).toBe(1);
      expect(result.metadata.screened_count).toBe(137);
      expect(result.metadata.returned_count).toBe(1);
      expect(result.metadata.truncated).toBeUndefined();
      expect(JSON.stringify(result.summary)).not.toContain('truncated');
    });

    it('zero scored candidates: short-circuits without a phase-2 call, reports 0 candidates and the screened population', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {
          tasks: [{ id: 't1', flagged: false, available: false }],
          metadata: { total_matched: 1 },
        },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'tasks', mode: 'smart_suggest', limit: 10 },
      })) as any;

      expect(result.success).toBe(true);
      expect(result.data.tasks).toHaveLength(0);
      expect(result.metadata.total_count).toBe(0);
      expect(result.metadata.screened_count).toBe(1);
      expect(execJsonSpy).toHaveBeenCalledTimes(1); // no phase-2 round-trip when nothing scored
    });

    it('offset pages through the ranked shortlist: consecutive windows are disjoint, consecutive, and in score order', async () => {
      // 6 candidates with strictly distinct scores (more days overdue → higher
      // score): t5 is the best scorer, t0 the worst. Rank order (best first):
      // t5, t4, t3, t2, t1, t0.
      const makeRow = (i: number) => {
        const d = new Date();
        d.setDate(d.getDate() - (i + 1));
        return { id: `t${i}`, flagged: true, available: false, dueDate: d.toISOString() };
      };
      const population = Array.from({ length: 6 }, (_, i) => makeRow(i));

      // --- offset 0, limit 3 → ranks [0,3) ---
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: { tasks: population, metadata: { total_matched: 6 } },
      } satisfies ScriptResult);
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {
          tasks: [
            { id: 't5', name: 'T5' },
            { id: 't4', name: 'T4' },
            { id: 't3', name: 'T3' },
          ],
        },
      } satisfies ScriptResult);

      const page1 = (await tool.execute({
        query: { type: 'tasks', mode: 'smart_suggest', limit: 3, offset: 0 },
      })) as any;

      expect(page1.success).toBe(true);
      expect(page1.data.tasks.map((t: any) => t.id)).toEqual(['t5', 't4', 't3']);
      expect(page1.metadata.offset).toBe(0);

      // --- offset 3, limit 3 → ranks [3,6) (the next page) ---
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: { tasks: population, metadata: { total_matched: 6 } },
      } satisfies ScriptResult);
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {
          tasks: [
            { id: 't2', name: 'T2' },
            { id: 't1', name: 'T1' },
            { id: 't0', name: 'T0' },
          ],
        },
      } satisfies ScriptResult);

      const page2 = (await tool.execute({
        query: { type: 'tasks', mode: 'smart_suggest', limit: 3, offset: 3 },
      })) as any;

      expect(page2.success).toBe(true);
      expect(page2.data.tasks.map((t: any) => t.id)).toEqual(['t2', 't1', 't0']);
      expect(page2.metadata.offset).toBe(3);

      // Disjoint, consecutive rank windows — no overlap, no gap.
      const page1Ids = page1.data.tasks.map((t: any) => t.id);
      const page2Ids = page2.data.tasks.map((t: any) => t.id);
      expect(page1Ids.filter((id: string) => page2Ids.includes(id))).toHaveLength(0);
    });

    it('offset beyond the candidate count returns an empty page; total_count stays the whole population; no phase-2 call', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {
          tasks: [
            { id: 'a', flagged: true },
            { id: 'b', flagged: true },
          ],
          metadata: { total_matched: 2 },
        },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'tasks', mode: 'smart_suggest', limit: 10, offset: 10 },
      })) as any;

      expect(result.success).toBe(true);
      expect(result.data.tasks).toHaveLength(0);
      expect(result.metadata.total_count).toBe(2);
      expect(result.metadata.screened_count).toBe(2);
      expect(result.metadata.offset).toBe(10);
      expect(execJsonSpy).toHaveBeenCalledTimes(1); // no phase-2 round-trip — nothing to fetch
    });

    it('phase 1 is uncapped without a MAX_SAFE_INTEGER sentinel in the script, and limit_applied reports the real page limit', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: { tasks: [], metadata: { total_matched: 0 } },
      } satisfies ScriptResult);
      await tool.execute({ query: { type: 'tasks', mode: 'smart_suggest', limit: 7 } });
      const phase1Script = execJsonSpy.mock.calls[0][0] as string;
      expect(phase1Script).not.toContain('9007199254740991');
      expect(phase1Script).not.toContain('count >= limit');
      expect(phase1Script).toContain('limit_applied: 7');
    });

    it('countOnly still returns a count of the smart_suggest population (one count script, no phases)', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: { count: 7, optimization: 'omnijs_count_no_tags' },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'tasks', mode: 'smart_suggest', countOnly: true },
      })) as any;

      expect(result.success).toBe(true);
      expect(result.metadata.count_only).toBe(true);
      expect(result.metadata.total_count).toBe(7);
      expect(result.metadata.mode).toBe('smart_suggest');
      expect(result.data.tasks).toHaveLength(0);
      expect(execJsonSpy).toHaveBeenCalledTimes(1);
    });

    it('filters.id still takes the id fast path (single lookup, no scoring phases)', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: { tasks: [{ id: 'task-abc', name: 'Found', completed: false, flagged: false, blocked: false }] },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'tasks', mode: 'smart_suggest', filters: { id: 'task-abc' }, fields: ['id', 'name'] },
      })) as any;

      expect(result.success).toBe(true);
      expect(result.metadata.mode).toBe('id_lookup');
      expect(result.data.tasks.map((t: any) => t.id)).toEqual(['task-abc']);
      expect(execJsonSpy).toHaveBeenCalledTimes(1);
    });

    it('an explicit sort reorders the returned page after scoring and sort_applied reports it', async () => {
      const mk = (i: number) => {
        const d = new Date();
        d.setDate(d.getDate() - (i + 1));
        return { id: `s${i}`, flagged: true, available: false, dueDate: d.toISOString() };
      };
      // Score order: s2, s1, s0.
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: { tasks: [mk(0), mk(1), mk(2)], metadata: { total_matched: 3 } },
      } satisfies ScriptResult);
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {
          tasks: [
            { id: 's0', name: 'Alpha' },
            { id: 's1', name: 'Bravo' },
            { id: 's2', name: 'Charlie' },
          ],
        },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: {
          type: 'tasks',
          mode: 'smart_suggest',
          limit: 3,
          fields: ['id', 'name'],
          sort: [{ field: 'name', direction: 'asc' }],
        },
      })) as any;

      expect(result.success).toBe(true);
      expect(result.data.tasks.map((t: any) => t.id)).toEqual(['s0', 's1', 's2']); // name asc, not score order
      expect(result.metadata.sort_applied).toBe(true);
    });

    it('sorting by a key not in fields: phase 2 projects the key, the page is reordered, the key is stripped, sort_applied is true', async () => {
      const mk = (i: number, dueOffset: number) => {
        const d = new Date();
        d.setDate(d.getDate() + dueOffset);
        return { id: `k${i}`, flagged: true, available: false, dueDate: d.toISOString() };
      };
      // Phase 1 score order (flagged only, tie => input order): k0, k1, k2.
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: { tasks: [mk(0, 5), mk(1, 1), mk(2, 3)], metadata: { total_matched: 3 } },
      } satisfies ScriptResult);
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {
          tasks: [
            { id: 'k0', name: 'A', dueDate: mk(0, 5).dueDate },
            { id: 'k1', name: 'B', dueDate: mk(1, 1).dueDate },
            { id: 'k2', name: 'C', dueDate: mk(2, 3).dueDate },
          ],
        },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: {
          type: 'tasks',
          mode: 'smart_suggest',
          limit: 3,
          fields: ['id', 'name'],
          sort: [{ field: 'dueDate', direction: 'asc' }],
        },
      })) as any;

      expect(execJsonSpy.mock.calls[1][0] as string).toContain('dueDate');
      expect(result.data.tasks.map((t: any) => t.id)).toEqual(['k1', 'k2', 'k0']);
      expect(result.data.tasks[0].dueDate).toBeUndefined();
      expect(result.metadata.sort_applied).toBe(true);
    });

    it('filters.completed:true: phase 2 does not skip completed rows (the caller asked for them)', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: { tasks: [{ id: 'c1', flagged: true }], metadata: { total_matched: 1 } },
      } satisfies ScriptResult);
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: { tasks: [{ id: 'c1', name: 'Done' }] },
      } satisfies ScriptResult);
      const result = (await tool.execute({
        query: { type: 'tasks', mode: 'smart_suggest', filters: { completed: true } },
      })) as any;
      const phase2Script = execJsonSpy.mock.calls[1][0] as string;
      expect(phase2Script).not.toContain('!task.completed');
      expect(phase2Script).toContain('task.taskStatus !== Task.Status.Dropped');
      expect(result.metadata.vanished_count).toBeUndefined();
    });

    describe('truncated after a phase-2 vanish is measured from the selected window', () => {
      const run = async (candidateCount: number, offset: number) => {
        const rows = Array.from({ length: candidateCount }, (_, i) => {
          const d = new Date();
          d.setDate(d.getDate() - (i + 1));
          // i=0 has the fewest days overdue -> lowest score; rank order is the reverse.
          return { id: `v${i}`, flagged: true, available: false, dueDate: d.toISOString() };
        });
        const rankedIds = [...rows].reverse().map((r) => r.id);
        const window = rankedIds.slice(offset, offset + 2);
        execJsonSpy.mockResolvedValueOnce({
          success: true,
          data: { tasks: rows, metadata: { total_matched: candidateCount } },
        } satisfies ScriptResult);
        execJsonSpy.mockResolvedValueOnce({
          success: true,
          // The first id of the window vanished: only one row comes back.
          data: { tasks: [{ id: window[1], name: 'Survivor' }] },
        } satisfies ScriptResult);
        return (await tool.execute({
          query: { type: 'tasks', mode: 'smart_suggest', limit: 2, offset },
        })) as any;
      };

      it('vanish on the last page: truncated is not reported (no pages remain)', async () => {
        const result = await run(4, 2);
        expect(result.metadata.vanished_count).toBe(1);
        expect(result.metadata.returned_count).toBe(1);
        expect(result.metadata.truncated).toBeUndefined();
      });

      it('vanish on a middle page: truncated stays true', async () => {
        const result = await run(6, 2);
        expect(result.metadata.vanished_count).toBe(1);
        expect(result.metadata.truncated).toBe(true);
      });
    });

    it('without an explicit sort, sort_applied stays false and score order is kept', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: { tasks: [{ id: 'a', flagged: true }], metadata: { total_matched: 1 } },
      } satisfies ScriptResult);
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: { tasks: [{ id: 'a', name: 'A' }] },
      } satisfies ScriptResult);
      const result = (await tool.execute({ query: { type: 'tasks', mode: 'smart_suggest' } })) as any;
      expect(result.metadata.sort_applied).toBe(false);
    });
  });

  describe('OMN-154: projects envelope reports population', () => {
    it('total_count + summary.total_projects = script total_matched; truncated set', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {
          projects: [
            { id: 'pp1', name: 'Alpha Project', status: 'active' },
            { id: 'pp2', name: 'Beta Project', status: 'active' },
          ],
          metadata: { total_matched: 160, returned_count: 2, total_available: 200 },
        },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'projects', filters: { status: 'active' }, limit: 2 },
      })) as any;

      expect(result.success).toBe(true);
      expect(result.metadata.total_count).toBe(160);
      expect(result.metadata.truncated).toBe(true);
      expect(result.summary.total_projects).toBe(160);
    });

    it('cache hit repeats the honest counts (R6)', async () => {
      // First call — mock script result with total_matched
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {
          projects: [
            { id: 'pp3', name: 'Gamma Project', status: 'active' },
            { id: 'pp4', name: 'Delta Project', status: 'active' },
          ],
          metadata: { total_matched: 160, returned_count: 2, total_available: 200 },
        },
      } satisfies ScriptResult);

      const first = (await tool.execute({
        query: { type: 'projects', filters: { status: 'active' }, limit: 2 },
      })) as any;

      // Capture what was stored in the cache
      const cacheSetCall = (mockCache.set as ReturnType<typeof vi.fn>).mock.calls[0];
      const cachedValue = cacheSetCall[2];

      // Second call — simulate a cache hit with the cached value (includes totalMatched)
      (mockCache.get as ReturnType<typeof vi.fn>).mockReturnValueOnce(cachedValue);

      const second = (await tool.execute({
        query: { type: 'projects', filters: { status: 'active' }, limit: 2 },
      })) as any;

      expect(first.metadata.total_count).toBe(160);
      expect(second.metadata.from_cache).toBe(true);
      expect(second.metadata.total_count).toBe(160);
      expect(second.metadata.truncated).toBe(true);
      expect(second.summary.total_projects).toBe(160);
      // execJson only called once (for the first query; second is cache hit)
      expect(execJsonSpy).toHaveBeenCalledTimes(1);
    });
  });

  // ─── OMN-153: isProjectRoot auto-inject ──────────────────────────────────────

  describe('OMN-153: isProjectRoot auto-injected into projection when includeProjectRoot: true', () => {
    const taskPayload = {
      success: true as const,
      data: {
        tasks: [{ id: 'p1', name: 'Project Root', completed: false, isProjectRoot: true }],
        metadata: { total_matched: 1, sorted_in_script: false },
      },
    };

    it('auto-injects isProjectRoot into the generated script when includeProjectRoot: true and no explicit fields', async () => {
      execJsonSpy.mockResolvedValueOnce(taskPayload satisfies ScriptResult);

      await tool.execute({
        query: { type: 'tasks', includeProjectRoot: true },
      });

      // The script sent to execJson must include the isProjectRoot projection
      // because buildTaskQuery auto-injects it whenever includeProjectRoot:true
      // is set — regardless of whether the client asked for the field.
      const scriptText: string = execJsonSpy.mock.calls[0][0];
      expect(scriptText).toContain('isProjectRoot: task.project !== null');
    });

    it('does NOT auto-inject isProjectRoot when includeProjectRoot is omitted (default false)', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true as const,
        data: {
          tasks: [{ id: 't1', name: 'Regular Task', completed: false }],
          metadata: { total_matched: 1, sorted_in_script: false },
        },
      } satisfies ScriptResult);

      await tool.execute({
        query: { type: 'tasks' },
      });

      // No includeProjectRoot → default minimal fields → isProjectRoot NOT in projection
      // (it IS in DETAIL_FIELDS, but default queries use MINIMAL_FIELDS)
      const scriptText: string = execJsonSpy.mock.calls[0][0];
      expect(scriptText).not.toContain('isProjectRoot: task.project !== null');
    });

    it('does NOT duplicate isProjectRoot when caller already requests it explicitly', async () => {
      execJsonSpy.mockResolvedValueOnce(taskPayload satisfies ScriptResult);

      await tool.execute({
        query: { type: 'tasks', includeProjectRoot: true, fields: ['id', 'name', 'isProjectRoot'] },
      });

      const scriptText: string = execJsonSpy.mock.calls[0][0];
      // Should appear exactly once (Set dedup in buildTaskQuery)
      const occurrences = (scriptText.match(/isProjectRoot: task\.project !== null/g) || []).length;
      expect(occurrences).toBe(1);
    });
  });

  // ─── OMN-218: unresolvable folder reference → loud NOT_FOUND ────────
  describe('OMN-218 folder-not-found mapping', () => {
    const folderNotFoundResult = {
      success: false as const,
      error: "Folder not found: No Such Folder. Verify the folder exists; both ':' and '/' separators are accepted.",
      context: 'Script reported an error',
      details: { code: 'FOLDER_NOT_FOUND', folder: 'No Such Folder' },
    } satisfies ScriptResult;

    it('maps a FOLDER_NOT_FOUND script error to a NOT_FOUND response (projects)', async () => {
      execJsonSpy.mockResolvedValueOnce(folderNotFoundResult);

      const result = (await tool.execute({
        query: { type: 'projects', filters: { folder: 'No Such Folder' } },
      })) as any;

      expect(result.success).toBe(false);
      expect(result.error.code).toBe('NOT_FOUND');
      expect(result.error.message).toContain('Folder not found');
    });

    it('maps a FOLDER_NOT_FOUND script error to a NOT_FOUND response (tasks)', async () => {
      execJsonSpy.mockResolvedValueOnce(folderNotFoundResult);

      const result = (await tool.execute({
        query: { type: 'tasks', filters: { folder: 'No Such Folder' } },
      })) as any;

      expect(result.success).toBe(false);
      expect(result.error.code).toBe('NOT_FOUND');
      expect(result.error.message).toContain('Folder not found');
    });

    it('an existing-but-empty folder still returns success with zero rows (empty ≠ unresolvable)', async () => {
      // The guard fires only on unresolvable folders; a real folder with no matching
      // projects returns a normal empty success, NOT a NOT_FOUND error.
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: { projects: [], metadata: { total_available: 0 } },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'projects', filters: { folder: 'Real Empty Folder' } },
      })) as any;

      expect(result.success).toBe(true);
      expect(result.data.projects).toHaveLength(0);
    });

    it('maps FOLDER_NOT_FOUND to NOT_FOUND on a tasks countOnly query', async () => {
      execJsonSpy.mockResolvedValueOnce(folderNotFoundResult);

      const result = (await tool.execute({
        query: { type: 'tasks', filters: { folder: 'No Such Folder' }, countOnly: true },
      })) as any;

      expect(result.success).toBe(false);
      expect(result.error.code).toBe('NOT_FOUND');
      expect(result.error.message).toContain('Folder not found');
    });

    it('maps FOLDER_NOT_FOUND to NOT_FOUND on a projects countOnly query', async () => {
      execJsonSpy.mockResolvedValueOnce(folderNotFoundResult);

      const result = (await tool.execute({
        query: { type: 'projects', filters: { folder: 'No Such Folder' }, countOnly: true },
      })) as any;

      expect(result.success).toBe(false);
      expect(result.error.code).toBe('NOT_FOUND');
      expect(result.error.message).toContain('Folder not found');
    });

    it('a generic (non-folder) script error still maps to SCRIPT_ERROR, not NOT_FOUND', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: false,
        error: 'OmniFocus not running',
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'projects', filters: { folder: 'Anything' } },
      })) as any;

      expect(result.success).toBe(false);
      expect(result.error.code).toBe('SCRIPT_ERROR');
    });
  });

  // OMN-330: filters.project:null compiles to inInbox:true, and buildTaskQuery used to
  // overwrite the requested mode with 'inbox' — so the mode's constraint never reached
  // the script and every active inbox task came back, reported as mode:'inbox'.
  describe('mode combined with the inbox (project: null) keeps its constraint (OMN-330)', () => {
    const MODE_PREDICATES: Array<[string, string]> = [
      ['flagged', 'task.flagged === true'],
      ['overdue', 'task.dueDate < new Date('],
      ['today', '|| task.flagged === true'],
      ['upcoming', 'task.dueDate >= new Date('],
      ['available', 'Task.Status.Available, Task.Status.DueSoon'],
      ['blocked', 'task.taskStatus === Task.Status.Blocked'],
    ];

    it.each(MODE_PREDICATES)('row path: mode %s emits its predicate on the inbox route', async (mode, predicate) => {
      execJsonSpy.mockResolvedValueOnce({ success: true, data: { tasks: [] } } satisfies ScriptResult);

      const result = (await tool.execute({ query: { type: 'tasks', mode, filters: { project: null } } })) as any;

      expect(result.success).toBe(true);
      const script = execJsonSpy.mock.calls[0][0] as string;
      expect(script).toContain(predicate);
      expect(script).toContain('inbox.forEach');
      expect(result.metadata.mode).toBe(mode);
    });

    it.each(MODE_PREDICATES)('countOnly: mode %s emits its predicate on the inbox route', async (mode, predicate) => {
      execJsonSpy.mockResolvedValueOnce({ success: true, data: { count: 2 } } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'tasks', mode, filters: { project: null }, countOnly: true },
      })) as any;

      expect(result.success).toBe(true);
      const script = execJsonSpy.mock.calls[0][0] as string;
      expect(script).toContain(predicate);
      expect(script).toContain('inInbox');
      expect(result.metadata.mode).toBe(mode);
    });

    it('smart_suggest on the inbox scores rows and reports its own mode', async () => {
      // OMN-335 slice 3: smart_suggest is two-phase — phase 1 (slim screen,
      // mocked here) selects t1 (flagged scores > 0), phase 2 (by-id fetch)
      // returns its full row.
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: { tasks: [{ id: 't1', flagged: true, available: true }] },
      } satisfies ScriptResult);
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: { tasks: [{ id: 't1', name: 'Inbox thing', flagged: true, available: true }] },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'tasks', mode: 'smart_suggest', filters: { project: null } },
      })) as any;

      expect(result.success).toBe(true);
      expect(result.metadata.mode).toBe('smart_suggest');
      expect(result.data.tasks[0].screen_reasons).toEqual(expect.arrayContaining(['flagged']));
    });

    it('today on the inbox honors daysAhead in the reason projection, not the default 3', async () => {
      execJsonSpy.mockResolvedValueOnce({ success: true, data: { tasks: [] } } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'tasks', mode: 'today', filters: { project: null }, daysAhead: 7 },
      })) as any;

      expect(result.success).toBe(true);
      const script = execJsonSpy.mock.calls[0][0] as string;
      expect(script).toContain('inbox.forEach');
      expect(script).toContain('_cutoff.getDate() + 7');
      expect(script).not.toContain('_cutoff.getDate() + 3');
    });

    it("today on the inbox applies today's default sort (modified desc) in-script (OMN-335 slice 2)", async () => {
      // Mode default sorts now reach buildInboxScript too (slice 2 removed the
      // inbox carve-out from slice 1's P2 wiring), so this is sorted-before-slice
      // in-script, not a post-hoc re-sort — mock data reflects the already-sorted
      // script output, and the script-shape assertions pin the mechanism.
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {
          tasks: [
            { id: 't_new', name: 'New', flagged: true, modified: '2026-09-20T12:00:00.000Z' },
            { id: 't_mid', name: 'Mid', flagged: true, modified: '2026-09-10T12:00:00.000Z' },
            { id: 't_old', name: 'Old', flagged: true, modified: '2026-09-01T12:00:00.000Z' },
          ],
        },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'tasks', mode: 'today', filters: { project: null } },
      })) as any;

      expect(result.success).toBe(true);
      expect(result.data.tasks.map((t: any) => t.id)).toEqual(['t_new', 't_mid', 't_old']);
      expect(result.metadata.sort_applied).toBe(true);

      const script = execJsonSpy.mock.calls[0][0] as string;
      expect(script).toContain('inbox.forEach');
      expect(script).toContain('allResults.sort(');
    });

    it('search + project:null takes the inbox route and reports mode inbox, like all', async () => {
      execJsonSpy.mockResolvedValueOnce({ success: true, data: { tasks: [] } } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'tasks', mode: 'search', filters: { project: null } },
      })) as any;

      expect(result.success).toBe(true);
      expect(execJsonSpy.mock.calls[0][0] as string).toContain('inbox.forEach');
      expect(result.metadata.mode).toBe('inbox');
    });

    it('no mode + project:null still takes the inbox route and reports mode inbox', async () => {
      execJsonSpy.mockResolvedValueOnce({ success: true, data: { tasks: [] } } satisfies ScriptResult);

      const result = (await tool.execute({ query: { type: 'tasks', filters: { project: null } } })) as any;

      expect(result.success).toBe(true);
      expect(execJsonSpy.mock.calls[0][0] as string).toContain('inbox.forEach');
      expect(result.metadata.mode).toBe('inbox');
    });
  });

  // OMN-335 P2: mode default sorts (MODE_DEFINITIONS.defaultSort) now reach the
  // script via buildTaskQuery's userSort fallback, so the POPULATION is sorted
  // in-script before the limit cap — not the capped page after it (the old
  // post-hoc sortTasks() path). Slice 2 extended this to the inbox route too
  // (buildInboxScript now has a `sort` option — covered above, in the "mode
  // combined with the inbox" and "inbox mode with user-specified sort" blocks).
  describe('OMN-335 P2: mode default sorts reach the script (sort-before-cap)', () => {
    it.each(['overdue', 'upcoming', 'today'])(
      'mode %s emits a sort before the slice and reports sort_applied: true',
      async (mode) => {
        execJsonSpy.mockResolvedValueOnce({ success: true, data: { tasks: [] } } satisfies ScriptResult);

        const result = (await tool.execute({ query: { type: 'tasks', mode } })) as any;

        expect(result.success).toBe(true);
        const script = execJsonSpy.mock.calls[0][0] as string;
        // buildSortedScript's shape (sort-before-slice), not buildUnsortedScript's.
        expect(script).toContain('allResults.sort(');
        expect(script).toContain('sorted_in_script: true');
        expect(result.metadata.sort_applied).toBe(true);
      },
    );

    it('mode:available (no default sort) still uses the unsorted fast path', async () => {
      execJsonSpy.mockResolvedValueOnce({ success: true, data: { tasks: [] } } satisfies ScriptResult);

      const result = (await tool.execute({ query: { type: 'tasks', mode: 'available' } })) as any;

      expect(result.success).toBe(true);
      const script = execJsonSpy.mock.calls[0][0] as string;
      expect(script).not.toContain('allResults.sort(');
      expect(result.metadata.sort_applied).toBe(false);
    });

    it('an explicit caller sort still wins over the mode default', async () => {
      execJsonSpy.mockResolvedValueOnce({ success: true, data: { tasks: [] } } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'tasks', mode: 'overdue', sort: [{ field: 'name', direction: 'asc' }] },
      })) as any;

      expect(result.success).toBe(true);
      const script = execJsonSpy.mock.calls[0][0] as string;
      // The caller's sort key reaches __sortKey, not the mode default (dueDate).
      expect(script).toContain("(task.name || '').toLowerCase()");
      expect(result.metadata.sort_applied).toBe(true);
    });

    it('mode:overdue, limit:5 over 30 shuffled overdue tasks returns the 5 earliest dues, in order (vm-executed)', async () => {
      execJsonSpy.mockResolvedValueOnce({ success: true, data: { tasks: [] } } satisfies ScriptResult);

      await tool.execute({ query: { type: 'tasks', mode: 'overdue', limit: 5 } });
      const script = execJsonSpy.mock.calls[0][0] as string;

      // 30 overdue tasks (all due before "now"), each due a distinct number of
      // days ago, generated in shuffled (non-sorted) DB order.
      const now = Date.now();
      const daysAgo = Array.from({ length: 30 }, (_, i) => i + 1);
      const shuffled = [...daysAgo];
      for (let i = shuffled.length - 1; i > 0; i--) {
        const j = (i * 2654435761) % (i + 1); // deterministic pseudo-shuffle
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
      }
      const Task = { Status: { Dropped: 'Dropped', Active: 'Active' } };
      const tasks = shuffled.map((d, idx) => ({
        id: { primaryKey: `t${idx}` },
        name: `Task ${idx}`,
        flagged: false,
        completed: false,
        taskStatus: Task.Status.Active,
        inInbox: false,
        tags: [],
        dueDate: new Date(now - d * 86400000),
        deferDate: null,
        estimatedMinutes: null,
        containingProject: null,
        project: null,
        note: null,
      }));

      const vmModule = await import('node:vm');
      const sandbox: Record<string, unknown> = { flattenedTasks: tasks, inbox: tasks, Task, JSON, Date };
      const context = vmModule.createContext(sandbox);
      sandbox.Application = () => ({
        evaluateJavascript: (src: string) => vmModule.runInContext(src, context),
      });
      const vmResult = JSON.parse(vmModule.runInContext(script, context) as string);

      const expectedIds = tasks
        .slice()
        .sort((a, b) => a.dueDate.getTime() - b.dueDate.getTime())
        .slice(0, 5)
        .map((t) => t.id.primaryKey);

      expect(vmResult.tasks.map((t: any) => t.id)).toEqual(expectedIds);
      expect(vmResult.metadata.sorted_in_script).toBe(true);
      expect(vmResult.metadata.total_matched).toBe(30);
    });
  });

  // OMN-331: countOnly runs before the id-lookup fast path, and OR branches never reach
  // it — both went through generateProjectFilterCode, which ignored `id`.
  describe('project id filters reach the generated predicate (OMN-331)', () => {
    const idPredicate = (id: string) => new RegExp(`project\\.id\\.primaryKey === \\\\?"${id}\\\\?"`);

    it('countOnly by id scopes the count script to that id', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: { projects: [], metadata: { total_matched: 1 } },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'projects', filters: { id: 'abc123' }, countOnly: true },
      })) as any;

      expect(result.success).toBe(true);
      expect(execJsonSpy.mock.calls[0][0] as string).toMatch(idPredicate('abc123'));
    });

    it('status + OR of ids scopes rows to those ids', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: { projects: [], metadata: { total_matched: 0 } },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'projects', filters: { status: 'active', OR: [{ id: 'aaa' }, { id: 'bbb' }] } },
      })) as any;

      expect(result.success).toBe(true);
      const script = execJsonSpy.mock.calls[0][0] as string;
      expect(script).toMatch(idPredicate('aaa'));
      expect(script).toMatch(idPredicate('bbb'));
    });
  });

  // OMN-407 (AUDIT #88): the script computes a duplicate-project-name warning; the tool must
  // hand it to the client in `data` (same place and omit-when-empty rule as the write tool's
  // `warnings`), on every route that resolves a project name.
  describe('OMN-407: duplicate project-name warnings reach the client', () => {
    const WARNING =
      'Multiple projects named "Miscellaneous" found (2 total). The filter uses the first match only. Use project ID to target a specific one.';
    const DUPES = [
      { id: 'p1', name: 'Miscellaneous', folderPath: 'Work' },
      { id: 'p2', name: 'Miscellaneous', folderPath: 'Personal/Home' },
    ];
    const listMetadata = (extra: Record<string, unknown> = {}) => ({
      total_count: 1,
      total_matched: 1,
      sorted_in_script: false,
      limit_applied: 25,
      offset: 0,
      mode: 'ast_filtered',
      optimization: 'ast_v4',
      architecture: 'ast_first',
      ...extra,
    });

    it('list query: warnings and duplicateProjects appear in data', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {
          tasks: [{ id: 't1', name: 'A' }],
          metadata: listMetadata({ warnings: [WARNING], duplicateProjects: DUPES }),
        },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'tasks', filters: { project: 'Miscellaneous' } },
      })) as any;

      expect(result.success).toBe(true);
      expect(result.data.warnings).toEqual([WARNING]);
      expect(result.data.duplicateProjects).toEqual(DUPES);
      expect(result.data.tasks).toHaveLength(1);
    });

    it('list query: keys are absent (not empty, not undefined-valued) with no duplicate', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: { tasks: [{ id: 't1', name: 'A' }], metadata: listMetadata() },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'tasks', filters: { project: 'Unique One' } },
      })) as any;

      expect(Object.keys(result.data)).toEqual(['tasks']);
      expect(JSON.stringify(result.data)).not.toContain('warnings');
      expect(JSON.stringify(result.data)).not.toContain('duplicateProjects');
    });

    it('countOnly query: warnings and duplicateProjects appear in data', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {
          count: 7,
          optimization: 'omnijs_count_no_tags',
          filter_description: 'project = Miscellaneous',
          warnings: [WARNING],
          duplicateProjects: DUPES,
        },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'tasks', filters: { project: 'Miscellaneous' }, countOnly: true },
      })) as any;

      expect(result.success).toBe(true);
      expect(result.metadata.total_count).toBe(7);
      expect(result.data.warnings).toEqual([WARNING]);
      expect(result.data.duplicateProjects).toEqual(DUPES);
    });

    it('countOnly query: keys are absent with no duplicate', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: { count: 3, optimization: 'omnijs_count_no_tags', filter_description: 'project = Unique One' },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'tasks', filters: { project: 'Unique One' }, countOnly: true },
      })) as any;

      expect(JSON.stringify(result.data)).not.toContain('warnings');
      expect(JSON.stringify(result.data)).not.toContain('duplicateProjects');
    });

    it('OR-branch project filter: list and countOnly carry the script-reported warning', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: { tasks: [], metadata: listMetadata({ warnings: [WARNING], duplicateProjects: DUPES }) },
      } satisfies ScriptResult);
      const list = (await tool.execute({
        query: { type: 'tasks', filters: { OR: [{ project: 'Miscellaneous' }, { flagged: true }] } },
      })) as any;
      expect(list.data.warnings).toEqual([WARNING]);
      expect(list.data.duplicateProjects).toEqual(DUPES);

      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {
          count: 4,
          optimization: 'omnijs_count_no_tags',
          filter_description: 'x',
          warnings: [WARNING],
          duplicateProjects: DUPES,
        },
      } satisfies ScriptResult);
      const count = (await tool.execute({
        query: { type: 'tasks', filters: { OR: [{ project: 'Miscellaneous' }, { flagged: true }] }, countOnly: true },
      })) as any;
      expect(count.data.warnings).toEqual([WARNING]);
      expect(count.data.duplicateProjects).toEqual(DUPES);
    });

    it('smart_suggest: phase-1 warning reaches the client', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {
          tasks: [{ id: 't1', flagged: true, available: true }],
          metadata: listMetadata({ warnings: [WARNING], duplicateProjects: DUPES }),
        },
      } satisfies ScriptResult);
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: { tasks: [{ id: 't1', name: 'A', flagged: true, available: true }] },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'tasks', mode: 'smart_suggest', filters: { project: 'Miscellaneous' }, limit: 2 },
      })) as any;

      expect(result.data.warnings).toEqual([WARNING]);
      expect(result.data.duplicateProjects).toEqual(DUPES);
    });

    it('smart_suggest: warning survives an empty shortlist', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: {
          tasks: [],
          metadata: listMetadata({ warnings: [WARNING], duplicateProjects: DUPES }),
        },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'tasks', mode: 'smart_suggest', filters: { project: 'Miscellaneous' }, limit: 2 },
      })) as any;

      expect(result.data.warnings).toEqual([WARNING]);
    });

    it('forecast_past re-enters the list route and keeps the warning', async () => {
      execJsonSpy.mockResolvedValueOnce({
        success: true,
        data: { tasks: [], metadata: listMetadata({ warnings: [WARNING], duplicateProjects: DUPES }) },
      } satisfies ScriptResult);

      const result = (await tool.execute({
        query: { type: 'tasks', mode: 'forecast_past', filters: { project: 'Miscellaneous' } },
      })) as any;

      expect(result.data.warnings).toEqual([WARNING]);
    });
  });
});
