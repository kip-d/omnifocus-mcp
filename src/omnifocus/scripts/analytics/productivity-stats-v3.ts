/**
 * productivity-stats.ts - OmniJS-First Productivity Statistics
 *
 * Performance improvement: 7.7s → <1s expected (8-10x faster)
 *
 * Key optimizations:
 * - JXA iteration through flattenedProjects → OmniJS bridge
 * - JXA iteration through flattenedTags → OmniJS bridge
 * - JXA iteration through flattenedTasks → OmniJS bridge (already done in V1)
 * - ALL property access in OmniJS context (~0.001ms vs JXA 16.662ms)
 * - Single evaluateJavascript() call for all statistics
 *
 * Bottlenecks eliminated:
 * - Project stats: ~50 projects × 5 properties × 16.662ms = ~4s → <0.1s
 * - Tag stats: ~30 tags × 3 properties × 16.662ms = ~1.5s → <0.05s
 * - Task stats: Already using OmniJS bridge in V1
 *
 * Pattern based on: task-velocity.ts, list-tags.ts
 */

import { ROUND1_HELPER, TERMINAL_STATUS_HELPER } from '../shared/helpers.js';
import {
  IS_PROJECT_ROOT_ROW_SNIPPET,
  PROJECT_STATUS_STRING_SNIPPET,
  TASK_COUNTS_BY_PROJECT_PASS_SNIPPET,
  TASK_COUNTS_ZERO_LITERAL,
} from '../../../contracts/ast/types.js';

export const PRODUCTIVITY_STATS_SCRIPT_V3 = `
  (() => {
    ${ROUND1_HELPER}
    const app = Application('OmniFocus');
    const options = {{options}};

    try {
      const startTime = Date.now();

      // Calculate period boundaries
      const now = new Date();
      const periodStart = new Date();

      // OMN-250 (OMN-148 drift D4+D23): the switch matches the Zod enum
      // (day|week|month) EXACTLY. 'day' = since midnight today (the old
      // unreachable 'today' branch's semantics); the enum-unreachable
      // today/quarter/year branches are deleted; an unknown period fails
      // LOUD via the error envelope instead of silently producing a
      // zero-length period (whose dailyAverage division emitted NaN → JSON
      // null → strict schema rejection).
      switch(options.period) {
        case 'day':
          periodStart.setHours(0, 0, 0, 0);
          break;
        case 'week':
          periodStart.setDate(now.getDate() - 7);
          periodStart.setHours(0, 0, 0, 0);
          break;
        case 'month':
          periodStart.setMonth(now.getMonth() - 1);
          periodStart.setHours(0, 0, 0, 0);
          break;
        default:
          throw new Error('Unknown period: ' + options.period);
      }

      const periodStartTime = periodStart.getTime();
      const nowTime = now.getTime();

      // Extract options in JXA context to pass to OmniJS
      const includeProjectStats = options.includeProjectStats || false;
      const includeTagStats = options.includeTagStats || false;
      const includeInactive = options.includeInactive || false;

      // Build comprehensive OmniJS script for ALL statistics in one bridge call
      const statsScript = \`
        (() => {
          ${TERMINAL_STATUS_HELPER}
          const periodStartTime = \${periodStartTime};
          const nowTime = \${nowTime};
          const includeProjectStats = \${includeProjectStats};
          const includeTagStats = \${includeTagStats};
          const includeInactive = \${includeInactive};

          // OMN-272: single-definition status map — see
          // PROJECT_STATUS_STRING_SNIPPET (contracts/ast/types) for the
          // vocabulary contract and why String()-ing the enum is forbidden.
          ${PROJECT_STATUS_STRING_SNIPPET}

          // OMN-290: single-definition project-root-row predicate — see
          // IS_PROJECT_ROOT_ROW_SNIPPET (contracts/ast/types).
          ${IS_PROJECT_ROOT_ROW_SNIPPET}

          // Overall task statistics
          let totalTasks = 0;
          let totalCompleted = 0;
          let totalAvailable = 0;
          let completedInPeriod = 0;
          let overdueCount = 0;

          // Per-tag counts of unfinished tasks. Tallied in the loop below: OmniJS
          // Tag has no count properties, and reading tag.availableTasks per tag
          // took ~4.5s against ~0.5s for reading task.tags here.
          // No prototype, so a tag named 'constructor' gets a row like any other.
          const tagStats = Object.create(null);

          // Rows are labelled by full path ("Work : Online"), since tags under
          // different parents may share a name. Each tag's path is built once.
          const tagPaths = Object.create(null);
          const tagPath = (tag) => {
            const id = tag.id.primaryKey;
            if (!tagPaths[id]) {
              const names = [];
              for (let t = tag; t; t = t.parent) names.unshift(t.name);
              tagPaths[id] = names.join(' : ');
            }
            return tagPaths[id];
          };

          // OmniJS: Iterate through all tasks for overall statistics
          flattenedTasks.forEach(task => {
            try {
              // OMN-290 (OMN-148 D11/D15): project ROOT rows are never tasks
              // in analytics. The global flattenedTasks includes each
              // project's root task; isProjectRootRow
              // (IS_PROJECT_ROOT_ROW_SNIPPET, contracts/ast/types) is the
              // shared predicate every root-skip site splices — same rule
              // as workflow_analysis (OMN-270).
              if (isProjectRootRow(task)) return;

              totalTasks++;

              const isCompleted = task.completed || false;

              if (isCompleted) {
                totalCompleted++;

                // Check if completed in period
                const completionDate = task.completionDate;
                if (completionDate) {
                  const completionTime = completionDate.getTime();

                  // Count tasks completed within the period (>= start AND <= now)
                  if (completionTime >= periodStartTime && completionTime <= nowTime) {
                    completedInPeriod++;
                  }
                }
              } else {
                // OMN-254 (OMN-148 drift D5): effective status (the OMN-187
                // predicate) — a DROPPED task, or a task inside a dropped/
                // completed project, is terminal and belongs in neither the
                // available nor the overdue population. totalTasks stays the
                // whole-DB census; completedTasks stays task.completed.
                const status = task.taskStatus;
                if (!isTerminalStatus(status)) {
                  // Check if available (not blocked, not deferred)
                  const blocked = status === Task.Status.Blocked;
                  const deferDate = task.deferDate;
                  const isDeferred = deferDate && deferDate.getTime() > nowTime;

                  const available = !blocked && !isDeferred;

                  if (available) {
                    totalAvailable++;
                  }

                  if (includeTagStats) {
                    (task.tags || []).forEach(tag => {
                      if (!tag.name) return;
                      const path = tagPath(tag);
                      const row = tagStats[path] || (tagStats[path] = { available: 0, remaining: 0 });
                      row.remaining++;
                      if (available) row.available++;
                    });
                  }

                  // Check if overdue (has due date in the past)
                  const dueDate = task.dueDate;
                  if (dueDate && dueDate.getTime() < nowTime) {
                    overdueCount++;
                  }
                }
              }
            } catch (e) {
              // Skip tasks that cause errors
            }
          });

          // Count active projects (always, regardless of includeProjectStats)
          let activeProjectCount = 0;
          flattenedProjects.forEach(project => {
            try {
              if (project.status === Project.Status.Active) {
                activeProjectCount++;
              }
            } catch (e) {
              // Skip projects that cause errors
            }
          });

          // Project statistics
          const projectStats = {};
          if (includeProjectStats) {
            // OMN-270: the root-task count properties are undefined in
            // OmniJS (live-probed 2026-07-16; JXA/AppleScript-only), so the
            // old reads emitted all-zero rows. Do NOT "simplify" back to
            // them. All three counts come from the shared whole-DB pass
            // below (one scope: every non-root descendant) — semantics,
            // failure granularity, and measured cost documented at
            // TASK_COUNTS_BY_PROJECT_PASS_SNIPPET (contracts/ast/types).
            // Yes, this is a SECOND full flattenedTasks pass on top of the
            // overview loop above — deliberate, declined-with-data twice in
            // /code-review of the OMN-270 PR: folding the bucketing into the
            // overview loop would save a measured ~0.6s (2.9k-task DB, vs
            // the operation's ~10s floor) but would fork this script off the
            // shared single-definition snippet, reopening the
            // scope/root-skip/status-set drift class across the three
            // emitters that OMN-270 exists to close. Do not fold without
            // moving ALL THREE call sites to a shared alternative.
            ${TASK_COUNTS_BY_PROJECT_PASS_SNIPPET}

            flattenedProjects.forEach(project => {
              try {
                const projectName = project.name || 'Unnamed Project';
                const projectStatus = project.status;

                // Skip inactive projects unless requested (use enum comparison)
                if (projectStatus !== Project.Status.Active && !includeInactive) {
                  return;
                }

                const counts = taskCountsByProject[project.id.primaryKey] || ${TASK_COUNTS_ZERO_LITERAL};
                const totalTasks = counts.total;
                const completedTasks = counts.completed;
                const availableTasks = counts.available;

                // Check if project had activity in the period
                const completionDate = project.completionDate;
                const modificationDate = project.task.modified; // Project itself has no modified date

                let hadActivity = false;
                if (completionDate && completionDate.getTime() >= periodStartTime) {
                  hadActivity = true;
                } else if (modificationDate && modificationDate.getTime() >= periodStartTime) {
                  hadActivity = true;
                }

                // Rows are keyed by name: an empty project must not replace a namesake's row.
                if (totalTasks > 0 || (hadActivity && !projectStats[projectName])) {
                  projectStats[projectName] = {
                    total: totalTasks,
                    completed: completedTasks,
                    available: availableTasks,
                    // Intentionally a percentage (0-100) string, unlike overview.completionRate which is a 0-1 ratio
                    completionRate: totalTasks > 0 ? (completedTasks / totalTasks * 100).toFixed(1) : '0.0',
                    status: projectStatusString(projectStatus),
                    hadRecentActivity: hadActivity
                  };
                }
              } catch (e) {
                // Skip projects that cause errors
              }
            });
          }

          return JSON.stringify({
            totalTasks: totalTasks,
            totalCompleted: totalCompleted,
            totalAvailable: totalAvailable,
            completedInPeriod: completedInPeriod,
            overdueCount: overdueCount,
            activeProjectCount: activeProjectCount,
            projectStats: projectStats,
            tagStats: tagStats
          });
        })()
      \`;

      // Execute OmniJS script - SINGLE BRIDGE CALL!
      const resultJson = app.evaluateJavascript(statsScript);
      const counts = JSON.parse(resultJson);

      // Calculate summary statistics
      const projectStats = counts.projectStats || {};
      const tagStats = counts.tagStats || {};

      let totalProjects = Object.keys(projectStats).length;
      let activeProjects = counts.activeProjectCount || 0;

      const completionRate = counts.totalTasks > 0 ?
        (counts.totalCompleted / counts.totalTasks).toFixed(4) : '0.0000';

      const daysInPeriod = Math.ceil((nowTime - periodStartTime) / (1000 * 60 * 60 * 24));
      const dailyAverage = round1(counts.completedInPeriod / daysInPeriod);

      // Generate insights
      const insights = [];

      if (counts.completedInPeriod === 0) {
        insights.push("No tasks completed in this period");
      } else if (counts.completedInPeriod < 5) {
        insights.push("Low task completion rate - consider reviewing your workflow");
      } else if (counts.completedInPeriod > 50) {
        insights.push("High productivity! " + counts.completedInPeriod + " tasks completed");
      }

      if (activeProjects > 10) {
        insights.push("Many active projects (" + activeProjects + ") - consider focusing");
      } else if (activeProjects === 0) {
        insights.push("No active projects found");
      }

      if (parseFloat(completionRate) > 0.80) {
        insights.push("Excellent completion rate: " + (parseFloat(completionRate) * 100).toFixed(1) + "%");
      } else if (parseFloat(completionRate) < 0.30) {
        insights.push("Low completion rate - many tasks remain incomplete");
      }

      const endTime = Date.now();

      return JSON.stringify({
        ok: true,
        v: '3',
        data: {
          summary: {
            period: options.period,
            totalProjects: totalProjects,
            activeProjects: activeProjects,
            totalTasks: counts.totalTasks,
            completedTasks: counts.totalCompleted,
            completedInPeriod: counts.completedInPeriod,
            availableTasks: counts.totalAvailable,
            completionRate: parseFloat(completionRate),
            dailyAverage: dailyAverage,
            daysInPeriod: daysInPeriod,
            overdueCount: counts.overdueCount || 0
          },
          projectStats: projectStats,
          tagStats: tagStats,
          insights: insights,
          metadata: {
            generated_at: new Date().toISOString(),
            method: 'omnijs_v3_single_bridge',
            optimization: 'omnijs_v3',
            query_time_ms: endTime - startTime,
            note: 'All statistics calculated in single OmniJS bridge call for maximum performance'
          }
        }
      });

    } catch (error) {
      return JSON.stringify({
        ok: false,
        error: {
          message: 'Failed to get productivity statistics: ' + (error && error.toString ? error.toString() : 'Unknown error'),
          details: error && error.message ? error.message : undefined
        },
        v: '3'
      });
    }
  })();
`;
