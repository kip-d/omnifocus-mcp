import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { OmniFocusAnalyzeTool } from '../../../../src/tools/unified/OmniFocusAnalyzeTool.js';
import { WriteSchema } from '../../../../src/tools/unified/schemas/write-schema.js';
import { CacheManager } from '../../../../src/cache/CacheManager.js';
import { OmniAutomation } from '../../../../src/omnifocus/OmniAutomation.js';
import { createScriptSuccess, createScriptError } from '../../../../src/omnifocus/script-result-types.js';
import { RecurringPatternsSchema } from '../../../../src/omnifocus/response-schemas/read.js';

// pattern_analysis fixtures mock the slimmed-data scan payload directly.
// scanMeta is required (#312 review round 2: a missing block must fail, not
// be invented), so each fixture states a complete, uncapped scan of exactly
// the tasks it lists. Tests of capped or unreadable coverage pass their own.
function slimScan<T extends { tasks: unknown[] }>(payload: T) {
  return createScriptSuccess({
    ...payload,
    scanMeta: {
      scannedTotal: payload.tasks.length,
      admittedTotal: payload.tasks.length,
      unreadableTotal: 0,
      cap: 3000,
    },
  });
}

vi.mock('../../../../src/cache/CacheManager.js', () => ({ CacheManager: vi.fn() }));
vi.mock('../../../../src/omnifocus/OmniAutomation.js', () => ({ OmniAutomation: vi.fn() }));
vi.mock('../../../../src/utils/logger.js', () => ({
  createLogger: vi.fn(() => ({ info: vi.fn(), debug: vi.fn(), error: vi.fn(), warn: vi.fn() })),
}));

describe('OmniFocusAnalyzeTool', () => {
  let tool: OmniFocusAnalyzeTool;
  let mockCache: any;
  let mockOmni: any;

  beforeEach(() => {
    vi.clearAllMocks();
    mockCache = { get: vi.fn(), set: vi.fn(), invalidate: vi.fn(), invalidateAfterWrite: vi.fn() };
    mockOmni = { buildScript: vi.fn(), executeJson: vi.fn() };
    (CacheManager as any).mockImplementation(() => mockCache);
    (OmniAutomation as any).mockImplementation(() => mockOmni);
    tool = new OmniFocusAnalyzeTool(mockCache as any);
    (tool as any).omniAutomation = mockOmni;
  });

  describe('metadata', () => {
    it('should have correct name and description', () => {
      expect(tool.name).toBe('omnifocus_analyze');
      expect(tool.description).toContain('Analyze OmniFocus data');
    });

    it('should list all 8 capabilities', () => {
      expect(tool.meta.capabilities).toEqual([
        'productivity_stats',
        'task_velocity',
        'overdue_analysis',
        'pattern_analysis',
        'workflow_analysis',
        'recurring_tasks',
        'parse_meeting_notes',
        'manage_reviews',
      ]);
    });
  });

  // ==========================================================================
  // Productivity Stats
  // ==========================================================================
  describe('productivity_stats', () => {
    it('returns cached results when available', async () => {
      const cached = {
        period: 'week',
        stats: { overview: { totalTasks: 100, completedTasks: 75, completionRate: 0.75 } },
        completionPercent: 85,
      };
      mockCache.get.mockReturnValue(cached);

      const res: any = await tool.execute({
        analysis: { type: 'productivity_stats' },
      });
      expect(res.success).toBe(true);
      expect(res.metadata.from_cache).toBe(true);
    });

    it('handles script error', async () => {
      mockCache.get.mockReturnValue(null);
      mockOmni.buildScript.mockReturnValue('script');
      mockOmni.executeJson.mockResolvedValue({
        success: false,
        error: 'Failed to calculate stats',
        details: 'OmniFocus error',
      });

      const res: any = await tool.execute({
        analysis: { type: 'productivity_stats' },
      });
      expect(res.success).toBe(false);
      expect(res.error?.code).toBe('STATS_ERROR');
    });

    it('returns productivity stats with key findings', async () => {
      mockCache.get.mockReturnValue(null);
      mockOmni.buildScript.mockReturnValue('script');
      mockOmni.executeJson.mockResolvedValue({
        summary: {
          totalTasks: 200,
          completedTasks: 150,
          completionRate: 0.75,
          activeProjects: 12,
          overdueCount: 5,
        },
        projectStats: {
          Work: { total: 100, completed: 80, rate: 0.8 },
        },
        tagStats: { urgent: { total: 30, completed: 25, rate: 0.83 } },
        insights: ['Completion rate is healthy'],
      });

      const res: any = await tool.execute({
        analysis: { type: 'productivity_stats', params: { groupBy: 'week' } },
      });

      expect(res.success).toBe(true);
      expect(res.data.period).toBe('week');
      // OMN-292: healthScore renamed to completionPercent — the field is literally
      // round(completionRate * 100), so the name now says what the formula computes.
      expect(res.data.completionPercent).toBe(75);
      expect(res.data).not.toHaveProperty('healthScore');
      expect(res.data.stats.overview.totalTasks).toBe(200);
      expect(Array.isArray(res.summary.key_findings)).toBe(true);
    });

    // OMN-292: the graded "GTD Health Score: N/100 (Excellent…)" finding is replaced
    // by a plain fact. No grade bands, no "GTD Health" framing anywhere in findings.
    it('reports completion rate as a plain fact, with no grade language', async () => {
      mockCache.get.mockReturnValue(null);
      mockOmni.buildScript.mockReturnValue('script');
      mockOmni.executeJson.mockResolvedValue({
        summary: {
          totalTasks: 200,
          completedTasks: 150,
          completionRate: 0.75,
          activeProjects: 12,
          overdueCount: 5,
        },
        insights: [],
      });

      const res: any = await tool.execute({ analysis: { type: 'productivity_stats' } });

      expect(res.success).toBe(true);
      const keyFindings: string[] = res.summary.key_findings;
      expect(keyFindings).toEqual(expect.arrayContaining(['All-time completion rate: 75%']));

      const graded = keyFindings.filter((f) =>
        /GTD Health|Health Score|Excellent|Needs attention|\bFair\b|\/100/i.test(f),
      );
      expect(graded).toEqual([]);
    });

    it('surfaces the most productive project from the script map (OMN-252)', async () => {
      // OMN-148 drift D8: the map→array reshape read `completedCount`, but the
      // script emits `completed` — every row got completedCount: 0 and the
      // "Most productive project" finding could never fire.
      mockCache.get.mockReturnValue(null);
      mockOmni.buildScript.mockReturnValue('script');
      mockOmni.executeJson.mockResolvedValue({
        summary: {
          totalTasks: 50,
          completedTasks: 9,
          completionRate: 0.18,
          activeProjects: 2,
          overdueCount: 0,
        },
        projectStats: {
          Alpha: { total: 10, completed: 7, available: 2, completionRate: '70.0', status: 'active' },
          Beta: { total: 10, completed: 2, available: 5, completionRate: '20.0', status: 'active' },
        },
        tagStats: {},
        insights: [],
      });

      const res: any = await tool.execute({
        analysis: { type: 'productivity_stats', params: { groupBy: 'week' } },
      });

      expect(res.success).toBe(true);
      const alpha = res.data.stats.projectStats.find((p: { name: string }) => p.name === 'Alpha');
      expect(alpha.completedCount).toBe(7);
      expect(res.summary.key_findings).toContain('Most productive project: Alpha (7 completed)');
    });

    it('caches results after execution', async () => {
      mockCache.get.mockReturnValue(null);
      mockOmni.buildScript.mockReturnValue('script');
      mockOmni.executeJson.mockResolvedValue({
        summary: { totalTasks: 100, completedTasks: 80, completionRate: 0.8 },
        insights: [],
      });

      await tool.execute({ analysis: { type: 'productivity_stats' } });

      expect(mockCache.set).toHaveBeenCalled();
      expect(mockCache.set.mock.calls[0][0]).toBe('analytics');
    });

    it('calculates completionPercent correctly from decimal completionRate', async () => {
      mockCache.get.mockReturnValue(null);
      mockOmni.buildScript.mockReturnValue('script');
      mockOmni.executeJson.mockResolvedValue({
        summary: {
          totalTasks: 100,
          completedTasks: 15,
          completionRate: 0.151,
          activeProjects: 5,
          overdueCount: 3,
        },
        insights: ['Low completion rate - many tasks remain incomplete'],
      });

      const res: any = await tool.execute({
        analysis: { type: 'productivity_stats' },
      });

      expect(res.success).toBe(true);
      // completionRate 0.151 * 100 = 15.1, rounded = 15
      expect(res.data.completionPercent).toBe(15);
      // Should NOT be 100 (the old bug where 15.1 * 100 = 1510 clamped to 100)
      expect(res.data.completionPercent).not.toBe(100);
    });

    it('includes overdueCount in response when script returns it', async () => {
      mockCache.get.mockReturnValue(null);
      mockOmni.buildScript.mockReturnValue('script');
      mockOmni.executeJson.mockResolvedValue({
        summary: {
          totalTasks: 100,
          completedTasks: 80,
          completionRate: 0.8,
          activeProjects: 5,
          overdueCount: 5,
        },
        insights: [],
      });

      const res: any = await tool.execute({
        analysis: { type: 'productivity_stats' },
      });

      expect(res.success).toBe(true);
      expect(res.data.stats.overview.overdueCount).toBe(5);
    });

    it('includes activeProjects from script activeProjectCount', async () => {
      mockCache.get.mockReturnValue(null);
      mockOmni.buildScript.mockReturnValue('script');
      mockOmni.executeJson.mockResolvedValue({
        summary: {
          totalTasks: 200,
          completedTasks: 100,
          completionRate: 0.5,
          activeProjects: 12,
          overdueCount: 0,
        },
        insights: [],
      });

      const res: any = await tool.execute({
        analysis: { type: 'productivity_stats' },
      });

      expect(res.success).toBe(true);
      expect(res.data.stats.overview.activeProjects).toBe(12);
    });

    it('includes availableTasks in response when script returns it (OMN-254 surfacing)', async () => {
      // /code-review of PRs #209/#211/#213: the script computes the
      // terminal-state-corrected summary.availableTasks, but the overview
      // reshape silently dropped it — the fixed count never reached the client.
      mockCache.get.mockReturnValue(null);
      mockOmni.buildScript.mockReturnValue('script');
      mockOmni.executeJson.mockResolvedValue({
        summary: {
          totalTasks: 100,
          completedTasks: 80,
          availableTasks: 15,
          completionRate: 0.8,
          activeProjects: 5,
          overdueCount: 5,
        },
        insights: [],
      });

      const res: any = await tool.execute({
        analysis: { type: 'productivity_stats' },
      });

      expect(res.success).toBe(true);
      expect(res.data.stats.overview.availableTasks).toBe(15);
    });

    // OMN-292: replaces 'does not produce contradictory recommendations'.
    //
    // That test fed the reshape a combination the script CANNOT emit — completionRate
    // 0.15 alongside an "Excellent completion rate" insight — to prove the contradiction
    // filter fired. Against real script output the filter was unreachable: the script
    // emits "Excellent completion rate" only above 0.80 (score >= 81, never < 60) and
    // "Low completion rate" only below 0.30 (score <= 29, never >= 60), and emits no
    // string containing "needs attention" at all. The filter also keyed off a THIRD
    // threshold (60) belonging to neither scale — an invented grade band, which is the
    // dishonesty this ticket exists to remove.
    //
    // The filter is deleted. This test pins what replaces it: the script's first insight
    // reaches key findings unchanged, with no arbitration applied.
    it("passes the script's first insight through to key findings unchanged", async () => {
      mockCache.get.mockReturnValue(null);
      mockOmni.buildScript.mockReturnValue('script');
      mockOmni.executeJson.mockResolvedValue({
        summary: {
          totalTasks: 100,
          completedTasks: 15,
          completionRate: 0.15,
          activeProjects: 3,
          overdueCount: 10,
        },
        insights: ['Low completion rate - many tasks remain incomplete'],
      });

      const res: any = await tool.execute({
        analysis: { type: 'productivity_stats' },
      });

      expect(res.success).toBe(true);
      expect(res.data.completionPercent).toBe(15);

      const keyFindings: string[] = res.summary.key_findings;
      expect(keyFindings).toEqual(expect.arrayContaining(['Low completion rate - many tasks remain incomplete']));
      expect(keyFindings).toEqual(expect.arrayContaining(['All-time completion rate: 15%']));
    });

    it('completionPercent is 0 when no tasks exist', async () => {
      mockCache.get.mockReturnValue(null);
      mockOmni.buildScript.mockReturnValue('script');
      mockOmni.executeJson.mockResolvedValue({
        summary: {
          totalTasks: 0,
          completedTasks: 0,
          completionRate: 0,
          activeProjects: 0,
          overdueCount: 0,
        },
        insights: ['No tasks completed in this period'],
      });

      const res: any = await tool.execute({
        analysis: { type: 'productivity_stats' },
      });

      expect(res.success).toBe(true);
      expect(res.data.completionPercent).toBe(0);
      // The completion-rate fact is still reported at 0 (it is a fact, not a grade).
      const keyFindings: string[] = res.summary.key_findings;
      expect(keyFindings).toEqual(expect.arrayContaining(['All-time completion rate: 0%']));
    });
  });

  // ==========================================================================
  // Task Velocity
  // ==========================================================================
  // ==========================================================================
  // OMN-289 (OMN-148 D7/D10): the response contains exactly what was actually
  // computed — nothing real hidden, nothing fabricated shipped.
  // ==========================================================================
  describe('OMN-289 response completeness', () => {
    it('productivity overview surfaces the period fields the script already computed', async () => {
      mockCache.get.mockReturnValue(null);
      mockOmni.buildScript.mockReturnValue('script');
      mockOmni.executeJson.mockResolvedValue({
        summary: {
          totalTasks: 200,
          completedTasks: 150,
          availableTasks: 30,
          completionRate: 0.75,
          activeProjects: 12,
          overdueCount: 5,
          completedInPeriod: 42,
          dailyAverage: 6,
          daysInPeriod: 7,
        },
        insights: [],
      });

      const res: any = await tool.execute({ analysis: { type: 'productivity_stats' } });

      expect(res.success).toBe(true);
      const overview = res.data.stats.overview;
      // Computed by the script, dropped by the reshape until now.
      expect(overview.completedInPeriod).toBe(42);
      expect(overview.dailyAverage).toBe(6);
      expect(overview.daysInPeriod).toBe(7);
    });

    it('velocity surfaces the four computed numbers, parsed from the script strings', async () => {
      mockCache.get.mockReturnValue(null);
      mockOmni.buildScript.mockReturnValue('script');
      mockOmni.executeJson.mockResolvedValue(
        createScriptSuccess({
          ok: true,
          v: '3',
          data: {
            throughput: { totalCompleted: 90, intervals: [] },
            velocity: {
              dailyVelocity: '3.0',
              averageCreated: '4.5',
              backlogGrowthRate: '-1.5',
            },
            breakdown: { medianCompletionHours: '18.2', tasksAnalyzed: 300 },
            projections: { tasksPerWeek: '21.0' },
          },
        }),
      );

      const res: any = await tool.execute({ analysis: { type: 'task_velocity' } });

      expect(res.success).toBe(true);
      const v = res.data.velocity;
      // Script emits toFixed strings; the tool layer parses to numbers, matching
      // the existing averagePerDay/predictedCapacity convention.
      expect(v.averageCreated).toBe(4.5);
      expect(v.backlogGrowthRate).toBe(-1.5); // may be negative: shrinking backlog
      expect(v.medianCompletionHours).toBe(18.2);
      expect(v.tasksAnalyzed).toBe(300);
    });

    it('velocity no longer ships the fabricated fields (absence, not emptiness)', async () => {
      mockCache.get.mockReturnValue(null);
      mockOmni.buildScript.mockReturnValue('script');
      mockOmni.executeJson.mockResolvedValue(
        createScriptSuccess({
          ok: true,
          v: '3',
          data: {
            throughput: { totalCompleted: 90, intervals: [] },
            velocity: { dailyVelocity: '3.0', averageCreated: '4.5', backlogGrowthRate: '0.0' },
            breakdown: { medianCompletionHours: '18.2', tasksAnalyzed: 300 },
            projections: { tasksPerWeek: '21.0' },
          },
        }),
      );

      const res: any = await tool.execute({ analysis: { type: 'task_velocity' } });

      // peakDay was always {date:null,count:0}; trend was always 'stable';
      // patterns was always all-empty; insights was always []. Constants, never
      // computed — deleted rather than left as decorative shapes.
      expect(res.data.velocity).not.toHaveProperty('peakDay');
      expect(res.data.velocity).not.toHaveProperty('trend');
      expect(res.data).not.toHaveProperty('patterns');
      expect(res.data).not.toHaveProperty('insights');

      // And no finding invented from them.
      const findings: string[] = res.summary.key_findings;
      expect(findings.some((f) => /peak day|most productive day|trending/i.test(f))).toBe(false);
    });
  });

  describe('task_velocity', () => {
    it('returns cached results when available', async () => {
      const cached = {
        velocity: { period: '7 days', tasksCompleted: 42, averagePerDay: 6 },
        patterns: {},
        insights: ['Steady velocity'],
      };
      mockCache.get.mockReturnValue(cached);

      const res: any = await tool.execute({
        analysis: { type: 'task_velocity', params: { groupBy: 'day' } },
      });
      expect(res.success).toBe(true);
      expect(res.metadata.from_cache).toBe(true);
    });

    it('handles script error', async () => {
      mockCache.get.mockReturnValue(null);
      mockOmni.buildScript.mockReturnValue('script');
      mockOmni.executeJson.mockResolvedValue({
        success: false,
        error: 'Failed to calculate velocity',
        details: 'OmniFocus error',
      });

      const res: any = await tool.execute({
        analysis: { type: 'task_velocity' },
      });
      expect(res.success).toBe(false);
      expect(res.error?.code).toBe('VELOCITY_ERROR');
    });

    it('returns velocity metrics with v3 envelope unwrapping', async () => {
      mockCache.get.mockReturnValue(null);
      mockOmni.buildScript.mockReturnValue('script');
      // OMN-139: executeJson now returns ScriptResult (schema validated); mock must match
      mockOmni.executeJson.mockResolvedValue(
        createScriptSuccess({
          ok: true,
          v: '3',
          data: {
            velocity: {
              period: '7 days',
              averageCompleted: '6.5',
              averageCreated: '7.2',
              dailyVelocity: '6.5',
              backlogGrowthRate: '+0.7',
            },
            throughput: {
              intervals: [],
              totalCompleted: 45,
              totalCreated: 50,
            },
            breakdown: { medianCompletionHours: '3.5', tasksAnalyzed: 150 },
            projections: { tasksPerDay: '6.5', tasksPerWeek: '45.5', tasksPerMonth: '195' },
            optimization: 'Current velocity is sustainable',
          },
        }),
      );

      const res: any = await tool.execute({
        analysis: { type: 'task_velocity', params: { groupBy: 'day' } },
      });

      expect(res.success).toBe(true);
      expect(res.data.velocity).toBeDefined();
      expect(res.data.velocity.averagePerDay).toBe(6.5);
      expect(res.data.velocity.tasksCompleted).toBe(45);
      expect(res.data.velocity.predictedCapacity).toBe(45.5);
    });

    // OMN-334: the script receives UTC instants computed here, never the caller's
    // text — the same conversion read filters use (OMN-332).
    describe('dateRange reaches the script as local-day UTC instants', () => {
      const emptyResult = createScriptSuccess({
        ok: true,
        v: '3',
        data: { throughput: { totalCompleted: 0, intervals: [] } },
      });

      function velocityOptions(): { startDate: string; endDate: string } {
        return mockOmni.buildScript.mock.calls[0][1].options;
      }

      beforeEach(() => {
        mockCache.get.mockReturnValue(null);
        mockOmni.buildScript.mockReturnValue('script');
        mockOmni.executeJson.mockResolvedValue(emptyResult);
      });

      it('date-only bounds cover whole local days', async () => {
        await tool.execute({
          analysis: { type: 'task_velocity', scope: { dateRange: { start: '2026-09-01', end: '2026-09-26' } } },
        });
        expect(velocityOptions().startDate).toBe(new Date(2026, 8, 1, 0, 0, 0, 0).toISOString());
        expect(velocityOptions().endDate).toBe(new Date(2026, 8, 26, 23, 59, 59, 999).toISOString());
      });

      it('"YYYY-MM-DD HH:mm" bounds are exact local instants', async () => {
        await tool.execute({
          analysis: {
            type: 'task_velocity',
            scope: { dateRange: { start: '2026-09-01 09:00', end: '2026-09-26 17:00' } },
          },
        });
        expect(velocityOptions().startDate).toBe(new Date(2026, 8, 1, 9, 0).toISOString());
        expect(velocityOptions().endDate).toBe(new Date(2026, 8, 26, 17, 0).toISOString());
      });

      it('the default window is the last 7 local days', async () => {
        // Frozen clock: a second new Date() here could land on the other side of
        // local midnight from the tool's. Only Date is faked; timers stay real.
        vi.useFakeTimers({ toFake: ['Date'] });
        try {
          // Built from local components, so the expected days hold in any TZ. West of
          // Greenwich this instant is already the 29th in UTC — the case the old
          // toISOString() default got wrong.
          vi.setSystemTime(new Date(2026, 8, 28, 23, 30));
          await tool.execute({ analysis: { type: 'task_velocity' } });
          expect(velocityOptions().startDate).toBe(new Date(2026, 8, 21).toISOString());
          expect(velocityOptions().endDate).toBe(new Date(2026, 8, 28, 23, 59, 59, 999).toISOString());
        } finally {
          vi.useRealTimers();
        }
      });

      it('keys the cache on the resolved instants, not the spelling', async () => {
        await tool.execute({
          analysis: { type: 'task_velocity', scope: { dateRange: { start: '2026-09-01', end: '2026-09-26' } } },
        });
        await tool.execute({
          analysis: {
            type: 'task_velocity',
            scope: { dateRange: { start: '2026-09-01 00:00', end: '2026-09-26' } },
          },
        });
        const keys = mockCache.get.mock.calls.map((c: unknown[]) => c[1]);
        expect(keys[0]).toBe(keys[1]);
      });
    });
  });

  // ==========================================================================
  // Overdue Analysis
  // ==========================================================================
  describe('overdue_analysis', () => {
    it('returns cached results when available', async () => {
      const cached = {
        stats: {
          summary: { totalOverdue: 5, overduePercentage: 10, averageDaysOverdue: 3, oldestOverdueDate: '2025-01-01' },
          overdueTasks: [],
          patterns: [],
          insights: { topRecommendations: [] },
        },
        groupedAnalysis: {},
      };
      mockCache.get.mockReturnValue(cached);

      const res: any = await tool.execute({
        analysis: { type: 'overdue_analysis' },
      });
      expect(res.success).toBe(true);
      expect(res.metadata.from_cache).toBe(true);
    });

    it('handles script error', async () => {
      mockCache.get.mockReturnValue(null);
      mockOmni.buildScript.mockReturnValue('script');
      mockOmni.executeJson.mockResolvedValue({
        success: false,
        error: 'Failed to analyze overdue tasks',
        details: 'OmniFocus error',
      });

      const res: any = await tool.execute({
        analysis: { type: 'overdue_analysis' },
      });
      expect(res.success).toBe(false);
      expect(res.error?.code).toBe('ANALYSIS_ERROR');
    });

    it('OMN-340: cache key carries overdue_v3_ (bumped from v2 — old capped-honest-unaware payloads must not be served)', async () => {
      mockCache.get.mockReturnValue(null);
      mockOmni.buildScript.mockReturnValue('script');
      mockOmni.executeJson.mockResolvedValue({
        success: false,
        error: 'Failed to analyze overdue tasks',
        details: 'OmniFocus error',
      });

      await tool.execute({ analysis: { type: 'overdue_analysis' } });

      expect(mockCache.get.mock.calls[0][0]).toBe('analytics');
      expect(mockCache.get.mock.calls[0][1]).toContain('overdue_v3_');
      expect(mockCache.get.mock.calls[0][1]).not.toContain('overdue_v2_');
    });

    it('maps the real v3 envelope shape into the response (OMN-187)', async () => {
      // OMN-187: the v3 script emits summary.{blockedPercentage, avgDaysOverdue,
      // overduePercentage, mostOverdue} + groupedByUrgency + projectBottlenecks +
      // insights — NOT the legacy {overdueTasks, patterns, recommendations,
      // summary.averageDaysOverdue} shape the tool used to read. This mock is the
      // REAL emitted shape; the previous mock encoded the stale contract and so
      // passed vacuously while production returned all-zero/empty.
      mockCache.get.mockReturnValue(null);
      mockOmni.buildScript.mockReturnValue('script');

      const oldest = {
        id: 't1',
        name: 'Old task',
        dueDate: '2025-10-01T17:00:00.000Z',
        daysOverdue: 45,
        project: 'Work',
        tags: ['urgent'],
        blocked: false,
        isNext: true,
      };
      const newer = {
        id: 't2',
        name: 'Newer task',
        dueDate: '2025-11-20T17:00:00.000Z',
        daysOverdue: 8,
        project: 'Work',
        tags: [],
        blocked: false,
        isNext: true,
      };

      mockOmni.executeJson.mockResolvedValue(
        createScriptSuccess({
          ok: true,
          v: '3',
          data: {
            summary: {
              totalOverdue: 2,
              blockedCount: 0,
              unblockedCount: 2,
              blockedPercentage: 0,
              avgDaysOverdue: 26.5,
              overduePercentage: 40,
              totalActive: 5,
              oldestOverdueDate: '2025-10-01T17:00:00.000Z',
              mostOverdue: oldest,
            },
            insights: ['2 overdue tasks found'],
            groupedByUrgency: { critical: [oldest], high: [newer], medium: [], low: [] },
            // OMN-340: deliberately DIFFERENT from groupedByUrgency's array
            // lengths (1 each) — proves the handler reads bucket counts from
            // here, never from groupedByUrgency[key].length.
            urgencyCounts: { critical: 3, high: 7, medium: 0, low: 0 },
            // Totals over the whole population: averages 100 and 10, unlike the
            // capped sample arrays above (45 and the newer task's days).
            urgencyDaysTotals: { critical: 300, high: 70, medium: 0, low: 0 },
            projectBottlenecks: [
              { name: 'Work', overdueCount: 2, blockedCount: 0, avgDaysOverdue: '26.5', blockageRate: '0.0' },
            ],
            metadata: {
              generated_at: '2026-06-16T10:00:00.000Z',
              method: 'omnijs_v3_single_bridge',
              optimization: 'omnijs_v3',
              query_time_ms: 800,
              tasksAnalyzed: 2,
              note: 'All analysis calculated in single OmniJS bridge call',
            },
          },
        }),
      );

      const res: any = await tool.execute({
        analysis: { type: 'overdue_analysis' },
      });

      expect(res.success).toBe(true);
      // Summary: real values, not the always-0 the bug produced.
      expect(res.data.stats.summary.totalOverdue).toBe(2);
      expect(res.data.stats.summary.overduePercentage).toBe(40);
      expect(res.data.stats.summary.averageDaysOverdue).toBe(26.5);
      expect(res.data.stats.summary.oldestOverdueDate).toBe('2025-10-01T17:00:00.000Z');
      // overdueTasks: flattened from groupedByUrgency, sorted most-overdue first.
      expect(res.data.stats.overdueTasks.length).toBe(2);
      expect(res.data.stats.overdueTasks[0].id).toBe('t1');
      expect(res.data.stats.overdueTasks[0].daysOverdue).toBe(45);
      expect(res.data.stats.overdueTasks[0].dueDate).toBe('2025-10-01T17:00:00.000Z');
      // patterns: derived from projectBottlenecks.
      expect(res.data.stats.patterns.length).toBe(1);
      expect(res.data.stats.patterns[0].value).toBe('Work');
      expect(res.data.stats.patterns[0].count).toBe(2);
      // groupedAnalysis: counts come from the script's uncapped urgencyCounts,
      // NOT groupedByUrgency[key].length (OMN-340).
      expect(res.data.groupedAnalysis.critical.count).toBe(3);
      expect(res.data.groupedAnalysis.high.count).toBe(7);
      // averageDaysOverdue also comes from the uncapped totals (/code-review).
      expect(res.data.groupedAnalysis.critical.averageDaysOverdue).toBe(100);
      expect(res.data.groupedAnalysis.high.averageDaysOverdue).toBe(10);
      // coverage: total = true overdue count, returned = detail rows actually
      // carried, capped false (2 ≤ cap 100).
      expect(res.data.stats.coverage).toEqual({ total: 2, returned: 2, capped: false, cap: 100 });
    });

    it('surfaces summary.mostOverdue from the script, not just the capped detail-array head (OMN-253)', async () => {
      // /code-review of #210/#212: the script's summary.mostOverdue is the TRUE
      // full-population max (OMN-253), tracked separately from the maxTasks-capped
      // groupedByUrgency detail rows. Simulate the >100-overdue scenario: the true
      // max ('the-global-max', 400 days) never made it into groupedByUrgency
      // (beyond the detail cap), so the flattened overdueTasks head is a lesser
      // task — the tool must still surface the script's own mostOverdue field.
      mockCache.get.mockReturnValue(null);
      mockOmni.buildScript.mockReturnValue('script');

      const cappedHead = {
        id: 't2',
        name: 'Capped head',
        dueDate: '2025-11-20T17:00:00.000Z',
        daysOverdue: 8,
        project: 'Work',
        tags: [],
        blocked: false,
        isNext: true,
      };
      const globalMax = {
        id: 'the-global-max',
        name: 'Beyond the cap',
        dueDate: '2025-01-01T17:00:00.000Z',
        daysOverdue: 400,
        project: 'Work',
        tags: [],
        blocked: false,
        isNext: true,
      };

      mockOmni.executeJson.mockResolvedValue(
        createScriptSuccess({
          ok: true,
          v: '3',
          data: {
            summary: {
              totalOverdue: 150,
              blockedCount: 0,
              unblockedCount: 150,
              blockedPercentage: 0,
              avgDaysOverdue: 10,
              overduePercentage: 40,
              totalActive: 375,
              oldestOverdueDate: '2025-01-01T17:00:00.000Z',
              mostOverdue: globalMax,
            },
            insights: [],
            // globalMax is NOT in the capped detail buckets — it's beyond maxTasks.
            groupedByUrgency: { critical: [], high: [cappedHead], medium: [], low: [] },
            // uncapped: the true full-population bucket totals (150 overdue, only
            // 1 of which made it into the capped detail above).
            urgencyCounts: { critical: 1, high: 149, medium: 0, low: 0 },
            urgencyDaysTotals: { critical: 0, high: 0, medium: 0, low: 0 },
            projectBottlenecks: [],
            metadata: {
              generated_at: '2026-06-16T10:00:00.000Z',
              method: 'omnijs_v3_single_bridge',
              optimization: 'omnijs_v3',
              query_time_ms: 800,
              tasksAnalyzed: 1,
              note: 'All analysis calculated in single OmniJS bridge call',
            },
          },
        }),
      );

      const res: any = await tool.execute({
        analysis: { type: 'overdue_analysis' },
      });

      expect(res.success).toBe(true);
      // The flattened detail array's head is the lesser, capped task...
      expect(res.data.stats.overdueTasks[0].id).toBe('t2');
      // ...but summary.mostOverdue is still the true full-population max.
      expect(res.data.stats.summary.mostOverdue?.id).toBe('the-global-max');
      expect(res.data.stats.summary.mostOverdue?.daysOverdue).toBe(400);
      // groupedAnalysis counts the uncapped population, not the 1-row detail sample.
      expect(res.data.groupedAnalysis.high.count).toBe(149);
      // coverage flags the cap: 150 total, only 1 detail row returned.
      expect(res.data.stats.coverage).toEqual({ total: 150, returned: 1, capped: true, cap: 100 });
    });

    it('coalesces a null oldestOverdueDate to an empty string (OMN-187, no overdue tasks)', async () => {
      // When there are zero overdue tasks the v3 script emits oldestOverdueDate: null;
      // the tool must coalesce it to '' (OverdueAnalysisDataV2 types it as a string).
      mockCache.get.mockReturnValue(null);
      mockOmni.buildScript.mockReturnValue('script');
      mockOmni.executeJson.mockResolvedValue(
        createScriptSuccess({
          ok: true,
          v: '3',
          data: {
            summary: {
              totalOverdue: 0,
              blockedCount: 0,
              unblockedCount: 0,
              blockedPercentage: 0,
              avgDaysOverdue: 0,
              overduePercentage: 0,
              totalActive: 10,
              oldestOverdueDate: null,
              mostOverdue: null,
            },
            insights: ['No overdue tasks found - excellent!'],
            groupedByUrgency: { critical: [], high: [], medium: [], low: [] },
            urgencyCounts: { critical: 0, high: 0, medium: 0, low: 0 },
            urgencyDaysTotals: { critical: 0, high: 0, medium: 0, low: 0 },
            projectBottlenecks: [],
            metadata: {
              generated_at: '2026-06-16T10:00:00.000Z',
              method: 'omnijs_v3_single_bridge',
              optimization: 'omnijs_v3',
              query_time_ms: 700,
              tasksAnalyzed: 0,
              note: 'All analysis calculated in single OmniJS bridge call',
            },
          },
        }),
      );

      const res: any = await tool.execute({
        analysis: { type: 'overdue_analysis' },
      });

      expect(res.success).toBe(true);
      expect(res.data.stats.summary.totalOverdue).toBe(0);
      // null → '' (not null, not undefined).
      expect(res.data.stats.summary.oldestOverdueDate).toBe('');
      expect(res.data.stats.overdueTasks).toEqual([]);
    });
  });

  // ==========================================================================
  // Workflow Analysis
  // ==========================================================================
  describe('workflow_analysis', () => {
    it('returns cached results when available', async () => {
      const cached = { patterns: {}, metadata: { totalTasks: 0 } };
      mockCache.get.mockReturnValue(cached);

      const res: any = await tool.execute({
        analysis: { type: 'workflow_analysis' },
      });
      expect(res.success).toBe(true);
      expect(res.metadata.from_cache).toBe(true);
    });

    // OMN-339 changed what counts as overdue/inbox/available, so entries cached
    // under the pre-fix key must not be served after deploy.
    it('reads the cache under the v5 key (OMN-339)', async () => {
      mockCache.get.mockReturnValue({ patterns: {}, metadata: { totalTasks: 0 } });
      await tool.execute({ analysis: { type: 'workflow_analysis' } });
      expect(mockCache.get).toHaveBeenCalledWith('analytics', 'workflow_analysis_v5');
    });

    it('handles script error with structured error', async () => {
      mockCache.get.mockReturnValue(null);
      mockOmni.buildScript.mockReturnValue('script');
      mockOmni.executeJson.mockResolvedValue({ success: false, error: 'Failed', details: 'Test error' });

      const res: any = await tool.execute({
        analysis: { type: 'workflow_analysis' },
      });
      expect(res.success).toBe(false);
      expect(res.error?.code).toBe('ANALYSIS_FAILED');
    });

    // OMN-291: workflow_analysis is an evidence bundle. The response carries
    // measurements only — insights/recommendations/data and the analysis.depth +
    // focusAreas echo are ABSENT (asserted as absence, not as empty).
    it('returns an evidence bundle with mechanical key findings only', async () => {
      mockCache.get.mockReturnValue(null);
      mockOmni.buildScript.mockReturnValue('script');
      mockOmni.executeJson.mockResolvedValue(
        createScriptSuccess({
          ok: true,
          v: '3',
          data: {
            patterns: {
              workloadDistribution: { byProject: {}, byTag: {}, timeBuckets: {} },
              workflowMetrics: { availablePercentage: 50, overduePercentage: 10, blockedPercentage: 5 },
              deferralAnalysis: { totalDeferred: 7, over90Days: 2, keywordMatched: 3 },
            },
            totalTasks: 210,
            measuredTasks: 200,
            totalProjects: 12,
            analysisTime: 250,
            dataPoints: 200,
          },
        }),
      );

      const res: any = await tool.execute({
        analysis: { type: 'workflow_analysis' },
      });
      expect(res.success).toBe(true);

      // Verdict surfaces are gone, not emptied.
      expect(res.data).not.toHaveProperty('insights');
      expect(res.data).not.toHaveProperty('recommendations');
      expect(res.data.analysis).not.toHaveProperty('depth');
      expect(res.data.analysis).not.toHaveProperty('focusAreas');

      // Key findings are <=3 mechanical restatements of numbers already present.
      const findings: string[] = res.summary.key_findings;
      expect(findings.length).toBeLessThanOrEqual(3);
      expect(findings).toEqual(
        expect.arrayContaining(['100 of 200 tasks available (50%)', '20 overdue (10%), 7 deferred', '10 blocked (5%)']),
      );
      // No advice verbs or grades anywhere in the findings.
      expect(findings.some((f) => /consider|should|review |recommend|excellent|health/i.test(f))).toBe(false);
    });

    it('does not leak per-project healthScore/momentumScore anywhere in the response', async () => {
      mockCache.get.mockReturnValue(null);
      mockOmni.buildScript.mockReturnValue('script');
      mockOmni.executeJson.mockResolvedValue(
        createScriptSuccess({
          ok: true,
          v: '3',
          data: {
            patterns: {
              workloadDistribution: {
                byProject: {
                  P: {
                    total: 4,
                    completed: 1,
                    available: 2,
                    overdue: 1,
                    blocked: 0,
                    estimatedHours: 3,
                    overdueRate: 25,
                    availableRate: 50,
                    avgAge: 12,
                    deferrals: { total: 1, over90Days: 1, keywordMatched: 0 },
                  },
                },
                byTag: {},
                timeBuckets: {},
              },
              workflowMetrics: { availablePercentage: 50, overduePercentage: 25, blockedPercentage: 0 },
              deferralAnalysis: { totalDeferred: 1, over90Days: 1, keywordMatched: 0 },
            },
            totalTasks: 4,
            measuredTasks: 4,
            totalProjects: 1,
            analysisTime: 10,
            dataPoints: 4,
          },
        }),
      );

      const res: any = await tool.execute({ analysis: { type: 'workflow_analysis' } });
      const raw = JSON.stringify(res);
      expect(raw).not.toMatch(/healthScore/);
      expect(raw).not.toMatch(/momentumScore/);
      expect(raw).not.toMatch(/strategicDefer/);
      expect(raw).not.toMatch(/problematicDefer/);
    });

    it('extractKeyFindings falls back to default message', async () => {
      mockCache.get.mockReturnValue(null);
      mockOmni.buildScript.mockReturnValue('script');
      // OMN-139: executeJson returns ScriptResult; wrap V3 envelope
      mockOmni.executeJson.mockResolvedValue(
        createScriptSuccess({
          ok: true,
          v: '3',
          data: { insights: [], patterns: {}, recommendations: [] },
        }),
      );

      const res: any = await tool.execute({
        analysis: { type: 'workflow_analysis' },
      });
      expect(res.success).toBe(true);
      expect(res.summary.key_findings[0]).toMatch(/Analysis completed successfully/);
    });
  });

  // ==========================================================================
  // Workflow Analysis Script Source Assertions (migrated from workflow-analysis-tool.test.ts)
  // ==========================================================================
  describe('workflow analysis script source guards', () => {
    it('workflow analysis script should use task.inInbox for inbox detection', async () => {
      const fs = await import('fs');
      const source = fs.readFileSync('src/omnifocus/scripts/analytics/workflow-analysis-v3.ts', 'utf-8');
      // Should NOT use the manual containingProject check for inbox
      expect(source).not.toMatch(/const inInbox = task\.containingProject === null/);
      // Should use the native OmniFocus property
      expect(source).toMatch(/const inInbox = task\.inInbox/);
    });

    it('inbox count should only include incomplete tasks', async () => {
      const fs = await import('fs');
      const source = fs.readFileSync('src/omnifocus/scripts/analytics/workflow-analysis-v3.ts', 'utf-8');
      // Completed inbox tasks (2-minute rule) should not inflate inboxPercentage.
      // OMN-339: gated on the terminal-status helper (Completed OR Dropped).
      expect(source).toMatch(/if \(inInbox && !terminal\) totalInboxTasks/);
      expect(source).not.toMatch(/if \(inInbox\) totalInboxTasks/);
    });

    it('OMN-200: processes the full task DB — no 1000-cap, no dead deep ternary', async () => {
      const fs = await import('fs');
      const source = fs.readFileSync('src/omnifocus/scripts/analytics/workflow-analysis-v3.ts', 'utf-8');
      // The per-task loop must iterate every task: a capped numerator over a full
      // denominator was a ~2.5x understatement of every *Percentage. (OMN-270
      // renamed the raw collection length to allTaskCount — `totalTasks` is now
      // the in-loop non-root census that the percentages divide by.)
      expect(source).toMatch(/const maxTasksToProcess = allTaskCount;/);
      // The cap and its unreachable 'deep' escape hatch are gone.
      expect(source).not.toMatch(/Math\.min\(1000/);
      expect(source).not.toMatch(/analysisDepth === 'deep'/);
    });

    it('OMN-208: caps data.tasks push independently of the full-population loop', async () => {
      const fs = await import('fs');
      const source = fs.readFileSync('src/omnifocus/scripts/analytics/workflow-analysis-v3.ts', 'utf-8');
      // Cap constant exists and is a bounded few-hundred figure, not full-DB size.
      expect(source).toMatch(/const MAX_RAW_DATA_TASKS = 500;/);
      // A truncation marker is set once a cap is exceeded, so a future consumer
      // of includeRawData can tell the raw slice is partial.
      expect(source).toMatch(/data\.tasksTruncated = true;/);
      // Omitted-count is keyed off the truncation flag and the actual pushed
      // length (not a second independent cap comparison), so the two can't desync.
      expect(source).toMatch(/data\.tasksOmittedCount = data\.tasksTruncated/);
      // Critical invariant: the aggregate metrics loop must still iterate the FULL
      // population — only the raw data.tasks echo is capped. OMN-200 removed the
      // old 1000-task cap specifically so *Percentage metrics reflect the whole DB;
      // this cap must not reintroduce that regression. (allTaskCount = raw
      // collection length since OMN-270's denominator fix.)
      expect(source).toMatch(/const maxTasksToProcess = allTaskCount;/);
      expect(source).not.toMatch(/maxTasksToProcess = MAX_RAW_DATA_TASKS/);
    });

    it('OMN-233: gates the raw data.tasks push on both a count cap and a byte budget', async () => {
      const fs = await import('fs');
      const source = fs.readFileSync('src/omnifocus/scripts/analytics/workflow-analysis-v3.ts', 'utf-8');
      // Byte budget constant exists, is comfortably under the ~261,124-char
      // measured OmniJS bridge INPUT limit (return-path unmeasured — see
      // scripts/measure-bridge-return-limit.ts), and leaves headroom for the
      // rest of the response payload (insights/patterns/recommendations).
      expect(source).toMatch(/const RAW_DATA_BYTE_BUDGET = 150000;/);
      // Push is gated on BOTH conditions: still under the count cap AND still
      // under the byte budget. Neither cap alone is sufficient — count caps
      // don't bound unbounded name/project/tags strings, and a byte-only cap
      // could still admit an unbounded number of tiny records.
      expect(source).toMatch(
        /data\.tasks\.length < MAX_RAW_DATA_TASKS &&\s*\n\s*rawDataBytesUsed \+ rawDataRecordBytes <= RAW_DATA_BYTE_BUDGET/,
      );
      // The running byte tally measures true UTF-8 bytes of the actual record
      // shape that gets pushed — NOT String.length, which counts UTF-16 code
      // units and undercounts CJK/emoji names by 1.5-3x (gate-review finding).
      expect(source).toMatch(/const rawDataRecordBytes = utf8ByteLength\(JSON\.stringify\(rawDataRecord\)\);/);
      expect(source).toMatch(/function utf8ByteLength\(str\)/);
      // Once truncated, the loop stops building/measuring further records
      // (perf: avoid JSON.stringify on records we won't push).
      expect(source).toMatch(/if \(!data\.tasksTruncated\) {/);
      // Omitted-count must reflect whichever cap tripped first (count OR
      // bytes) by diffing against the actual pushed length, not re-deriving
      // from MAX_RAW_DATA_TASKS alone (which would be wrong when the byte
      // budget truncates before the count cap does).
      expect(source).toMatch(
        /data\.tasksOmittedCount = data\.tasksTruncated\s*\n\s*\? rawDataTaskCount - data\.tasks\.length\s*\n\s*: 0;/,
      );
    });
  });

  // ==========================================================================
  // Recurring Tasks
  // ==========================================================================
  describe('recurring_tasks', () => {
    it('returns cached results for analyze operation', async () => {
      const cached = { success: true, data: { recurringTasks: [], summary: {} } };
      mockCache.get.mockReturnValue(cached);

      const res: any = await tool.execute({
        analysis: { type: 'recurring_tasks', params: { operation: 'analyze' } },
      });
      // Should return cached response directly
      expect(res.success).toBe(true);
    });

    it('handles script error for analyze operation', async () => {
      mockCache.get.mockReturnValue(null);
      mockOmni.executeJson.mockResolvedValue({
        success: false,
        error: 'Script failed',
        details: 'Error',
      });

      const res: any = await tool.execute({
        analysis: { type: 'recurring_tasks', params: { operation: 'analyze' } },
      });
      expect(res.success).toBe(false);
      expect(res.error?.code).toBe('SCRIPT_ERROR');
    });

    it('handles patterns operation', async () => {
      mockCache.get.mockReturnValue(null);
      mockOmni.buildScript.mockReturnValue('script');

      // OMN-341: two distinct weekly intervals (2 distinct pattern keys) whose
      // task counts sum to 12 — discriminates "count tasks" (D3, correct) from
      // "count distinct pattern keys" (the old bug: would say "2 weekly").
      // Values match what get-recurring-patterns emits: `pattern` is the
      // `<unit>_<steps>` key and `unit` is the plural ('weeks', 'days', …).
      const weeklyPatternA = {
        pattern: 'weeks_1',
        unit: 'weeks',
        steps: 1,
        count: 5,
        percentage: 41.7,
        examples: ['Water plants'],
      };
      const weeklyPatternB = {
        pattern: 'weeks_2',
        unit: 'weeks',
        steps: 2,
        count: 7,
        percentage: 58.3,
        examples: ['Team sync'],
      };
      const scriptData = {
        totalRecurring: 12,
        patterns: [weeklyPatternB, weeklyPatternA],
        byProject: [
          {
            project: 'Work',
            recurringCount: 9,
            patterns: [{ pattern: 'weeks_2', count: 7 }],
          },
        ],
        mostCommon: weeklyPatternB,
        duration: 250,
        debug: { optimizationUsed: 'bridge' },
      };
      // Guard: a future edit to this mock can't silently drift from the strict
      // schema the tool layer validates script output against.
      expect(() => RecurringPatternsSchema.parse(scriptData)).not.toThrow();

      mockOmni.executeJson.mockResolvedValue(createScriptSuccess(scriptData));

      const res: any = await tool.execute({
        analysis: { type: 'recurring_tasks', params: { operation: 'patterns' } },
      });
      expect(res.success).toBe(true);

      // D2: `patterns` is the script's real array, verbatim — no placeholder.
      expect(res.data.patterns).toEqual(scriptData.patterns);

      // D1: the always-empty placeholders are gone entirely.
      expect(res.data.recurringTasks).toBeUndefined();
      expect(res.data.summary.byFrequency).toBeUndefined();

      // byProject insight reads `recurringCount`, not the undefined `count`.
      expect(res.data.insights).toContain('Project "Work" has the most recurring tasks (9)');
      expect(res.data.insights.some((i: string) => i.includes('undefined'))).toBe(false);

      // D3: frequency insight counts TASKS by unit (5 + 7 = 12), not distinct
      // pattern keys (which would read "2").
      expect(res.data.insights).toContain('12 tasks repeat weekly');

      // Cache key is bumped to the v2 patterns namespace.
      expect(mockCache.set).toHaveBeenCalledWith(
        'analytics',
        expect.stringContaining('recurring_patterns_v2_'),
        expect.anything(),
      );
    });
  });

  // ==========================================================================
  // Parse Meeting Notes
  // ==========================================================================
  describe('parse_meeting_notes', () => {
    it('extracts action items from meeting notes', async () => {
      const res: any = await tool.execute({
        analysis: {
          type: 'parse_meeting_notes',
          params: {
            text: 'Meeting Notes:\n- Send proposal to client\n- Call Sarah about budget\n- Review quarterly report',
          },
        },
      });

      expect(res.success).toBe(true);
      expect(res.data.extracted.tasks).toHaveLength(3);
      expect(res.data.extracted.tasks[0].name).toContain('Send proposal');
    });

    it('detects projects with multiple tasks', async () => {
      const res: any = await tool.execute({
        analysis: {
          type: 'parse_meeting_notes',
          params: {
            text: 'Website Redesign project:\n- Review current analytics\n- Create wireframes\n- User testing',
          },
        },
      });

      expect(res.success).toBe(true);
      expect(res.data.extracted.projects).toHaveLength(1);
      expect(res.data.extracted.projects[0].name).toBe('Website Redesign');
      expect(res.data.extracted.projects[0].tasks).toHaveLength(3);
    });

    it('handles empty action items gracefully', async () => {
      const res: any = await tool.execute({
        analysis: {
          type: 'parse_meeting_notes',
          params: {
            text: 'Meeting: Q4 Planning\nDate: October 1, 2025\nAttendees: Everyone\n\nNo actual action items discussed.',
          },
        },
      });

      expect(res.success).toBe(true);
      expect(res.data.extracted.tasks).toHaveLength(0);
    });

    // OMN-123 regression: the real ops-meeting sample, verbatim from the ticket's
    // reproduction block. The old verb-allowlist + greedy preposition strip
    // returned 5 mangled tasks from these clean bullets. All must survive with
    // names intact and nothing dropped silently.
    // NOTE: the ticket prose says "13 items" but its code block lists exactly 12
    // bullets — we match the literal sample (12). Flagged for the owner.
    const OMN_123_SAMPLE = [
      '- Kip: finalize remote access solution for new Mac minis before deployment.',
      '- Coordinate with Dennis Ball for feedback on bookmark files for book processing stations.',
      '- Plan branch-by-branch Mac mini rollout starting with Westgate (oldest, 2016).',
      '- Kip: secure Kensington lock for new microfilm station.',
      '- Coordinate with PEDS supervisors for advance notice before installing new microfilm station; double-check printing.',
      '- Order six self-check scanners and four lobby-style stand models for testing.',
      '- Kip: provide network ports list for blocking Minecraft multiplayer/self-hosting.',
      '- Reorder two CyberPower battery packs.',
      '- Kip: help Joe Harris with Smart App Control blocking his XLS shortcut.',
      '- Lantz: attend Iru AI webinar Thursday June 4th 2026.',
      '- Phone system: confirm shipment dates and build prep timeline for July 20th rollout.',
      '- Evaluate centralized software license tracking including Square proposal.',
    ].join('\n');

    it('OMN-123: extracts all 12 sample bullets — including verbs off the old allowlist', async () => {
      const res: any = await tool.execute({
        analysis: { type: 'parse_meeting_notes', params: { text: OMN_123_SAMPLE } },
      });

      expect(res.success).toBe(true);
      const tasks = res.data.extracted.tasks;
      // Every bullet survives — nothing dropped.
      expect(tasks.length).toBe(12);
      expect(res.data.summary.totalTasks).toBe(12);

      // Lock the list-membership semantics against a regression to verb-gating:
      // these leading verbs were NOT on the old actionVerbs allowlist, so each is
      // proof that candidacy now comes from being a bullet, not from a known verb.
      const joined = tasks.map((t: any) => t.name).join('\n');
      for (const offAllowlistVerb of [
        'finalize',
        'Coordinate',
        'secure',
        'Reorder',
        'provide',
        'attend',
        'confirm',
        'Evaluate',
      ]) {
        expect(joined).toContain(offAllowlistVerb);
      }
    });

    it('OMN-123: a bulleted "X project:" line stays an action — its text never vanishes', async () => {
      const res: any = await tool.execute({
        analysis: {
          type: 'parse_meeting_notes',
          params: { text: '- Marketing project: launch the new site\n- Build the analytics dashboard' },
        },
      });

      expect(res.success).toBe(true);
      // Bullets are actions, not project headers — so the action text is preserved
      // as a task rather than being lost to a phantom empty project.
      const joined = res.data.extracted.tasks.map((t: any) => t.name).join('\n');
      expect(joined).toContain('launch the new site');
      expect(res.data.extracted.unparsed).toHaveLength(0);
    });

    // OMN-342: isNonActionable skipped `* ` lines before isListItem could treat
    // `*` as a bullet, so the line landed in neither tasks[] nor unparsed[].
    it('OMN-342: a "* " bullet becomes a task, never silently vanishes', async () => {
      const res: any = await tool.execute({
        analysis: {
          type: 'parse_meeting_notes',
          params: { text: '* Call Sarah about budget\n- Send the agenda' },
        },
      });

      expect(res.success).toBe(true);
      const joined = res.data.extracted.tasks.map((t: any) => t.name).join('\n');
      expect(joined).toContain('Call Sarah about budget');
      expect(joined).toContain('Send the agenda');
      expect(res.data.extracted.unparsed).toHaveLength(0);
    });

    // Third review round on #288: dropping the old /^\*+\s/ guard also dropped the
    // only filter for asterisk horizontal rules, so "* * *" landed in unparsed[].
    it('OMN-342: markdown horizontal rules are skipped, while "* " bullets still parse', async () => {
      const res: any = await tool.execute({
        analysis: {
          type: 'parse_meeting_notes',
          params: { text: '* Call Sarah about budget\n* * *\n***\n___\n- - -\n- Send the agenda' },
        },
      });

      expect(res.success).toBe(true);
      const joined = res.data.extracted.tasks.map((t: any) => t.name).join('\n');
      expect(joined).toContain('Call Sarah about budget');
      expect(joined).toContain('Send the agenda');
      expect(res.data.extracted.unparsed).toHaveLength(0);
    });

    it('OMN-123: preserves mid-sentence objects/proper nouns eaten by the old greedy strip', async () => {
      const res: any = await tool.execute({
        analysis: { type: 'parse_meeting_notes', params: { text: OMN_123_SAMPLE } },
      });

      const names: string[] = res.data.extracted.tasks.map((t: any) => t.name);
      const joined = names.join('\n');
      // "with Westgate", "with PEDS", "for testing" were deleted by the global
      // /\b(by|for|with|from)\s+\w+\b/gi strip. They must survive now.
      expect(joined).toContain('Westgate');
      expect(joined).toContain('PEDS');
      expect(joined).toContain('for testing');
    });

    it('OMN-123: never silently drops a content line — surfaces leftovers in unparsed[]', async () => {
      const res: any = await tool.execute({
        analysis: { type: 'parse_meeting_notes', params: { text: OMN_123_SAMPLE } },
      });

      // Every bullet became a task → nothing left unparsed for this clean sample.
      expect(Array.isArray(res.data.extracted.unparsed)).toBe(true);
      expect(res.data.extracted.unparsed).toHaveLength(0);
      expect(res.data.summary.unparsedCount).toBe(0);
    });

    // Assert on the ASSEMBLED task.suggestedTags (what the user actually sees),
    // not on an internal detector in isolation — there used to be two people-tag
    // detectors and only fixing one left the old shapes leaking into the union.
    const tagsFor = async (line: string): Promise<string[]> => {
      const res: any = await tool.execute({
        analysis: { type: 'parse_meeting_notes', params: { text: `- ${line}` } },
      });
      return res.data.extracted.tasks[0]?.suggestedTags ?? [];
    };

    it('OMN-123: suggestedTags use the vault convention (@waiting-for + @agenda-{Name})', async () => {
      const waiting = await tagsFor('waiting for Dennis to send bookmark files');
      expect(waiting).toContain('@waiting-for');
      expect(waiting).toContain('@agenda-Dennis');

      const agenda = await tagsFor('ask Joe Harris about the XLS shortcut');
      expect(agenda).toContain('@agenda-Joe');
    });

    it('OMN-123: the old non-vault tag shapes never leak into suggestedTags', async () => {
      const waiting = await tagsFor('waiting for Dennis to send bookmark files');
      // No @waiting-for-{name} and no lowercase @agenda-{name} duplicate.
      expect(waiting).not.toContain('@waiting-for-dennis');
      expect(waiting).not.toContain('@agenda-dennis');

      const agenda = await tagsFor('ask Joe Harris about the XLS shortcut');
      expect(agenda).not.toContain('@agenda-joe');

      // The bogus bare "@name" shape from "X will/should/to" must be gone.
      const bare = await tagsFor('Sarah will review the quarterly report');
      expect(bare).not.toContain('@sarah');

      // "task to complete" must NOT yield a spurious @agenda-To (missing \b on "ask").
      const spurious = await tagsFor('task to complete the migration checklist');
      expect(spurious).not.toContain('@agenda-To');

      // A trailing possessive must not bleed into the tag.
      const possessive = await tagsFor("waiting on Dennis's reply");
      expect(possessive).toContain('@agenda-Dennis');
      expect(possessive).not.toContain("@agenda-Dennis's");
    });

    // ========================================================================
    // OMN-124: structured items[] — read-only pre-flight + batch payload
    // ========================================================================
    describe('OMN-124 structured items[]', () => {
      it('builds a preview + batchPayload without touching the DB when validateAgainstExisting=false', async () => {
        const res: any = await tool.execute({
          analysis: {
            type: 'parse_meeting_notes',
            params: {
              items: [
                { name: 'Order scanners', project: 'Hardware', tags: ['@errand'], dueDate: '2026-06-20' },
                { name: 'Email Dennis', flagged: true },
              ],
              validateAgainstExisting: false,
            },
          },
        });

        expect(res.success).toBe(true);
        expect(res.data.mode).toBe('structured');
        expect(res.data.items).toHaveLength(2);
        expect(res.data.summary.total).toBe(2);
        expect(res.data.summary.readyToCreate).toBe(2);

        // No DB read happened.
        expect(mockOmni.executeJson).not.toHaveBeenCalled();

        // batchPayload is ready to hand to omnifocus_write { batch }.
        const ops = res.data.batchPayload.operations;
        expect(ops).toHaveLength(2);
        expect(ops[0]).toMatchObject({
          operation: 'create',
          target: 'task',
          data: { name: 'Order scanners', project: 'Hardware', tags: ['@errand'], dueDate: '2026-06-20' },
        });
        expect(ops[1].data).toMatchObject({ name: 'Email Dennis', flagged: true });
      });

      it('does not emit undefined optional fields into batch data', async () => {
        const res: any = await tool.execute({
          analysis: {
            type: 'parse_meeting_notes',
            params: { items: [{ name: 'Bare task' }], validateAgainstExisting: false },
          },
        });
        const data = res.data.batchPayload.operations[0].data;
        expect(data).toEqual({ name: 'Bare task' });
      });

      it('validates against the live DB by default: resolves projects, dedupes, classifies tags', async () => {
        // execJson reads run via Promise.all: projects, tags, then ONE incomplete-tasks
        // read PER DISTINCT requested scope (OMN-126 scoped dedup). Two distinct
        // projects here ('hardware', 'Nonexistent Project') → two task reads → 4 calls.
        // Call order: projects, tags, hardware-scoped read, nonexistent-scoped read.
        // OMN-139: executeJson returns ScriptResult; shapes must match per-site schemas:
        //   projects → PROJECTS_LIST_SCHEMA {projects:[...], metadata?}
        //   tags     → TAG_ITEMS_SCHEMA {ok:true, v:'ast', items:[...]}
        //   tasks    → TASKS_LIST_SCHEMA {tasks:[...], metadata?}
        const dbResponses = [
          createScriptSuccess({ projects: [{ name: 'Hardware' }] }),
          createScriptSuccess({ ok: true, v: 'ast', items: [{ name: '@errand' }] }),
          createScriptSuccess({ tasks: [{ name: 'Order scanners', project: 'Hardware' }] }), // 'hardware' scope
          createScriptSuccess({ tasks: [] }), // 'Nonexistent Project' scope
        ];
        let call = 0;
        mockOmni.executeJson.mockImplementation(() => Promise.resolve(dbResponses[call++]));

        const res: any = await tool.execute({
          analysis: {
            type: 'parse_meeting_notes',
            params: {
              // validateAgainstExisting omitted → defaults true (also tests the default).
              items: [
                { name: 'Order scanners', project: 'hardware', tags: ['@errand', '@new'] }, // dup + case-insensitive project
                { name: 'Buy lock', project: 'Nonexistent Project' }, // new project
              ],
            },
          },
        });

        expect(res.success).toBe(true);
        // projects + tags + 2 scoped task reads (one per distinct requested project)
        expect(mockOmni.executeJson).toHaveBeenCalledTimes(4);

        const [a, b] = res.data.items;
        // Item A: exact (case-insensitive) project, tag split, flagged duplicate.
        expect(a.project).toMatchObject({ requested: 'hardware', resolved: 'Hardware', match: 'exact' });
        expect(a.tags.existing).toEqual(['@errand']);
        expect(a.tags.new).toEqual(['@new']);
        expect(a.duplicateOf).toMatchObject({ name: 'Order scanners', project: 'Hardware' });
        expect(a.readyToCreate).toBe(false);

        // Item B: unknown project, not a duplicate, ready.
        expect(b.project.match).toBe('none');
        expect(b.duplicateOf).toBeNull();
        expect(b.readyToCreate).toBe(true);

        expect(res.data.summary).toMatchObject({
          total: 2,
          readyToCreate: 1,
          duplicates: 1,
          newProjects: 1,
          newTags: 1,
        });

        // Only the non-duplicate item is in the batch payload.
        expect(res.data.batchPayload.operations).toHaveLength(1);
        expect(res.data.batchPayload.operations[0].data.name).toBe('Buy lock');
      });

      it('OMN-204: surfaces a warnings[] when a pre-flight read fails (no silent degrade)', async () => {
        // projects + tags succeed; the incomplete-tasks read FAILS. Pre-fix, the
        // failure was swallowed (return []) → "no existing tasks → no duplicates",
        // a silent false-negative. Post-fix: a warning is surfaced loudly.
        const dbResponses = [
          createScriptSuccess({ projects: [{ name: 'Hardware' }] }),
          createScriptSuccess({ ok: true, v: 'ast', items: [] }),
          createScriptError("Can't find variable: flattenedTasks", 'list_tasks'),
        ];
        let call = 0;
        mockOmni.executeJson.mockImplementation(() => Promise.resolve(dbResponses[call++]));

        const res: any = await tool.execute({
          analysis: {
            type: 'parse_meeting_notes',
            params: { items: [{ name: 'Order scanners', project: 'Hardware' }] },
          },
        });

        expect(res.success).toBe(true);
        expect(Array.isArray(res.data.warnings)).toBe(true);
        // names which pre-flight read failed; dedupe degradation is no longer silent
        expect(res.data.warnings.join(' ')).toMatch(/dedup|incomplete-tasks/i);
        // summary.warnings count stays in lockstep with the surfaced array
        expect(res.data.summary.warnings).toBe(res.data.warnings.length);
      });

      it('OMN-204: warnings[] is empty when every pre-flight read succeeds', async () => {
        const dbResponses = [
          createScriptSuccess({ projects: [{ name: 'Hardware' }] }),
          createScriptSuccess({ ok: true, v: 'ast', items: [] }),
          createScriptSuccess({ tasks: [] }),
        ];
        let call = 0;
        mockOmni.executeJson.mockImplementation(() => Promise.resolve(dbResponses[call++]));

        const res: any = await tool.execute({
          analysis: {
            type: 'parse_meeting_notes',
            params: { items: [{ name: 'Buy lock', project: 'Hardware' }] },
          },
        });

        expect(res.success).toBe(true);
        expect(res.data.warnings).toEqual([]);
      });

      it('on a partial project match, dedupes against the create target (requested), not the partial match', async () => {
        // Existing project "Hardware Refresh" partial-matches requested "Hardware";
        // an existing "Order scanners" lives in "Hardware Refresh". Since the task
        // would be created under the *requested* "Hardware" (a different project),
        // it must NOT be flagged a duplicate.
        // OMN-139: shapes must match per-site schemas (see prior test for details)
        const dbResponses = [
          createScriptSuccess({ projects: [{ name: 'Hardware Refresh' }] }),
          createScriptSuccess({ ok: true, v: 'ast', items: [] }),
          createScriptSuccess({ tasks: [{ name: 'Order scanners', project: 'Hardware Refresh' }] }),
        ];
        let call = 0;
        mockOmni.executeJson.mockImplementation(() => Promise.resolve(dbResponses[call++]));

        const res: any = await tool.execute({
          analysis: {
            type: 'parse_meeting_notes',
            params: { items: [{ name: 'Order scanners', project: 'Hardware' }] },
          },
        });

        const item = res.data.items[0];
        expect(item.project.match).toBe('partial');
        expect(item.project.resolved).toBe('Hardware Refresh');
        expect(item.duplicateOf).toBeNull();
        expect(item.readyToCreate).toBe(true);
        expect(res.data.batchPayload.operations).toHaveLength(1);
      });

      it('wraps the incomplete-tasks read in the JXA bridge (flattenedTasks is OmniJS-only)', async () => {
        // Regression guard: buildFilteredTasksScript returns a BARE OmniJS body
        // that references `flattenedTasks` — a global that only exists inside the
        // evaluateJavascript bridge. Passing it raw to execJson throws
        // "Can't find variable: flattenedTasks" and silently disabled dedupe in
        // prod (caught only by live verification, since mocks can't see a bad
        // script). The tasks read must go through buildListTasksScriptV4, which
        // embeds the body in the JXA→bridge harness.
        const scripts: string[] = [];
        mockOmni.executeJson.mockImplementation((script: string) => {
          scripts.push(script);
          return Promise.resolve({ tasks: [] });
        });

        await tool.execute({
          analysis: { type: 'parse_meeting_notes', params: { items: [{ name: 'X', project: 'Y' }] } },
        });

        const tasksScript = scripts.find((s) => s.includes('flattenedTasks'));
        expect(tasksScript).toBeDefined();
        // The flattenedTasks body must be embedded inside the evaluateJavascript bridge.
        expect(tasksScript).toContain('evaluateJavascript');
      });

      it('OMN-191: the project-scoped dedup read excludes the project root by construction', async () => {
        // A project root is named identically to its project but is NOT an actionable
        // task — it must not make "create a task named like the project" look like a
        // duplicate. The project-scoped read uses the resolved project's own subtree
        // (project.flattenedTasks), which does NOT include the root (the root is
        // project.task, not a member of flattenedTasks) — root exclusion is structural,
        // no predicate needed.
        const scripts: string[] = [];
        mockOmni.executeJson.mockImplementation((script: string) => {
          scripts.push(script);
          return Promise.resolve(createScriptSuccess({ tasks: [] }));
        });

        await tool.execute({
          analysis: { type: 'parse_meeting_notes', params: { items: [{ name: 'X', project: 'Y' }] } },
        });

        const tasksScript = scripts.find((s) => s.includes('flattenedTasks'));
        expect(tasksScript).toBeDefined();
        expect(tasksScript).toContain('p.flattenedTasks');
        expect(tasksScript).not.toContain('task.project === null');
      });

      it('OMN-126: scopes the dedup read per requested scope — project read + inbox read, not whole-DB', async () => {
        // The candidate read is scoped to the requested project(s) + inbox via one
        // read per distinct scope (the AST rejects project=A OR project=B in a single
        // query, so per-scope reads are used). A named project → a flattenedTasks read
        // narrowed by task.containingProject; an inbox-bound item → a separate
        // inbox.forEach read. The old whole-DB read had neither narrowing clause.
        const scripts: string[] = [];
        // Every mocked read returns a success envelope so the scripts yield
        // well-formed data. The per-scope dedup path runs independently of the
        // projects read — scopeProjects derives from items/defaultProject, not
        // existingProjects — so there is no whole-DB fallback (review ②: a failed
        // projects read degrades only the preview's match labels, never dedup).
        mockOmni.executeJson.mockImplementation((script: string) => {
          scripts.push(script);
          return Promise.resolve(createScriptSuccess({ tasks: [] }));
        });

        await tool.execute({
          analysis: {
            type: 'parse_meeting_notes',
            params: {
              items: [
                { name: 'A', project: 'Hardware' }, // named project → project-scoped read
                { name: 'B' }, // no project → inbox-bound → inbox-scoped read
              ],
            },
          },
        });

        // Project-scoped read: the resolved project's own subtree (project.flattenedTasks).
        const projectRead = scripts.find((s) => s.includes('p.flattenedTasks'));
        expect(projectRead).toBeDefined();
        // Inbox-scoped read: a separate inbox.forEach pass for the project-less item.
        const inboxRead = scripts.find((s) => s.includes('inbox.forEach') && s.includes('task.inInbox === true'));
        expect(inboxRead).toBeDefined();
      });

      it('OMN-126: two distinct projects → two project-scoped reads (no contradictory-OR throw)', async () => {
        // Regression guard: a single OR-of-two-projects query throws
        // "Contradictory conditions on field task.containingProject" in the AST. The
        // per-scope-read design avoids that — two distinct projects = two reads.
        let taskReads = 0;
        // Every mocked read returns a success envelope. The per-scope path runs
        // independently of the projects read (scopeProjects derives from
        // items/defaultProject), so there is no whole-DB fallback — see review ②.
        mockOmni.executeJson.mockImplementation((script: string) => {
          if (script.includes('flattenedTasks')) taskReads++;
          return Promise.resolve(createScriptSuccess({ tasks: [] }));
        });

        const res: any = await tool.execute({
          analysis: {
            type: 'parse_meeting_notes',
            params: {
              items: [
                { name: 'A', project: 'Hardware' },
                { name: 'B', project: 'Software' },
              ],
            },
          },
        });

        expect(res.success).toBe(true);
        expect(taskReads).toBe(2);
      });

      it('OMN-126: the project-scoped read resolves the project name case-insensitively', async () => {
        // A case-mismatched item.project ('hardware' vs a real 'Hardware') must still
        // find its project. The scoped read embeds the RAW requested name and resolves
        // it case-insensitively inside OmniJS (flattenedProjects scan, both sides
        // lowercased) — so the read needs no separate canonicalization step against the
        // project-names list.
        const scripts: string[] = [];
        mockOmni.executeJson.mockImplementation((script: string) => {
          scripts.push(script);
          return Promise.resolve(createScriptSuccess({ tasks: [] }));
        });

        await tool.execute({
          analysis: {
            type: 'parse_meeting_notes',
            params: { items: [{ name: 'Order scanners', project: 'hardware' }] }, // lowercase mismatch
          },
        });

        const projectRead = scripts.find((s) => s.includes('p.flattenedTasks'));
        expect(projectRead).toBeDefined();
        // Raw requested name embedded + case-insensitive resolution (toLowerCase on both
        // sides), so 'hardware' resolves to a real 'Hardware' at runtime.
        expect(projectRead).toContain('hardware');
        expect(projectRead).toContain('toLowerCase');
      });

      it("OMN-126 review ①: project:'' scopes the dedup read to the inbox, not a project named ''", async () => {
        // An empty-string project must be treated as the inbox (null). Otherwise the
        // scoped read filters on a project named '' (zero matches) and silently misses
        // a real inbox duplicate.
        const scripts: string[] = [];
        mockOmni.executeJson.mockImplementation((script: string) => {
          scripts.push(script);
          return Promise.resolve(createScriptSuccess({ tasks: [] }));
        });

        await tool.execute({
          analysis: { type: 'parse_meeting_notes', params: { items: [{ name: 'X', project: '' }] } },
        });

        // Inbox-scoped read present; no project-name narrowing (which would scope on '').
        const inboxRead = scripts.find((s) => s.includes('inbox.forEach') && s.includes('task.inInbox === true'));
        expect(inboxRead).toBeDefined();
        const taskScripts = scripts.filter((s) => s.includes('flattenedTasks'));
        expect(taskScripts.some((s) => s.includes('task.containingProject ==='))).toBe(false);
      });

      it('OMN-126 review ②: a failed projects read does NOT break dedup (the scoped read self-resolves)', async () => {
        // The scoped dedup read resolves the project name itself, so a failed
        // existing-projects read degrades only the preview's project.match — never
        // duplicate detection. (Contrast the pre-rework design, where the read scoped
        // by a name it could not canonicalize and silently missed dups.)
        const scripts: string[] = [];
        let call = 0;
        mockOmni.executeJson.mockImplementation((script: string) => {
          scripts.push(script);
          call++;
          // Call 1 is the projects read — fail it (non-success envelope).
          if (call === 1) return Promise.resolve({});
          return Promise.resolve(createScriptSuccess({ tasks: [{ name: 'Order scanners', project: 'Hardware' }] }));
        });

        const res: any = await tool.execute({
          analysis: {
            type: 'parse_meeting_notes',
            params: { items: [{ name: 'Order scanners', project: 'hardware' }] },
          },
        });

        // The dedup read is still the project-scoped self-resolving read (not whole-DB).
        const projectRead = scripts.find((s) => s.includes('p.flattenedTasks'));
        expect(projectRead).toBeDefined();
        // Dedup still works (the scoped read self-resolved 'hardware'; findDuplicateTask
        // compares case-insensitively).
        expect(res.data.items[0].duplicateOf).toBeTruthy();
        expect(res.data.items[0].readyToCreate).toBe(false);
        // The projects-read failure is still surfaced (degrades preview match only).
        expect((res.data.warnings as string[]).some((w) => w.includes('project resolution unavailable'))).toBe(true);
      });

      it('OMN-126 review ③: a single failed scope read NAMES that scope in the warning', async () => {
        // Two named scopes; the 'Software' read fails while 'Hardware' succeeds. The
        // warning must name the failed scope, not blanket "dedupe unavailable" — dedup
        // still worked for Hardware.
        let call = 0;
        mockOmni.executeJson.mockImplementation((script: string) => {
          call++;
          if (call === 1) {
            return Promise.resolve(createScriptSuccess({ projects: [{ name: 'Hardware' }, { name: 'Software' }] }));
          }
          if (script.includes('flattenedTasks')) {
            // Fail only the Software-scoped read (its scope name is embedded literally).
            if (script.includes('Software')) return Promise.resolve({});
            return Promise.resolve(createScriptSuccess({ tasks: [] }));
          }
          return Promise.resolve(createScriptSuccess({ tags: [] }));
        });

        const res: any = await tool.execute({
          analysis: {
            type: 'parse_meeting_notes',
            params: {
              items: [
                { name: 'A', project: 'Hardware' },
                { name: 'B', project: 'Software' },
              ],
            },
          },
        });

        const warnings = res.data.warnings as string[];
        const dedupeWarn = warnings.find((w) => w.startsWith('dedupe unavailable'));
        expect(dedupeWarn).toBeDefined();
        expect(dedupeWarn).toContain('Software');
        expect(dedupeWarn).not.toContain('Hardware');
      });

      it('emits a batchPayload that round-trips unchanged through WriteSchema { batch }', async () => {
        const res: any = await tool.execute({
          analysis: {
            type: 'parse_meeting_notes',
            params: {
              items: [
                {
                  name: 'Order scanners',
                  project: 'Hardware',
                  tags: ['@errand'],
                  dueDate: '2026-06-20',
                  deferDate: '2026-06-18 08:00',
                  estimatedMinutes: 30,
                  flagged: true,
                  note: 'six units',
                },
                { name: 'Email Dennis' },
              ],
              validateAgainstExisting: false,
            },
          },
        });

        const parsed = WriteSchema.safeParse({
          mutation: { operation: 'batch', operations: res.data.batchPayload.operations },
        });
        expect(parsed.success).toBe(true);
      });
    });
  });

  // ==========================================================================
  // Manage Reviews
  // ==========================================================================
  describe('manage_reviews', () => {
    it('lists projects for review', async () => {
      const now = new Date();
      const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
      const today = new Date(now.getTime()).toISOString();
      const soon = new Date(now.getTime() + 3 * 24 * 60 * 60 * 1000).toISOString();

      mockCache.get.mockReturnValue(null);
      mockOmni.buildScript.mockReturnValue('script');
      // OMN-139: executeJson returns ScriptResult; mock must match REVIEWS_LIST_SCHEMA
      mockOmni.executeJson.mockResolvedValue(
        createScriptSuccess({
          success: true,
          projects: [
            { id: 'p1', name: 'Overdue', nextReviewDate: yesterday },
            { id: 'p2', name: 'Due Today', nextReviewDate: today },
            { id: 'p3', name: 'Due Soon', nextReviewDate: soon },
            { id: 'p4', name: 'No Schedule' },
          ],
        }),
      );

      const res: any = await tool.execute({
        analysis: { type: 'manage_reviews', params: { operation: 'list_for_review' } },
      });

      expect(res.success).toBe(true);
      expect(res.data.projects.length).toBe(4);
      expect(res.metadata.review_summary.total_projects).toBe(4);
    });

    it('returns cached response when available', async () => {
      const cached = { success: true, data: { projects: [] }, metadata: { operation: 'manage_reviews' } };
      mockCache.get.mockReturnValue(cached);

      const res: any = await tool.execute({
        analysis: { type: 'manage_reviews', params: { operation: 'list_for_review' } },
      });
      expect(res.success).toBe(true);
      expect(res.metadata.from_cache).toBe(true);
    });

    it('OMN-340: cache key carries a v2 token (bumped — old post-cap total_found/review_summary payloads must not be served)', async () => {
      mockCache.get.mockReturnValue(null);
      mockOmni.buildScript.mockReturnValue('script');
      mockOmni.executeJson.mockResolvedValue(createScriptSuccess({ success: true, projects: [] }));

      await tool.execute({
        analysis: { type: 'manage_reviews', params: { operation: 'list_for_review' } },
      });

      expect(mockCache.get.mock.calls[0][0]).toBe('reviews');
      const cacheKey = mockCache.get.mock.calls[0][1];
      expect(JSON.parse(cacheKey).v).toBe(2);
    });

    it('OMN-340: review_summary and coverage count the WHOLE matched population, not just the capped rows returned', async () => {
      mockCache.get.mockReturnValue(null);
      mockOmni.buildScript.mockReturnValue('script');
      // The script matched 150 projects total but only returns the 100
      // nearest-due (here slimmed to 2 rows for the mock) — review_summary
      // and metadata.total_found/capped/cap cover the full 150, computed by
      // the script over the uncapped population (OMN-340 slice 2).
      mockOmni.executeJson.mockResolvedValue(
        createScriptSuccess({
          success: true,
          projects: [
            { id: 'p1', name: 'Nearest due' },
            { id: 'p2', name: 'Next nearest' },
          ],
          metadata: {
            total_found: 150,
            filter_applied: {},
            generated_at: '2026-06-12T10:00:00.000Z',
            search_criteria: {},
            capped: true,
            cap: 100,
            review_summary: { total_projects: 150, overdue: 20, due_today: 3, due_soon: 12, no_schedule: 60 },
          },
        }),
      );

      const res: any = await tool.execute({
        analysis: { type: 'manage_reviews', params: { operation: 'list_for_review' } },
      });

      expect(res.success).toBe(true);
      expect(res.data.projects.length).toBe(2);
      // review_summary is the script's FULL-population counts, not
      // recomputed from the 2 capped rows actually returned.
      expect(res.metadata.review_summary).toEqual({
        total_projects: 150,
        overdue: 20,
        due_today: 3,
        due_soon: 12,
        no_schedule: 60,
      });
      // coverage: total = the true matched count, returned = detail rows
      // actually carried, capped true (150 > cap 100).
      expect(res.metadata.coverage).toEqual({ total: 150, returned: 2, capped: true, cap: 100 });
      // total_found itself must also be the true pre-cap count.
      expect(res.metadata.total_found).toBe(150);
      // The generic list envelope must agree (OMN-199 count honesty): total_count
      // and summary.total_projects are the population, and the page is flagged.
      expect(res.metadata.total_count).toBe(150);
      expect(res.metadata.returned_count).toBe(2);
      expect(res.metadata.truncated).toBe(true);
      expect(res.summary.total_projects).toBe(150);
      expect(res.summary.key_insight).toMatch(/^Showing 2 of 150 matching projects \(truncated\)/);
    });

    it('OMN-340: coverage.capped is false when the true total does not exceed the cap', async () => {
      mockCache.get.mockReturnValue(null);
      mockOmni.buildScript.mockReturnValue('script');
      mockOmni.executeJson.mockResolvedValue(
        createScriptSuccess({
          success: true,
          projects: [{ id: 'p1', name: 'Only one' }],
          metadata: {
            total_found: 1,
            filter_applied: {},
            generated_at: '2026-06-12T10:00:00.000Z',
            search_criteria: {},
            capped: false,
            cap: 100,
            review_summary: { total_projects: 1, overdue: 0, due_today: 0, due_soon: 0, no_schedule: 1 },
          },
        }),
      );

      const res: any = await tool.execute({
        analysis: { type: 'manage_reviews', params: { operation: 'list_for_review' } },
      });

      expect(res.metadata.coverage).toEqual({ total: 1, returned: 1, capped: false, cap: 100 });
    });

    it('marks project as reviewed and invalidates caches', async () => {
      mockOmni.buildScript.mockReturnValue('script');
      mockOmni.executeJson.mockResolvedValue({ ok: true, id: 'p1' });

      const res: any = await tool.execute({
        analysis: { type: 'manage_reviews', params: { operation: 'mark_reviewed', projectId: 'p1' } },
      });

      expect(res.success).toBe(true);
      expect(res.metadata.operation).toBe('mark_reviewed');
      expect(mockCache.invalidateAfterWrite).toHaveBeenCalledWith({ entity: 'project', op: 'update' });
    });

    // OMN-256: batch mark_reviewed — the plural path, distinct envelope shape.
    describe('mark_reviewed batch (projectIds, OMN-256)', () => {
      it('marks multiple projects reviewed via projectIds, invalidates caches', async () => {
        mockOmni.buildScript.mockReturnValue('script');
        mockOmni.executeJson.mockResolvedValue(
          createScriptSuccess({
            success: true,
            results: {
              successful: [
                {
                  projectId: 'p1',
                  projectName: 'Alpha',
                  changes: ['Last review date set to 2026-07-01T12:00:00.000Z'],
                  lastReviewDate: '2026-07-01T12:00:00.000Z',
                  nextReviewDate: null,
                },
                {
                  projectId: 'p2',
                  projectName: 'Beta',
                  changes: ['Last review date set to 2026-07-01T12:00:00.000Z'],
                  lastReviewDate: '2026-07-01T12:00:00.000Z',
                  nextReviewDate: null,
                },
              ],
              failed: [],
              summary: { total_requested: 2, successful_count: 2, failed_count: 0 },
            },
            message: 'Batch mark-reviewed completed: 2 successful, 0 failed',
          }),
        );

        const res: any = await tool.execute({
          analysis: { type: 'manage_reviews', params: { operation: 'mark_reviewed', projectIds: ['p1', 'p2'] } },
        });

        expect(res.success).toBe(true);
        expect(res.metadata.operation).toBe('mark_reviewed');
        // Parity with the set_schedule batch response: requested-project count.
        expect(res.metadata.projects_updated).toBe(2);
        expect(res.data.batch.results.summary).toEqual({ total_requested: 2, successful_count: 2, failed_count: 0 });
        expect(mockCache.invalidateAfterWrite).toHaveBeenCalledWith({ entity: 'project', op: 'update' });
      });

      it('reports an unresolvable id as its own loud failed row (continue-on-error, no silent drop)', async () => {
        mockOmni.buildScript.mockReturnValue('script');
        mockOmni.executeJson.mockResolvedValue(
          createScriptSuccess({
            success: true,
            results: {
              successful: [
                {
                  projectId: 'p1',
                  projectName: 'Alpha',
                  changes: ['Last review date set to 2026-07-01T12:00:00.000Z'],
                  lastReviewDate: '2026-07-01T12:00:00.000Z',
                  nextReviewDate: null,
                },
              ],
              failed: [{ projectId: 'ghost', error: 'Project not found' }],
              summary: { total_requested: 2, successful_count: 1, failed_count: 1 },
            },
            message: 'Batch mark-reviewed completed: 1 successful, 1 failed',
          }),
        );

        const res: any = await tool.execute({
          analysis: { type: 'manage_reviews', params: { operation: 'mark_reviewed', projectIds: ['p1', 'ghost'] } },
        });

        expect(res.success).toBe(true);
        expect(res.data.batch.results.failed).toEqual([{ projectId: 'ghost', error: 'Project not found' }]);
        expect(res.data.batch.results.successful).toHaveLength(1);
        // projects_updated must reflect ACTUAL successes (1), not the 2
        // requested ids — a partial failure must not read as full success.
        expect(res.metadata.projects_updated).toBe(1);
      });
    });
  });

  // ==========================================================================
  // Pattern Analysis
  // ==========================================================================
  describe('pattern_analysis', () => {
    // OMN-268: a fetch failure (script timeout/error) must surface as an error
    // envelope — never as success:true with zero-initialized "healthy" findings.
    it('returns an error envelope when the data fetch script fails', async () => {
      mockOmni.executeJson.mockResolvedValue(createScriptError('Script execution timed out', 'timeout after 120000ms'));

      const res: any = await tool.execute({
        analysis: { type: 'pattern_analysis', params: { insights: ['duplicates'] } },
      });

      expect(res.success).toBe(false);
      expect(res.error?.code).toBe('EXECUTION_ERROR');
      expect(res.error?.message).toContain('Script execution timed out');
      // No fabricated findings may ride along on the failure
      expect(res.data?.duplicates).toBeUndefined();
    });

    it('returns an error envelope when the fetch returns an unusable shape', async () => {
      mockOmni.executeJson.mockResolvedValue(createScriptSuccess(null));

      const res: any = await tool.execute({
        analysis: { type: 'pattern_analysis' },
      });

      expect(res.success).toBe(false);
      expect(res.error?.code).toBe('EXECUTION_ERROR');
      expect(res.data?.deadline_health).toBeUndefined();
    });

    // OMN-258: waiting_for is a screen + evidence bundle, not a verdict. Raw
    // dates ship (creationDate — the wire key, per the PR #227 createdDate
    // misread lesson); the days_waiting verdict framing is gone. Every
    // candidate carries an id + evidence so the caller can judge and act.
    it('waiting_for returns evidence-bundle candidates with raw dates and no verdict fields', async () => {
      const fortyFiveDaysAgo = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000).toISOString();
      mockOmni.executeJson.mockResolvedValue(
        slimScan({
          tasks: [
            {
              id: 'w1',
              name: 'Waiting for vendor quote',
              completed: false,
              flagged: false,
              status: 'available',
              tags: ['@waiting-for'],
              creationDate: fortyFiveDaysAgo,
              estimatedMinutes: null,
              children: 0,
              noteHead: 'Emailed 6/30, promised by Friday',
              projectId: 'p1',
              project: 'Vendor Migration',
            },
          ],
          projects: [
            {
              id: 'p1',
              name: 'Vendor Migration',
              status: 'active status',
              taskCount: 1,
              availableTaskCount: 1,
              folder: 'Work',
            },
          ],
          tags: [],
        }),
      );

      const res: any = await tool.execute({
        analysis: { type: 'pattern_analysis', params: { insights: ['waiting_for'] } },
      });

      const finding = res.data.waiting_for;
      const candidate = finding.items.candidates.find((c: any) => c.id === 'w1');
      expect(candidate).toBeDefined();
      // Evidence bundle: raw dates + note + placement context, no computed verdicts
      expect(candidate.creation_date).toBe(fortyFiveDaysAgo);
      expect(candidate.days_waiting).toBeUndefined();
      expect(candidate.note_head).toBe('Emailed 6/30, promised by Friday');
      expect(candidate.note_empty).toBe(false);
      expect(candidate.folder_path).toBe('Work');
      expect(candidate.screen_reasons).toContain('waiting_tag');
      // Screen metadata is loud about scope and caps
      expect(finding.items.screen.candidates_total).toBe(1);
      expect(finding.items.screen.capped).toBe(false);
      // Zero canned judgment prose
      expect(finding.recommendation).toBeUndefined();
    });

    // OMN-258: next_actions renamed clarify_candidates (break decided by Kip
    // 2026-07-19 — no alias). The screen is recall-oriented; the response says
    // candidate, never vague/score, and each candidate is actionable by id.
    it('clarify_candidates returns screened candidates with evidence bundles and screen reasons', async () => {
      mockOmni.executeJson.mockResolvedValue(
        slimScan({
          tasks: [
            {
              id: 'c1',
              name: 'stuff',
              completed: false,
              flagged: false,
              status: 'available',
              tags: [],
              estimatedMinutes: null,
              children: 0,
              projectId: 'p1',
              project: 'Household',
            },
            {
              id: 'c2',
              name: 'Call plumber about water heater quote',
              completed: false,
              flagged: false,
              status: 'available',
              tags: [],
              estimatedMinutes: 15,
              children: 0,
            },
          ],
          projects: [
            {
              id: 'p1',
              name: 'Household',
              status: 'active status',
              taskCount: 1,
              availableTaskCount: 1,
              folder: 'Personal',
            },
          ],
          tags: [],
        }),
      );

      const res: any = await tool.execute({
        analysis: { type: 'pattern_analysis', params: { insights: ['clarify_candidates'] } },
      });

      const finding = res.data.clarify_candidates;
      expect(finding.type).toBe('clarify_candidates');
      const ids = finding.items.candidates.map((c: any) => c.id);
      expect(ids).toContain('c1'); // vague keyword + single word + no verb
      expect(ids).not.toContain('c2'); // clear action task passes the screen
      const c1 = finding.items.candidates.find((c: any) => c.id === 'c1');
      expect(c1.screen_reasons).toEqual(expect.arrayContaining(['vague_keyword', 'no_action_verb', 'single_word']));
      expect(c1.note_empty).toBe(true);
      expect(c1.folder_path).toBe('Personal');
      // Verdict fields are gone
      expect(c1.score).toBeUndefined();
      expect(c1.suggestion).toBeUndefined();
      expect(finding.recommendation).toBeUndefined();
      expect(finding.items.screen.screened_total).toBe(2);
    });

    it('the retired next_actions key is reported as unrecognized, not silently ignored', async () => {
      mockOmni.executeJson.mockResolvedValue(slimScan({ tasks: [], projects: [], tags: [] }));

      const res: any = await tool.execute({
        analysis: { type: 'pattern_analysis', params: { insights: ['next_actions'] } },
      });

      expect(res.success).toBe(true);
      expect(res.data.next_actions).toBeUndefined();
      expect(res.metadata.unrecognized_insights).toEqual(['next_actions']);
    });

    // OMN-258: estimation_bias returns distribution facts (with ids on the
    // outliers), zero threshold-verdict prose.
    it('estimation_bias returns pure statistics with actionable outlier ids', async () => {
      const mkTask = (id: string, name: string, est: number | null) => ({
        id,
        name,
        completed: false,
        flagged: false,
        status: 'available',
        tags: [],
        estimatedMinutes: est,
        children: 0,
      });
      mockOmni.executeJson.mockResolvedValue(
        slimScan({
          tasks: [
            mkTask('e1', 'A', 30),
            mkTask('e2', 'B', 30),
            mkTask('e3', 'C', 60),
            mkTask('e4', 'D', 480),
            mkTask('e5', 'E', null),
          ],
          projects: [],
          tags: [],
        }),
      );

      const res: any = await tool.execute({
        analysis: { type: 'pattern_analysis', params: { insights: ['estimation_bias'] } },
      });

      const finding = res.data.estimation_bias;
      expect(finding.items.tasks_with_estimates).toBe(4);
      expect(finding.items.tasks_without_estimates).toBe(1);
      expect(finding.items.round_number_counts['30']).toBe(2);
      expect(finding.items.largest[0]).toMatchObject({ id: 'e4', estimated_minutes: 480 });
      // Verdict prose is gone
      expect(finding.recommendation).toBeUndefined();
      expect(JSON.stringify(finding.items)).not.toMatch(/over-reliance|consider breaking|decomposition/i);
    });

    it('still succeeds honestly on a genuinely empty (but fetched) database', async () => {
      mockOmni.executeJson.mockResolvedValue(slimScan({ tasks: [], projects: [], tags: [] }));

      const res: any = await tool.execute({
        analysis: { type: 'pattern_analysis', params: { insights: ['duplicates'] } },
      });

      expect(res.success).toBe(true);
      expect(res.metadata?.tasks_analyzed).toBe(0);
    });
  });

  // OMN-255: missing_next_actions — active projects with zero available tasks.
  // "Available" is, since OMN-269, the flattened ACTIONABLE_STATUSES descendant
  // count from fetchSlimmedData's OmniJS scan; its ===0 boundary (all this
  // detector consumes) matched JXA numberOfAvailableTasks() 219/219 live.
  describe('pattern_analysis missing_next_actions (OMN-255)', () => {
    const projects = [
      { id: 'p1', name: 'Stalled seq', status: 'active status', taskCount: 2, availableTaskCount: 0, folder: 'Work' },
      { id: 'p2', name: 'Healthy', status: 'active status', taskCount: 1, availableTaskCount: 1, folder: null },
      { id: 'p3', name: 'On hold', status: 'on hold status', taskCount: 1, availableTaskCount: 0, folder: 'Work' },
      { id: 'p4', name: 'All done', status: 'active status', taskCount: 1, availableTaskCount: 0, folder: null },
    ];

    function mockDb() {
      mockOmni.executeJson.mockResolvedValue(slimScan({ tasks: [], projects, tags: [] }));
    }

    it('reports only active zero-available projects (id, name, folder), excluding on-hold and healthy ones', async () => {
      mockDb();
      const res: any = await tool.execute({
        analysis: { type: 'pattern_analysis', params: { insights: ['missing_next_actions'] } },
      });

      expect(res.success).toBe(true);
      const finding = res.data.missing_next_actions;
      expect(finding).toBeDefined();
      expect(finding.severity).toBe('warning');
      expect(finding.count).toBe(2);
      const items = finding.items as Array<{ id: string; name: string; folder: string | null }>;
      // p2 (has available task) and p3 (on hold) are excluded; p1/p4 reported
      expect(items.map((i) => i.id).sort()).toEqual(['p1', 'p4']);
      const p1 = items.find((i) => i.id === 'p1');
      expect(p1).toMatchObject({ id: 'p1', name: 'Stalled seq', folder: 'Work' });
    });

    it('fails open: an unrecognized status string is treated as active, never silently dropped', async () => {
      // Mirrors safeGetStatus (helpers.ts): normalization defaults to 'active',
      // so status-string drift (new OF version, locale) surfaces the project
      // rather than hiding it from the weekly review.
      mockOmni.executeJson.mockResolvedValue(
        slimScan({
          tasks: [],
          projects: [
            { id: 'px', name: 'Drifted status', status: 'mystery rendering', taskCount: 1, availableTaskCount: 0 },
            { id: 'py', name: 'Dropped', status: 'dropped status', taskCount: 1, availableTaskCount: 0 },
            { id: 'pz', name: 'Ambiguous', status: 'active (hold)', taskCount: 1, availableTaskCount: 0 },
          ],
          tags: [],
        }),
      );
      const res: any = await tool.execute({
        analysis: { type: 'pattern_analysis', params: { insights: ['missing_next_actions'] } },
      });

      const ids = (res.data.missing_next_actions.items as Array<{ id: string }>).map((i) => i.id);
      expect(ids).toContain('px'); // unknown → fail open → reported
      expect(ids).not.toContain('py'); // recognized terminal status → excluded
      expect(ids).toContain('pz'); // ambiguous active+hold → active wins (safeGetStatus order)
    });

    // Round-2 review: ProjectData.status is normalized ONCE at the fetch boundary
    // (safeGetStatus vocabulary: active/onHold/done/dropped). These pin the two
    // latent consumer bugs the raw/normalized split had already caused.
    it('dormant_projects excludes done/dropped projects (raw JXA status strings)', async () => {
      const old = new Date(Date.now() - 200 * 24 * 60 * 60 * 1000).toISOString();
      mockOmni.executeJson.mockResolvedValue(
        slimScan({
          tasks: [],
          projects: [
            {
              id: 'd1',
              name: 'Old active',
              status: 'active status',
              taskCount: 1,
              availableTaskCount: 1,
              modificationDate: old,
            },
            {
              id: 'd2',
              name: 'Old done',
              status: 'done status',
              taskCount: 1,
              availableTaskCount: 0,
              modificationDate: old,
            },
            {
              id: 'd3',
              name: 'Old dropped',
              status: 'dropped status',
              taskCount: 1,
              availableTaskCount: 0,
              modificationDate: old,
            },
          ],
          tags: [],
        }),
      );
      const res: any = await tool.execute({
        analysis: { type: 'pattern_analysis', params: { insights: ['dormant_projects'] } },
      });

      const ids = (res.data.dormant_projects.items as Array<{ id: string }>).map((i) => i.id);
      expect(ids).toContain('d1');
      expect(ids).not.toContain('d2');
      expect(ids).not.toContain('d3');
    });

    it('review_gaps sees active and on-hold projects despite raw JXA status strings', async () => {
      mockOmni.executeJson.mockResolvedValue(
        slimScan({
          tasks: [],
          projects: [
            { id: 'r1', name: 'Never reviewed active', status: 'active status', taskCount: 1, availableTaskCount: 1 },
            { id: 'r2', name: 'Never reviewed on hold', status: 'on hold status', taskCount: 1, availableTaskCount: 0 },
            { id: 'r3', name: 'Done project', status: 'done status', taskCount: 1, availableTaskCount: 0 },
          ],
          tags: [],
        }),
      );
      const res: any = await tool.execute({
        analysis: { type: 'pattern_analysis', params: { insights: ['review_gaps'] } },
      });

      const never = (res.data.review_gaps.items.never_reviewed as Array<{ id: string }>).map((i) => i.id);
      expect(never).toContain('r1');
      expect(never).toContain('r2');
      expect(never).not.toContain('r3');
    });

    // OMN-351: bunching keyed days off the UTC ISO string, so a due at 17:00 PDT (00:00Z next day)
    // landed on the NEXT calendar day. OMN-410 later removed bunching from deadline_health, so only
    // due_date_bunching is checked here.
    describe('due_date_bunching keys use the local calendar day (OMN-351)', () => {
      const savedTZ = process.env.TZ;
      beforeEach(() => {
        process.env.TZ = 'America/Los_Angeles';
      });
      afterEach(() => {
        if (savedTZ === undefined) delete process.env.TZ;
        else process.env.TZ = savedTZ;
      });

      function mockEveningDues(): void {
        const mkTask = (i: number) => ({
          id: `d${i}`,
          name: `due task ${i}`,
          completed: false,
          flagged: false,
          status: 'available',
          tags: [],
          project: 'Work',
          projectId: 'pw',
          estimatedMinutes: null,
          dueDate: '2026-09-26T00:00:00.000Z', // 2026-09-25 17:00 PDT
        });
        mockOmni.executeJson.mockResolvedValue(
          slimScan({
            tasks: Array.from({ length: 9 }, (_, i) => mkTask(i)),
            projects: [{ id: 'pw', name: 'Work', status: 'active', taskCount: 9, availableTaskCount: 9 }],
            tags: [],
          }),
        );
      }

      // OMN-410 (decision k1): deadline_health no longer detects bunching;
      // due_date_bunching is the single detector.
      it('deadline_health reports no bunching (key or sentence) on input that used to trigger it', async () => {
        mockEveningDues();
        const res: any = await tool.execute({
          analysis: { type: 'pattern_analysis', params: { insights: ['deadline_health'] } },
        });
        expect(res.data.deadline_health.items).not.toHaveProperty('bunched_dates');
        expect(Object.keys(res.data.deadline_health.items).sort()).toEqual([
          'due_this_week_count',
          'due_today_count',
          'overdue_count',
          'overdue_samples',
        ]);
        expect(res.data.deadline_health.recommendation).not.toMatch(/5\+|spreading deadlines/);
        expect(res.data.deadline_health.recommendation).toBe('9 tasks are overdue. Prioritize or reschedule them.');
      });

      it('due_date_bunching reports the bunched date when requested together with deadline_health (9 tasks > fixed threshold 8)', async () => {
        mockEveningDues();
        const res: any = await tool.execute({
          analysis: { type: 'pattern_analysis', params: { insights: ['deadline_health', 'due_date_bunching'] } },
        });
        const bunched = res.data.due_date_bunching.items.bunched_dates as Array<{ date: string }>;
        expect(bunched.map((d) => d.date)).toEqual(['2026-09-25']);
      });

      it('due_date_bunching.bunched_dates', async () => {
        mockEveningDues();
        const res: any = await tool.execute({
          analysis: { type: 'pattern_analysis', params: { insights: ['due_date_bunching'] } },
        });
        const bunched = res.data.due_date_bunching.items.bunched_dates as Array<{ date: string }>;
        expect(bunched.map((d) => d.date)).toEqual(['2026-09-25']);
        expect(JSON.stringify(res.data.due_date_bunching)).toContain('2026-09-25');
        expect(JSON.stringify(res.data.due_date_bunching)).not.toContain('2026-09-26');
      });
    });

    describe('deadline_health recommendation (OMN-410)', () => {
      // The recommendation states the overdue count at every size. The advice sentence is added
      // only above the existing threshold of 5, which also drives nothing else (severity and
      // count come from the overdue list itself).
      it.each([
        [0, 'No overdue tasks.'],
        [1, '1 task is overdue.'],
        [4, '4 tasks are overdue.'],
        [5, '5 tasks are overdue.'],
        [6, '6 tasks are overdue. Prioritize or reschedule them.'],
      ])('deadline_health recommendation with %i overdue task(s) says "%s"', async (n, expected) => {
        const overdue = Array.from({ length: n }, (_, i) => ({
          id: `o${i}`,
          name: `overdue task ${i}`,
          completed: false,
          flagged: false,
          status: 'available',
          tags: [],
          project: 'Work',
          projectId: 'pw',
          estimatedMinutes: null,
          dueDate: '2026-09-26T00:00:00.000Z',
        }));
        mockOmni.executeJson.mockResolvedValue(
          slimScan({
            tasks: overdue,
            projects: [{ id: 'pw', name: 'Work', status: 'active', taskCount: n, availableTaskCount: n }],
            tags: [],
          }),
        );
        const res: any = await tool.execute({
          analysis: { type: 'pattern_analysis', params: { insights: ['deadline_health'] } },
        });
        expect(res.data.deadline_health.items.overdue_count).toBe(n);
        expect(res.data.deadline_health.recommendation).toBe(expected);
      });
    });

    it('wip_limits sees on-hold projects despite raw JXA status strings', async () => {
      const mkTask = (i: number) => ({
        id: `t${i}`,
        name: `task ${i}`,
        completed: false,
        flagged: false,
        status: 'available',
        tags: [],
        projectId: 'w1',
        estimatedMinutes: null,
      });
      mockOmni.executeJson.mockResolvedValue(
        slimScan({
          tasks: [1, 2, 3, 4, 5, 6, 7].map(mkTask),
          projects: [
            { id: 'w1', name: 'Overloaded on hold', status: 'on hold status', taskCount: 7, availableTaskCount: 7 },
          ],
          tags: [],
        }),
      );
      const res: any = await tool.execute({
        analysis: { type: 'pattern_analysis', params: { insights: ['wip_limits'] } },
      });

      const over = (res.data.wip_limits.items.projects_over_limit as Array<{ project: string }>).map((p) => p.project);
      expect(over).toContain('Overloaded on hold');
    });

    // OMN-269: the fetch is ONE OmniJS bridge scan. The old pure-JXA loop made
    // ~12 Apple Event round trips per task (~34k on a real DB) and chronically
    // exceeded the 120s script budget; the OmniJS scan runs inside OmniFocus's
    // JS engine (live-probed 2026-07-16: ~11s on a ~2.9k-task DB).
    it('emits a single OmniJS bridge scan, never a per-item JXA loop (OMN-269)', async () => {
      mockDb();
      await tool.execute({
        analysis: { type: 'pattern_analysis', params: { insights: ['duplicates'] } },
      });
      const script = mockOmni.executeJson.mock.calls.at(-1)[0] as string;
      expect(script).toContain('evaluateJavascript');
      // The JXA per-item accessor pattern IS the timeout mechanism — none may remain
      expect(script).not.toContain('doc.flattenedTasks()');
      expect(script).not.toContain('task.completed()');
      expect(script).not.toContain('project.folder()');
      // OmniJS enums don't stringify usefully — status must be mapped explicitly
      expect(script).toContain('Task.Status.Blocked');
      expect(script).toContain('Project.Status.OnHold');
    });

    // OMN-269 supersedes the OMN-255 includeFolder gating: folder is property
    // access in OmniJS (near-zero cost), so it is always emitted (null for
    // root-level projects) regardless of the requested pattern set.
    it('always emits the folder read, for any pattern set', async () => {
      for (const insights of [['missing_next_actions'], ['duplicates']]) {
        mockDb();
        await tool.execute({
          analysis: { type: 'pattern_analysis', params: { insights } },
        });
        const script = mockOmni.executeJson.mock.calls.at(-1)[0] as string;
        expect(script.match(/parentFolder/g)?.length).toBeGreaterThanOrEqual(1);
      }
    });

    it('is included in the default "all" expansion', async () => {
      mockDb();
      const res: any = await tool.execute({ analysis: { type: 'pattern_analysis' } });

      expect(res.data.missing_next_actions).toBeDefined();
      expect(res.metadata.patterns_checked).toContain('missing_next_actions');
    });

    it('reports info severity with an honest empty list when nothing is stalled', async () => {
      mockOmni.executeJson.mockResolvedValue(
        slimScan({
          tasks: [],
          projects: [{ id: 'p2', name: 'Healthy', status: 'active status', taskCount: 1, availableTaskCount: 1 }],
          tags: [],
        }),
      );
      const res: any = await tool.execute({
        analysis: { type: 'pattern_analysis', params: { insights: ['missing_next_actions'] } },
      });

      const finding = res.data.missing_next_actions;
      expect(finding.severity).toBe('info');
      expect(finding.count).toBe(0);
      expect(finding.items).toEqual([]);
    });
  });

  // OMN-340 (slice 3): the scan budget now counts ADMITTED rows (not raw rows
  // walked), and discloses coverage the way overdue_analysis (slice 1, #302)
  // and list_for_review (slice 2, #307) do. The scan-level mechanics (admission
  // order, budget-counts-admitted-rows, scanMeta correctness, the terminal-state
  // sole-guard pin) are unit-tested directly against buildSlimmedDataScript in
  // tests/unit/omnifocus/scripts/analytics/slimmed-data-scan.test.ts (OMN-384,
  // #310, extracted the scan out of this tool). These tests pin only the
  // TOOL-layer wiring: executePatternAnalysis must read scanMeta into
  // `coverage` and tasks.length into tasks_analyzed, not recompute or drop them.
  describe('pattern_analysis scan budget counts admitted rows; coverage (OMN-340 slice 3)', () => {
    it('tool metadata: coverage is honest and tasks_analyzed means rows actually analyzed, when capped', async () => {
      // Bypass the real scan (mock its already-parsed output directly, as the
      // other pattern_analysis tool tests do) to pin the TOOL-layer wiring:
      // executePatternAnalysis must read scanMeta.{admittedTotal,cap} and
      // tasks.length into `coverage`, not recompute or drop them.
      const tasks = Array.from({ length: 3000 }, (_, i) => ({
        id: `t${i}`,
        name: `Task ${i}`,
        completed: false,
        flagged: false,
        status: 'available',
        tags: [],
        estimatedMinutes: null,
        children: 0,
      }));
      mockOmni.executeJson.mockResolvedValue(
        createScriptSuccess({
          tasks,
          projects: [],
          tags: [],
          scanMeta: { scannedTotal: 4200, admittedTotal: 3400, unreadableTotal: 0, cap: 3000 },
        }),
      );
      const res: any = await tool.execute({
        analysis: { type: 'pattern_analysis', params: { insights: ['duplicates'] } },
      });
      expect(res.success).toBe(true);
      // tasks_analyzed = rows actually analyzed (the built, capped array).
      expect(res.metadata.tasks_analyzed).toBe(3000);
      expect(res.metadata.coverage).toEqual({
        total: 3400,
        returned: 3000,
        capped: true,
        cap: 3000,
        scanned_total: 4200,
        unreadable: 0,
      });
      // The generic analytics summary must also carry the honest count
      // (OMN-340 slice-3 follow-up: this used to be stuck at 0 for every
      // pattern_analysis response, since `data` here is a findings record,
      // not the {stats|velocity} shape createAnalyticsResponseV2 recognizes).
      expect(res.summary.total_items_analyzed).toBe(3000);
    });

    it('tool metadata: coverage.capped is false when the admissible population is under the cap', async () => {
      mockOmni.executeJson.mockResolvedValue(
        createScriptSuccess({
          tasks: [
            {
              id: 't1',
              name: 'Only one',
              completed: false,
              flagged: false,
              status: 'available',
              tags: [],
              estimatedMinutes: null,
              children: 0,
            },
          ],
          projects: [],
          tags: [],
          scanMeta: { scannedTotal: 1, admittedTotal: 1, unreadableTotal: 0, cap: 3000 },
        }),
      );
      const res: any = await tool.execute({
        analysis: { type: 'pattern_analysis', params: { insights: ['duplicates'] } },
      });
      expect(res.metadata.coverage).toEqual({
        total: 1,
        returned: 1,
        capped: false,
        cap: 3000,
        scanned_total: 1,
        unreadable: 0,
      });
      expect(res.metadata.tasks_analyzed).toBe(1);
      expect(res.summary.total_items_analyzed).toBe(1);
    });
  });

  describe('pattern_analysis coverage honesty (#312 review round 2)', () => {
    const row = (id: string) => ({
      id,
      name: id,
      completed: false,
      flagged: false,
      status: 'available',
      tags: [],
      estimatedMinutes: null,
      children: 0,
    });

    it('surfaces unreadable rows in coverage, so an uncapped result missing tasks says so', async () => {
      mockOmni.executeJson.mockResolvedValue(
        createScriptSuccess({
          tasks: [row('a'), row('b')],
          projects: [],
          tags: [],
          scanMeta: { scannedTotal: 3, admittedTotal: 2, unreadableTotal: 1, cap: 3000 },
        }),
      );
      const res: any = await tool.execute({
        analysis: { type: 'pattern_analysis', params: { insights: ['duplicates'] } },
      });
      expect(res.success).toBe(true);
      expect(res.metadata.coverage).toEqual({
        total: 2,
        returned: 2,
        capped: false,
        cap: 3000,
        scanned_total: 3,
        unreadable: 1,
      });
    });

    it('a scan payload without scanMeta is an EXECUTION_ERROR, never coverage invented from tasks.length', async () => {
      mockOmni.executeJson.mockResolvedValue(createScriptSuccess({ tasks: [row('a')], projects: [], tags: [] }));
      const res: any = await tool.execute({
        analysis: { type: 'pattern_analysis', params: { insights: ['duplicates'] } },
      });
      expect(res.success).toBe(false);
      expect(res.error.code).toBe('EXECUTION_ERROR');
      expect(res.metadata?.coverage).toBeUndefined();
    });
  });

  describe('pattern_analysis onhold_reactivation (OMN-315)', () => {
    // The detector reads Date.now(); pin the clock so the relative fixtures below stay relative
    // (OMN-325: without this, the fixtures rot as the calendar passes them).
    const now = new Date('2026-08-31T12:00:00Z');
    beforeEach(() => vi.useFakeTimers({ now, toFake: ['Date'] }));
    afterEach(() => vi.useRealTimers());
    const pastDefer = new Date(now.getTime() - 3 * 24 * 60 * 60 * 1000).toISOString(); // 3 days ago
    const soonDue = new Date(now.getTime() + 5 * 24 * 60 * 60 * 1000).toISOString(); // 5 days from now
    const farDue = new Date(now.getTime() + 60 * 24 * 60 * 60 * 1000).toISOString(); // 60 days from now
    const pastReview = new Date(now.getTime() - 1 * 24 * 60 * 60 * 1000).toISOString(); // 1 day ago

    it('reports an on-hold project with a task whose defer date has passed', async () => {
      mockOmni.executeJson.mockResolvedValue(
        slimScan({
          tasks: [
            {
              id: 't1',
              name: 'Follow up',
              project: 'On hold A',
              projectId: 'poh1',
              deferDate: pastDefer,
              completed: false,
              flagged: false,
              status: 'blocked',
              tags: [],
              estimatedMinutes: null,
              children: 0,
            },
          ],
          projects: [
            {
              id: 'poh1',
              name: 'On hold A',
              status: 'on hold status',
              taskCount: 1,
              availableTaskCount: 0,
              folder: null,
            },
            {
              id: 'pact',
              name: 'Active, not on hold',
              status: 'active status',
              taskCount: 0,
              availableTaskCount: 0,
              folder: null,
            },
          ],
          tags: [],
        }),
      );
      const res: any = await tool.execute({
        analysis: { type: 'pattern_analysis', params: { insights: ['onhold_reactivation'] } },
      });
      expect(res.success).toBe(true);
      const finding = res.data.onhold_reactivation;
      expect(finding.count).toBe(1);
      expect(finding.items.map((i: any) => i.id)).toEqual(['poh1']);
      expect(finding.items[0].reason).toContain('defer date passed');
    });

    it('reports an on-hold project with a task due within the window, but not one due far out', async () => {
      mockOmni.executeJson.mockResolvedValue(
        slimScan({
          tasks: [
            {
              id: 't2',
              name: 'Due soon',
              project: 'On hold B',
              projectId: 'poh2',
              dueDate: soonDue,
              completed: false,
              flagged: false,
              status: 'blocked',
              tags: [],
              estimatedMinutes: null,
              children: 0,
            },
            {
              id: 't3',
              name: 'Due far',
              project: 'On hold C',
              projectId: 'poh3',
              dueDate: farDue,
              completed: false,
              flagged: false,
              status: 'blocked',
              tags: [],
              estimatedMinutes: null,
              children: 0,
            },
          ],
          projects: [
            {
              id: 'poh2',
              name: 'On hold B',
              status: 'on hold status',
              taskCount: 1,
              availableTaskCount: 0,
              folder: null,
            },
            {
              id: 'poh3',
              name: 'On hold C',
              status: 'on hold status',
              taskCount: 1,
              availableTaskCount: 0,
              folder: null,
            },
          ],
          tags: [],
        }),
      );
      const res: any = await tool.execute({
        analysis: { type: 'pattern_analysis', params: { insights: ['onhold_reactivation'] } },
      });
      const ids = res.data.onhold_reactivation.items.map((i: any) => i.id);
      expect(ids).toEqual(['poh2']);
    });

    it('reports an on-hold project whose nextReviewDate has passed, even with no qualifying task', async () => {
      mockOmni.executeJson.mockResolvedValue(
        slimScan({
          tasks: [],
          projects: [
            {
              id: 'poh4',
              name: 'Review overdue',
              status: 'on hold status',
              taskCount: 0,
              availableTaskCount: 0,
              folder: null,
              nextReviewDate: pastReview,
            },
          ],
          tags: [],
        }),
      );
      const res: any = await tool.execute({
        analysis: { type: 'pattern_analysis', params: { insights: ['onhold_reactivation'] } },
      });
      const finding = res.data.onhold_reactivation;
      expect(finding.count).toBe(1);
      expect(finding.items[0].reason).toContain('review overdue');
    });

    it('does not report an on-hold project with no qualifying signal, or an active project at all', async () => {
      mockOmni.executeJson.mockResolvedValue(
        slimScan({
          tasks: [
            {
              id: 't5',
              name: 'Far out task',
              project: 'On hold D',
              projectId: 'poh5',
              deferDate: farDue,
              completed: false,
              flagged: false,
              status: 'blocked',
              tags: [],
              estimatedMinutes: null,
              children: 0,
            },
          ],
          projects: [
            {
              id: 'poh5',
              name: 'On hold D',
              status: 'on hold status',
              taskCount: 1,
              availableTaskCount: 0,
              folder: null,
            },
            {
              id: 'pact2',
              name: 'Active E',
              status: 'active status',
              taskCount: 1,
              availableTaskCount: 0,
              folder: null,
            },
          ],
          tags: [],
        }),
      );
      const res: any = await tool.execute({
        analysis: { type: 'pattern_analysis', params: { insights: ['onhold_reactivation'] } },
      });
      expect(res.data.onhold_reactivation.count).toBe(0);
    });

    it('empty case: no on-hold projects at all', async () => {
      mockOmni.executeJson.mockResolvedValue(slimScan({ tasks: [], projects: [], tags: [] }));
      const res: any = await tool.execute({
        analysis: { type: 'pattern_analysis', params: { insights: ['onhold_reactivation'] } },
      });
      expect(res.data.onhold_reactivation).toMatchObject({ type: 'onhold_reactivation', count: 0, severity: 'info' });
    });

    it('reports a project matching multiple signals only once, in priority order (defer > due > review)', async () => {
      mockOmni.executeJson.mockResolvedValue(
        slimScan({
          tasks: [
            {
              id: 't9',
              name: 'Both signals',
              project: 'On hold F',
              projectId: 'poh9',
              deferDate: pastDefer,
              dueDate: soonDue,
              completed: false,
              flagged: false,
              status: 'blocked',
              tags: [],
              estimatedMinutes: null,
              children: 0,
            },
          ],
          projects: [
            {
              id: 'poh9',
              name: 'On hold F',
              status: 'on hold status',
              taskCount: 1,
              availableTaskCount: 0,
              folder: null,
              nextReviewDate: pastReview,
            },
          ],
          tags: [],
        }),
      );
      const res: any = await tool.execute({
        analysis: { type: 'pattern_analysis', params: { insights: ['onhold_reactivation'] } },
      });
      const finding = res.data.onhold_reactivation;
      expect(finding.count).toBe(1);
      expect(finding.items[0].reason).toContain('defer date passed');
    });

    it('ignores a completed task whose defer date has passed', async () => {
      mockOmni.executeJson.mockResolvedValue(
        slimScan({
          tasks: [
            {
              id: 't-done',
              name: 'Already handled',
              project: 'On hold B',
              projectId: 'poh2',
              deferDate: pastDefer,
              completed: true,
              flagged: false,
              status: 'completed',
              tags: [],
              estimatedMinutes: null,
              children: 0,
            },
          ],
          projects: [
            {
              id: 'poh2',
              name: 'On hold B',
              status: 'on hold status',
              taskCount: 1,
              availableTaskCount: 0,
              folder: null,
            },
          ],
          tags: [],
        }),
      );
      const res: any = await tool.execute({
        analysis: { type: 'pattern_analysis', params: { insights: ['onhold_reactivation'] } },
      });
      expect(res.success).toBe(true);
      expect(res.data.onhold_reactivation.count).toBe(0);
    });

    it('does not fire on a dropped task with a past defer date or a near-term due date — dropped has completed:false', async () => {
      mockOmni.executeJson.mockResolvedValue(
        slimScan({
          tasks: [
            {
              id: 't10',
              name: 'Abandoned, past defer',
              project: 'On hold G',
              projectId: 'poh10',
              deferDate: pastDefer,
              dueDate: soonDue,
              completed: false,
              flagged: false,
              status: 'dropped',
              tags: [],
              estimatedMinutes: null,
              children: 0,
            },
          ],
          projects: [
            {
              id: 'poh10',
              name: 'On hold G',
              status: 'on hold status',
              taskCount: 1,
              availableTaskCount: 0,
              folder: null,
            },
          ],
          tags: [],
        }),
      );
      const res: any = await tool.execute({
        analysis: { type: 'pattern_analysis', params: { insights: ['onhold_reactivation'] } },
      });
      expect(res.data.onhold_reactivation.count).toBe(0);
    });
  });

  describe('pattern_analysis sequential_blocked_far (OMN-315)', () => {
    // The detector reads Date.now(); pin the clock so the relative fixtures below stay relative
    // (OMN-325: the "45 days out" fixture became exactly 30 days out on 2026-09-15 and went red).
    const now = new Date('2026-08-31T12:00:00Z');
    beforeEach(() => vi.useFakeTimers({ now, toFake: ['Date'] }));
    afterEach(() => vi.useRealTimers());
    const farDefer = new Date(now.getTime() + 45 * 24 * 60 * 60 * 1000).toISOString(); // 45 days out
    const soonDefer = new Date(now.getTime() + 5 * 24 * 60 * 60 * 1000).toISOString(); // 5 days out

    it('reports a sequential project whose first incomplete task is deferred far out, with the count of tasks behind it', async () => {
      mockOmni.executeJson.mockResolvedValue(
        slimScan({
          tasks: [
            {
              id: 't1',
              name: 'Blocked head',
              project: 'Seq A',
              projectId: 'pseq1',
              deferDate: farDefer,
              completed: false,
              flagged: false,
              status: 'blocked',
              tags: [],
              estimatedMinutes: null,
              children: 0,
            },
            {
              id: 't2',
              name: 'Behind 1',
              project: 'Seq A',
              projectId: 'pseq1',
              completed: false,
              flagged: false,
              status: 'blocked',
              tags: [],
              estimatedMinutes: null,
              children: 0,
            },
            {
              id: 't3',
              name: 'Behind 2',
              project: 'Seq A',
              projectId: 'pseq1',
              completed: false,
              flagged: false,
              status: 'blocked',
              tags: [],
              estimatedMinutes: null,
              children: 0,
            },
          ],
          projects: [
            {
              id: 'pseq1',
              name: 'Seq A',
              status: 'active status',
              taskCount: 3,
              availableTaskCount: 0,
              folder: null,
              sequential: true,
            },
          ],
          tags: [],
        }),
      );
      const res: any = await tool.execute({
        analysis: { type: 'pattern_analysis', params: { insights: ['sequential_blocked_far'] } },
      });
      expect(res.success).toBe(true);
      const finding = res.data.sequential_blocked_far;
      expect(finding.count).toBe(1);
      expect(finding.items[0]).toMatchObject({
        id: 'pseq1',
        name: 'Seq A',
        blockingTaskName: 'Blocked head',
        tasksBehind: 2,
      });
    });

    it('does not report a sequential project whose first incomplete task is deferred soon', async () => {
      mockOmni.executeJson.mockResolvedValue(
        slimScan({
          tasks: [
            {
              id: 't4',
              name: 'Blocked head 2',
              project: 'Seq B',
              projectId: 'pseq2',
              deferDate: soonDefer,
              completed: false,
              flagged: false,
              status: 'blocked',
              tags: [],
              estimatedMinutes: null,
              children: 0,
            },
          ],
          projects: [
            {
              id: 'pseq2',
              name: 'Seq B',
              status: 'active status',
              taskCount: 1,
              availableTaskCount: 0,
              folder: null,
              sequential: true,
            },
          ],
          tags: [],
        }),
      );
      const res: any = await tool.execute({
        analysis: { type: 'pattern_analysis', params: { insights: ['sequential_blocked_far'] } },
      });
      expect(res.data.sequential_blocked_far.count).toBe(0);
    });

    it('does not report a non-sequential (parallel) project, even with a far-deferred first task', async () => {
      mockOmni.executeJson.mockResolvedValue(
        slimScan({
          tasks: [
            {
              id: 't5',
              name: 'Parallel task',
              project: 'Parallel C',
              projectId: 'ppar1',
              deferDate: farDefer,
              completed: false,
              flagged: false,
              status: 'blocked',
              tags: [],
              estimatedMinutes: null,
              children: 0,
            },
          ],
          projects: [
            {
              id: 'ppar1',
              name: 'Parallel C',
              status: 'active status',
              taskCount: 1,
              availableTaskCount: 0,
              folder: null,
              sequential: false,
            },
          ],
          tags: [],
        }),
      );
      const res: any = await tool.execute({
        analysis: { type: 'pattern_analysis', params: { insights: ['sequential_blocked_far'] } },
      });
      expect(res.data.sequential_blocked_far.count).toBe(0);
    });

    it('a sequential project with no incomplete tasks at all is not reported (nothing to block on)', async () => {
      mockOmni.executeJson.mockResolvedValue(
        slimScan({
          tasks: [],
          projects: [
            {
              id: 'pseq3',
              name: 'Seq D empty',
              status: 'active status',
              taskCount: 0,
              availableTaskCount: 0,
              folder: null,
              sequential: true,
            },
          ],
          tags: [],
        }),
      );
      const res: any = await tool.execute({
        analysis: { type: 'pattern_analysis', params: { insights: ['sequential_blocked_far'] } },
      });
      expect(res.data.sequential_blocked_far.count).toBe(0);
    });

    it('a sequential project whose first incomplete task has no defer date at all is not reported', async () => {
      mockOmni.executeJson.mockResolvedValue(
        slimScan({
          tasks: [
            {
              id: 't6',
              name: 'No defer',
              project: 'Seq E',
              projectId: 'pseq4',
              completed: false,
              flagged: false,
              status: 'available',
              tags: [],
              estimatedMinutes: null,
              children: 0,
            },
          ],
          projects: [
            {
              id: 'pseq4',
              name: 'Seq E',
              status: 'active status',
              taskCount: 1,
              availableTaskCount: 1,
              folder: null,
              sequential: true,
            },
          ],
          tags: [],
        }),
      );
      const res: any = await tool.execute({
        analysis: { type: 'pattern_analysis', params: { insights: ['sequential_blocked_far'] } },
      });
      expect(res.data.sequential_blocked_far.count).toBe(0);
    });

    it('a task deferred exactly at the daysOut boundary (30 days) is not reported — only strictly more', async () => {
      const exactlyAtBoundary = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString();
      mockOmni.executeJson.mockResolvedValue(
        slimScan({
          tasks: [
            {
              id: 't7',
              name: 'At boundary',
              project: 'Seq F',
              projectId: 'pseq5',
              deferDate: exactlyAtBoundary,
              completed: false,
              flagged: false,
              status: 'blocked',
              tags: [],
              estimatedMinutes: null,
              children: 0,
            },
          ],
          projects: [
            {
              id: 'pseq5',
              name: 'Seq F',
              status: 'active status',
              taskCount: 1,
              availableTaskCount: 0,
              folder: null,
              sequential: true,
            },
          ],
          tags: [],
        }),
      );
      const res: any = await tool.execute({
        analysis: { type: 'pattern_analysis', params: { insights: ['sequential_blocked_far'] } },
      });
      expect(res.data.sequential_blocked_far.count).toBe(0);
    });

    it('skips a completed task at the front of the array — the first INCOMPLETE task is what counts', async () => {
      mockOmni.executeJson.mockResolvedValue(
        slimScan({
          tasks: [
            {
              id: 't8a',
              name: 'Already done',
              project: 'Seq G',
              projectId: 'pseq6',
              completed: true,
              flagged: false,
              status: 'completed',
              tags: [],
              estimatedMinutes: null,
              children: 0,
            },
            {
              id: 't8b',
              name: 'True head',
              project: 'Seq G',
              projectId: 'pseq6',
              deferDate: farDefer,
              completed: false,
              flagged: false,
              status: 'blocked',
              tags: [],
              estimatedMinutes: null,
              children: 0,
            },
          ],
          projects: [
            {
              id: 'pseq6',
              name: 'Seq G',
              status: 'active status',
              taskCount: 2,
              availableTaskCount: 0,
              folder: null,
              sequential: true,
            },
          ],
          tags: [],
        }),
      );
      const res: any = await tool.execute({
        analysis: { type: 'pattern_analysis', params: { insights: ['sequential_blocked_far'] } },
      });
      const finding = res.data.sequential_blocked_far;
      expect(finding.count).toBe(1);
      expect(finding.items[0].blockingTaskName).toBe('True head');
      expect(finding.items[0].tasksBehind).toBe(0);
    });

    it('skips a dropped task at the front of the array — dropped has completed:false but is not the head', async () => {
      mockOmni.executeJson.mockResolvedValue(
        slimScan({
          tasks: [
            {
              id: 't8c',
              name: 'Abandoned',
              project: 'Seq H',
              projectId: 'pseq7',
              deferDate: farDefer,
              completed: false,
              flagged: false,
              status: 'dropped',
              tags: [],
              estimatedMinutes: null,
              children: 0,
            },
            {
              id: 't8d',
              name: 'True head 2',
              project: 'Seq H',
              projectId: 'pseq7',
              completed: false,
              flagged: false,
              status: 'available',
              tags: [],
              estimatedMinutes: null,
              children: 0,
            },
          ],
          projects: [
            {
              id: 'pseq7',
              name: 'Seq H',
              status: 'active status',
              taskCount: 2,
              availableTaskCount: 1,
              folder: null,
              sequential: true,
            },
          ],
          tags: [],
        }),
      );
      const res: any = await tool.execute({
        analysis: { type: 'pattern_analysis', params: { insights: ['sequential_blocked_far'] } },
      });
      expect(res.data.sequential_blocked_far.count).toBe(0);
    });
  });

  // OMN-315: `sequential` is a new field on the project scan, needed by
  // sequential_blocked_far. This test only proves the field survives the
  // Zod boundary (SlimProjectSchema) end-to-end through pattern_analysis —
  // the detector logic itself is tested separately.
  describe('fetchSlimmedData sequential field (OMN-315)', () => {
    it('a project with sequential:true survives the scan and reaches a detector that reads it', async () => {
      mockOmni.executeJson.mockResolvedValue(
        slimScan({
          tasks: [],
          projects: [
            {
              id: 'seq1',
              name: 'Sequential proj',
              status: 'active status',
              taskCount: 0,
              availableTaskCount: 0,
              sequential: true,
            },
          ],
          tags: [],
        }),
      );
      // missing_next_actions doesn't read sequential, but it DOES read the same
      // ProjectData rows the scan produces — if SlimProjectSchema rejected the
      // sequential key (e.g. .strict() without the field declared), this whole
      // call would throw, not silently drop the field. A throw-free 200 here is
      // the proof the field is accepted at the Zod boundary.
      const res: any = await tool.execute({
        analysis: { type: 'pattern_analysis', params: { insights: ['missing_next_actions'] } },
      });
      expect(res.success).toBe(true);
    });
  });

  describe('pattern_analysis groupTasksByProject dedup (OMN-322)', () => {
    it('computes the task-by-project grouping once, even when all three consumers are requested together', async () => {
      const groupSpy = vi.spyOn(tool as any, 'groupTasksByProject');
      mockOmni.executeJson.mockResolvedValue(
        slimScan({
          tasks: [
            {
              id: 't1',
              name: 'Some task',
              project: 'Proj',
              projectId: 'p1',
              completed: false,
              flagged: false,
              status: 'available',
              tags: [],
              estimatedMinutes: null,
              children: 0,
            },
          ],
          projects: [
            {
              id: 'p1',
              name: 'Proj',
              status: 'active status',
              taskCount: 1,
              availableTaskCount: 1,
              folder: null,
            },
          ],
          tags: [],
        }),
      );
      // guided_review's standard mode requests exactly this combination in one call.
      const res: any = await tool.execute({
        analysis: {
          type: 'pattern_analysis',
          params: { insights: ['onhold_reactivation', 'sequential_blocked_far', 'wip_limits'] },
        },
      });
      expect(res.success).toBe(true);
      expect(groupSpy).toHaveBeenCalledTimes(1);
    });
  });

  // ─── ADVERTISED SCHEMA ──────────────────────────────────────────────

  describe('inputSchema (MCP advertisement)', () => {
    it('should use a hand-crafted minimal schema, not the expanded Zod oneOf', () => {
      const schema = tool.inputSchema;

      // Should be a flat object with analysis property, not oneOf with duplicated branches
      const analysis = (schema as any).properties?.analysis;
      expect(analysis).toBeDefined();

      // Should have type enum and a loose params object
      expect(analysis.properties.type).toBeDefined();
      expect(analysis.properties.params).toEqual({ type: 'object' });

      // OMN-288: scope is no longer advertised as a generic `{ type: 'object' }`.
      // It is task_velocity-only and dateRange-only, and says so — the old generic
      // form implied a tags/projects filter that was never honored anywhere.
      expect(analysis.properties.scope.type).toBe('object');
      expect(analysis.properties.scope.description).toMatch(/task_velocity ONLY/);
      expect(Object.keys(analysis.properties.scope.properties)).toEqual(['dateRange']);

      // Should NOT have oneOf (which duplicates scope across 8 branches)
      expect(analysis.oneOf).toBeUndefined();
    });

    it('should advertise all 8 analysis types', () => {
      const schema = tool.inputSchema as any;
      const typeEnum = schema.properties.analysis.properties.type.enum;
      expect(typeEnum).toEqual(
        expect.arrayContaining([
          'productivity_stats',
          'task_velocity',
          'overdue_analysis',
          'pattern_analysis',
          'workflow_analysis',
          'recurring_tasks',
          'parse_meeting_notes',
          'manage_reviews',
        ]),
      );
      expect(typeEnum).toHaveLength(8);
    });

    it('should require analysis.type', () => {
      const schema = tool.inputSchema as any;
      expect(schema.required).toContain('analysis');
      expect(schema.properties.analysis.required).toContain('type');
    });

    it('should be under 1KB minified', () => {
      const size = JSON.stringify(tool.inputSchema).length;
      expect(size).toBeLessThan(1000);
    });
  });

  // ==========================================================================
  // manage_reviews set_schedule — reviewInterval wiring (OMN-60)
  //
  // Post-OMN-32: SET_REVIEW_SCHEDULE_SCRIPT template was replaced by
  // buildSetReviewScheduleScript(). The OMN-60 invariant — "the requested
  // reviewInterval ends up in the generated script, not hardcoded null" — is
  // now verified by inspecting the script string passed to executeJson, since
  // the builder JSON-serializes the params and bakes them into the OmniJS body.
  // ==========================================================================
  describe('manage_reviews set_schedule reviewInterval wiring (OMN-60)', () => {
    it('passes the requested reviewInterval through to the script (not hardcoded null)', async () => {
      mockCache.get.mockReturnValue(null);
      mockOmni.executeJson.mockResolvedValue({
        success: true,
        data: { results: { successful: [], failed: [], summary: { successful_count: 0, failed_count: 0 } } },
      });

      await tool.execute({
        analysis: {
          type: 'manage_reviews',
          params: {
            operation: 'set_schedule',
            projectId: 'p1',
            reviewInterval: { unit: 'week', steps: 2 },
          },
        },
      });

      expect(mockOmni.executeJson).toHaveBeenCalledTimes(1);
      const generatedScript = mockOmni.executeJson.mock.calls[0][0] as string;
      // OMN-106: the AST launcher carries the OmniJS body as ONE JSON string
      // literal, so the interval spec appears with escaped quotes.
      expect(generatedScript).toContain('const intervalSpec = {\\"unit\\":\\"week\\",\\"steps\\":2};');
    });

    // OMN-256: set_schedule was already batch-native at the AST layer —
    // this pins that the tool layer now actually widens through projectIds.
    it('OMN-256: passes projectIds through as a real batch, not a 1-element wrap of projectId', async () => {
      mockCache.get.mockReturnValue(null);
      mockOmni.executeJson.mockResolvedValue({
        success: true,
        data: { results: { successful: [], failed: [], summary: { successful_count: 0, failed_count: 0 } } },
      });

      await tool.execute({
        analysis: {
          type: 'manage_reviews',
          params: {
            operation: 'set_schedule',
            projectIds: ['p1', 'p2', 'p3'],
            reviewInterval: { unit: 'week', steps: 2 },
          },
        },
      });

      expect(mockOmni.executeJson).toHaveBeenCalledTimes(1);
      const generatedScript = mockOmni.executeJson.mock.calls[0][0] as string;
      expect(generatedScript).toContain('const pids = [\\"p1\\",\\"p2\\",\\"p3\\"];');
    });

    it('FAIL LOUD (OMN-106): set_schedule with neither interval nor date refuses without executing', async () => {
      // Replaces the pre-OMN-106 back-compat pin (reviewInterval:null passed
      // through to a script that silently no-opped). Kip's 2026-07-06
      // fail-loud decision: nothing to set means a VALIDATION_ERROR, and no
      // script runs at all.
      mockCache.get.mockReturnValue(null);

      const result = (await tool.execute({
        analysis: {
          type: 'manage_reviews',
          params: { operation: 'set_schedule', projectId: 'p1' },
        },
      })) as { success: boolean; error?: { code?: string } };

      expect(mockOmni.executeJson).not.toHaveBeenCalled();
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('VALIDATION_ERROR');
    });

    it('OMN-273: clear_schedule is no longer an operation — rejected at the schema, nothing executes', async () => {
      // OmniFocus has no "not scheduled for review" state (reviewInterval is
      // non-nullable and nextReviewDate:null just recomputes from the interval),
      // so the operation was dropped entirely rather than kept as a runtime
      // UNSUPPORTED refusal (OMN-41/OMN-58/OMN-106 lineage).
      mockCache.get.mockReturnValue(null);

      await expect(
        tool.execute({
          analysis: {
            type: 'manage_reviews',
            params: { operation: 'clear_schedule', projectId: 'p1' },
          },
        }),
      ).rejects.toThrow(/Invalid parameters/);

      expect(mockOmni.executeJson).not.toHaveBeenCalled();
    });
  });
});
