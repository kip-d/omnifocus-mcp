/**
 * OMN-256 / OMN-286 — batch mark_reviewed live /verify against real OmniFocus.
 *
 * This is the layer the unit tests structurally cannot reach: the per-op unit
 * test runs the generated OmniJS via vm.runInNewContext and never goes through
 * the real dispatch path's sandbox guard. This probe exercises the FULL path
 * end-to-end against a real OmniFocus DB.
 *
 * Angles:
 *   1. Happy path (guarded server): batch-mark two REAL sandbox projects
 *      reviewed via projectIds[] → both succeed, metadata.projects_updated === 2,
 *      lastReviewDate persists on read-back.
 *   1b. Single projectId: success envelope carries reviewInterval and the
 *      advanced nextReviewDate.
 *   1c. A monthly interval from January 31 lands on February 28, not March 3.
 *   1d. A date-only reviewDate is that local day.
 *   2. Continue-on-error partition (UNGUARDED server — the production contract):
 *      batch [realId, bogusId] → the batch does NOT abort; realId lands in
 *      results.successful, bogusId in results.failed, projects_updated === 1.
 *      This is the honest count fix (de691ce3) proven live.
 *   3. Continue-on-error partition on a GUARDED server (OMN-286 fix): the
 *      same [realId, bogusId] batch on a GUARDED server now partitions
 *      exactly like production — validateProjectInSandbox passes not-found
 *      ids through to the script's own continue-on-error handling instead
 *      of aborting the whole batch. Only found-but-outside-sandbox ids abort
 *      pre-flight. Confirms the guard no longer masks the not-found case.
 *
 * Sandbox conventions: projects created in __MCP_TEST_SANDBOX__, run-scoped
 * names, deleted in afterAll.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { expectOk } from '../../helpers/expect-ok.js';
import { SANDBOX_FOLDER_NAME, ensureSandboxFolder } from '../../helpers/sandbox-manager.js';
import { runScopedName } from '../../helpers/run-id.js';
import { UnifiedTestServer } from '../../helpers/unified-test-server.js';

const BOGUS_PROJECT_ID = 'omn256-nonexistent-project-id-000';

describe('Batch mark_reviewed live (OMN-256 / OMN-286)', () => {
  let server: UnifiedTestServer;
  const createdProjectIds: string[] = [];

  async function createSandboxProject(label: string): Promise<string> {
    const res = await server.callTool('omnifocus_write', {
      mutation: {
        operation: 'create',
        target: 'project',
        data: { name: runScopedName(`OMN256_${label}_${Date.now()}`), folder: SANDBOX_FOLDER_NAME },
      },
    });
    expectOk(res, `create sandbox project ${label}`);
    const id = res.data?.project?.id ?? res.data?.project?.projectId ?? res.data?.id;
    expect(id, `created project id (${label})`).toBeTruthy();
    createdProjectIds.push(id);
    return id;
  }

  beforeAll(async () => {
    server = await UnifiedTestServer.start();
    await ensureSandboxFolder();
  }, 60000);

  afterAll(async () => {
    for (const id of createdProjectIds) {
      try {
        await server.callTool('omnifocus_write', {
          mutation: { operation: 'delete', target: 'project', target_id: id },
        });
      } catch {
        /* best-effort cleanup */
      }
    }
    server?.kill();
  });

  // ── 1. Happy path: batch-mark two real projects reviewed ──────────────────
  it('marks two real sandbox projects reviewed in one call; projects_updated === 2', async () => {
    const idA = await createSandboxProject('A');
    const idB = await createSandboxProject('B');

    const res = await server.callTool('omnifocus_analyze', {
      analysis: { type: 'manage_reviews', params: { operation: 'mark_reviewed', projectIds: [idA, idB] } },
    });
    expectOk(res, 'batch mark_reviewed two projects');

    // Honest count (de691ce3): both succeeded, so projects_updated === 2.
    expect(res.metadata.projects_updated).toBe(2);
    const summary = res.data?.batch?.results?.summary;
    expect(summary?.successful_count).toBe(2);
    expect(summary?.failed_count).toBe(0);
    expect(JSON.stringify(res.data)).not.toContain('Could not calculate next review date');

    // Read back: both projects now carry a lastReviewDate.
    const readRes = await server.callTool('omnifocus_read', {
      query: {
        type: 'projects',
        filters: { folder: SANDBOX_FOLDER_NAME },
        fields: ['id', 'lastReviewDate', 'nextReviewDate'],
      },
    });
    expectOk(readRes, 'read back review dates');
    const projects: Array<{ id: string; lastReviewDate?: string; nextReviewDate?: string }> =
      readRes.data?.projects ?? [];
    for (const id of [idA, idB]) {
      const p = projects.find((x) => x.id === id);
      expect(p?.lastReviewDate, `lastReviewDate persisted for ${id}`).toBeTruthy();
      // reviewInterval.unit is a string live; a wrong read left this date unmoved behind a "Warning" change.
      expect(new Date(p?.nextReviewDate ?? 0).getTime(), `nextReviewDate advanced for ${id}`).toBeGreaterThan(
        new Date(p?.lastReviewDate ?? 0).getTime(),
      );
    }
  }, 120000);

  // ── 1b. Single-project path: its own envelope, which the batch one doesn't share ──
  it('single projectId: a saved review reports success, with the interval and an advanced next date', async () => {
    const id = await createSandboxProject('Single');

    const res = await server.callTool('omnifocus_analyze', {
      analysis: { type: 'manage_reviews', params: { operation: 'mark_reviewed', projectId: id } },
    });

    // Only this envelope echoes reviewInterval. Reading unit.name dropped the unit, so the response
    // failed its schema and a saved write came back as SCRIPT_ERROR.
    expectOk(res, 'single mark_reviewed');
    const { project, changes } = res.data.project;
    expect(project.id).toBe(id);
    expect(project.reviewInterval).toEqual({
      unit: expect.stringMatching(/^(days|weeks|months|years)$/),
      steps: expect.any(Number),
    });
    expect(changes.join('\n')).toContain('Next review date calculated and set to');
    expect(new Date(project.nextReviewDate).getTime()).toBeGreaterThan(new Date(project.lastReviewDate).getTime());
  }, 120000);

  // ── 1c. A month-end review stays in the next month ──
  it('a monthly project reviewed on January 31 is next due on February 28', async () => {
    const id = await createSandboxProject('MonthEnd');
    const reviews = (params: Record<string, unknown>) =>
      server.callTool('omnifocus_analyze', {
        analysis: { type: 'manage_reviews', params: { projectId: id, ...params } },
      });

    expectOk(
      await reviews({ operation: 'set_schedule', reviewInterval: { unit: 'month', steps: 1 } }),
      'set monthly interval',
    );
    const res = await reviews({
      operation: 'mark_reviewed',
      reviewDate: new Date(2026, 0, 31, 12).toISOString(),
    });
    expectOk(res, 'mark_reviewed on January 31');
    const { project } = res.data.project;
    expect(project.reviewInterval).toEqual({ unit: 'months', steps: 1 });
    const next = new Date(project.nextReviewDate);
    expect([next.getFullYear(), next.getMonth() + 1, next.getDate()]).toEqual([2026, 2, 28]);
  }, 120000);

  // ── 1d. A date-only reviewDate is that local day, not the evening before ──
  it('a date-only reviewDate is saved as that local day, and the next review counts from it', async () => {
    const id = await createSandboxProject('DateOnly');
    const reviews = (params: Record<string, unknown>) =>
      server.callTool('omnifocus_analyze', {
        analysis: { type: 'manage_reviews', params: { projectId: id, ...params } },
      });
    const localDay = (value: string): number[] => {
      const date = new Date(value);
      return [date.getFullYear(), date.getMonth() + 1, date.getDate()];
    };

    expectOk(
      await reviews({ operation: 'set_schedule', reviewInterval: { unit: 'month', steps: 1 } }),
      'set monthly interval',
    );
    const res = await reviews({ operation: 'mark_reviewed', reviewDate: '2026-03-01' });
    expectOk(res, 'mark_reviewed with a date alone');
    const { project } = res.data.project;
    expect(localDay(project.lastReviewDate)).toEqual([2026, 3, 1]);
    expect(localDay(project.nextReviewDate)).toEqual([2026, 4, 1]);
  }, 120000);

  // ── 2. Continue-on-error partition on an UNGUARDED server (prod contract) ──
  it('unguarded: a not-found id partitions into failed[] instead of aborting; projects_updated === 1', async () => {
    const idC = await createSandboxProject('C');

    // The sandbox guard's pre-flight masks the script-level not-found handling
    // on a guarded server (OMN-286) — exactly as create-paths documents for
    // single-op creates. So the continue-on-error contract, which is a
    // PRODUCTION property (guard off), is verified on an unguarded server.
    const unguarded = await UnifiedTestServer.start({ guarded: false });
    let res: any;
    try {
      res = await unguarded.callTool('omnifocus_analyze', {
        analysis: {
          type: 'manage_reviews',
          params: { operation: 'mark_reviewed', projectIds: [idC, BOGUS_PROJECT_ID] },
        },
      });
    } finally {
      unguarded.kill();
    }

    expectOk(res, 'unguarded batch mark_reviewed mixed');
    const results = res.data?.batch?.results;
    expect(results?.successful?.map((r: { projectId: string }) => r.projectId)).toContain(idC);
    expect(results?.failed?.map((r: { projectId: string }) => r.projectId)).toContain(BOGUS_PROJECT_ID);
    // The honest count: one real success, not two requested.
    expect(res.metadata.projects_updated).toBe(1);
    expect(results?.summary?.successful_count).toBe(1);
    expect(results?.summary?.failed_count).toBe(1);
  }, 120000);

  // ── 2b. Unparseable reviewDate is rejected AND corrupts nothing (round 7) ──
  it('rejects an unparseable reviewDate and leaves lastReviewDate untouched on the real object', async () => {
    const idE = await createSandboxProject('E');

    // A freshly-created OmniFocus project already carries a lastReviewDate (its
    // creation-date default), so "untouched" means UNCHANGED, not null. Capture
    // the baseline first.
    const readLastReviewDate = async (): Promise<string | null> => {
      const r = await server.callTool('omnifocus_read', {
        query: { type: 'projects', filters: { folder: SANDBOX_FOLDER_NAME }, fields: ['id', 'lastReviewDate'] },
      });
      expectOk(r, 'read lastReviewDate');
      const projects: Array<{ id: string; lastReviewDate?: string | null }> = r.data?.projects ?? [];
      const p = projects.find((x) => x.id === idE);
      expect(p, `project ${idE} found on read-back`).toBeTruthy();
      return p?.lastReviewDate ?? null;
    };
    const before = await readLastReviewDate();

    // Schema rejects the unparseable date up front, before the script can
    // assign an Invalid Date to the live project. A schema-validation failure
    // surfaces as a JSON-RPC protocol error (-32602), which callTool throws —
    // so assert the throw carries the parseable-date message.
    await expect(
      server.callTool('omnifocus_analyze', {
        analysis: {
          type: 'manage_reviews',
          params: { operation: 'mark_reviewed', projectId: idE, reviewDate: 'not-a-date' },
        },
      }),
    ).rejects.toThrow(/parseable date/i);

    // The critical assertion: the rejected call corrupted NOTHING — the live
    // lastReviewDate is byte-identical to the pre-call baseline (not an Invalid
    // Date, not cleared).
    const after = await readLastReviewDate();
    expect(after, 'lastReviewDate must be unchanged after a rejected mark').toBe(before);
  }, 120000);

  // ── 3. Continue-on-error partition on a GUARDED server (OMN-286 fix) ──────
  it('guarded: a not-found id partitions into failed[] instead of aborting the whole batch (OMN-286)', async () => {
    const idD = await createSandboxProject('D');

    // Post-fix: validateProjectInSandbox's pre-flight passes not-found ids
    // through to the script's own continue-on-error handling instead of
    // treating them as out-of-sandbox, so the guarded server now partitions
    // exactly like the unguarded server (test 2) — the guard no longer masks
    // the not-found case.
    const res = await server.callTool('omnifocus_analyze', {
      analysis: {
        type: 'manage_reviews',
        params: { operation: 'mark_reviewed', projectIds: [idD, BOGUS_PROJECT_ID] },
      },
    });

    expectOk(res, 'guarded batch mark_reviewed mixed');
    const results = res.data?.batch?.results;
    expect(results?.successful?.map((r: { projectId: string }) => r.projectId)).toContain(idD);
    expect(results?.failed?.map((r: { projectId: string }) => r.projectId)).toContain(BOGUS_PROJECT_ID);
    expect(res.metadata.projects_updated).toBe(1);
    expect(results?.summary?.successful_count).toBe(1);
    expect(results?.summary?.failed_count).toBe(1);
  }, 120000);
});
