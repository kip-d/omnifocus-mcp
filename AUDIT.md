# Audit tracker

Findings from code audits. One numbered sequence across runs; check an item off when it lands, or strike it through with
a reason when it is rejected or won't be done. Future audits dedupe against everything here, including rejected and
won't-do items.

## Audit 2026-09-25 at 31d52e9e

Tools run: `tsc --noEmit` (plus `--noUnusedLocals --noUnusedParameters`, on both `tsconfig.json` and
`tsconfig.test.json`; all clean), ESLint (`src` and `eslint-rules` clean; hits only in `tests/`), knip, jscpd
(`--min-tokens 70`; 4 clones), `vitest run tests/unit --coverage` (192 files, 4059 tests pass; 85.9% lines), git change
coupling (6 months, 307 commits). Unavailable: Stryker (not run by design; no earlier report exists under
`reports/mutation/`). Linear tickets for P0–P2 filed 2026-09-25 as OMN-329..OMN-363 (tag shown per item; P3 items
#53–#70 not ticketed). Deduped against: AUDIT.md (new file), Linear (open OMN issues only), ADRs (none exist),
PATTERNS.md and both ARCHITECTURE.md files.

Scope: six slices (analyze, write, read, core/transport, bridge/cache, test helpers). Every slice's coverage manifest
matches its file list. Every finding below was checked by an independent verifier that was given only the claim and the
citation. Qualifications the verifiers added are folded into the text. The verifier notes are in
`/tmp/audit-31d52e9e/verdicts.md`.

**Dual schema is not a finding.** The hand-written `inputSchema` next to the full Zod schema is recorded as a deliberate
convention: a compact advertisement to save tokens, with complete validation behind it. Items #43 and #50 touch it, and
both keep the advertised JSON byte-for-byte as it is today.

### P0 — broken today

- [x] 1. [OMN-329] `coerceBoolean()` turns `null`, `"null"`, `"unflag"`, `"off"` and every other unrecognized value into
     `true`, because it falls back to `return Boolean(strVal)`. It guards destructive write fields: `flagged: null`
     flags the task, and `clearDueDate: null` clears the due date. A required `coerceBoolean()` field that is missing
     also parses to `true` (`src/tools/schemas/coercion-helpers.ts:15-22`, `coerceBoolean`; used at
     `src/tools/unified/schemas/write-schema.ts:177,212-215,231`). Fix: return the raw value for anything that is not a
     recognized true/false token, so `z.boolean()` rejects it with VALIDATION_ERROR, and pin `null`, `"null"`,
     `"unflag"` and a missing key in a unit test. Related: `coerceNumber()` turns `null`, `""` and `true` into 0 or 1
     (Technique: Substitute Algorithm). Verified: `npx tsx` against `WriteSchema.safeParse` gives
     `{"flagged":null} -> {"flagged":true}` and `{"clearDueDate":null} -> {"clearDueDate":true}`; the independent
     verifier reported HOLDS.
- [x] 2. [OMN-330] A tasks `mode` is silently dropped whenever the filter targets the inbox.
     `const mode = compiled.filters.inInbox ? 'inbox' : compiled.mode`, and `project: null` compiles to `inInbox: true`
     (`QueryCompiler.ts:391-392`). So
     `{mode:'flagged'|'overdue'|'available'|'today'|'upcoming'|'blocked'|'smart_suggest', filters:{project:null}}`
     returns every active inbox task and reports `mode:'inbox'`, and countOnly is wrong the same way. `forecast_past` is
     the one exception: it is dispatched earlier (`src/tools/unified/OmniFocusReadTool.ts:245`, `buildTaskQuery`). Fix:
     keep `compiled.mode` for augmentation and pass the inbox routing to `buildListTasksScriptV4` as its own flag
     (Technique: Split Temporary Variable). Verified: `npx tsx /tmp/audit-31d52e9e/s3/mode-inbox.ts` shows the `flagged`
     predicate is `task.inInbox === true && … && task.project === null`, with no flagged term; the verifier reported
     HOLDS.
- [x] 3. [OMN-331] Project filters ignore `id` everywhere except on the id-lookup fast path. `generateProjectFilterCode`
     emits nothing for `ProjectFilter.id`, and `isEmptyProjectFilter` ignores it. So
     `{type:'projects', filters:{id:'X'}, countOnly:true}` counts **all** projects, because count runs before the id
     short-circuit. And `filters:{status:'active', OR:[{id:'a'},{id:'b'}]}` returns every active project
     (`src/contracts/ast/filter-generator.ts:285-354,359-371`; `src/tools/unified/OmniFocusReadTool.ts:1028-1041`). Fix:
     emit `project.id.primaryKey === ${JSON.stringify(id)}` and include `id` in `isEmptyProjectFilter` (Technique:
     Substitute Algorithm). Verified: the tsx probe gives `predicate: true, isEmptyFilter: true` and
     `(project.status === Project.Status.Active) && ((true) || (true))`; the verifier reported HOLDS.
- [x] 4. [OMN-332] Date-only read filters are parsed as UTC midnight, but writes treat the same string as local time.
     The emitter writes `new Date("2026-03-31")`, which is UTC, while the write path sends the same format through
     `localToUTC` (local time, due 17:00). In US Eastern, `between:["2026-03-01","2026-03-31"]` ends at Mar 30 20:00
     local. That excludes tasks due Mar 31 at 17:00, and `after:"2026-03-31"` includes Mar 30 evening
     (`src/contracts/ast/emitters/omnijs.ts:223-225`, `emitDateComparison`;
     `src/tools/unified/compilers/QueryCompiler.ts:497-542`, `transformDates` passes the string through raw). Fix: parse
     `YYYY-MM-DD[ HH:mm]` as local time in `transformDates`, turn date-only bounds into local-day instants (after means
     start of day, before means end of day), and emit ISO instants (Technique: Replace Data Value with Object).
     Verified: `TZ=America/Detroit node -e` gives `cutoff local: Mon Mar 30 2026 20:00`; the verifier reported HOLDS.
     Unverified at runtime in OmniJS: settled by an integration test with a task due at 17:00 local on the `between` end
     date. `tests/unit/contracts/ast/emitters/omnijs.test.ts:68` currently pins the raw form.
- [x] 5. [OMN-333] A batch reports `success: true` when an update, complete or delete inside it fails. Handlers
     **return** `createErrorResponseV2` on script failure rather than throwing, and `runBatchFollowupPhases` pushes the
     returned value into `results.updated/completed/deleted`. Only a `catch` records into `results.errors`. The
     consequences:
     - Top-level `success: results.errors.length === 0` stays true.
     - `stopOnError` never halts.
     - `summary` counts the failure as done.
     - `extractOperationResult` drops the error message and emits `id:'unknown'`. It does the same for every successful
       project row, because it only reads `data.task`. Each failed row's own `success:false` survives
       (`src/tools/unified/OmniFocusWriteTool.ts:1582-1583,1535,1586`, `runBatchFollowupPhases`;
       `src/tools/unified/batch-response-flatten.ts:163-170`, `extractOperationResult`). Fix: treat a returned
       `success === false` as a failure at the one push site (record the phase, id and message in `errors`, and honor
       `stopOnError`), and teach `extractOperationResult` to read `data.project` and `error.message` (Technique:
       Consolidate Conditional Expression). Verified: `npx tsx /tmp/audit-31d52e9e/s2-flatten.ts` gives
       `{"topLevelSuccess":true,"flat":[{"operation":"update","success":false,"id":"unknown"}]}`; the verifier reported
       HOLDS.
- [x] 6. [OMN-334] `task_velocity` splices `scope.dateRange.start/end` raw into the nested OmniJS program, for example
     `new Date('${startDateStr}T00:00:00')`. `VelocityScopeSchema` accepts any string, so a `'` rewrites the program
     inside OmniFocus. The documented `YYYY-MM-DD HH:mm` form, or any ISO datetime, becomes `Invalid Date`: then
     `numIntervals` is NaN, and the op returns `success` with every count at 0
     (`src/omnifocus/scripts/analytics/task-velocity-v3.ts:29-30,39-40,180-181`, `TASK_VELOCITY_SCRIPT_V3`;
     `src/tools/unified/schemas/analyze-schema.ts:24-33`, `VelocityScopeSchema`). Fix: add a `^\d{4}-\d{2}-\d{2}$` regex
     in the Zod schema, mirror it in the inputSchema description, and pass the values into the inner program as
     `JSON.stringify` literals (Technique: Introduce Assertion). Verified:
     `npx tsx /tmp/audit-31d52e9e/s1-velocity-probe.ts` gives `schema accepts injected start: true` and
     `HH:mm form -> Invalid Date`; `node -e` shows NaN intervals; the verifier reported HOLDS. See also #43.

### P1 — misleading today

- [x] 7. [OMN-332] Date filter strings are the one read-side value that reaches generated OmniJS without
     `JSON.stringify`: `` `${accessor} ${operator} new Date("${dateStr}")` ``. `DateFilterSchema` is a bare
     `z.string()`, so `dueDate:{before:'2026-01-01") || true || ("'}` passes validation and turns the clause into
     `… || true`, inside a tool marked `readOnlyHint: true` (`src/contracts/ast/emitters/omnijs.ts:224`,
     `emitDateComparison`; `src/tools/unified/schemas/read-schema.ts:12-16`, `DateFilterSchema`). Fix:
     `new Date(${JSON.stringify(v)})` plus a format refinement, which falls out of #4 (Technique: Introduce Assertion).
     Verified: tsx probe `/tmp/audit-31d52e9e/s3/date-chain.ts`; fuzzing 10 hostile values across every other filter
     channel produced valid scripts; the verifier reported HOLDS.
- [x] 8. [OMN-335] Three task paths sort or score only a page that was already capped in database order, while reporting
     `sort_applied: true`:
     - `buildInboxScript`, used by every `project:null` or `inInbox` read, stops at `limit` with no in-script sort, and
       the tool sorts that page afterwards.
     - `smart_suggest` scores only the first `limit` rows.
     - Mode default sorts (overdue/upcoming/today) run after the cap. So "top N by X" returns the wrong N
       (`src/contracts/ast/script-builder.ts:769-859`, `buildInboxScript`;
       `src/tools/unified/OmniFocusReadTool.ts:290-307,597-611`; `src/tools/tasks/task-query-pipeline.ts:400-449`,
       `scoreForSmartSuggest`). Fix: route inbox reads through `buildFilteredTasksScript`, which already sorts before it
       slices, and push mode default sorts and smart_suggest pre-selection into the script (Technique: Substitute
       Algorithm). Verified: tsx probe `/tmp/audit-31d52e9e/s3/inbox-sort.ts` gives
       `inbox | in-script sort: false | caps in loop: true`; the verifier reported HOLDS. OMN-305 (sort key vs `fields`)
       is a different bug; its fix would not fix this. Status 2026-10-21: fixed across three slices — mode default
       sorts + raw-value comparator (PR #301), inbox sort-before-slice (PR #306), and smart_suggest's two-phase
       screen-then-judge (this PR): phase 1 screens the whole actionable population (uncapped, slim projection), scores
       it in TS, then phase 2 fetches full rows for the top N by id. All three paths now sort/score the population, not
       a pre-capped page.
- [x] 9. [OMN-336] `bulk_delete` of tasks runs only `cache.clear('tasks')`, a category no reader uses. Single delete
     invalidates analytics, projects and tags. After a bulk delete, `productivity_stats`, `overdue_analysis` and
     `workflow_analysis` serve pre-delete numbers for up to 1 h, and `projects includeStats` counts stay stale for up to
     5 min (`src/tools/unified/OmniFocusWriteTool.ts:1071`, `handleBulkDeleteTasks`, vs `:976-982`). Fix: one
     `invalidateAfterTaskDelete()` shared by both paths (Technique: Extract Function). Verified: read;
     `tests/unit/tools/unified/OmniFocusWriteTool.test.ts:601` pins only `clear('tasks')`; two slices found this
     independently, and the verifier reported HOLDS.
- [x] 10. [OMN-336] No `omnifocus_write` path invalidates the `reviews` cache (3-min TTL). The only
      `invalidate('reviews')` calls are in the analyze tool's own review writes
      (`OmniFocusAnalyzeTool.ts:3794,3834,3902`), and `CacheManager.refreshForWorkflow` has no callers. Completing,
      dropping or deleting a project, or changing its `reviewInterval`, through `omnifocus_write` leaves it listed by
      `manage_reviews list_for_review` (`src/tools/unified/OmniFocusWriteTool.ts:1267,1310,1344,1448`; reader
      `OmniFocusAnalyzeTool.ts:3636-3638`). Fix: clear `reviews` inside `CacheManager.invalidateProject`, which every
      project write already calls (Technique: Move Function). Verified: read and grep; the verifier reported HOLDS.
- [x] 11. [OMN-337] `system` diagnostics reports `health: 'healthy'` for the failures it exists to catch.
      `spawnDiagnostic` resolves any parsed JSON, including its own `{error:true,…}` "no document" and catch payloads,
      and SystemTool marks every non-throwing test `success:true`. The wrapper also embeds the script as
      `(() => { ${script} })()`, so an IIFE-expression script such as `buildListTasksScriptV4`'s yields `undefined`, and
      the result is still marked success (`src/omnifocus/DiagnosticOmniAutomation.ts:124,178-183,189-191,224-229`;
      `src/tools/system/SystemTool.ts:230-234,293-297,355-359,427-431,453-457,473-479`). Fix: run results through
      `detectKnownErrorShape` and mark those tests failed, and `return` the embedded script's value (Technique:
      Substitute Algorithm). Verified: a tsx/node eval of the wrapper gives `result undefined`, top-level keys
      `['diagnostics']`; the verifier reported HOLDS. `tests/unit/tools/system-v2.test.ts:145-160` mocks around it.
- [x] 12. [OMN-338] The `pattern_analysis` scan (`fetchSlimmedData`) passes project root rows and dropped tasks to every
      task detector. Its task loop skips only `completed`, although the uncapped pass in the same function skips roots.
      The detectors inherit it:
      - `analyzeDeadlines` counts overdue projects and dropped tasks.
      - `clarify_candidates` lists project names.
      - WIP counts include each project's root.
      - waiting-for and bunching include dropped tasks. (`src/tools/unified/OmniFocusAnalyzeTool.ts:1470-1519`,
        `fetchSlimmedData`; detectors at 1357, 2085, 2187;
        `src/omnifocus/scripts/analytics/clarify-candidates-analyzer.ts:135`;
        `src/omnifocus/scripts/analytics/due-date-bunching-analyzer.ts:30`). Fix: at the scan, skip `task.project` rows,
        and skip `Task.Status.Dropped` unless `includeCompleted` is set (Technique: Consolidate Duplicate Conditional
        Fragments). Verified: independent read; the verifier reported HOLDS. Unverified at runtime: a text-assertion
        unit test on the emitted program, plus a live check that no `clarify_candidates` id is a project id.
- [x] 13. [OMN-339] `workflow_analysis` counts dropped tasks, and tasks in dropped projects, as overdue, because its
      test is `dueDate && !completed`. That inflates `overdueTasks`, `overduePercentage`, `timeBuckets` and each
      project's `overdueRate`. It bypasses the `TERMINAL_STATUS_HELPER` that `productivity_stats` and `overdue_analysis`
      use, so the two ops disagree on "overdue" for the same database
      (`src/omnifocus/scripts/analytics/workflow-analysis-v3.ts:187,227-246,279-289`, `WORKFLOW_ANALYSIS_V3`). Fix:
      splice `TERMINAL_STATUS_HELPER` and gate on `!isTerminalStatus(task.taskStatus)` (Technique: Substitute
      Algorithm). Verified: read and grep; the verifier reported HOLDS. Note for OMN-110: an oracle that preserves
      current behavior would pin this bug.
- [x] 14. [OMN-340] `overdue_analysis` builds `groupedAnalysis[*].count` and project-bottleneck counts from a sample
      capped at 100 and collected in database order (not the most overdue), while `summary.totalOverdue` is uncapped.
      The key findings ("critical: N", "Most overdue in X (n)") present sample counts as totals. The script's
      `tasksAnalyzed` is dropped by the handler
      (`src/omnifocus/scripts/analytics/analyze-overdue-v3.ts:185-186,331-350`;
      `src/tools/unified/OmniFocusAnalyzeTool.ts:967,1047-1054,1129-1137`). Fix: count urgency buckets and per-project
      totals uncapped in the script, cap only the task arrays, and surface `tasks_detailed`/`detail_capped` (Technique:
      Separate Query from Modifier). Verified: read; the verifier reported HOLDS. Unverified at runtime: a unit test
      with 150 mocked overdue rows asserting that the bucket counts sum to `totalOverdue`. Status 2026-10-21: fixed
      across OMN-340's three slices — overdue_analysis counts the whole population and caps only the detail (PR #302,
      slice 1), list_for_review sorts before the cap with a true `total_found` (PR #307, slice 2), and
      pattern_analysis's budget now counts admitted rows with an honest `coverage` block (this PR, slice 3). All three
      share `buildCoverage` (`src/tools/unified/coverage.ts`).
- [x] 15. [OMN-341] `recurring_tasks {operation:'patterns'}` discards the script's computed `patterns[]` and ships
      placeholders (`patterns: {}`, `recurringTasks: []`, `byFrequency: {}`). Its project insight reads `.count`, but
      the script emits `recurringCount`, so it renders "Project X has the most recurring tasks (undefined)". The unit
      mock (`OmniFocusAnalyzeTool.test.ts:1035`) uses a shape the strict schema rejects, so it pins the bug
      (`src/tools/unified/OmniFocusAnalyzeTool.ts:2686-2693,2741-2744`;
      `src/omnifocus/scripts/recurring/get-recurring-patterns.ts:229-235`). Fix: pass `patterns` through, delete the
      placeholders, read `recurringCount` via `z.infer<typeof RecurringPatternsSchema>`, and bump the
      `recurring_patterns_` cache key (Technique: Remove Dead Code). Verified: read against
      `src/omnifocus/response-schemas/read.ts:548-576`; the verifier reported HOLDS.
- [x] 16. [OMN-342] `parse_meeting_notes` (text mode) silently drops `* ` bullets. `isNonActionable` matches `/^\*+\s/`
      before `isListItem`, which treats `*` as a bullet, so "\* Call Sarah" lands in neither `tasks` nor `unparsed`.
      That breaks the OMN-123 contract that nothing silently vanishes
      (`src/tools/unified/OmniFocusAnalyzeTool.ts:3243,3367-3376`, `isNonActionable`; `:3303`, `isListItem`). Fix:
      delete the `/^\*+\s/` pattern, since headings are already covered by `/^#+\s/` (Technique: Remove Dead Code).
      Verified: `node -e` with the verbatim regexes; the verifier reported HOLDS.
- [x] 17. [OMN-343] Task `update` accepts inputs and silently skips them while still reporting success:
      - The update date fields have no `DATE_REGEX` (create has it), and `sanitizeDateField` swallows the `localToUTC`
        throw.
      - `folder`, `reviewInterval` and `status: 'active'|'on_hold'` are accepted but not forwarded.
      - When nothing survives, the response is success with `updated:false`. The same bad date on project update throws,
        so the two targets disagree. Create is the same class: task create ignores `folder/status/reviewInterval`, and
        project create ignores `project/parentTaskId/estimatedMinutes/repetitionRule`. `RepetitionRule.endDate` is an
        unvalidated `z.string()` that is spliced into the RRULE
        (`src/tools/unified/schemas/write-schema.ts:46,174-176,209-235`;
        `src/tools/unified/utils/task-sanitizer.ts:41-48,129-132`;
        `src/tools/unified/OmniFocusWriteTool.ts:439-451,716-723,1234-1246,1428`;
        `src/contracts/ast/mutation/repetition.ts:50`). Fix: add `DATE_REGEX` to the update dates and `endDate`, and
        reject target-mismatched fields, either with per-target schema members or a refine that fails loudly (convention
        12). Needs a decision (Technique: Replace Conditional with Polymorphism). Verified:
        `s2-batchmax.ts`/`s2-sanit.ts` give `sanitizeTaskUpdates({status:'on_hold',folder:'X',reviewInterval:7}) -> {}`;
        the verifier reported MOSTLY HOLDS (`completed`/`dropped` status is forwarded). `task-sanitizer.test.ts:100-106`
        pins the silent date drop. Status 2026-10-21: fixed across PR #303 (slice 1, dates/endDate/unit) and PR #308
        (slice 2, target-mismatch rejection + sanitizer shrink).
- [x] 18. [OMN-344] `tag_manage merge` with `targetTag === tagName` removes the tag from every task, deletes it, and
      reports "merged". Source and target resolve to the same tag, `mergeRetag` skips the re-add because `_hasTgt` is
      true, and then `deleteObject(_src)` runs. Neither the schema nor `validateTagManageParams` rejects it
      (`src/contracts/ast/mutation/defs.ts:1233-1275`, `buildMergeTagsProgram`;
      `src/tools/unified/OmniFocusWriteTool.ts:2332-2380`). Fix: reject `tagName === targetTag`, and a target that
      descends from the source, at the tool (Technique: Introduce Assertion). Verified: tsx
      `/tmp/audit-31d52e9e/s2-merge.ts` shows both refs resolving via the same `find`; the verifier reported HOLDS.
      Unverified at runtime: the descendant-cascade variant (settled by a tag-paths integration test).
- [x] 19. [OMN-345] An explicit `returnMapping: false` breaks same-batch tempId references. `executeBatchCreates`
      attaches `mapping` only when `returnMapping` is set, and the follow-up phases resolve ids only through that
      mapping. So an update with `id:'t1'` sends the raw tempId, gets "not found", and #5 then reports it as success
      (`src/tools/unified/OmniFocusWriteTool.ts:1581,1670,1735-1737,1909-1911`). Fix: always carry
      `resolver.getMappings()` internally, and apply `returnMapping` only to the response (Technique: Separate Query
      from Modifier). Verified: read; the verifier reported HOLDS (the default is `true`). Unverified at runtime: a unit
      test with `returnMapping:false`, a create `t1` and an update `t1`. Status 2026-09-28: since item #5 (PR #282) the
      miss is reported as a failed row naming `t1`, no longer as success. The mapping itself is still not carried, so
      this item stays open.
- [x] 20. [OMN-346] The `omnifocus_write` description states three things the code does not do:
      - "planned=8am", but `localToUTC` uses 12:00.
      - "Batch supports up to 100 operations", but `operations` has no min or max; 0, 101 and 500 all parse.
      - The bulk-delete dry-run note says invalid ids "fail silently", but execution reports a per-item "Task not
        found". (`src/tools/unified/OmniFocusWriteTool.ts:200,208,2617`; `src/utils/timezone.ts:106-108`;
        `src/tools/unified/schemas/write-schema.ts:351`; `src/contracts/ast/mutation/emitter.ts:345-347`). Fix: correct
        the text, and add `.min(1).max(100)` to `operations` in both schemas (Technique: Rename Method, i.e. make the
        text true). Verified: `TZ=America/Detroit npx tsx s2-tz.ts` gives `local hour = 12`; the `safeParse` probes
        accept 0 and 150 operations; the verifier reported HOLDS.
- [x] 21. [OMN-347] In HTTP mode, a POST with an unknown or expired `mcp-session-id` creates a new, uninitialized
      session (a full `Server` with all tools registered) instead of returning 404. The SDK then answers 400 "Server not
      initialized", which clients don't treat as a signal to re-initialize, so they never recover after the 30-min idle
      cleanup. Each such POST leaks another session until timeout. GET and DELETE already return 404
      (`src/http-server.ts:253-261`, `handleMcpPostRequest`). Fix: create a session only when there is no id **and** the
      body `isInitializeRequest`; return 404 for an unknown id (Technique: Consolidate Conditional Expression).
      Verified: read, plus SDK `webStandardStreamableHttp.js:578`; the verifier reported HOLDS. Unverified at runtime: a
      unit test driving `handleRequest` with an unknown id that asserts 404 and `getSessionCount()===0`.
- [x] 22. [OMN-348] The logger drops the context arguments its callers pass. `info`/`warn` discard `...args`, and
      `error` keeps only an `Error`'s `.message` unless `STRUCTURED_LOGGING=true`. So
      `uncaughtException`/`unhandledRejection` log only their headline, with no stack or reason, and about 50
      `logger.*('…', {…})` sites lose their payload (`src/utils/logger.ts:129-157`, `createLogger`;
      `src/index.ts:31-44`). The info-level drop is test-pinned as deliberate (`tests/unit/utils/logger.test.ts:25-32`).
      Fix: have `error`/`warn` append `redactArgs(args)`, which already scrubs names and notes, or format at the call
      sites. Needs a decision: privacy vs debuggability (Technique: Change Function Declaration). Verified: tsx against
      `createLogger` prints `[ERROR] [server] Uncaught exception (server continuing):` with nothing after it; the
      verifier reported HOLDS.

### P2 — inconsistent or costly to change

- [x] 23. [OMN-336] Remaining write→stale-read cache paths, beyond #9 and #10:
      - Single-item project update calls only `invalidateProject`, so a status change to done or dropped leaves
        `analytics` stale for 1 h, and tags created by `tags/addTags` leave `tags` stale for 10 min. The batch route
        does invalidate analytics.
      - Project create invalidates only `projects`.
      - Task complete, and task update without a string `project` (including a move to inbox), never invalidate
        `projects`, so `includeStats` `taskCounts`/`nextTask` stay stale for 5 min.
      - `tag_manage` rename/delete/merge leaves project rows with old tag names, and analytics tag stats stale.
        (`src/tools/unified/OmniFocusWriteTool.ts:818-824,916-920,1267,1448,2449-2455`;
        `src/cache/CacheManager.ts:260-355`). Fix: one declarative write-to-category map used by every handler. Needs a
        decision: invalidate projects on every task write, or stop caching `includeStats` rows (Technique: Consolidate
        Duplicate Conditional Fragments). Verified: read; the verifier reported HOLDS.
- [ ] 24. [OMN-349] `CacheWarmer` fills entries that no reader ever hits, while every tool call waits for it behind the
      OMN-228 startup gate:
      - The `tasks:*` entries: no tool reads that category.
      - `tasks:perspectives_list`: the perspectives path doesn't cache.
      - `projects:projects_active`: the reader key is `projects_list_{json}`, and the shape differs (array vs
        `{projects,totalMatched}`).
      - The warmed tags key has a 4th flag of `false`; the reader's is `true`, and it stores a full response.
        (`src/cache/CacheWarmer.ts:194-200,229,303,370`; readers `src/tools/unified/OmniFocusReadTool.ts:1065,1240`).
        Fix: delete the MCP-cache population (`CacheWarmer`, `warm-task-caches.ts`, `warm-projects-cache.ts`, plus
        `CacheManager`'s `tasks` category, `invalidateTaskQueries`, `refreshForWorkflow` and `warm`), or keep one cheap
        OmniFocus-side warm probe if the app warm-up is the real value. Needs a decision (Technique: Remove Dead Code).
        Verified: grep of every `cache.get` in `src`; two slices found this independently, and the verifier reported
        HOLDS.
- [ ] 25. [OMN-350] `productivity_stats.tagStats` is probably always `{}`. The script reads `tag.availableTaskCount` and
      `tag.remainingTaskCount` inside OmniJS, but these are declared only in the hand-written
      `OmniFocus-extensions.d.ts:49,55` (JXA-probed), not on `Tag` in the vendor 4.9 export. The analogous project
      `*Count` properties were live-probed as undefined in OmniJS. `|| 0` masks the miss
      (`src/omnifocus/scripts/analytics/productivity-stats-v3.ts:240-249`). Fix: use `tag.availableTasks.length` and
      `tag.remainingTasks.length` (Technique: Substitute Algorithm). Needs verification: the verifier reported
      UNCERTAIN, so this was demoted from P1. Unverified at runtime: settled by a live `/verify` of `productivity_stats`
      checking that `stats.tagStats` is non-empty.
- [x] 26. [OMN-351] Analyze date keys use UTC calendar dates, so local-evening results shift by one day.
      - The `task_velocity` default window is `toISOString().split('T')[0]`, which the script parses as local midnight.
        In US evenings the window slides one day forward, and it is part of the cache key.
      - Due-date bunching keys are cut from `toISOString()`, so a 17:00 PDT due date buckets onto the next day.
        (`src/tools/unified/OmniFocusAnalyzeTool.ts:786-790,2104`;
        `src/omnifocus/scripts/analytics/due-date-bunching-analyzer.ts:36`). Fix: one shared local `YYYY-MM-DD`
        formatter (Technique: Extract Function). Verified: `TZ=America/New_York` and `TZ=America/Los_Angeles` `node -e`
        probes; the verifier reported HOLDS. Status 2026-09-28: the `task_velocity` bullet landed with item #6 (PR
        #281), which also added the shared formatter (`formatLocalDay` in `src/utils/timezone.ts`). The
        due-date-bunching bullet is still open.
- [x] 27. [OMN-340] Analyze ops cap or truncate silently in three places:
      - `pattern_analysis` scans `Math.min(flattenedTasks.length, 3000)` **raw** rows, with completed, dropped and root
        rows using up the budget, and no capped flag.
      - `list_for_review` stops at 100 in database order and sorts afterwards, so the most overdue reviews can be
        dropped, and `review_summary` counts the truncated list.
      - The script-side `tasksAnalyzed` from #14 is never surfaced.
        (`src/tools/unified/OmniFocusAnalyzeTool.ts:1173,1437-1473,1316-1323,3635-3744`;
        `src/omnifocus/scripts/reviews/projects-for-review.ts:51,108-109,176-180`). Fix: count admitted rows against the
        cap, collect then sort then slice, and emit `capped`/`scanned_total` the way `clarify_candidates` does
        (Technique: Split Loop). Verified: read; the verifier reported HOLDS. Status 2026-10-21: all three fixed —
        `list_for_review` sorts before the cap with a true `total_found` and full-population `review_summary` (PR #307,
        slice 2); `pattern_analysis`'s scan now counts the budget against ADMITTED rows (not raw rows walked), keeps
        counting the true admissible population past the budget for an honest `coverage.total`, and surfaces
        `coverage.scanned_total` (PR #312, slice 3). The same walk now also computes each project's
        `availableTaskCount`, so `taskStatus` is read once per row across the whole database instead of in two passes.
        The per-detector `isLiveTask` guard stays: the scan admits terminal rows when `include_completed` is true.
- [ ] 28. [OMN-352] Analytics aggregates are keyed by project **name**, and OmniFocus allows duplicate names:
      - `productivity_stats.projectStats[name]` overwrites, so one project's stats are lost.
      - The workflow and overdue maps merge same-named projects.
      - Overdue bottlenecks drop a real project named "Inbox".
        (`src/omnifocus/scripts/analytics/productivity-stats-v3.ts:191,216`;
        `src/omnifocus/scripts/analytics/workflow-analysis-v3.ts:253,293-336`;
        `src/omnifocus/scripts/analytics/analyze-overdue-v3.ts:81,197-198`;
        `src/omnifocus/scripts/recurring/get-recurring-patterns.ts:199-210`). Fix: key by `project.id.primaryKey` and
        carry `name`, with cache-key bumps. This is a wire change, so it needs a decision (Technique: Replace Data Value
        with Object). Verified: read; the verifier reported HOLDS.
- [ ] 29. [OMN-353] `productivity_stats` ships hardcoded placeholders `stats.daily: []` and `stats.weekly: {}` that
      nothing computes. This is the class OMN-289 deleted from `task_velocity`. `wip_limits` passes `sequential: false`
      for every project although the scan fills `ProjectData.sequential`, so the analyzer's sequential branch is dead
      and the reported field is fabricated; the numeric effect may be small, because blocked tasks are already excluded
      (`src/tools/unified/OmniFocusAnalyzeTool.ts:571-572,1356`;
      `src/omnifocus/scripts/analytics/wip-limits-analyzer.ts:52-58`). Fix: delete the placeholders (bump to
      `productivity_v4_`), and pass `project.sequential === true` (Technique: Remove Dead Code / Replace Magic Literal).
      Verified: read and grep; the verifier reported HOLDS.
- [ ] 30. [OMN-354] Tasks `id` combined with other filters behaves three ways:
      - The row path ignores the other filters and returns the task, even when it is completed.
      - countOnly ANDs the other filters with the completed/dropped defaults, so the count can be 0 for the row
        returned.
      - Projects reject `id` plus anything else loudly. (`src/tools/unified/OmniFocusReadTool.ts:555-562`;
        `src/contracts/ast/script-builder.ts:881,1803-1855`;
        `src/tools/unified/compilers/transform-project-filters.ts:148-154`). Fix: apply the projects exclusivity rule in
        `QueryCompiler`. Needs a decision: reject or ignore, but do it consistently (Technique: Introduce Assertion).
        Verified: tsx probe `/tmp/audit-31d52e9e/s3/id-paths.ts`; the verifier reported HOLDS.
- [ ] 31. [OMN-354] `limit`/`offset` mean different things per query type. Perspectives accept both, and the handler
      never reads them, so results are silently unpaginated. Defaults are 25 for tasks and projects, 100 for folders,
      and unbounded for tags, while the description says "default limit: 25"
      (`src/tools/unified/OmniFocusReadTool.ts:244,378,1014,1231-1235,1314-1368,1408`;
      `src/tools/unified/schemas/read-schema.ts:350-355`). Fix: omit `limit`/`offset` from `PerspectiveQuerySchema` and
      from the inputSchema variant, and state the per-type defaults (Technique: Remove Parameter). Verified: tsx parse
      and compile, plus read; the verifier reported HOLDS.
- [ ] 32. [OMN-354] `filters.folder` means a `:`/`/` subtree path with NOT_FOUND on tasks and projects, but a
      direct-parent **name substring** with no NOT_FOUND on folders queries. So `folder:"Personal/Bills"`, copied from a
      folders result, silently returns nothing (`src/tools/unified/compilers/reject-filters.ts:153-159`,
      `transformFolderFilters`; `src/contracts/ast/filter-generator.ts:441-443`). Fix: reuse `parseFolderFilterPath` /
      `emitFolderChainPredicate` against `folder.parent`. Needs a decision, because the current behavior is described
      (Technique: Substitute Algorithm). Verified: tsx probe; the verifier reported HOLDS.
- [ ] 33. [OMN-354] A bare projects query (`filters:{}`) returns done and dropped projects, while bare tasks queries
      exclude completed and dropped. This is test-pinned as "bare browse unchanged"
      (`transform-project-filters.test.ts:106`) but undocumented in the tool description
      (`src/tools/unified/compilers/transform-project-filters.ts:160-161,228-248`). Fix: default to
      `status:['active','onHold']`, or document the asymmetry. Needs a decision (Technique: Introduce Assertion).
      Verified: tsx `transformProjectFilters({}) -> {}`; the verifier reported HOLDS.
- [ ] 34. [OMN-355] `createTaskResponseV2` computes the summary (`key_insights`, `preview`, breakdown) over the full
      list **before** `truncateResponse` halves it. The summary then headlines overdue tasks and preview ids that are
      not in `data.tasks`, and no next offset is emitted, so a caller paging `offset += limit` skips the dropped half
      (`src/utils/response-format.ts:710-753`). Fix: truncate first, then summarize, and emit
      `next_offset = offset + returned_count` (Technique: Slide Statements). Verified: a tsx probe with 200 tasks gives
      `preview [t153,t162,t171] inData [false,false,false]`; the verifier reported HOLDS.
- [x] 35. [OMN-347] HTTP shutdown and pending-operation tracking diverge from stdio:
      - `new SessionManager()` calls `setPendingOperationsTracker` with its own private set, replacing the tracker from
        `index.ts:60`. From then on, osascript and tool promises go into a set nothing drains.
      - HTTP `gracefulShutdown` awaits no pending operations, and has no `exitCommitted` guard or bounded force-exit.
      - `stop()` runs before `closeAllSessions()`, so an open SSE GET can block shutdown.
      - The `new Server({…},{capabilities})` construction is copied in two places.
        (`src/session-manager.ts:44-50,105-119`; `src/index.ts:60,186-200,401-422`). Fix: pass one tracker into
        `SessionManager`, share a `drainAndExit()` between modes, close sessions first, and extract `createMcpServer()`
        (Technique: Extract Function). Verified: read; the verifier reported HOLDS. Unverified at runtime: a unit test
        asserting the tracker survives `SessionManager` construction.
- [ ] 36. [OMN-356] HTTP transport defaults contradict the MCP transport-security guidance:
      - The default bind is `0.0.0.0`, and auth is optional.
      - No `allowedHosts`/`allowedOrigins`/DNS-rebinding protection is configured (the SDK default is off), and CORS
        answers `*`.
      - `GET /sessions` returns every live session id, and it is open when no token is set.
      - The token comparison uses `===`. HTTP mode is off by default (`src/utils/cli.ts:19,21,106-112`;
        `src/session-manager.ts:91-100,283,289-303`; `src/http-server.ts:167-176,380-398`). Fix: default the host to
        `127.0.0.1`, enable DNS-rebinding protection, return a count rather than ids, and use `crypto.timingSafeEqual`.
        Needs a decision (Technique: Introduce Parameter Object for the security options). Verified: read, plus SDK
        `webStandardStreamableHttp.js:70`; the verifier reported HOLDS.
- [x] 37. [OMN-348] `.finally()` derived promises are never handled, so rejections surface as spurious "Unhandled
      promise rejection" logs, with no reason attached (see #22). At the OmniAutomation layer this fires for every
      rejected script promise. At the tool layer it fires for thrown errors (Zod VALIDATION_ERROR and McpError);
      returned error envelopes don't trigger it (`src/omnifocus/OmniAutomation.ts:151-155`;
      `src/tools/index.ts:182-185`). Fix: `p.then(cleanup, cleanup)` (Technique: Substitute Algorithm). Verified:
      `node -e` gives `caller handled: tool failed` followed by `UNHANDLED: tool failed`; the verifier reported PARTLY
      HOLDS, and the scope is reworded to match.
- [x] 38. [OMN-357] MCP `prompts/get` arguments are strings (SDK `types.js:990`, `z.record(z.string(), z.string())`),
      but seven prompt flags compare against boolean literals:
      - `eisenhower-matrix.ts:27-29`
      - `InboxProcessingPrompt.ts:34-36`
      - `WeeklyReviewPrompt.ts:29` So `"true"` never enables an opt-in flag, `"false"` never disables a default-on one,
        and `InboxProcessingPrompt`'s `quick_mode` branch (`:38-75`) is unreachable (all in `src/prompts/gtd/`). Fix:
        one `parsePromptBool(raw, default)` in `src/prompts/base.ts` that throws `PromptArgumentError` on bad input, the
        way `GuidedReviewPrompt.parseMode` already does (Technique: Extract Function). Verified: read, plus the SDK
        schema; the verifier reported HOLDS.
- [ ] 39. [OMN-358] `system` accepts inputs it ignores, and reports a wrong TTL:
      - `testScript` is advertised as "Optional custom script to test" and accepts any string, but only `'list_tasks'`
        has an effect; anything else is only echoed back.
      - Cache stats hardcode `tasks: '30 seconds TTL'`, while `CacheManager` uses 300 s.
        (`src/tools/system/SystemTool.ts:32-36,131-134,442,474,580`; `src/cache/CacheManager.ts:21`). Fix: make
        `testScript` `z.enum(['list_tasks'])` in both schemas, and render the TTLs from `CacheManager` config
        (Technique: Replace Magic Literal). Verified: read; the verifier reported HOLDS.
- [x] 40. [OMN-359] A thrown non-Zod, non-McpError error writes **two** failure-log entries: `handleExecuteError` logs,
      then `handleErrorV2` logs again with `inputArgs: {}`. The weekly diagnose-failures job therefore double-counts
      thrown failures, and half the entries have no inputs (`src/tools/base.ts:245,248,615`). Fix: skip the second log
      on this path (Technique: Remove Duplicate). Verified: read; the verifier reported HOLDS.
      `tests/unit/tools/base-failure-routing.test.ts:187-202` counts metrics, not log writes.
- [x] 41. [OMN-342] `parse_meeting_notes` date suggestions compute wrong absolute dates:
      - `getEndOfMonth` runs `setMonth(+1)` before `setDate(0)`, so on the 29th–31st, when the next month is shorter,
        "end of month" and "next month" overflow (Jan 31 gives Feb 28 and Mar 31).
      - Month-name and slash dates always use the current year, even when that date has passed.
      - The slash regex matches fractions: "Buy 1/2 gallon milk" gets a due date of Jan 2.
        (`src/tools/capture/date-extraction.ts:222-227,244-245,276-277`; consumed at `OmniFocusAnalyzeTool.ts:3447`).
        Fix: `new Date(y, m+1, 0)`, roll to next year when the date is in the past, and require date context for slash
        dates (Technique: Substitute Algorithm). Verified: tsx with a pinned clock; the verifier reported HOLDS. These
        are arithmetic bugs, distinct from the tracked relative-date resolution item.
- [x] 42. [OMN-345] Atomic batch rollback deletes in reverse **input** order, not reverse creation order, despite the
      docstring "children first". With the default `createSequentially:true`, a child listed before its parent gets its
      parent deleted first. The child then returns "not found", and the response falsely reports `rolledBack:'partial'`
      plus an ORPHANED error (`src/tools/unified/OmniFocusWriteTool.ts:1838-1843,2284-2299`;
      `src/tools/unified/utils/tempid-resolver.ts:95-109`). Fix: iterate the creation order in reverse (Technique:
      Substitute Algorithm). Verified: tsx with the real `DependencyGraph`/`TempIdResolver` gives
      `rollback delete order [ 'p', 'c' ]`; the verifier reported HOLDS. Unverified at runtime: the cascade-delete step
      (settled by an integration test with `atomicOperation:true`).
- [x] 43. [OMN-334] `OmniAutomation.buildScript` substitutes values with a **string** replacement, so `$&`, `` $` ``,
      `$'` and `$$` inside a JSON-serialized value are expanded as replacement patterns: `a$$b` becomes `a$b`, and
      `x$'y` splices template text into the literal. `task_velocity`'s `dateRange` (#6) is the only caller that passes
      user strings today (`src/omnifocus/OmniAutomation.ts:322-337`, `buildScript`). Fix:
      `script.replace(re, () => replacement)` (Technique: Substitute Algorithm). Verified: the `node -e` probe
      reproduces all four cases; the verifier reported HOLDS.
- [x] 44. [OMN-359] An osascript killed by the spawn timeout rejects with "Script execution failed with code null",
      because the `close` handler ignores `signal`. It is then classified INTERNAL_ERROR (via `executeJson`) or
      OMNIFOCUS_ERROR (if thrown), never SCRIPT_TIMEOUT. Callers lose the timeout advice, and diagnose-failures'
      `IGNORE_SET` never filters these (`src/omnifocus/OmniAutomation.ts:185-196`;
      `src/omnifocus/DiagnosticOmniAutomation.ts:77-89`; `src/diagnostics/clustering.ts:68-74`). Fix: read
      `(code, signal)` and emit a "timed out" message (Technique: Replace Magic Literal). Verified: tsx
      `categorizeError`; the verifier reported PARTLY HOLDS on the category. Unverified at runtime: an
      `OmniAutomation.test.ts` case that emits `close(null,'SIGTERM')`.
- [ ] 45. [OMN-360] The dual-schema drift check compares only top-level properties under the wrapper key, so it cannot
      see drift in the parts that matter most. Nested `filters`/`data`/`changes` collapse to `{type:'object'}`,
      one-sided enums are skipped, and types are never compared. Enum drift in `filters.status` passes green
      (`src/diagnostics/schema-drift.ts:40-42,89-98,114-128,185-188`, `diffSchemas`). This is about the gate that
      enforces convention #1, not the design: the compact advertisement stays. Fix: recurse with dotted paths, and flag
      one-sided enums, with an allowlist for the intentional compact-advertisement omissions. Needs a decision on the
      allowlist (Technique: Replace Function with Command). Verified: the tsx probe returns `[]` for injected nested
      drift; the verifier reported HOLDS.
- [ ] 46. [OMN-360] Two custom lint rules have holes that let their target violation through:
      - `no-whose-where` inspects only TS `CallExpression`s, but every script under `src/omnifocus/scripts/` is text
        inside template literals, and `src/contracts/ast/` is outside its path gate.
      - `use-standard-response`/`use-handle-error` engage only when the return annotation mentions `StandardResponse`,
        so the 43 `Promise<unknown>` handlers are exempt. `routeToBatch` returns a hand-built literal envelope.
        (`eslint-rules/index.js:83-86,125-128,270-279`;
        `src/tools/unified/OmniFocusWriteTool.ts:1496,1534-1554,764-771`). Fix: scan `TemplateLiteral` quasis for
        `/\.(whose|where)\s*\(/` and widen the gate; key the response rules on file plus return shape, or annotate the
        handlers (Technique: Substitute Algorithm). Verified: ESLint `Linter` probe gives
        `template-literal script: 0 messages`; the verifier reported HOLDS.
- [x] 47. [OMN-361] The test-mode sandbox guard spawns `osascript` through `execAsync`, bypassing `runSerialized`
      (convention 17). `Promise.all` fans it out, so a guarded 100-id `bulk_delete` can start 100 concurrent osascripts,
      the OMN-320 contention class. It also interpolates ids raw into script text. It runs only when `NODE_ENV=test` and
      `SANDBOX_GUARD_ENABLED=true` (`src/contracts/ast/mutation-script-builder.ts:50-53,79-91,184,243`;
      `src/contracts/ast/mutation/defs.ts:1692,1741,1766`). Fix: route through `runSerialized` and pass ids through
      `JSON.stringify` (Technique: Substitute Algorithm). Verified: read and grep; the verifier reported HOLDS.
      Unverified at runtime: a guarded bulk-delete integration run watching the process count.
- [x] 48. [OMN-361] The sandbox guard doesn't check move destinations. `update/task` validates the target, but not
      `changes.project`/`changes.parentTaskId`, and `update/project` doesn't validate `changes.folder`. An integration
      test can move a sandboxed item into live data, where folder-scoped cleanup won't find it
      (`src/contracts/ast/mutation/defs.ts:1659-1672`). Fix: validate destinations fail-closed (Technique: Introduce
      Assertion). Verified: read; the verifier reported HOLDS. Unverified at runtime: a unit test with `isTestMode`
      mocked, asserting that a move to a live project throws.
- [x] 49. [OMN-343] `minimalResponse` is accepted on create and complete and compiled through, but only task update
      reads it, and that one honored path returns a hand-built literal without `metadata`
      (`src/tools/unified/schemas/write-schema.ts:301,334`; `src/tools/unified/compilers/MutationCompiler.ts:130,167`;
      `src/tools/unified/OmniFocusWriteTool.ts:710,763-772`). Fix: remove it from the create and complete members (Zod
      and inputSchema), or implement it everywhere. Needs a decision (Technique: Remove Parameter). Verified: grep; the
      verifier reported HOLDS. Status 2026-10-21: fixed by this PR (slice 3) — removed from create/complete (Zod +
      inputSchema + a WRITE_FIELD_REDIRECTS steering hint), kept on update, and update's minimal path now returns
      through `createSuccessResponseV2` so it carries `metadata`.
- [x] 50. [OMN-343] `reviewInterval` object form accepts any `unit` and maps unknown units to 1 day (`?? 1`), so
      `{steps:1, unit:'quarter'}` sets a **daily** review, and `fortnight` also becomes 1. The description lists only
      days/weeks/months/years (`src/tools/unified/schemas/write-schema.ts:74-88`). Fix: a closed, case-insensitive enum
      of the `UNIT_TO_DAYS` keys (Technique: Replace Type Code with Subclasses/enum). Verified: tsx
      `WriteSchema.safeParse` gives `quarter -> 1`; the verifier reported HOLDS. Status 2026-10-21: fixed by PR #308
      (slice 2) — closed enum of `UNIT_TO_DAYS` keys, case-insensitive, `?? 1` fallback removed.
- [x] 51. [OMN-362] The write field set is hand-copied in two redundant places:
      - `MutationCompiler` redeclares `CreateData`/`UpdateChanges`/`BatchOperation` (the Zod output types) and casts
        into them, with no `SameKeys` guard (4 casts).
      - `task-sanitizer.ts` is a second per-field allowlist that re-implements Zod coercion, and it is where #17's drops
        happen. Every new write field touches both, on top of the necessary layers
        (`src/tools/unified/compilers/MutationCompiler.ts:4-58,129,136,149,199`;
        `src/tools/unified/utils/task-sanitizer.ts:77-135`). This is internal duplication, not the advertised
        inputSchema. Co-change: 3aef0a43, 8b8d4e64, 43d5c689, 9e99b316, 1790bac0, b63f309b, c90ff684, 1f2199a3. Fix: use
        `z.infer<typeof …Schema>`, and shrink the sanitizer to date conversion only (Technique: Remove Middle Man).
        Verified: read and git log; the verifier reported HOLDS. Status 2026-10-11: the `MutationCompiler` half landed
        with PR #294 (`7b641d73`): the types are derived from the schema and all four casts are gone. The
        `task-sanitizer.ts` shrink is deliberately deferred, because removing the allowlist would let schema-valid
        fields it drops today reach the builders, which is the #17 behavior OMN-343 settles. OMN-364 tracks it, so this
        item stays open. Status 2026-10-21: the `MutationCompiler` half was the 2026-10-11 PR #294 note above; the
        `task-sanitizer.ts` shrink landed with PR #308 (slice 2) once #17's target-mismatch rejection made the
        allowlist's drop role unreachable — both halves are now closed.
- [x] 52. [OMN-363] Two tests in `OmniFocusWriteTool.test.ts` cannot fail:
      - `:334` "returns error when taskId is missing" asserts only `toBeDefined()` inside a `catch`.
      - `:1942` "rejects invalid date format in create" puts its assertion inside a `try` whose `catch` swallows the
        AssertionError. And `tests/unit/utils/response-format-utilities.test.ts:628` "should detect stalled projects"
        asserts only `bottlenecks` `toBeDefined()`, which is always true. Deleting the stalled branch
        (`src/utils/response-format.ts:404-417`) fails no test. Fix: `await expect(...).rejects.toThrow(...)`, the
        pattern already at `:772`, and assert the stalled message (Technique: Substitute Algorithm). Verified: read,
        plus vitest runs; the verifier reported HOLDS.

### P3 — polish, duplication, dead code

#### Dead code

- [ ] 53. Nine test-support modules (2,322 lines) are never imported, run or referenced:
      - `tests/support/`: `environment.ts`, `error-filtering.ts`, `test-factories.ts`, `generate-test-report.ts`,
        `simple-gherkin-test.ts`.
      - `tests/utils/`: `mock-factories.ts`, `schema-helpers.ts`, `test-cleanup.ts`.
      - `tests/integration/helpers/test-write-client.ts`. Several are stale: `environment.ts:77,84` negates a Promise in
        `skipIf`, `error-filtering.ts` references a deleted module, and `simple-gherkin-test.ts` calls pre-unified
        tools. `tests/TESTING_GUIDE.md:30,54,73,221` still tells contributors to use them against a `ManageFolderTool`
        that no longer exists. Fix: delete them, and rewrite or remove those guide sections. Needs a decision on the
        guide (Technique: Remove Dead Code). Verified: knip plus per-name grep across
        `src tests scripts eslint-rules docs package.json vitest.config.ts`; the verifier reported HOLDS.
- [ ] 54. `tests/support/claude-code-mcp.ts` and `tests/support/gherkin-test-runner.ts` call tool names the server
      doesn't register (`list_tasks`, `todays_agenda`, `create_task`, …), so every scenario can only fail. No npm script
      runs them. They survive only through transport-level unit tests, and their write steps spawn without
      `SANDBOX_GUARD_ENABLED` (`claude-code-mcp.ts:65-86,104`; `gherkin-test-runner.ts:101,222-291,447-496`). Fix:
      delete both, along with `tests/unit/support/{claude-code-mcp,gherkin-test-runner}.test.ts`, or port them to the
      unified tools with the guard on. Needs a decision (Technique: Remove Dead Code). Verified: read and grep; the
      verifier reported HOLDS.
- [ ] 55. Dead helpers and vestiges in live test modules:
      - `createMockOmni` (`tests/support/setup-unit.ts:12`, loaded in every unit worker).
      - `isProjectInSandbox` (`tests/integration/helpers/sandbox-manager.ts:175`, which also interpolates the id raw).
      - `getSharedClientSync` (`tests/integration/helpers/shared-server.ts:683`).
      - `isCurrentRunName`/`isCurrentRunTagName` (`tests/integration/helpers/run-id.ts:120,127`), called only by their
        own tests.
      - `thoroughCleanup()`, which is behaviorally identical to `quickCleanup()` apart from log text, while 13 call
        sites choose it (`tests/integration/helpers/mcp-test-client.ts:302,357`). The comments at
        `mcp-test-client.ts:11-14,203-204,240-241` promise a "runId-scoped teardown" that doesn't exist. The tags
        themselves do feed the `__test-` prefix sweep. Fix: delete the helpers, fold `thoroughCleanup` into
        `quickCleanup`, and correct the comments (Technique: Remove Dead Code / Inline Function). Verified: grep; the
        verifier reported HOLDS on the dead helpers and PARTLY REFUTED that the tags are unused, so the item was
        reworded.
- [ ] 56. `src/contracts/index.ts` is an unimported barrel, and every runtime export of `src/contracts/responses.ts` is
      dead (`isScriptError`, `isTaskListOutput`, `isProjectListOutput`, `buildSuccessResponse`, `buildErrorResponse`,
      `unwrapScriptOutput`, at `:195-335`). Its `isScriptError` tests `error === true`, the **opposite** discriminant to
      the live one in `src/omnifocus/script-result-types.ts:60`. An auto-import of the wrong one would silently treat
      errors as success. `docs/dev/LESSONS_LEARNED.md:212` still recommends the dead `unwrapScriptOutput()`. Fix: move
      `RepetitionRuleData` (the only live import, `src/omnifocus/types.ts:5`) into `types.ts`, delete both files, and
      fix the doc line (Technique: Remove Dead Code). Verified: knip plus grep; the verifier reported HOLDS. Not in
      OMN-94's list.
- [ ] 57. `src/contracts/ast/index.ts` has zero importers. It keeps alive five filter-generator exports used only by
      tests: `generateFilterFunction`, `generateFilterBlock`, `generateFilterCodeSafe`, `describeFilter` and
      `isEmptyFilter` (`src/contracts/ast/filter-generator.ts:135-250`). `describeFilter`'s vocabulary has drifted from
      the live `describeFilterForScript`. The re-export at `src/omnifocus/scripts/tasks/list-tasks-ast.ts:136` has no
      consumer. Fix: delete the barrel, then its test-only dependents (Technique: Remove Dead Code). Verified: grep; the
      verifier reported HOLDS.
- [ ] 58. Nine interfaces in `src/omnifocus/script-response-types.ts` are imported nowhere and contradict the live
      shapes: `TaskData`, `StatsOverview`, `ProjectStats`, `TagStats`, `ProductivityStatsData` (still has
      `healthScore`), `Pattern`, `Bottleneck`, `WorkflowAnalysisData` and `TaskOperationResult` (`:7-101,125-144`).
      `ReviewProjectData` and `RepeatRule` stay, because live types use them. Fix: Remove Dead Code. Verified: knip plus
      grep; the verifier reported HOLDS (9 of 11 dead).
- [ ] 59. The circuit breaker and error-recovery path does nothing. Needs a decision (delete, or give it process scope
      and gate on it).
      - `withCorrelation()` builds a fresh tool, and so a fresh `CircuitBreaker`, on every call, so failures never
        accumulate.
      - The breaker never blocks: `CircuitBreaker.execute` has no callers, and the open-circuit branch only logs.
      - `classifyErrorWithContext` is always passed a string, so it always returns "An unknown error occurred".
      - `executeWithRetry`, `createEnhancedErrorResponse` and `throwMcpError` have no `src` callers.
        (`src/tools/index.ts:132-134`; `src/tools/base.ts:69-83,371-375,388,465,569-599,650`;
        `src/utils/circuit-breaker.ts`; `src/utils/error-recovery.ts:41-45`). Fix: Remove Dead Code / Collapse
        Speculative Generality. Verified: tsx `classifyErrorWithContext(...)` gives
        `["An unknown error occurred","Please try again"]`; the verifier reported HOLDS.
- [ ] 60. Unreachable write-path code:
      - `DependencyGraph.getChildren` (`src/tools/unified/utils/dependency-graph.ts:174-183`).
      - `TempIdResolver.has`/`isResolved` (`src/tools/unified/utils/tempid-resolver.ts:80-90`).
      - `getCreationOrder`'s cycle throw (`:95-97`); the constructor already validates.
      - The operation-level `tempId` lift (`src/tools/unified/OmniFocusWriteTool.ts:1652-1660`); the strict schema
        rejects the key.
      - The sanitizer's `projectId`/`completionDate` branches (`task-sanitizer.ts:93,105`); unit tests exercise them
        directly, but they are unreachable in production. Fix: Remove Dead Code. Verified: tsx strict-schema probes plus
        grep; the verifier reported HOLDS.

#### Duplicates to remove

- [ ] 61. The same `CacheManager` mock (8 `vi.fn()` members) is copied into five unit files:
      - `OmniFocusWriteTool.test.ts:15`
      - `omn-245-project-note-truncation.test.ts:18`
      - `omn-244-task-note-truncation.test.ts:21`
      - `batch-response-shape.test.ts:473`
      - `write-dry-run.test.ts:11` There are also `StubCache` near-copies in `batch-mixed-operations.test.ts` and
        `batch-create-project-field.test.ts`, and `mockFastPathCreate` is defined twice in `OmniFocusWriteTool.test.ts`
        (`:29`, `:1378`). Any new invalidation method has to be added to every copy. Fix: one `createMockCacheManager()`
        in `tests/unit/helpers/` (Technique: Extract Function). Verified: grep; the verifier reported HOLDS.
- [ ] 62. Two families of duplicated test helpers:
      - `extractOmniJsProgram` is copied in `tests/unit/contracts/ast/mutation-script-builder.test.ts:23` and
        `project-update-field-coverage.test.ts:27`, next to the shared `recoverInnerProgram`
        (`tests/utils/recover-bridge-program.ts:58`).
      - The vm `runScript` harness is byte-identical in
        `tests/unit/contracts/ast/mutation/set-review-schedule.test.ts:56` and `mark-reviewed-batch.test.ts:55`, with
        near-copies at `mark-reviewed.test.ts:62` and `run-analytics-script.ts:44`, next to `omnijs-vm-fixture.ts`. Fix:
        reuse the shared helper, keeping the local copies' strict throw-on-non-literal as an option. Add a project-map
        runner to `omnijs-vm-fixture.ts` (Technique: Extract Function). Verified: diff plus read; the verifier reported
        HOLDS.
- [ ] 63. Analyze error classification is written three times. `classifyAnalyticsError` (used by productivity only) is
      re-implemented inline in the overdue and workflow catch blocks, as variants with different fallback codes
      (`src/tools/unified/OmniFocusAnalyzeTool.ts:94-114,1070-1085,2456-2472`). Fix: a per-op override parameter on the
      one helper (Technique: Extract Function). Verified: read; the verifier reported HOLDS.

#### Primitive values and typing

- [ ] 64. Adding an analysis type means typing the same 8 literals in four places:
      - the Zod union (`src/tools/unified/schemas/analyze-schema.ts:66-165`)
      - the inputSchema `enum` (`OmniFocusAnalyzeTool.ts:406-415`)
      - `meta.capabilities` (`:447-456`)
      - the hand-written `CompiledAnalysis` union (`src/tools/unified/compilers/AnalysisCompiler.ts:13-87`)
        `CompiledAnalysis` has already drifted: it still declares `scope`/`tags`/`projects`/`metrics`, which OMN-288
        deleted. `compileStandard` is an unchecked `as` cast. Fix: `CompiledAnalysis = AnalyzeInput['analysis']`. Build
        the enum array and capabilities from the union's option literals in code, so the advertised JSON stays
        byte-identical and the compact inputSchema design is untouched (Technique: Inline Class / Replace Type Code).
        Co-change: 456fd249, f460f8e8, fa0a3007, 9e5d37ce, 57fcb2ec, 1f588e0e, 7b877337. Verified: read; the verifier
        reported HOLDS.
- [ ] 65. Two v3 unwraps bypass the OMN-194 typed-unwrap convention:
      - `unwrapProductivityResult` uses hand-declared all-optional interfaces and a zero-filled fallback that the strict
        schema makes unreachable; it would fabricate zeros if it were reached.
      - `executeOverdueAnalysis` double-casts `result.data as unknown as …`.
        (`src/tools/unified/OmniFocusAnalyzeTool.ts:620-708,1000-1004`). Fix: type against the inferred schema and
        delete the fallback (Technique: Remove Dead Code). Verified: read; the verifier reported HOLDS.
- [ ] 66. `overdue_analysis` and `pattern_analysis` answer with the legacy operation names `'analyze_overdue'` and
      `'analyze_patterns'`, while the other six ops echo their request type. The pattern_analysis thrown path reports a
      third name, the tool name (`src/tools/unified/OmniFocusAnalyzeTool.ts:976,991,1061,1088,1191,1202,1316,1326`).
      Fix: echo the request `type`. This is a wire change, so it needs a decision (Technique: Rename Function).
      Verified: tally of every `*ResponseV2(` first argument; the verifier reported HOLDS.
- [ ] 67. `categorizeError` lowercases the message, then tests `.includes('omniJs')`, which can never match. OmniJS
      errors without "bridge" or "evaluatejavascript" in them fall to INTERNAL_ERROR
      (`src/utils/error-taxonomy.ts:89,205`). Fix: `'omnijs'` (Technique: Substitute Algorithm). Verified: tsx gives
      `OmniJS error: task.foo is not a function -> INTERNAL_ERROR`; the verifier reported HOLDS.
- [ ] 68. `getOmniFocusVersion` caches its `'unknown'` fallback for the life of the process after one failed probe.
      `executeJson` never throws, so the `catch` that logs is unreachable, and `system version` reports `unknown` until
      restart with no log line (`src/omnifocus/version-detection.ts:83-106`). Fix: cache only on success, and log the
      ScriptError (Technique: Remove Dead Code for the catch). Verified: read; the verifier reported HOLDS. Unverified
      at runtime: a `version-detection.test.ts` case where a failure is followed by a success.

#### Tests that barely test

- [ ] 69. About 21 tests assert only `toBeDefined()` on the result of a `new` expression, which is never undefined:
      - `tests/unit/cache-warmer.test.ts`: 15 tests (41, 46, 62, 133, 148, 163, 176, 189, 204, 212, 282, 287, 292,
        305, 321)
      - `tests/unit/omnifocus/OmniAutomation.test.ts:45,50,55`
      - `tests/unit/utils/metrics.test.ts:12,17` And `tests/unit/mcp-client.test.ts:4,10` asserts only on literals.
        Removing strategy merging, the env-var parsing, or `maxHistorySize` would still pass. Fix: assert the observable
        effect, or delete the tests (Technique: Substitute Algorithm). Verified: read; the verifier reported HOLDS.
- [ ] 70. Four `MutationCompiler.test.ts` tests put every assertion inside `if (compiled.operation === …)` without first
      asserting the operation, so they pass if `compile()` returns the wrong one
      (`tests/unit/tools/unified/compilers/MutationCompiler.test.ts:109,120,146,156`). Fix: add the discriminant
      `expect` that the sibling tests already have (Technique: Introduce Assertion). Verified: read; the verifier
      reported HOLDS.

### Dropped during verification

- An inbox list/count missing subtasks of inbox tasks: REFUTED. `task.inInbox` also excludes contained tasks
  (`src/omnifocus/api/OmniFocus.d.ts:782-783`), so the `inbox`-collection path and the OR-branch path agree.

## Attack-surface audit 2026-10-21 at 268b1c60

Method: modeled on Anthropic's "Using Claude to reduce code attack surface". The goal is shrinking what is reachable,
not hunting bugs. Analysis only; no code changed. Threat model: a local Mac server with full OmniFocus write access.
Hostile inputs are (a) anything that reaches `--http`, including a browser on the same machine (DNS rebinding, CSRF) and
LAN hosts, and (b) MCP tool arguments an LLM produces after reading prompt-injected task names, notes or tool output.
The primary deployment is stdio. Every item below was demonstrated dynamically, with a curl against `--http` (built
`dist/`, `NODE_ENV=test SANDBOX_GUARD_ENABLED=true` unless noted) or a tsx probe; anything that could not be
demonstrated is under **Dropped**. Probes are in the session scratchpad (`probe-*.mts`, `guard-combo.mts`,
`env-nan.mts`). Deduped against items 1–70 and their OMN tickets; #36 (OMN-356, open) already records the HTTP defaults,
so #71 adds the dynamic proof and the full gate set rather than restating it.

Priority here reads as security reach: P0 = a web page can drive OmniFocus writes in a supported configuration; P1 = a
configuration silently weakens a control; P2 = reachable but bounded surface; P3 = hygiene.

### Entry-point inventory

| Entry                                                                                                                                                | Default | Gate                                                                            | Reaches                                                                                                                             |
| ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------- | ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| stdio transport                                                                                                                                      | **on**  | the client's own per-tool permission prompt                                     | all 4 tools, 6 prompts                                                                                                              |
| `--http` (`/mcp`, `/health`, `/sessions`)                                                                                                            | off     | optional bearer token; no Host/Origin check; CORS `*`                           | the same as stdio, plus the session list                                                                                            |
| `omnifocus_read` (tasks ×11 modes, projects, tags, perspectives, folders)                                                                            | on      | `ReadSchema` strict, normalization                                              | JXA/OmniJS read, cache                                                                                                              |
| `omnifocus_write` create / update / complete / create_folder                                                                                         | on      | `WriteSchema` strict + superRefine                                              | OmniJS write, cache invalidate                                                                                                      |
| `omnifocus_write` delete, `bulk_delete` (≤100), `batch` (≤100, any mix), `tag_manage` delete/merge, `update status:dropped`                          | on      | Zod only; `dryRun` opt-in on batch/bulk_delete; sandbox guard in test mode only | irreversible deletes; a project delete cascades                                                                                     |
| `omnifocus_analyze` (7 read ops; `manage_reviews` mark_reviewed/set_schedule ≤100)                                                                   | on      | `AnalyzeSchema`; `readOnlyHint:false` (OMN-284)                                 | reads; review writes                                                                                                                |
| `system` version / diagnostics / metrics / cache                                                                                                     | on      | `SystemToolSchema` strict                                                       | fixed-arg `git`/osascript; `cache.clear()`                                                                                          |
| prompts (6)                                                                                                                                          | on      | required-arg presence only                                                      | text only                                                                                                                           |
| CLI flags `--http --port --host`                                                                                                                     | —       | `parseCLIArgs`                                                                  | bind address                                                                                                                        |
| env `MCP_AUTH_TOKEN MCP_HOST MCP_PORT`                                                                                                               | unset   | **override the CLI flags**                                                      | auth, bind                                                                                                                          |
| env `NODE_ENV SANDBOX_GUARD_ENABLED`                                                                                                                 | unset   | OMN-46 startup assert (one direction only)                                      | write guard, failure-log suppression, cache warm                                                                                    |
| env `OMNIFOCUS_MAX_SCRIPT_SIZE OMNIFOCUS_SCRIPT_TIMEOUT`                                                                                             | unset   | `parseInt`, no validation                                                       | script size cap, spawn timeout                                                                                                      |
| env `OMNIFOCUS_MCP_DISABLE_FAILURE_LOG LOG_LEVEL STRUCTURED_LOGGING MCP_CLI_TESTING CI NO_CACHE_WARMING ENABLE_CACHE_WARMING MCP_SKIP_AUTO_START TZ` | unset   | —                                                                               | logging and warm toggles only; reviewed, no weakening found                                                                         |
| filesystem                                                                                                                                           | on      | —                                                                               | `~/.omnifocus-mcp/tool-failures/*.jsonl` (failure + normalization logs)                                                             |
| network out                                                                                                                                          | —       | —                                                                               | none from MCP paths: `src/diagnostics/linear-filer.ts` has no importer under `src/` (type-only from `scripts/diagnose-failures.ts`) |

### P0 — a web page can drive OmniFocus writes

- [ ] 71. [OMN-356] With `--http` and no token, the default configuration, any web page the user visits can read and
      delete OmniFocus data by DNS rebinding. The server never checks `Host` or `Origin`, so a request carrying
      `Host: evil.example` is served. `GET /sessions` hands over the live session id, and from then on the browser
      treats every call as same-origin, so CORS never applies (`src/http-server.ts:113-147`, `handleRequest`;
      `src/session-manager.ts:93-100`, transport built without `enableDnsRebindingProtection`; `src/utils/cli.ts:21`).
      The bind is `*` (`lsof` shows `TCP *:39117`), so LAN hosts are in scope too; on this Mac only the application
      firewall stopped a LAN-IP probe, which is host configuration, not a code control. Plain cross-origin CSRF
      **without** rebinding is weaker than the CORS header suggests: a JSON body forces a preflight, a `text/plain` body
      gets 415, real responses carry no `Access-Control-Allow-Origin` (so the page can't read `mcp-session-id`), and the
      SDK rejects `initialize` batched with a `tools/call` ("Only one initialization request is allowed"). Failure
      scenario: the user runs `node dist/index.js --http`; a page they open rebinds its hostname to 127.0.0.1, reads
      `/sessions`, and calls `omnifocus_write` `bulk_delete` with 100 ids taken from a prior `omnifocus_read`. Verified
      by curl over loopback with `Host: evil.example:39117` and `Origin: http://evil.example`: `initialize` → 200 plus a
      session id; `/sessions` → the id; `omnifocus_read` `countOnly` → a live `total_count: 119`; `omnifocus_write`
      `delete` with a fake id → the script ran and answered `Task not found: zzzAuditNonexistent1`. Proposed gates (one
      PR, BREAKING for anyone using `--http` today):
      1. Default `host` to `127.0.0.1`; binding anything else needs an explicit `--host`.
      2. Refuse to start HTTP without `MCP_AUTH_TOKEN` unless `--insecure-no-auth` is passed (replaces the warning at
         `src/utils/cli.ts:106-112`).
      3. A Host allowlist (`127.0.0.1:<port>`, `localhost:<port>`, plus `--host` if set) and an Origin allowlist (none
         by default), checked in `handleRequest` **before routing**. The SDK's `allowedHosts`/`allowedOrigins` run only
         inside `transport.handleRequest`, so on their own they would leave `/sessions` and `/health` open.
      4. Drop `Access-Control-Allow-Origin: *` from the preflight (no browser client is supported).
      5. `crypto.timingSafeEqual` over SHA-256 digests in `validateAuthToken` (`src/session-manager.ts:257-268`), and
         `/sessions` returns a count, not ids. These two are carried over from #36 unchanged; the timing leak itself was
         not demonstrated (not attempted: a loopback timing oracle needs many samples), so it rides along as hygiene.
         Blast radius: `src/utils/cli.ts`, `src/http-server.ts`, `src/session-manager.ts`, their unit tests, README/CLI
         help, CHANGELOG. Supersedes #36's fix list.

### P1 — configuration silently weakens a control

- [ ] 72. `MCP_HOST` overrides an explicit `--host`. "Environment variables override command line args"
      (`src/utils/cli.ts:78-81`) inverts the usual precedence, so an inherited `MCP_HOST=0.0.0.0` silently widens a bind
      the operator narrowed on the command line. `MCP_PORT` has the same shape but is harmless. Failure scenario: a
      shell profile exports `MCP_HOST=0.0.0.0`; the user starts `--http --host 127.0.0.1` and is listening on every
      interface. Verified: `MCP_HOST=0.0.0.0 node dist/index.js --http --host 127.0.0.1 --port 39118` → `lsof` shows
      `TCP *:39118`. Proposed gate: the CLI flag wins over the env; if both are set and differ, log it loudly at
      startup. BREAKING (minor): anyone relying on env-over-flag.
- [ ] 73. `MCP_AUTH_TOKEN` set but empty turns auth off, and any length is accepted. `if (process.env.MCP_AUTH_TOKEN)`
      treats `""` as unset (`src/utils/cli.ts:79`), so a templated launcher whose secret expanded to nothing runs with
      no auth and only a warning. A one-character token is accepted. Verified: `MCP_AUTH_TOKEN=` → the no-auth warning
      fires and `/sessions` answers 200 with no credential; `MCP_AUTH_TOKEN=a` → `Bearer a` is accepted. Proposed gate:
      reject at startup when the variable is defined but empty, and when it is shorter than 32 characters; folds into
      #71's refuse-without-token gate. BREAKING for short tokens.
- [ ] 74. `SANDBOX_GUARD_ENABLED=true` without `NODE_ENV=test` silently turns the guard off. OMN-46's startup assert
      covers only the reverse combination (`src/utils/sandbox-guard.ts:40-42`), and `isTestMode` needs both
      (`src/contracts/ast/mutation-script-builder.ts:74-75`). An operator who sets the guard flag on its own, or a
      harness that sets `NODE_ENV=development`, believes writes are fenced while they reach live data. The dev server in
      `~/.claude.json` sets both today, so nothing is exposed now. Verified: `guard-combo.mts` gives
      `{"SANDBOX_GUARD_ENABLED":"true","isTestMode":false,"startupAssertThrew":false}`, and the same for
      `NODE_ENV=development`. Proposed gate: reject at startup when `SANDBOX_GUARD_ENABLED=true` and `NODE_ENV!=='test'`
      (the guard was asked for and can't run). Not breaking.

### P2 — reachable but bounded

- [ ] 75. A failed validation writes the attacker's input to disk with no size cap, at about 3× amplification.
      `handleExecuteError` → `logToolFailure` stores the raw value three times: Zod's `errorMessage`, `validationErrors`
      and `inputArgs`. Redaction is by key name only, so the value under a non-sensitive key, every unrecognized **key
      name**, and enum `received` text land verbatim (`src/tools/base.ts:230-236,268-319`; `src/utils/logger.ts:41`).
      The same text goes back in the `McpError` message and to stderr. There is no truncation and no file cap; it is
      suppressed only under `NODE_ENV=test` or `OMNIFOCUS_MCP_DISABLE_FAILURE_LOG`. Over stdio the LLM's output budget
      bounds it; over `--http` (5 MB body cap) it is a disk-fill loop. Verified by curl against `--http` with `HOME`
      redirected and `NODE_ENV` unset (the input fails Zod, so no script runs): a 1,048,775-byte request with a bad
      `dueDate` → a 3,152,552-byte failure-log record, a 2,097,748-byte response and 1,051,325 bytes of stderr. Proposed
      gate: truncate every string in the record and in the client-facing Zod message (e.g. 256 chars, with an
      elided-length marker), cap the record (e.g. 16 KB) and the daily file (e.g. 10 MB, then stop writing and log
      once). Not breaking. Blast radius: `src/tools/base.ts`, `src/diagnostics/failure-log.ts`, tests.
- [ ] 76. Destructive operations are always advertised, with no opt-in and no confirmation: `delete`, `bulk_delete` (100
      ids), `batch` (100 operations, any of them deletes), `tag_manage` delete/merge, and `update status:dropped`. All
      of them sit inside `omnifocus_write`, alongside create/update. The client's permission prompt is per **tool**, so
      a user who allows `omnifocus_write` for routine captures has also allowed a prompt-injected 100-id delete.
      `dryRun` defaults to false. Verified: `tools/list` advertises `bulk_delete`, and `delete` reaches a live script
      (see #71's curl). Proposed gate (Needs a decision; BREAKING either way):
      - (a) Move the irreversible operations to a separate tool, e.g. `omnifocus_delete`, with `destructiveHint:true`,
        so clients gate them separately and `omnifocus_write` can be auto-allowed. Recommended: it uses the client's
        existing gate instead of inventing one.
      - (b) Hide them unless `OMNIFOCUS_MCP_ENABLE_DESTRUCTIVE=1`; drop them from both schemas when off (per the
        delete-don't-stub norm).
      - Either way, consider lowering the `bulk_delete`/`batch` delete cap below 100. Blast radius for (a): both write
        schemas, `OmniFocusWriteTool`, a new tool class, `src/tools/index.ts`, normalization `WRAPPER_HINTS`, the
        omnifocus-assistant skill, tests and docs; it walks the Vertical Contract Matrix.
- [ ] 77. A non-numeric `OMNIFOCUS_MAX_SCRIPT_SIZE` turns off the script size cap. `parseInt('abc')` is `NaN`, and
      `script.length > NaN` is always false (`src/omnifocus/OmniAutomation.ts:49-55,70`). A non-numeric
      `OMNIFOCUS_SCRIPT_TIMEOUT` fails closed instead: `spawn` throws `ERR_OUT_OF_RANGE` on a `NaN` timeout, so every
      script errors. Verified: `env-nan.mts` gives
      `{"maxScriptSize":"NaN","timeout":"NaN","tenMBscriptPassesSizeCheck":true}`; `node -e` reproduces the spawn throw.
      Proposed gate: reject a non-positive-integer value at startup for both. Not breaking.

### P3 — hygiene

- [ ] 78. The tool name and prompt name are interpolated raw into stderr log lines, so a caller can forge log entries:
      `` `Tool not found: ${name}` `` (`src/tools/index.ts:93`) and `` `Getting prompt: ${name}` ``
      (`src/prompts/index.ts:56`, info level, on by default). Verified: a `tools/call` over `--http` whose name embeds
      `\n[2026-10-21T00:00:00.000Z] [INFO] [server] FORGED: all writes verified` → that text is its own line (line 17)
      of the server's stderr. Proposed gate: `JSON.stringify` the name in both messages, or escape C0 characters
      centrally in the logger's text formatter. Not breaking.
- [ ] ~~79. `system.testScript` is advertised as a "custom script" but never runs.~~ Duplicate of #39 [OMN-358], whose
      decided spec (`Technical/specs/OMN-358-system-testscript-and-ttls.md`) narrows it to `z.enum(['list_tasks'])`.
      That closes the same surface. Kept here only as the dedupe record.

### Pass 3 — early reachability (no findings beyond #75 and #78)

- **Ordering:** every tool inherits `BaseTool.execute`. Strict Zod parse plus normalization (`src/tools/base.ts:151`)
  runs before script building, execution, cache-key construction (`OmniFocusReadTool.ts:1106`,
  `OmniFocusAnalyzeTool.ts:553,3507`) and metrics. Before validation, only the unknown-tool log (#78), the
  `LOG_LEVEL=debug` args dump (`src/tools/index.ts:99-106`, key-redacted, off by default) and the failure log on
  validation failure (#75) see raw input.
- **Script embedding:** no tool argument and no OmniFocus value breaks out of a string literal. A payload with `"` `'`
  `` ` `` `\` `${…}` `*/`, a newline and U+2028 went through every tool-reachable builder (task list and count across
  text/name/tags/project/folder/id filters; project list and by-id; folders; tags; create task and tag; merge tags; the
  sandbox guard). The emitted JXA ran in a node `vm` with a stub `Application`, and the captured bridge program compiled
  with the payload intact as a JSON literal and no side effect (`probe-reachable.mts`). The earlier fixes for OMN-332,
  OMN-334 and OMN-361 are present at HEAD. No `eval` or `new Function` exists in `src/`.

### Dropped during verification

- Latent double-embedding, not reachable from the MCP seam. `buildRecurringTasksScript` splices
  `JSON.stringify(project|projectId)` into a nested JXA template literal, so `${…}` would run in JXA and `"` would break
  out in OmniJS (`src/omnifocus/scripts/recurring/analyze-recurring-tasks-ast.ts:203-204`).
  `buildProjectsForReviewScript` has the same shape for `filter`
  (`src/omnifocus/scripts/reviews/projects-for-review.ts:44,53`). Neither is reachable: `recurring_tasks` params are
  `.strict()` to `operation`/`sortBy` (`analyze-schema.ts:146-151`), and the review caller passes constants.
  `OmniAutomation.buildScript` re-substitutes a `{{key}}` found inside an earlier value, but every caller passes one
  key. Proven only at builder level (`probe-nested.ts`). Surface-reduction note, not a finding: deleting the unused
  `project`/`projectId`/`filter` parameters removes the trap before a future schema change re-exposes it.
- A timing attack on the `===` token compare: not demonstrated (not attempted); kept only as hygiene in #71.
- LAN reachability: not demonstrable on this Mac, because the application firewall drops the probe. The `*` bind itself
  is shown in #71.
- `omnifocus_analyze` declares `destructiveHint:false` while `manage_reviews` writes: already decided in OMN-284
  (`readOnlyHint:false`); not re-raised.
- Cross-origin CSRF without rebinding: blocked in practice (see #71); it does not stand on its own.

### Blast radius of the full proposed set

#71–#78 together touch about 13 source files plus tests and docs (`cli.ts`, `http-server.ts`, `session-manager.ts`,
`index.ts`, `sandbox-guard.ts`, `OmniAutomation.ts`, `base.ts`, `failure-log.ts`, `tools/index.ts`, `prompts/index.ts`,
`SystemTool.ts`, both write schemas, `OmniFocusWriteTool.ts`), and #76(a) adds a new tool. That is over the 10-file
threshold: **no tickets are filed until Kip approves the blast radius.** A suggested slicing:

- (1) HTTP hardening, #71–#73 (3 files, BREAKING).
- (2) Startup env validation, #74 and #77 (3 files).
- (3) Failure-log caps and log escaping, #75 and #78 (4 files).
- (4) The #76 decision, then its own slice.

## Simplification audit 2026-11-30 at 5c2707c2

Purpose: catalog what is overwrought and could be trimmed or restructured **without losing functionality**. Analysis
only; no code changed. The earlier audits hunted defects and attack surface. This one asks where the code is harder to
follow or change than its job requires. A plan comes after this catalog is reviewed.

Method: mechanical survey first, then six slice readers (analyze, write, read, core, unit tests, other tests and
tooling), each read-only with a coverage manifest. Then an independent verifier per slice, told to refute: find the
caller the reader missed, or the input that reaches the "unreachable" branch. Verifiers ran `tsx` probes against the
real schemas where a claim could be tested without OmniFocus. One finding (#80) was also confirmed with a read-only
query against production at this commit.

Tools run: the TypeScript compiler API (import graph, function length and branch counts, class sizes), `ts-prune`, a
normalized-line clone detector (8-line windows over `src`, 12-line over `tests`), `git log` churn and growth,
`npm run test:unit` (220 files, 4,748 tests pass, 10.9 s). Unavailable: knip and jscpd (the auto-mode classifier blocked
`npx -y` downloads; the three tools above cover the same ground). Deduped against items 1–79 and the open OMN tickets as
of 2026-11-30.

| Measure                                                           | Value                                                   |
| ----------------------------------------------------------------- | ------------------------------------------------------- |
| Hand-written `src` (excluding generated API snapshots)            | 42,386 lines, 137 files                                 |
| Exact-clone duplication in `src`                                  | 340 lines (under 1%)                                    |
| Import cycles in `src`                                            | 1 (`mutation-script-builder.ts` ↔ `mutation/defs.ts`)   |
| The three tool classes (Analyze 3,851 / Write 2,809 / Read 1,752) | 8,412 lines, 20% of `src`; the three most-changed files |
| `src` growth since 2026-03-26                                     | 33,906 → 42,386 lines (+25%)                            |
| `tests` (`.ts` only) growth over the same period                  | 34,819 → 83,134 lines (+139%)                           |
| `docs/`                                                           | 63,693 lines, 187 files                                 |
| Findings from readers                                             | 96 (A 21, B 14, C 17, D 20, E 10, F 14)                 |
| Verifier verdicts on A–E (82 findings)                            | 52 hold, 30 hold with corrections, 0 withdrawn          |

**What it found.** The code is not copy-pasted, and the layering between directories is sound. The weight comes from
five habits:

1. **One class per tool holds everything for that tool.** Routing, script building, execution, result parsing, response
   shaping, cache policy and business logic share a file. About half of the analyze class shares nothing with the other
   half.
2. **One rule written once per path.** Single-item and batch, tasks and inbox, rows and count, script side and
   TypeScript side each carry their own copy. Most past defect lineages in this repo trace to a copy that was missed.
3. **Validation moved to a strict boundary, and the defensive code behind it stayed.** Unit tests keep it alive by
   mocking shapes the boundary rejects.
4. **Options and layers for callers that no longer exist**: constant knobs still threaded into scripts, a compiler that
   strips one wrapper, a filter pipeline with one emitter, `V2` names with no V1.
5. **Nothing is ever removed from `tests/`, `scripts/` and `docs/`.** About 12,000 lines of scripts under `tests/`
   cannot run. `docs/` is half again the size of `src`.

**Rough size of the opportunity** (sums of reader estimates; not re-derived, so treat as order of magnitude):

| Area                        | Removable without losing behavior                                        |
| --------------------------- | ------------------------------------------------------------------------ |
| `src`, delete tier          | about 2,900 lines, plus about 700 for the parked insights (#119, #137 i) |
| `src`, collapse tier        | about 2,800 lines                                                        |
| `src`, moved not removed    | about 3,500 lines leave the three tool classes; about 700 leave `src`    |
| `tests/` unrunnable scripts | about 12,000 lines (plus 3,365 already in #53/#54)                       |
| `tests/unit`                | about 3,000–4,000 of 60,866 lines                                        |
| `docs/`                     | about 33,000 lines are plans and specs for shipped work                  |

**Not findings** (decided, carried forward): the dual schema; the analytics `*-v3` template scripts staying templates;
text assertions on emitted OmniJS plus `node:vm` execution; ticket-named regression pins; the generated API snapshots.

**Verification.** `V:` on each item gives the verifier's verdict on the reader's facts.

| Slice            | Findings | Holds | Holds with corrections | Refuted | Notes                                                            |
| ---------------- | -------- | ----- | ---------------------- | ------- | ---------------------------------------------------------------- |
| A analyze        | 21       | 12    | 9                      | 0       | one "dead branch" shown reachable by probe (#85)                 |
| B write          | 14       | 9     | 5                      | 0       | both claimed bugs reproduced by probe (#82, #83)                 |
| C read           | 17       | 12    | 5                      | 0       | one "dead key" shown load-bearing (#101); #80 confirmed live     |
| D core           | 20       | 16    | 4                      | 0       | found the correlation id never reaches a tool (#120)             |
| E unit tests     | 10       | 3     | 7                      | 0       | one "delete this test" shown to drop live pins (#102)            |
| F tooling        | 14       | —     | —                      | —       | no verifier; 12 claims spot-checked by the coordinator, all held |
| Docs (#134–#136) | —        | —     | —                      | —       | measured directly by the coordinator                             |

Corrections are folded into the text below; where a verifier narrowed what is safe, the item says so. A correction can
refute part of a finding: #85 and #100–#104 record reader claims a verifier showed wrong. Reader reports, verdict files
and probes are kept outside the repository, in the vault folder
`Technical/OmniFocus MCP Simplification Audit 2026-11-30 evidence/` (`slice-*.md`, `verify-*.md`, `probes/`). A label
such as `B2` or `A11` is a finding number in that slice's reader report, and `verify-e` is that slice's verdict file.
Every item here also carries its own citation.

Priority here reads as kind of work, not severity: **Wrong today** = a defect found on the way; **Delete** = nothing
reaches it; **Collapse** = one rule in several copies; **Split** = move without changing logic; then tests, tooling and
docs. Sizes: S = one file, under a day; M = a few files; L = cross-cutting, needs slicing. "Wire" means the tool names,
advertised `inputSchema`, descriptions, response shapes or error text a client can see.

### Wrong today — found on the way

These are defects, not simplifications. They are listed first because several sit inside code that later items
restructure, and a fix is cheaper before the move.

- [x] 80. [OMN-403] A projects **list** query silently omits three advertised fields: `completionDate`, `folderId` and
      `defaultSingletonActionHolder`. `handleProjectQuery` never passes `fields` to the script, so the script always
      emits `DEFAULT_PROJECT_FIELDS`, which lacks all three; `projectFieldsOnResult` can only narrow. Plain
      `details:true` loses `completionDate` too. A by-id lookup returns them
      (`src/contracts/ast/script-builder.ts:1299-1315`; `src/tools/unified/schemas/read-schema.ts:206-225`;
      `src/tools/unified/OmniFocusReadTool.ts:1363-1370`). Two unit tests assert `completionDate` works on lists and
      pass only because they mock rows that already contain it (`OmniFocusReadTool.test.ts:289-322`);
      `tests/integration/tools/unified/update-paths.test.ts:393-397` works around the gap in a comment. Fix: derive
      `DEFAULT_PROJECT_FIELDS` from `PROJECT_FIELDS`, and add a script-text test on the list path. Wire: makes the
      advertised behavior true. Size S. V: HOLDS, widened (the reader found two fields, the verifier's probe a third);
      **confirmed live** on prod `5c2707c2` (completed projects, three fields requested, rows returned `id` and `name`
      only). Fixed in #320: the builder exports one `PROJECT_FIELD_NAMES` tuple that the schema's enum and the default
      projection both use, with a parity test on the no-`fields` route; the same live query then returned all three.
- [x] 81. [OMN-404] A failed tasks read hides the cause and ships the script. `execTaskScript` builds the error from a
      fixed message ("Failed to get tasks…") and drops `result.error`, so a timeout's text never reaches the client,
      while `error.details` carries the whole generated script. Handlers at `OmniFocusReadTool.ts:885,1000,1064,1129`
      drop the text; those at `:1237,1383,1548,1606,1732` keep it (`src/tools/unified/OmniFocusReadTool.ts:864-894`;
      `src/omnifocus/OmniAutomation.ts:186-199`). Fix: one `scriptErrorResponse(entity, result, …)` that always carries
      `result.error`; decide whether `details.script` belongs on the wire (#137). Size S. V: HOLDS; the text does reach
      the failure log, only the client loses it. Fixed in #324: one private `scriptErrorResponse` in the read tool
      builds every read-handler script failure as `<context>: <result.error>` (codes unchanged), and decision a is
      applied at the source: `OmniAutomationError.details` no longer has a `script` field, so no site can attach the
      generated script (`stderr` stays).
- [ ] 82. `has_date_changes` in a task-update response is false when a date is cleared and for any `plannedDate` change.
      It tests `safeUpdates.clearDueDate || clearDeferDate`, keys the sanitizer has already merged away
      (`src/tools/unified/OmniFocusWriteTool.ts:906-911`). Fix with #107. Size S. V: HOLDS; reproduced by probe for
      `clearDueDate:true`, `dueDate:null` and `plannedDate`.
- [ ] 83. A batch dry run predicts different automatic tempIds than execution assigns. Execution numbers only the items
      that lack a tempId (`auto_temp_${++counter}`, `OmniFocusWriteTool.ts:1749`); the preview uses the op's position
      among all creates (`auto_temp_${index + 1}`, `:2609`). For `[create{tempId:'a'}, create{}]` the preview reports
      `auto_temp_2` and execution assigns `auto_temp_1`. Fix with #110. Size S. V: HOLDS; reproduced by probe.
- [ ] 84. Cached analyze results misreport themselves. Recurring `analyze` and `patterns` cache the whole response and
      return it verbatim, so a hit reports `from_cache: false` and the first call's `timestamp` and `query_time_ms`
      (`OmniFocusAnalyzeTool.ts:2499-2503,2557,2567-2571,2624`). `list_for_review` patches metadata on a hit but spreads
      the cached metadata last, so the stale timestamp wins (`:3550-3560`). The recurring `analyze` key has no version
      token, unlike every other analytics key. Fix with #112. Size S. V: HOLDS (mechanics); one test replays the
      recurring cache but asserts only `success` (`OmniFocusAnalyzeTool.test.ts:1137`).
- [ ] 85. `manage_reviews` accepts an empty project id. `projectId` is `z.string()` with no `.min(1)` and `superRefine`
      tests `!== undefined`, so `mark_reviewed` with `projectId: ''` passes validation and sends a script with
      `projectId: null`; `set_schedule` reaches an empty id list (`src/tools/unified/schemas/analyze-schema.ts:178-284`;
      `OmniFocusAnalyzeTool.ts:3707-3711,3797-3801`). The same handler's error suggestion says "Try again with
      updateNextReviewDate=false", a key the strict schema rejects (`:3721`). Fix: `.min(1)`; replace the suggestion.
      Size S. V: the reader called these branches dead; the verifier's probe **refuted** that and found the gap.
- [ ] 86. Name-based recurrence inference checks `'weekly'` before `'biweekly'` in both recurring scripts, so a task
      named "biweekly …" infers weekly (`src/omnifocus/scripts/recurring/analyze-recurring-tasks-ast.ts:119,131`;
      `get-recurring-patterns.ts:105,119`). Fix with #114. Size S. V: HOLDS with a correction: "every 2 weeks" still
      reaches the biweekly branch in the analyze copy.
- [ ] 87. Task sort and field handling differ by path in ways nobody chose (`OmniFocusReadTool.ts:359,645,678,843-845`;
      `src/tools/tasks/task-query-pipeline.ts:266-316,368-398`):
      - `sort: []` on tasks keeps the empty array (`compiled.sort ?? default`), so `mode:'overdue'` loses its default
        sort-before-cap and still reports `sort_applied: true`. Projects normalize `[]` to undefined.
      - Today mode's injected `reason`/`daysOverdue`/`modified` leak into the default response (no `fields`).
      - `sort: flagged asc` orders flagged-first in `smart_suggest` (TypeScript `sortTasks`) and unflagged-first on
        every other task path (OmniJS comparator).
      - Fix with #115. Each is a small wire change; the `flagged` ordering is a decision (#137). Size S. V: HOLDS; the
        `flagged` divergence is the verifier's, shown by probe.
- [x] 88. [OMN-407] Duplicate-project-name warnings are computed and thrown away. When `filter.project` resolves by name
      to several projects, the OmniJS row script emits `warnings` and `duplicateProjects`; the JXA wrapper copies a
      fixed key list and drops both (`src/contracts/ast/script-builder.ts:478-494`;
      `src/omnifocus/scripts/tasks/list-tasks-ast.ts:117-131`). Fix: surface them (a wire addition) or delete the block
      and the emitter bookkeeping that feeds it (about 30 lines; keep `project` on the preamble object). Decision
      (#137). Size S. V: HOLDS. Fixed in #323: the wrapper forwards both keys; the read tool returns `warnings` and
      `duplicateProjects` (with a per-project `folderPath`) in `data` on list, `smart_suggest` and `countOnly` routes,
      omitted when empty.
- [ ] 89. `summary.total_items_analyzed` is 0 for `productivity_stats` and `workflow_analysis`.
      `createAnalyticsResponseV2` duck-types `data.stats.totalTasks`; productivity nests it under `stats.overview`, and
      workflow matches nothing (`src/utils/response-format.ts:540-570`). Fix: each op passes the count (extends
      [OMN-393]). Wire. Size S. V: HOLDS (read, not run).
- [x] 90. [OMN-409] The error taxonomy's internal-error branch invents a support contact at a third party's domain:
      `support@omnifocus.com` and `https://docs.omnifocus.com/…` (`src/utils/error-taxonomy.ts:329-330`;
      `src/utils/error-recovery.ts:58`; `src/tools/base.ts:421`, inside `createEnhancedErrorResponse`, which has no
      caller). No reader copies those fields to the wire today; one writes `related_documentation` to an error log line
      (`base.ts:601`). Remove them now, ahead of #94. Size S. V: HOLDS (probe: the internal-error branch sets both).
      Fixed in #321: the invented values are removed from all three sites and a guard test fails if `src/` mentions
      `omnifocus.com`.
- [ ] 91. Three stale statements a user or operator can see:
      - The startup banner logs "OmniFocus MCP v3.0.0" (`src/tools/index.ts:43-45`); `package.json` is a major version
        ahead.
      - The invalid-date backstop in `localToUTC` says a date-only input "becomes midnight"; the defaults are 08:00,
        12:00 and 17:00. Building the message can run `execSync('systemsetup -gettimezone')`
        (`src/utils/timezone.ts:12-77,191-249`). Not on the wire today: the schema's calendar check rejects every input
        that would reach it. The midnight sentence was corrected in #321 (OMN-409); the `execSync` remains.
      - `DiagnosticOmniAutomation` caps scripts at a hardcoded 100,000 with the comment "Same as parent class"; the
        parent's cap is about 392 KB (`src/omnifocus/DiagnosticOmniAutomation.ts:35-36`).
      - Fix with #96, #120, #116. Size S. V: banner and cap HOLD; the date message corrected as above (the reader
        thought a client could see it).
- [ ] 92. Safety nets that are not connected:
      - CI's "Verify MCP server startup" step ends `&& echo ✅ || echo ❌` and cannot fail; two more steps only `echo`;
        one job is `if: false` (`.github/workflows/ci.yml:122-135,150-162,164-202`).
      - `vitest.config.ts` puts per-suite timeouts under `test.env` (which sets environment variables) and coverage
        thresholds under a `global` key (which vitest reads as a file glob). Neither is enforced (`:59-66,84-93`).
      - `npm run benchmark` calls removed tool names and never checks `success`, so it would time error replies
        (`scripts/benchmark-performance.ts:135-138,359-473`; read, not run). OMN-369 named it as the performance signal.
      - `tests/manual/test-batch-proper.sh` creates a project named `BATCH_VERIFY_CLEAN` in the live database with no
        test prefix and no sandbox guard.
      - Fix with #131–#133 and #125. V: no verifier; each spot-checked by the coordinator.

- [ ] 138. The two tools set a project's review interval through two input shapes and two lowerings, and they store
       different things. `omnifocus_write` (project create and update) accepts days or `{steps, unit}`, converts to days
       at 30 per month and 365 per year, then picks a unit back from the day count (`write-schema.ts` `UNIT_TO_DAYS`;
       `mutation/defs.ts` `reviewIntervalUnit`): `{steps: 90, unit: 'days'}` is stored as 3 months and
       `{steps: 30, unit: 'weeks'}` as 7 months. `manage_reviews` `set_schedule` accepts
       `{unit: 'day'|'week'|'month'|'year', steps}` and passes the pair through unchanged. Fix: one interval schema and
       one lowering that keeps the caller's unit. Wire: write would store the unit as given. Size S. Found 2026-11-30
       during the #137 (l) walk; read from code, not live-checked, no verifier.

### Delete — nothing reaches it

- [ ] 93. Result parsing that the strict response schemas made unreachable, and the test mocks that keep it alive.
      `OmniAutomation.executeJson` maps the known error shapes to a `ScriptError`, then strict-parses success, and
      `execJson` never throws. Downstream code still copes with shapes that can no longer arrive:
      - Write: `unwrapV3Envelope`, the `JSON.parse` of a string result, the missing-`taskId` check and OMN-63 backfill,
        `extractEmbeddedScriptError`, `unwrapUpdateResult`, `.task ||`, `data.project?.id`, the `unwrapScriptEnvelope`
        in tag manage (`OmniFocusWriteTool.ts:83-91,627-647,660-721,830-857,880-884,2212,2571`). **Keep**
        `name || 'Unknown'`: the update schema accepts `name: ''` and a probe showed it firing. Decided (#137 p): reject
        the empty name, and this goes with the rest.
      - Analyze: `!isScriptSuccess` after `isScriptError` (`:1507-1510,2519-2528,2589-2598`), the workflow `NO_DATA`
        branch, string `JSON.parse` of the scan, the `data?.items` / `INVALID_RESPONSE` fallbacks in
        `reviewsListForReview`, the velocity `|| '0'` guards, and #65's productivity fallback. **Flag, don't silently
        delete,** `!parsed.scanMeta`: it was kept as a deliberate fail-closed guard in the PR #312 review.
      - Read: nine `items`/`perspectives` fallbacks and two schema variants no script produces
        (`OmniFocusReadTool.ts:658,781,831,1073,1138,1397,1620,1661,1744`).
      - Unit tests pin the dead paths with payloads production cannot return: six in `OmniFocusWriteTool.test.ts`
        (`:182,234,307,729,754,2312`) and 11 productivity mocks of a bare `{summary: …}`. Fix: read `result.data` as the
        schema's inferred type (see #113), delete the branches, rebuild the mocks as real `ScriptResult` values. About
        −300 `src` lines. Wire: none for real script output. Size M. V: HOLDS with the two keeps above; each payload was
        run through the real schema by probe. Extends #60 and #65.
- [ ] 94. Error classification that never classifies. Extends #59, #63, #67.
      - The three analyze classifiers map "timeout", "-1743", "not running" to specific codes, but sit in `catch` blocks
        a script failure never reaches (it is returned, not thrown), so a real timeout gets the flat `STATS_ERROR` /
        `ANALYSIS_ERROR` (`OmniFocusAnalyzeTool.ts:103-123,1129-1157,2370-2403`). #63 proposed merging the three; merged
        as they are, they stay dead. Either delete them and let the catches use `handleErrorV2` (−70 lines), or apply
        one classifier to `result.error` in the returned-error branch. The second changes wire error codes for real
        failures, for the better. Decided (#137 c): the second, shared by all three tools. V: HOLDS; the verifier read
        every path out of `execJson` and found no input that yields a specific code today.
      - `categorizeError` (255 lines, 41 branches) decides only the failure-log category and the metrics breakdown for a
        returned error. `createCategorizedError` takes 11 positional parameters; five fields have no reader; the
        `context` parameter is never passed (`src/utils/error-taxonomy.ts:37-78,83-337`). The taxonomy reaches the wire
        only for thrown errors, through `handleExecuteError` and seven direct `handleErrorV2` calls. The same
        permission-error test (`-1743` or `1743`) is written in ten places and the permission-instructions text in three
        (`src/tools/base.ts:73-83,414-452,572-578,662`; `src/utils/error-recovery.ts:52-81`;
        `src/utils/permissions.ts:49-66,103-109`; the three analyze classifiers above). Fix: a table of
        `{type, patterns, message, recovery, actionable}` rows; after #59's deletions and the analyze decision, two
        classifiers remain (taxonomy, startup permission probe). `error-taxonomy.ts` 409 → about 200. Keep the
        `ScriptErrorType` string values byte-identical: the failure-log clustering reads them offline. V: HOLDS, with
        the count corrected from seven to ten.
      - Size M.
- [ ] 95. Knobs that are constant at their only production caller still cross into the scripts and fork logic there
      (`OmniFocusAnalyzeTool.ts:555-556,582,1231-1240,2281,2313,2486-2490,3534-3535`):
      - productivity `includeProjectStats = includeTagStats = true`, `includeInactive: false`
      - workflow `includeRawData = false`, with about 80 lines of byte-budget machinery behind it
        (`workflow-analysis-v3.ts:74-113,381-417,530-543`)
      - recurring `activeOnly`, `includeCompleted`, `includeDropped`, `includeHistory`; the third filter clause is
        logically dead in every configuration, in both scripts
      - reviews pass only `{operation, daysAhead: 7}`; the script also implements `overdue`, `status`, `folder`, `limit`
      - pattern `include_completed: false`, which is why `isLiveTask` exists; only two of seven detectors use it, and
        `estimation_bias.completed_with_estimates` is always 0
      - Also: `generatePatternSummary` computes a health score and five totals that nothing returns (`:2232-2268`, and a
        stale comment at `:623-626` says it ships); the meeting-notes text path carries `existingProjects` (always
        undefined, so `matchToProject` never runs), an unproducible `'projects'` mode and three flags never read
        (`:2691-2713,3243,3350-3358,3410-3431`); `normalizeProjectStatus` normalizes a JXA vocabulary the OmniJS scan no
        longer emits (`:180-196`); `review_gaps` averages a field it is never given
        (`review-gaps-analyzer.ts:7,22,59-64`). About −300 lines across tool and scripts. Wire: none for the constant
        values; `completed_with_estimates` and `include_raw_data` are on the wire (#137). Size M. V: HOLDS with a
        correction: script vm tests pass the non-production values (`includeInactive:true`, recurring
        `includeHistory:true`, reviews `overdue`/`status`), so budget for re-targeting them, not just dropping an
        argument.
- [ ] 96. Write-path and executor leftovers:
      - `formatForCLI` acts only when `MCP_CLI_TESTING` is set; nothing sets it (`OmniFocusWriteTool.ts:2769-2804`).
      - `BatchCreateSchema` and `BatchItemSchema` are never parsed at runtime; the description text on them was
        hand-edited in OMN-239 and OMN-243 although nothing advertises it (`schemas/batch-schemas.ts:17-61`). See #102
        for their test.
      - The `{kind:'notFound'}` resolution exists only so the validator and emitter can reject it; no lowering
        constructs it (`mutation/types.ts:46,51`; `validator.ts:24-25,196-243`; `emitter.ts:136,159,279`).
      - `DependencyGraph.getStats`/`getRootItems`, the `resolveParentTask` alias, the compiled batch `target`, the
        `?? true` defaults that repeat the schema's, and "inlined from BatchCreateTool" banners.
      - `OmniAutomation.executeBatch` has no caller (`OmniAutomation.ts:392-424`).
      - `MetricsCollector`: four record fields never set (`cacheHitRate` is always undefined), `correlationId` never
        read, four methods with no caller (`src/utils/metrics.ts`).
      - `createLogger`: a per-call context parameter nothing passes, a `STRUCTURED_LOGGING` mode nothing enables, an
        `[ERROR_METRIC]` line nobody emits though `docs/user/PRIVACY_AND_LOGGING.md` documents it
        (`src/utils/logger.ts:123-247`).
      - `PermissionChecker`: a singleton with a 15-second cache for one startup call (also [OMN-396]);
        `script-size-monitor.ts` options for one fixed caller; `getSystemTimezone`'s chain of child processes for one
        error message; `safe-io.ts`'s self-declared-dead envelope types; `SystemTool`'s unreachable `default` branch.
      - About −650 lines. Wire: `method:'ast'` metadata, the `'tags'` tool name in `tag_manage` envelopes and the "URL
        scheme not implemented" message are visible and stay unless decided (#137). Size M across several small PRs. V:
        HOLDS (both halves). Extends #60.
- [ ] 97. Read-path machinery with no production consumer:
      - `FilterPipeline` advertises a pluggable emitter; `emit()` takes no argument and the JXA emitter went in OMN-64.
        Validator tautology warnings are computed on every call and discarded. `getFieldAccessor` is an identity
        function. `types.ts` exports six node factories and type guards that `builder.ts` re-declares privately.
        `buildAST` runs three times per task list query (`filter-generator.ts:65-126`; `validator.ts:299-358`;
        `emitters/omnijs.ts:239-244`; `types.ts:106-124,515-537`). **Keep** `isLiteralNode`: `QueryCompiler` uses it.
      - The TypeScript re-sort on the main task path cannot run (`OmniFocusReadTool.ts:645,667-670`). Keep `sortTasks`
        itself; `smart_suggest` uses it.
      - Filter keys with no reader or no producer: `TaskFilter.mode/limit/offset`, `hasRepetitionRule`, `project`;
        `ProjectFilter.needsReview/folderId/limit/offset`; `CompiledQuery.fastSearch`. The `NormalizedTaskFilter` brand
        is optional, so it enforces nothing yet must be stripped at runtime (`src/contracts/filters.ts`). **Do not
        delete `projectStatus`** (#101). `SystemTool.ts:397` sets `mode` and `limit`, and `FILTER_PROPERTY_NAMES` lists
        these keys; both need the same edit.
      - The perspectives script prepends the whole helper bundle (14 helpers, `HELPER_CONFIG`, `validateProject`) and
        calls only `formatError`; so does `get-recurring-patterns.ts`. Nothing reads `HELPER_CONFIG`
        (`scripts/shared/helpers.ts:8-169,207-310`; `helper-context.ts`). About −330 lines.
      - Two of three tag script modes (`'names'`, `'full'`) and three options serve only the cache warmer, whose entries
        nothing reads (`tag-script-builder.ts:115-192,314-488`). About −290 lines once [OMN-349] removes the warmer
        path.
      - About −850 lines. Wire: none. Size M. V: HOLDS with the two keeps. Extends #57.
- [ ] 98. Barrels and forwarding layers. Extends #56, #57.
      - `src/contracts/ast/mutation/index.ts` has zero `src` and `scripts` importers and 15 test importers; it produces
        129 of `ts-prune`'s 261 unused-export lines, hiding the real ones. Point the tests at the defining modules and
        delete it.
      - `src/omnifocus/script-response-schemas.ts` only re-exports, is bypassed by two direct imports, and re-exports
        five names nothing in `src` imports. Keep one door: 17 test files import the barrel path, so keeping the barrel
        and removing the bypasses is the lower-churn choice.
      - `AnalysisCompiler` returns `input.analysis` with `scope: undefined` added (113 lines plus a 100-line test).
        After #64 it is the identity function.
      - `MutationCompiler.compile` mostly copies fields; see #108.
      - Wire: none. Size S each (the mutation barrel touches 16 files, all mechanical). V: HOLDS.
- [ ] 99. `V2`–`V4` suffixes with no surviving sibling. 15 exported names (`createErrorResponseV2`, `OperationTimerV2`,
      `StandardResponseV2`, `buildListTasksScriptV4`, …), 447 uses across `src` and `tests`; none of the nine checked
      has an unsuffixed definition. Internal names only; the wire literal `optimization: 'summary_first_v2'` stays.
      Rename in the same pass as #121, or leave: churn with no behavior. Size M (mechanical). V: measured by the
      coordinator.

### Keep — a reader called it dead and a verifier showed otherwise

- [x] 100. ~~`.id || taskId` in the task-update response is a dead fallback.~~ `taskId` is the only source of the id
       (verify-b).
- [x] 101. ~~`TaskFilter.projectStatus` has no reader.~~ It is the only key on which
       `AND:[{status:'dropped'},{status:'completed'}]` conflicts in `mergeConflictChecked`. Without it that filter
       compiles to `completed === true && taskStatus === Dropped`, which never matches, and a loud VALIDATION_ERROR
       becomes a silent empty result (verify-c, by probe).
- [x] 102. ~~Delete most of `tests/unit/tools/batch/batch-schemas.test.ts` with the dead schemas (#96).~~ Through the
       dead wrapper it holds the only pins for live `CreateDataSchema` behavior: `project: null` on create, rejection of
       legacy `'on-hold'` and `'done'`, acceptance of `YYYY-MM-DDTHH:mm`, string coercion of `flagged` /
       `estimatedMinutes` / `sequential` on create, and string coercion of the four batch options (which no test
       anywhere covers for the live schema). **Port** those cases to `write-schema.test.ts` (verify-e).
- [x] 103. ~~"OMN-239 control" and "OMN-243 control: clean rollback" are duplicate tests.~~ They send different requests
       (`stopOnError`, `parentTaskId`, mocked vs real delete builder) and assert different things (verify-e).
- [x] 104. ~~A per-file `afterEach(() => vi.restoreAllMocks())` is the safe way to drop 33 manual `mockRestore` calls.~~
       A probe showed it also removes the `tests/support/setup-unit.ts` stub on `OmniAutomation.prototype.executeJson`,
       after which a test without its own stub reaches `osascript`. Restore named spies, or re-install the stub in a
       `beforeEach` (verify-e).

### Collapse — one rule, several copies

- [ ] 105. The task-row script exists as four templates (filtered and inbox, each sorted and unsorted, about 330 lines).
       They differ in the collection iterated, a `mode` label and a warnings block. The two outer builders repeat the
       same effective-filter, honesty, projection and folder-guard sequence line for line
       (`script-builder.ts:508-619,688-762,816-993`). Drift lineage: OMN-218 round 2 (inbox had no folder guard),
       OMN-330 (inbox projection skipped `dueSoonDays`), OMN-335 slice 2 (inbox had no sort). The count script is a
       fifth loop with its own semantics: a `maxScan` cap of 10,000, a per-task `try/catch` that silently uncounts a
       throwing task, and the completed default applied inside the predicate (`:2010-2132`); projects and folders
       already count by running the row script with `limit: 0`. Lineage: OMN-52, OMN-190. Fix: one
       `buildTaskRowsScript(filter, {source, sort, …})`; by-id single becomes by-ids with one id; count becomes the row
       template with `limit: 0`. 9 task builders and wrappers become 3. About −280 lines. Wire: `mode` and the wrapper
       metadata reach one response, `system` diagnostics `testScript:'list_tasks'` (`SystemTool.ts:394-401`);
       `filters_applied` on countOnly is visible; the count edge cases change (#137). Extends [OMN-312]. Size M. V:
       HOLDS with the diagnostics correction.
- [ ] 106. Read scripts return seven result envelopes, and each handler re-declares the shape with an `as {…}` cast. The
       task wrapper builds ten metadata keys; the handler reads one. The JXA wrapper (`Application('OmniFocus')` +
       `evaluateJavascript(JSON.stringify(src))` + catch) is written nine times across three files; the OmniJS
       `getFolderPath` three times; `x ? x.toISOString() : null` 13 times (`list-tasks-ast.ts:117-131,181-194`;
       `script-builder.ts:1535-1544,1630-1668,1692-1701,1811-1820,1944-1970`; `tag-script-builder.ts`). Fix: one read
       envelope from one `wrapOmniJS(src, context)`, one `FOLDER_PATH_SNIPPET`, handlers typed by `z.infer`. Include the
       analyze tool's own copy of the task envelope schema (`OmniFocusAnalyzeTool.ts:342-345`). About −150 lines. Wire:
       none except the diagnostics path in #105. Extends [OMN-160]. Size M. V: HOLDS with the two additions.
- [ ] 107. "The data for creating a task" has about nine types and seven hand-written conversions, renaming `project` →
       `projectId` → `project` twice, ending in a double cast. The three task mappings disagree on defaults that
       `lowerTaskCreate` normalizes anyway (`OmniFocusWriteTool.ts:470-482,556-563,599,1737-1752,2037-2060,2257-2276`;
       `mutation/defs.ts:456-495`; `mutation-script-builder.ts:445-450,700-714`). Lineage: OMN-198 then OMN-206 (PR
       #142, the Vertical Contract Matrix's layer-4 example) fixed the same dropped field in two of the copies.
       Local→UTC date conversion is hand-written at 22 call sites in 10 places, with three different failure behaviors.
       `sanitizeTaskUpdates` (123 lines) repeats the strict schema's allow-list and the lowering's clear-flag handling,
       and returns `Record<string, unknown>`, so the update payload is untyped from there to the lowering
       (`utils/task-sanitizer.ts`). Fix: one `toTaskCreateData(data, container)` for all three routes;
       `BatchTaskSpec = TaskCreateData & {tempId, parentTempId?}`; one `toUTCDates()`; delete `TaskCreationArgs` and the
       sanitizer. About −330 lines. Wire: removing the sanitizer changes the `changes` echo and `fields_updated` for
       clear flags, and the "No valid updates provided" early return for `changes:{}` and for all-false clear flags
       (#137). Size M. V: HOLDS (B2); B5 and B6 with the count and early-return corrections.
- [ ] 108. Write routing is written three times and handlers repeat one skeleton eight times. The task
       update/complete/delete `switch` appears in `executeValidated` and again in `dispatchTaskOperation`; the project
       `switch` in `handleProjectOperation` and again in `dispatchBatchOp`; `buildTaskCompiledForBatch` hand-builds a
       second `CompiledMutation` (`OmniFocusWriteTool.ts:430-453,1193-1251,1685-1713,1851-1888`). Each handler is timer
       → missing-parameter block → build → `execJson` → error block → invalidate → respond, about 160 skeleton lines
       across eight; task and project complete/delete are line-for-line twins (`:726-1036,1256-1513`). There are 34
       `createErrorResponseV2` sites. Fix: one `runOp(target, operation, …)` used by single and batch routes, and a
       table of `{build, schema, errorCode, hint, cacheEvent, respond}` rows with one `runWrite`. About −400 lines.
       Wire: keep error codes and hints per row. Size M. V: HOLDS.
- [ ] 109. Batch follow-ups build a full single-op response, then `batch-response-flatten.ts` re-parses it. The entity
       sits in one of three places depending on the handler, and the flattener must know all of them
       (`OmniFocusWriteTool.ts:1585-1605,1657-1680,1867-1888`; `batch-response-flatten.ts:74-213`). Lineage: OMN-333 (PR
       #282), every complete/delete row flattened to `id:'unknown'`. Fix: split each handler into execute (a small typed
       outcome) and respond; batch consumes outcomes. About −120 lines. Wire: the batch row shape must come out
       identical. Size M. V: HOLDS; commit confirmed.
- [ ] 110. Batch create has two executors and four copies of the tempId rules. The fast path (one script) is skipped for
       any item with a `repetitionRule`, a reason from before the mutation AST: `lowerTaskCreate`, which both paths
       share, already lowers repetition (`OmniFocusWriteTool.ts:2016-2101,2242-2334`; `mutation/defs.ts:382-400`).
       Repeating-task batches pay one process spawn per item. "Duplicate tempId" and "unknown parent" are each checked
       in up to four places with different wording, and the preview never checks cycles. A tool-level pre-flight guard
       re-checks creates that every `MUTATION_DEFS` route now guards, with a stricter rule for in-batch children
       (`:1522-1545`). Fix: add `repetitionRule` to `BatchTaskSpec`; let the preview build the same `DependencyGraph`
       execution uses (fixes #83). About −160 lines. Wire: preview error strings change; failure granularity changes for
       repeating-task batches; needs a live `/verify` (matrix row 6). The pre-flight's reject-before-any-create property
       is a decision (#137). Size S then M. V: HOLDS; the stale reason is in commit `3d469c21`'s original comment. No
       test depends on the pre-flight.
- [ ] 111. `mutation-script-builder.ts` is a 610-line test sandbox guard plus 12 copies of a four-line pipeline;
       `tag-mutation-script-builder.ts` has 7 more. Each runs `dispatchMutation → validate → emit → wrapInLauncher` and
       returns `operation`/`target`/`description` fields only tests read. `defs.ts` imports 9 guard functions and
       `BatchTaskSpec` from the builder, and the builder imports `dispatchMutation` from `defs.ts`: the only import
       cycle in `src`. The guard's startup half lives in `src/utils/sandbox-guard.ts`, which is why #74 has two places
       to look. Fix: move the guard and `BatchTaskSpec` out; add one `buildMutationScript(key, data)` beside
       `dispatchMutation`; delete both builder files. About −250 lines; a new route then needs a registry entry only.
       Wire: none. Size M (over 10 files with tests: blast-radius approval). V: HOLDS with the counts corrected.
- [ ] 112. Four analytics runners are about 55% copied skeleton (about 295 of 534 lines): cache lookup, build, run,
       error map, reshape, cache set, respond. The cache comes in three incompatible styles (reshaped data; whole
       envelope replayed; whole envelope with patched metadata), hit and miss paths emit different metadata keys, and a
       "bump vN when the cached shape changes" rule is restated in six comments
       (`OmniFocusAnalyzeTool.ts:548-654,806-944,1002-1158,2274-2404,2482-2626,3547-3561`). Fix: one
       `runCachedAnalytics({op, key, script, schema, reshape, findings, …})` with one cache style and the version inside
       the helper. About −200 lines; fixes #84. Wire: cache-hit metadata becomes consistent with misses. Size M. V:
       HOLDS.
- [ ] 113. Hand-written types shadow schema-inferred types, and one is a phantom. `SlimTask`, `ProjectData`, `TagData`
       duplicate `SlimmedDataSchema`; `ReviewListData` duplicates `REVIEWS_LIST_TYPED_SCHEMA` and admits an `items` key
       the strict schema rejects; `ScriptExecutionResult` is a looser twin of `ScriptResult`; `TaskOperationDataV2`
       types only error envelopes whose `data` is `{}`; each pure analyzer declares its own input row, so the tool
       reshapes scan rows before every call. Seven modules describe a script result or a tool response; three carry the
       information (`script-result-types.ts`, `response-schemas/*`, `response-format.ts`). Six task-shaped types exist,
       two of them live. Lineage: `SlimTask` declared two field names no emitter wrote, which "silently zeroed
       waiting_for's days_waiting" (PR #227 round 4). Fix: `z.infer` everywhere; delete `script-response-types.ts` and
       `response-types-v2.ts`, moving about 60 surviving lines next to their one consumer. About −330 lines. Wire: none.
       Size M. V: HOLDS. Extends #56, #58, #65.
- [ ] 114. Rules that exist on both sides of the script boundary, or twice on one side:


      - Review-due status in four places with two rounding rules (`Math.ceil` in the script and the handler,
        `Math.floor` in `review-gaps-analyzer.ts`); `now` is threaded from TypeScript into the script only to keep two
        copies in step; `list_for_review` then repeats `capped` and `cap` at the top level of metadata and inside
        `coverage` (`projects-for-review.ts`; `OmniFocusAnalyzeTool.ts:3602-3644,3675-3677`).
      - "Overdue" in five places; TypeScript `analyzeDeadlines` rounds a task one hour overdue to 1 day, the overdue
        script to 0. The same `Math.floor` over a 24-hour window puts a task due tomorrow morning into `due_today` when
        it is less than 24 hours away (noted by the review of #322). `pattern_analysis` runs two due-date-bunching
        detectors with thresholds `> 5` and `> 8`, and the first one's message says "5+".
        The `deadline_health` bunching detector was removed in #322 (OMN-410, decision k1); `due_date_bunching` is the one
        answer.
      - "Available": `wip_limits` re-derives it in TypeScript while the scan already computes per-project counts in
        OmniJS; `sequential: false` is hardcoded (#29).
      - Recurrence-rule parsing and name inference in two scripts that have drifted; one carries game-specific
        project-name heuristics the other lacks.
      - The screen-and-evidence envelope built twice (`waiting_for` inline, `clarify_candidates` extracted).
      - `date-extraction.ts` re-implements `formatLocalDay` (#26).
      - Fix: one snippet per rule in `scripts/shared/`, the script emitting per-row status so the handler loop goes.
        About −200 lines; fixes #86. Wire: day counts, `available_tasks` and inferred frequencies can change (#137)
        (`deadline_health.items.bunched_dates` is already gone, removed in #322); A11 needs a live check. Size M. V:
        HOLDS with corrections folded in.

- [ ] 115. Query-compiler and mode repetition:


      - Three near-identical 18-line disposition tables that are really allow-lists of 0–2 keys; a reject loop that
        cannot fire (`TASK_KEY_DISPOSITION` has no `'reject'` entry); two AND-merge implementations with one conflict
        rule; seven near-identical empty-branch error blocks (`compilers/reject-filters.ts:19-95`;
        `QueryCompiler.ts:205-303,354-365`; `transform-project-filters.ts:198-303`; `filter-merge.ts:119-146`).
      - Mode semantics live in five places; the mode list is spelled in four type and enum declarations plus the
        advertised enum; `forecast_past` re-enters `handleTaskQuery` recursively and patches `metadata.mode` back
        (`task-query-pipeline.ts:43-178`; `OmniFocusReadTool.ts:300-346,916-968`).
      - Five sort types and three comparators for one concept; `SortOption` omits `plannedDate`, papered over with
        casts.
      - Tasks and projects each normalize `sort`, `id` and injected fields their own way (#87).
      - Fix: allow-list constants; one `emptyBranchError`; `MODE_DEFINITIONS` entries gain `injectFields` and
        `metaLabel`; one `normalizeQueryControls`. About −300 lines. Wire: error wording must be preserved. Extends
        [OMN-354], [OMN-368]. Size M. V: HOLDS.

- [ ] 116. Two osascript executors with two ~100-line spawn functions. `DiagnosticOmniAutomation` extends
       `OmniAutomation` but re-implements the spawn; OMN-321 (`c25bd7b5`) and OMN-359 (`87cbc18f`) each patched both
       copies. It skips `monitorScriptSize` and pending-operation tracking ([OMN-327]). Fix: one
       `spawnOsascript(script, {timeoutMs, onEvent?})`. About −90 lines. A merged spawn has to choose on four points
       where the copies differ today: the diagnostic one hardcodes a 120 s timeout and ignores
       `OMNIFOCUS_SCRIPT_TIMEOUT`; its error details carry the unwrapped script; it always wraps; it imports
       `child_process` statically while the parent imports it dynamically for `vi.mock`. Wire: `system diagnostics`
       success output unchanged if the wrapper stays; failure details and the size cap change. Size S. V: HOLDS, with
       those four differences added by the verifier.
- [ ] 117. Stdio and HTTP each build their own shutdown, and pending operations drain three ways. `runServer` evaluates
       the cache-warm flags twice, once to decide and once to choose a log line; that block is why it nests five deep
       (`src/index.ts:54-408`; `src/utils/shutdown.ts`). In `http-server.ts`, auth is stored and checked in two classes,
       `writeHead` + `JSON.stringify({error, message})` appears 21 times, GET and DELETE are the same 30 lines. About
       −280 lines. Sequence with [OMN-400] (SDK v2 `serveStdio`) and [OMN-356] rather than ahead of them. The stdin-EOF
       unbounded drain is load-bearing. HTTP is a live transport (the KMM server, the Windows setup guide): this is
       consolidation, not removal. Size M. V: HOLDS. Extends [OMN-373], [OMN-375].
- [ ] 118. The read-path cache stores three entry shapes for three entities (projects rebuild the response, tags store
       the whole response, folders rebuild); the tags key is a constant fossil of an old option tuple; `CacheManager`
       computes a SHA-256 over the payload on every `set` and every `get` of an in-process `Map`; `invalidate(cat)` and
       `clear(cat)` do the same thing; `validateAllEntries` has no caller. `CacheWarmer` builds a whole
       `OmniFocusReadTool`, the only `cache → tools` import (`OmniFocusReadTool.ts:1338-1360,1515-1538, 1717-1748`;
       `src/cache/CacheManager.ts:59-178,279-294`). Fix: one `cachedList(category, key, fetch, toResponse)`. About −60
       lines. Land with #24 [OMN-349]. Size M. V: HOLDS.
- [ ] 119. Prompts and the parked insights:


      - Six one-method classes hold prose: 43 `{role, content:{type:'text', text}}` literals, about 250 of 994 lines
        are wrapper; `toPromptReference` has no caller; a third hand copy of the cache TTL table (#39). The prompt
        examples match today's schemas, and nothing tests that. Superseded in part by [OMN-402] (render prompts from
        the skill's reference files): do it there.
      - `src/contracts/ast/insights/` (696 `src` lines, 351 test lines, plus `analytics-types.ts`) is parked for
        OMN-95. Its banner says the live `workflow_analysis` "still uses the script-side insight pipeline"; OMN-291
        deleted that pipeline, and absence tests now pin the response as measurements only. Finishing OMN-95 as
        written would reverse OMN-291. Decided (#137 i): remove the subtree.
      - Size M. V: prompts HOLDS (ten example calls parsed against the schemas); insights HOLDS with the layer corrected (the OMN-291 decision and its tests forbid the
        output, not the script schema).

### Split — move, don't change

- [ ] 120. `BaseTool` and tool dispatch (`src/tools/base.ts`, 685 lines; `src/tools/index.ts`):


      - `withCorrelation` constructs a new tool on every call, and so a new `OmniAutomation`, `CircuitBreaker`,
        logger and (for `system`) `DiagnosticOmniAutomation`, and the id never arrives: all four subclass
        constructors take `(cache)` only, so the clone's `correlationId` is undefined. Tool log lines have never
        carried the prefix and the metrics field is always empty. `supportsCorrelation` is always true.
        `BaseTool.execute` already opens a per-call `AsyncLocalStorage`; carry the id there. This is also #59's root
        cause. **Order matters:** two things rely on the rebuild today. `DiagnosticOmniAutomation.diagnosticLog` is
        append-only and would grow without bound on a shared instance, and a shared `CircuitBreaker` would start
        accumulating and logging. Land #59 and #116 first.
      - `logToolFailure` and `logNormalization` each repeat a mkdir + local-day filename + append block; the record
        shape they write is declared nowhere, and the reader's type in `src/diagnostics/failure-log.ts` is a hand-kept
        mirror. Move both writers beside the reader with one shared type. File names and record keys must stay
        identical: the weekly diagnose job reads them.
      - `registerTools` is 154 lines, about 20 of them registration; one call is timed three times.
      - `getVersionInfo` runs `git rev-parse` synchronously on every call; three of four callers, including the HTTP
        `/health` handler, need only the version string. A second function of the same name in `version-detection.ts`
        only forwards.
      - `base.ts` 685 → about 330 with #59's deletions. The shared failure-log record type must keep `errorType` as the key and `schemaDescription` required. Wire: none. Size M. V: HOLDS, with the `withCorrelation` correction (shown by probe) and the ordering constraint.

- [ ] 121. `OmniFocusAnalyzeTool` holds five subsystems that share no private state: v3 analytics runners; the pattern
       engine (13 detectors, about 760 lines, no instance state at all); the meeting-notes text heuristic (about 425,
       pure); the meeting-notes database pre-flight (about 380, needs `execJson`); reviews (365, needs `execJson`, cache
       and `handleErrorV2`; two of its three operations are mutations, and they are why the whole tool is
       `readOnlyHint: false`). Fix: `pattern-analysis/`, `meeting-notes/`, `reviews.ts`, each taking a small runner. The
       class falls from 3,851 to about 1,100 lines with no logic change. Tests drive everything through `tool.execute`
       (115 calls; one private spy, `groupTasksByProject`). Wire: none if moved verbatim. Size L (one move per group).
       V: HOLDS; the meeting-notes entry method needs the runner too.
- [ ] 122. `OmniFocusReadTool` holds five entity handlers, advertisement text and cache policy. Tags, folders and
       perspectives (about 290 lines) and projects (about 320) share nothing with the task module (about 670) beyond 136
       lines of helpers. Nine copies of the script-error block. Lineage: OMN-309, 310, 311 each fixed the same "silently
       dropped limit/offset/sort" class one entity at a time. Fix: `read/tasks.ts`, `read/projects.ts`,
       `read/catalog.ts`, `read/shared.ts`; the class keeps advertisement and a dispatch table. Do #105, #106 and #81
       first so the moved code is smaller. Size M. V: HOLDS.
- [ ] 123. `OmniFocusWriteTool`: tag management (about 170 lines), dry-run preview (about 155, pure) and bulk delete
       need nothing from the class beyond `execJson`, `cache` and `logger`; batch orchestration (about 840) depends on
       the single-op handlers, not the reverse. Fix after #107–#110: `TagManageHandler`, `BatchExecutor`,
       `WritePreview`, and the handler table. Two private spies to rewrite first (`executeBatchCreates`,
       `dispatchTaskOperation`). Size M. V: HOLDS.
- [ ] 124. Layout:


      - Seven of nine `src/diagnostics` files are used only by `scripts/` (about 700 lines compiled into the server's
        `dist`); `tool-schema-registry.ts` constructs all four tools at import; `linear-filer.ts` is unwired by its
        own banner. Move the seven to `scripts/lib/diagnostics/`. Over 10 files with tests.
      - `OmniAutomation.buildScript` is pure `{{key}}` substitution reached through the executor; it is the only
        reason subclasses use the `omniAutomation` getter (7 callers). Move it to `scripts/shared/`.
      - Small leftovers of the pre-unified layout: `src/tools/tasks/` (2 files), `src/tools/schemas/` (1),
        `src/omnifocus/scripts/system/` (1), `src/utils/constants.ts` (one constant, one importer), and `unified` as a
        directory name when every tool is unified. Fold into #121–#123 rather than a rename PR of its own.
      - The `diagnose-failures` npm script name must stay: the launchd job outside the repo runs it. Size M. V: HOLDS.

### Tests

- [ ] 125. About 80 hand-run scripts (about 12,000 lines) under `tests/` that nothing runs, about 60 of which cannot
       run. Vitest's include is the default `*.test.*` / `*.spec.*`, so `tests/integration/test-*`, `tests/manual/**`
       (43 files), `tests/performance/**`, `tests/v2-integration/**`, the loose `tests/test-*` and
       `tests/smoke-test-v2.ts` are invisible to every npm script. Most call removed tools (`create_task`, `list_tasks`,
       `tasks`, `manage_task`) or import deleted modules (`RobustOmniAutomation`, `scripts/export.js`,
       `UpdateProjectTool`). `typecheck:test` still parses most of them; OMN-176 edited four to get the gate green.
       `test:performance` matches zero files and passes. Fix: archive per the docs rule; keep
       `tests/manual/test-extensions.js` if it is still used after OmniFocus upgrades. Size S (one PR, over 10 files).
       V: coordinator spot-check (vitest config, tool names, file counts). New beyond #53, #54.
- [ ] 126. Fixtures are written out in full in every test: the largest single source of lines in the four biggest unit
       files. Task and project row literals of 10–13 lines each (29 and 38 in the analyze test, which has four local row
       factories, one per `describe`); 103 mutation request literals in the write test (26 of them batch);
       `script-response-schemas.test.ts` restates a full payload per variant (239 tests, 146 asserting only
       `success).toBe(false)` against 19 references to `issues`). Fix: `taskRow(overrides)` / `projectRow(overrides)`
       factories, a `mutation(...)` request builder, base-plus-patch tables for the schema file, and
       `expectRejectAt(schema, payload, path)` so a reject test says why. About −2,000 to −2,600 lines. Size L (slice
       per `describe`). V: HOLDS with the literal count corrected.
- [ ] 127. Fixtures that bypass the contract. Mocks at the `execJson` / `executeJson` seam return shapes the strict
       schemas reject, which is how #93's dead branches and #80's missing fields stayed green. Fix: build seam fixtures
       by parsing them through the real response schema, so an impossible fixture fails at setup. Do this before #93.
       Size M. V: follows from #80, #93.
- [ ] 128. Repeated per-file harness. 15 cache doubles in at least 7 member shapes; 12 `vi.mock(OmniAutomation)`; 17
       `execJson` spies; 6 copies of "extract the OmniJS program", with three different regexes; 7 local two-level vm
       runners beside the shared `omnijs-vm-fixture.ts`; 16 `child_process` mocks; 33 manual `mockRestore()` calls in
       one file with no `afterEach` (see #104). `tests/unit/helpers/` has 2 files. Fix: `createMockCache()` for the
       5-member superset (leave the cache-warmer double and the `MockCache` subclass), `makeTool(Ctor, {exec})`, one
       extraction helper (the `sandbox-guard-omn361` regex is the strictest), one vm runner. About −400 lines; the point
       is one place to change before the splits. Give tools an injectable executor so tests pass `{exec}` instead of
       spying a protected method; a module that captured the executor at construction would bypass today's spies. Size M
       (about 45 files: blast-radius approval). V: HOLDS with counts corrected. Extends #61, #62.
- [ ] 129. Smaller test items:


      - `tests/unit/guards/jxa-newline-escape.test.ts` has guarded nothing since `f143e44e` (2026-01-04): its file
        list is empty and its one test cannot fail. Delete. V: HOLDS (run).
      - The write tool's rollback block (`OmniFocusWriteTool.test.ts:1171-1848`) is a family of scenarios: nine tests
        restate the same spy, create mock and request. Three (`:1523,1684,1807`) have identical setup and merge
        without losing an assertion. A `runAtomicBatch({ops, rollback})` builder takes about 680 lines to 300.
        `batch-create-project-field.test.ts` is a true `it.each` table (302 → about 70).
      - Six root-level "phase" and "fix verification" files (`ast-phase3-builders`, `ast-phase4-recurring`,
        `tag-operations`, `tag-conversion`, `task-search-limit`, `performance-optimizations`) mostly repeat guards
        that live elsewhere. **Move first:** the only pins for `includeStats` builder text are in two of them
        (`performance-optimizations.test.ts:30-58`, `ast-phase3-builders.test.ts:258-261`).
      - `OmniFocusAnalyzeTool.test.ts:1686` asserts both scoped reads are emitted but not the negative its title
        promises (no whole-database read). Strengthen it.
      - Ten `omn-*.test.ts` files (1,667 lines) rebuild the main file's harness; `buildFilteredProjectsScript` is
        tested in 12 files. Keep the ticket names as `describe` titles (the main files already do this 119 times) and
        move the blocks beside their seam, with #122.
      - `isCurrentRunName` / `isCurrentRunTagName` (#55) are also used by the OMN-84 acceptance tests
        (`run-id.test.ts:171-195`); edit those, don't only delete lines 136–160.
      - Size M. V: HOLDS with corrections folded in. Extends #55, #69. No test is skipped anywhere in `tests/unit`.

- [ ] 130. The integration suite has six ways to start a server and send requests. Three files in `tools/unified/`
       (`end-to-end`, `field-roundtrip`, `review-interval-round-trip`) hand-roll `sendRequest`, resolving on the first
       `result` line without matching ids (the bug OMN-146/181 fixed for their neighbours); they get the sandbox guard
       only by inheriting an environment variable, and no cleanup can reap their servers. `HTTPTestClient` inherits the
       guard the same way and re-implements fixture creation with pre-OMN-84 naming. The one-server-per-run design
       covers 17 of 31 files. Also: every fixture gets three tags nothing queries; `fullCleanup` makes seven osascript
       round trips, three of them whole-database passes, and five files force full mode mid-run; the setup log says "No
       orphaned test data found" after deleting orphans (the sum omits two counters); the two lifecycle modules are
       47–50% comments, most narrating review rounds. Fix: move the three raw files onto `UnifiedTestServer.start()`
       (about −150 lines); one fixture-name helper; measure before merging the sweeps into one script. Extends #55. Size
       M. V: coordinator spot-check only.

### Tooling

- [ ] 131. The dev-loop, benchmark and real-LLM tooling points at removed tools and files. `test:dev`
       (`scripts/test-quick.sh`, which runs the whole integration suite and needs Ollama), `test:comprehensive`,
       `benchmark`, `scripts/run-diagnostics.sh`, `scripts/diagnose-benchmark-environment.ts` all call pre-unified tool
       names. `scripts/measure-actual-script-sizes.js` measures seven helper functions and six scripts that no longer
       exist; `docs/dev/SCRIPT_SIZE_LIMITS.md`, which CLAUDE.md cites as the live measurement, relies on it.
       `setup-real-llm` pulls sub-4B models while the test it prepares says sub-7B models cannot produce the envelopes.
       Fix: delete five scripts and their npm entries; delete or port the benchmark with a `success` check (decision);
       correct the CLAUDE.md pointer. About −1,200 to −1,500 lines. Overlaps [OMN-276] (in progress: fix the vocabulary;
       this item says most of it should go instead). Size M. V: coordinator spot-check (tool names, missing helpers, no
       `success` check).
- [ ] 132. CI and the gate list. CI's second job repeats install and build, then runs the unit tests and three steps
       that cannot fail (#92), keeps an `if: false` placeholder job and guards on a branch that no longer exists. No
       non-unit test runs in CI. The pre-merge gate is written out four times (`ci.yml`, `scripts/ci-local.sh`,
       `.husky/pre-push`, `package.json` `test:pre-push`) plus CLAUDE.md's prose; OMN-307 had to add `typecheck:test` to
       three of them separately. Fix: one job; one `gate` npm script the hook and `ci-local.sh` call. `ci.yml` 202 →
       about 70 lines. Keep the job name "Quick Validation" (a ruleset may pin it); whether unit tests join the required
       check is a decision. Size S. V: coordinator spot-check.
- [ ] 133. Configuration and scripts nothing uses:


      - 43 npm scripts: 3 aliases (`test:quick` ≡ `test:unit`, `test:all` ≡ `test`; `lint:strict` is deliberate), 6
        with no invoker (`test:pre-commit`, `test:pre-push`, `test:ci`, `test:quick:safe`, …), 4 whose target is broken
        or empty (#131, `test:performance`).
      - `vitest.config.ts`: the ignored `env` and `thresholds.global` blocks (#92), three coverage excludes for files
        that are gone, an unread `TEST_UNIT_ONLY`. Turning the thresholds on would make `test:coverage` gate at
        75/80/85: decide first.
      - `.eslintrc.json` (92 lines; ESLint 9 reads only `eslint.config.js`), the `chai` devDependency (no importer),
        `tests/scenarios/all-features.json` (no reader), `tests/README.md`'s `npm run test:features`.
      - `scripts/list-prompts.ts` regex-parses prompt source instead of importing the registry; its class-to-file map
        already lacks `GuidedReviewPrompt`.
      - `scripts/ops/` has three wrapper/installer pairs (1,338 lines) with copied PATH probes, watchdogs and plist
        substitution; `scripts/kmm/lib.sh` already shows the shared-library shape. Covered by [OMN-319] and [OMN-285];
        retire the integration stopgap ([OMN-303], 787 lines) first so the library is sized for two callers.
      - Size S each. V: coordinator spot-check.

### Docs

- [ ] 134. Two entry points are wrong, not merely stale.


      - `docs/README.md`: 14 of its 20 links are dead, and its "Key Learnings" say "We use JXA, not OmniJS" and
        "whose() is the key to performance", the opposite of this project's rules. Delete it or reduce it to a pointer
        to `DOCS_MAP.md`.
      - `AGENTS.md`: names `npm run cleanup:test-data` (it is `test:cleanup`); says `npm test` runs the unit tests (it
        also runs the integration suite); shows `process.stdin.on('end', () => process.exit(0))`, the pattern
        CLAUDE.md's MCP Lifecycle section replaces. Make it a short pointer to CLAUDE.md.
      - `docs/DOCS_MAP.md`: 4 dead links of 117; 17 docs under `docs/` are not listed.
      - Size S. V: measured by the coordinator.

- [ ] 135. About 33,000 lines of `docs/` are plans and specs for work that has shipped: `docs/superpowers/plans` (29
       files, 21,390 lines), `docs/superpowers/specs` (29 files, 5,304), `docs/plans` (15 files, 6,426). Code comments
       cite some as decision records. Of 29 citations from `src`/`tests`/`scripts` into these directories, 5 resolve
       (`docs/superpowers/specs/2026-07-02-kmm-test-ground-design.md`) and 24 point at five plans that earlier archive
       passes **already removed**: `2025-11-24-ast-filter-contracts-design.md` (10 citations, removed 2025-11-25),
       `2025-12-11-test-sandbox-design.md` (7), `2025-11-25-phase3-ast-extension-design.md` (3),
       `2025-11-24-querycompiler-taskfilter-integration.md` (2) and `snug-foraging-sloth.md` (2). Fix: archive completed
       plans per the docs rule, keep the cited spec, and fix or drop the 24 dangling citations. `lint:strict` exists
       only so these historical plans still run. This continues the 2025-12-23 consolidation analysis, which sent
       completed plans to the archive repository and kept active ones in-tree; the 58 `superpowers` files arrived after
       it and were never swept. Decision (#137). Size S. V: measured by the coordinator.
- [ ] 136. Dated analyses kept as if current: 14 files at `docs/` top level last touched 2025-12-17 (benchmark,
       profiling and cache-warming analyses, 3,900 lines); `docs/IMPROVEMENT_ROADMAP.md` (1,341 lines, self-labelled
       historical); two `SKIPPED_TESTS.md` (the one under `docs/dev/` describes "47 files, 646 tests"); three
       architecture documents (`ARCHITECTURE.md`, `docs/dev/ARCHITECTURE.md`, `docs/dev/AST_ARCHITECTURE.md`) plus
       `FILTER_PIPELINE.md`, which still names the deleted `QueryTasksTool`. Root `ARCHITECTURE.md` says the export
       query type exists (OMN-193 removed it) and gives test counts from an earlier era. Fix: archive the dated ones;
       one architecture document. Dated session logs stay untouched (the OMN-69 decision). Size S. V: measured by the
       coordinator.

### Decisions owed

#137 collects every place where the simpler shape changes something a client can see, or needs the owner's call. None
should be bundled into a cleanup PR.

- [x] 137. Decisions a–p, in the table below. Each names the item it gates. **All sixteen decided by Kip on 2026-11-30;
       the Decided column is the record.** Where a decision changes an item's own text (for example #93's "Keep
       `name || 'Unknown'`", now removed by p; #119's parked insights, now removed by i), the Decided column wins. The
       walk also added #138 and corrected #135.

| #   | Decision                                                                                                                                                                                                                                            | From       | Decided                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| a   | Should `error.details.script` (the full generated script) go to the client on a script failure?                                                                                                                                                     | #81        | **Drop `script` from `error.details`, keep `stderr`** (Kip, 2026-11-30). Lands with the #81 fix; changelog entry.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| b   | Surface duplicate-project-name warnings in the response, or delete the code?                                                                                                                                                                        | #88        | **Surface them**: `warnings` plus the matching projects, omitted when empty, same shape as the write tool; also on the countOnly path (Kip, 2026-11-30).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| c   | Apply one error classifier to returned script errors (specific codes on the wire), or delete all three?                                                                                                                                             | #94        | **One shared helper for read, write and analyze**: a returned script failure goes through the existing taxonomy; a recognized cause gets its specific code and recovery text, anything else keeps today's code. Delete the three analyze classifiers. BREAKING for recognized failures; land with [OMN-395] under one changelog entry (Kip, 2026-11-30).                                                                                                                                                                                                                                                                                                                                                |
| d   | Drop response metadata that describes knobs nobody can set: `include_weekends` (the velocity script has no weekend logic) and overdue's `include_completed` / `group_by`; also `method: 'ast'` and the `'tags'` tool name in `tag_manage` envelopes | #95, #96   | **All nine approved**: drop (1) `include_weekends`, (2) overdue `group_by`, (3) overdue `include_completed`, (4) `input_params.updateNextReviewDate`, (5) `include_project_stats` / `include_tag_stats`, (6) `include_raw_data` and (7) `method: 'ast'`; (8) label `tag_manage` responses `'omnifocus_write'`; (9) reword the access-denied message without the URL-scheme clause. Bump the affected cache-key versions. One BREAKING "metadata honesty" change per tool with a changelog entry; fix #66's legacy operation names in the same pass (Kip, 2026-11-30).                                                                                                                                   |
| e   | Sanitizer removal: accept the changed `changes` echo and "No valid updates" behavior, or keep a small normalizer?                                                                                                                                   | #107       | **Delete the sanitizer, keep the wire identical**: shared date conversion plus a small typed function that builds today's `changes` echo and `fields_updated` (clear flags shown as `field: null`) and decides "No valid updates provided" explicitly; the builder receives the typed changes. Only visible change is the #82 `has_date_changes` fix (Kip, 2026-11-30). Whether a task update should echo at all is left for a later pass.                                                                                                                                                                                                                                                              |
| f   | Count path: accept edge-case count changes when it reuses the row template; keep or drop `filters_applied`                                                                                                                                          | #105       | **Count by running the list script; keep `filters_applied` and `filter_description`**; drop the `optimization` label and the scan-limit `warning`. A task whose filter check throws now fails the count loudly, as a list already does. Measured live 2026-11-30 (one sample each): count ≈ 8 s, one-row list ≈ 8–9 s, totals agree (2,976 and 107), so the separate script buys no time. Correct CLAUDE.md's "33x faster" line in the same change (Kip, 2026-11-30).                                                                                                                                                                                                                                   |
| g   | Batch pre-flight guard: is reject-before-any-create wanted? Repeating tasks on the fast path (needs live verify)                                                                                                                                    | #110       | **(g1) Keep the batch pre-flight guard**, make its rule match the per-route guard (an in-batch child inherits its parent's container), and document reject-before-any-create as its reason. **(g2) Let repeating tasks take the one-script path**, gated on a live sandbox check that the rule persists on read-back; whole-script failure then marks every item failed. Retiring the per-item path is not part of this (Kip, 2026-11-30).                                                                                                                                                                                                                                                              |
| h   | Which `flagged asc` ordering is right; should task rows always carry `id`; should today mode's default response carry its injected fields                                                                                                           | #87        | **(h1) `flagged asc` is unflagged-first everywhere**; change the `smart_suggest` page sort to match. **(h2) Task rows always carry `id`**, as project rows do; update the description. **(h3) Make `reason` and `daysOverdue` real today-mode fields** (documented, requestable), strip `modified` from the default response; a small feature with its own ticket and matrix walk, not part of a cleanup PR (Kip, 2026-11-30).                                                                                                                                                                                                                                                                          |
| i   | Parked insights (OMN-95): re-scope against OMN-291, or remove about 1,050 lines                                                                                                                                                                     | #119       | **Remove it and cancel OMN-95**: delete `src/contracts/ast/insights/`, the helpers only it uses in `analytics-types.ts`, and its unit test (about 1,050 lines). The July evidence-not-verdicts rule and [OMN-291] rule out what OMN-95 would build; this supersedes the 2026-07-06 "do not delete" call. OMN-95 canceled in Linear 2026-11-30 with the reason; the code stays in history at `addd9bb` (Kip, 2026-11-30).                                                                                                                                                                                                                                                                                |
| j   | Recurrence inference: which keyword list survives, and do the game-specific heuristics stay?                                                                                                                                                        | #114       | **Read `FREQ=MINUTELY`, then delete all name and project guessing** from both recurring scripts; one shared rule reader; an unparseable rule reports unknown with its raw rule string; drop `_inferenceSource`. Kip's reason: the keyword and game rules were personal to his database and not neutral enough to apply to other users. Live 2026-11-30: of 62 repeating tasks, 60 parse from the rule; the other 2 are minutes-based, where the name lists matched nothing and the game guess reported "every 4 hours" for a daily rule. Fixes #86 by removal. Changelog entry and live check (Kip, 2026-11-30).                                                                                        |
| k   | `deadline_health` bunching (drop in favor of `due_date_bunching`?); `wip_limits` counts from the scan                                                                                                                                               | #114       | **(k1) Remove bunching from `deadline_health`** (`bunched_dates` and its "5+ tasks" sentence); `due_date_bunching` is the one answer. Live 2026-11-30 the two reported 5 days and 1 day from the same scan. **(k2) `wip_limits` uses the scan's per-project available count and the real `sequential` value**; delete the TypeScript recount (fixes #29's fabricated `sequential: false`). The recount reads the capped row list (cap 3,000; live 2,976). The two counts could not be compared from the wire, so the change carries a live before-and-after comparison (Kip, 2026-11-30).                                                                                                               |
| l   | Move the two review mutations to `omnifocus_write` so analyze can be `readOnlyHint: true`? (reopens OMN-284)                                                                                                                                        | #121       | **Move `mark_reviewed` and `set_schedule` to `omnifocus_write`, as its own BREAKING ticket** outside the cleanup, sequenced with the guided-review work; `omnifocus_analyze` then advertises `readOnlyHint: true` and the OMN-284 annotation test is updated to match. Full contract-matrix walk with live verify; skill, guided-review prompt and both descriptions change in the same slice; settle #138's single interval shape there. #121 still moves the review code verbatim first and changes no behavior (Kip, 2026-11-30, accepting the break).                                                                                                                                               |
| m   | Benchmark: delete, or port with a success check? Coverage thresholds: enforce or delete?                                                                                                                                                            | #131, #133 | **(m1) Delete the benchmark**: `scripts/benchmark-performance.ts`, its npm entry and the four documents that describe it. All nine calls use removed tool names and nothing checks `success`; broken since the unified API with nobody noticing. Performance evidence stays the integration timing baseline plus a one-off measured query when a claim matters. **(m2) Delete the coverage threshold block**, keep `test:coverage` as a manual report. Measured 2026-11-30: lines 88.6%, statements 88.6%, functions 91.2%, branches 87.1% (stated 85/85/80/75, never enforced; nothing runs coverage). Not gated because a coverage gate rewards the mock-shaped tests #127 removes (Kip, 2026-11-30). |
| n   | Archive shipped plans and specs?                                                                                                                                                                                                                    | #135       | **Archive the plans, keep the specs**: move `docs/superpowers/plans` and the completed files in `docs/plans` to the archive (about 27,000 lines); keep the 29 specs in-tree as decision records. Check each ticket is Done before its plan moves. Fix the 24 dangling code citations in the same change, by stating the decision at the site or dropping the line. The push to the archive repository happens at implementation, on Kip's go-ahead (Kip, 2026-11-30).                                                                                                                                                                                                                                   |
| o   | `linear-filer.ts`: wire it or park it. `safe-io.ts` "spec §3.6" types: still wanted?                                                                                                                                                                | #124, #96  | **(o1) Remove `linear-filer.ts`**, its test and the `--create-issues` flag; it cannot be wired as designed (the filer needs the Linear tool, which exists only inside a Claude session, and the design forbids an API key). Its guard rules (drift only, cap check, per-run limit, duplicate check, label) go into the diagnosis runbook as instructions for the session that files. Supersedes the OMN-282 keep. **(o2) Delete the `JxaEnvelopeSchema` and envelope types** from `safe-io.ts`; the reuse the OMN-139 spec kept them for never happened and nothing imports them. Keep `safeStringify`, moved beside its one user (Kip, 2026-11-30).                                                    |
| p   | `name: ''` on task update returns `'Unknown'`: intended?                                                                                                                                                                                            | #93        | **Reject an empty name on update** (`.min(1)`, as create already does) for tasks and projects, single and batch. The `name \|\| 'Unknown'` fallback then cannot be reached and goes with the rest of #93. BREAKING only for a caller that sends `name: ''`; changelog entry. What OmniFocus does with an empty name was not live-checked (Kip, 2026-11-30).                                                                                                                                                                                                                                                                                                                                             |

### Looks overwrought but is load-bearing — leave it

Each was examined and should stay. Listed so the next audit does not re-litigate them.

- `MUTATION_DEFS` + `dispatchMutation`, the validator's relational rules, and the `_exhaustive: Record<keyof T, true>`
  guards: the registry is what makes the sandbox guard impossible to skip; the guards are the only compile-time check
  that a new contract field is lowered.
- The two-step launcher (`wrapInLauncher` around one `JSON.stringify`'d program): the structural fix for the
  backtick-injection class.
- `WriteSchema`'s long `superRefine`; rollback and orphan reporting in the batch create phase; `bulkDeleteEnvelope`.
- Per-op strict v3 schemas; `detectKnownErrorShape` and `SCRIPT_ERROR_CONTEXT` (wire vocabulary the clustering pipeline
  reads); `normalize-input.ts`.
- `smart_suggest`'s two-phase screen-then-fetch; the projects list's fixed-superset projection with post-hoc narrowing
  (fix the list in #80, not the mechanism); the predicate-filter versus description-filter split; the `inbox` collection
  as a separate source; `PROJECT_KEY_DISPOSITION`; projects' AND-merge in input space; validator contradiction
  detection.
- `osascript-queue.ts` `runSerialized`; `pending-operations.ts`; the stdio shutdown guard's branches; `startupGate`;
  `redactArgs`; `failure-log-gate.ts`; `build-info.ts` memoization; `parsePromptBool` being stricter than
  `coerceBoolean`.
- `REACTIVATION_SIGNALS`; the lazy `getTasksByProject` memo; `KNOWN_PATTERNS` as an export; per-scope dedupe reads in
  the meeting-notes pre-flight; the separate single and batch `mark_reviewed` envelopes; `TASK_COUNTS_BY_PROJECT_PASS`
  and its fail-closed comment.
- In tests: `architecture/byidentifier-enforcement` and `schema-impl-parity`; `omnijs-vm-fixture.ts`; `fake-child.ts`;
  the reset seams (`clearSandboxCache` and friends); `tests/unit/integration-helpers/`; `kmm-scripts.test.ts`; validator
  accept cases; the ESM-namespace spies on the mutation builder.
- In tooling: the shared-server PID-file reap and the integration run lock; the two sanctioned test clients over one
  transport; the module-isolation probes; the Stryker configuration; `tsconfig.test.json`; `scripts/kmm/*` (parked with
  OMN-280); `eslint-rules/index.js` and `scripts/stamp-build-info.js` being `.js`; the top-level `prompts/` directory
  (current).
- The HTTP transport as a whole (about 1,080 lines): the KMM test-ground server and the Windows setup guide use it.

### Could not determine

- Whether any client reads the metadata in #137(d), the duplicated `list_for_review` keys, or the non-spec `meta` field
  in `tools/list`. A transcript or failure-log search would settle it.
- Whether the fast batch path produces identical OmniFocus state for repeating tasks (#110), and whether `wip_limits`
  counts change on the live database (#114). Both need a live `/verify`.
- Whether the count script's per-task `catch` has ever undercounted, or `maxScan` ever bound (#105).
- Which CI checks are required on `main`: the classic branch-protection API reports none, so any requirement comes from
  a ruleset that was not read (#132).
- When `test:real-llm`, `test:llm-simulation`, `conformance` and `baseline:*` last ran with their flags set.
- The wall-clock cost of `fullCleanup`'s seven round trips against one script (#130).
- Whether `detectDuplicates`' cost is settled by [OMN-385]; not re-examined here.

### Blast radius and a suggested order

Almost every item above touches more than 10 files once tests are counted, and the set as a whole touches most of `src`.
**Kip approved the blast radius on 2026-11-30.** The plan (tracks, slices, dependencies, the queued tickets each slice
waits for, and the first slice written out in full) is the vault note
`Technical/OmniFocus MCP Simplification Plan 2026-11-30.md`. Tickets for the first three tracks (wrong today, tests,
tooling and docs) were filed on 2026-12-01 as OMN-403 to OMN-422; the plan maps each to its slice. The later tracks are
filed as each starts. The order below is the plan's starting point, chosen so each step makes the next one smaller and
safer:

1. **Wrong today** (#80–#92). Small, independent, user-visible. #80 first. #138 is in that section too; it is settled in
   decision l's ticket (#137).
2. **Make the tests honest and movable** (#127, #128, then #125). Contract-true fixtures expose what is dead; an
   injectable executor and shared harness make the splits mechanical; archiving the unrunnable scripts takes 12,000
   lines out of every later grep and typecheck.
3. **Delete** (#93–#99), one slice per tool. `ts-prune` becomes readable once the barrels go.
4. **Collapse** (#105–#119), one rule at a time, each behind its existing text and vm tests, each with a live `/verify`
   where a script changes.
5. **Split** (#120–#124), last, when the classes are already smaller.
6. **Tooling and docs** (#131–#136) any time; they touch no product code.

The decisions in #137 gate individual steps, not the order.
