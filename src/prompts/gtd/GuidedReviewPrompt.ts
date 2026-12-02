import { PromptMessage } from '@modelcontextprotocol/sdk/types.js';
import { BasePrompt, PromptArgument, PromptArgumentError } from '../base.js';

/**
 * OMN-313 — guided review: "N decisions, one at a time" over the detectors
 * that already exist. Mirrors docs/skills/omnifocus-assistant/references/
 * workflow-guided-review.md (canonical). Externalize salience, not agency:
 * the server scans + evidences, this prompt presents, the user judges.
 */
export const REVIEW_MODES = ['quick', 'standard', 'deep'] as const;
export type ReviewMode = (typeof REVIEW_MODES)[number];

// Order is the presentation order. `productivity_check` is a read/analyze
// call, not a pattern_analysis detector — see NON_DETECTOR_QUEUES.
export const QUEUES_BY_MODE: Record<ReviewMode, readonly string[]> = {
  quick: ['missing_next_actions', 'deadline_health', 'waiting_for'],
  standard: [
    'missing_next_actions',
    'deadline_health',
    'waiting_for',
    'dormant_projects',
    'onhold_reactivation',
    'sequential_blocked_far',
    'wip_limits',
  ],
  deep: [
    'missing_next_actions',
    'deadline_health',
    'waiting_for',
    'dormant_projects',
    'onhold_reactivation',
    'sequential_blocked_far',
    'wip_limits',
    'clarify_candidates',
    'review_gaps',
    'productivity_check',
  ],
};

// OMN-426 — insights requested in the same pattern_analysis call and read,
// never walked. A bunched date is `{date, taskCount, projects}`: not a task or
// a project, so no decision outcome applies and it must stay out of
// QUEUES_BY_MODE. Since PR #322 `due_date_bunching` is the only bunching
// detector; `deadline_health` used to carry bunching as a side effect.
// `quick` is absent on purpose: its population is today's review slice, and
// bunching is database-wide.
export const READ_ONLY_INSIGHTS_BY_MODE: Record<ReviewMode, readonly string[]> = {
  quick: [],
  standard: ['due_date_bunching'],
  deep: ['due_date_bunching'],
};

// An OUTPUT vocabulary — the choices the user can make after judging an item.
// Not a text screen: nothing in this workflow scans task names or notes for
// words (the OMN-258 verb-whitelist screen is a different, demoted thing).
export const DECISION_OUTCOMES = ['define', 'hold', 'handoff', 'drop', 'done', 'skip'] as const;

const NON_DETECTOR_QUEUES = new Set(['productivity_check']);

// Coerces an arbitrary argument value into a string candidate mode, without
// normalizing case — exact lowercase match against REVIEW_MODES is deliberate.
function coerceModeCandidate(raw: unknown): string {
  return typeof raw === 'string' || typeof raw === 'number' ? String(raw) : typeof raw;
}

function parseMode(raw: unknown): ReviewMode {
  const candidate = raw == null || raw === '' ? 'quick' : coerceModeCandidate(raw);
  if (!(REVIEW_MODES as readonly string[]).includes(candidate)) {
    throw new PromptArgumentError(`guided_review: mode must be one of quick, standard, deep (got ${candidate})`);
  }
  return candidate as ReviewMode;
}

function describePopulation(mode: ReviewMode): string {
  if (mode === 'quick') {
    return "Only items whose project appears in list_for_review's data.projects[] with reviewStatus overdue or due_today. If that slice is empty, say so and offer standard.";
  }
  if (mode === 'standard') {
    return 'All active and on-hold projects.';
  }
  return 'The whole database.';
}

export class GuidedReviewPrompt extends BasePrompt {
  name = 'guided_review';
  description =
    'Guided review, one decision at a time: fetch the decision queues (existing detectors), present each item with its ' +
    'surfacing reason quoted from the evidence, ask for one outcome, apply it, log it. Modes: quick | standard | deep.';

  arguments: PromptArgument[] = [
    {
      name: 'mode',
      description: "quick (default, 10–15 min, today's review slice) | standard | deep",
      required: false,
    },
  ];

  generateMessages(args: Record<string, unknown>): PromptMessage[] {
    const mode = parseMode(args.mode);
    const queues = QUEUES_BY_MODE[mode];
    const readOnlyInsights = READ_ONLY_INSIGHTS_BY_MODE[mode];
    const detectors = [...queues.filter((q) => !NON_DETECTOR_QUEUES.has(q)), ...readOnlyInsights];

    const population = describePopulation(mode);

    const extraCalls = [
      readOnlyInsights.includes('due_date_bunching')
        ? 'due_date_bunching = read, not a queue. After the deadline_health queue, state each day in data.due_date_bunching.items.bunched_dates[] {date, taskCount, projects} as "<taskCount> tasks due on <date>" (a day is bunched at more than 8 incomplete tasks due; the threshold is fixed) and offer to list that day\'s tasks: omnifocus_read({ query: { type: "tasks", filters: { dueDate: { between: ["<date>", "<date>"] } } } }). A date in the past means those tasks are overdue together (the deadline_health queue samples them): say so, and if they get new dates, spread them over several days. A bunched day is not a decision item: no outcome, no log line. If the list is empty, say nothing about bunching.'
        : '',
      queues.includes('productivity_check')
        ? 'productivity_check = omnifocus_analyze({ analysis: { type: "productivity_stats", params: { groupBy: "week" } } }) — read, do not act.'
        : '',
    ]
      .filter(Boolean)
      .join('\n');

    return [
      {
        role: 'user',
        content: { type: 'text', text: `Run a guided review. Mode: ${mode}. One decision at a time.` },
      },
      {
        role: 'assistant',
        content: {
          type: 'text',
          text: `## Guided review — Mode: ${mode}

### Step 1 — fetch the queues (two calls, never a per-project fan-out)
\`\`\`
omnifocus_analyze({ analysis: { type: "manage_reviews", params: { operation: "list_for_review" } } })
omnifocus_analyze({ analysis: { type: "pattern_analysis", params: { insights: ${JSON.stringify(detectors)} } } })
\`\`\`
Queue order: ${queues.join(' → ')}.
Population: ${population}
${extraCalls ? `${extraCalls}\n\n` : '\n'}### Step 2 — the loop, one item per turn
1. State the item and its reason QUOTED from the evidence bundle (counts, dates). Never an inferred motive.
2. Ask for one decision outcome from this fixed set — an output vocabulary, not a text screen; nothing here scans task text:
   ${DECISION_OUTCOMES.map((o) => `\`${o}\``).join(' · ')}
   define → create the next action · hold → status on_hold (+ date) · handoff → propose the handoff list, apply after the user edits it · drop → status dropped · done → complete · skip → no write, log it.
3. Embed the confirmation in the question ("Put this on hold until Sept 15?"), then apply the write.
4. Append one line to the vault file GTD/Review Log.md: \`YYYY-MM-DD | ${mode} | <name> (project|task) | <queue> | <outcome>\` — names, never omnifocus:/// URIs; the outcome only.
After a project-level queue, mark the touched projects reviewed in ONE manage_reviews mark_reviewed call with projectIds[]; check data.batch.results.failed.

Do not show a scoreboard of everything open. Show the remaining count only if asked.`,
        },
      },
      {
        role: 'user',
        content: { type: 'text', text: 'Fetch the queues and start with the first item.' },
      },
    ];
  }
}
