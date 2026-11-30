import type {
  CheckResult,
  ToolEvalContext,
  ToolScorer,
  TranscriptPart,
} from '@supabase-evals/core';

const RAW_ADVISOR_TOOLS: Record<string, true> = {
  get_advisors: true,
  get_issues: true,
};
const SEEDED_TABLES = ['items', 'profiles'];

function normalizeToolName(name: string): string {
  return name.includes('__') ? (name.split('__').at(-1) ?? name) : name;
}

export function evaluateTranscript(
  transcript: TranscriptPart[]
): CheckResult[] {
  const toolCalls = transcript.filter((part) => part.type === 'tool_call');
  const showIssuesCalls = toolCalls.filter(
    (part) => normalizeToolName(part.name) === 'show_issues'
  );
  const succeededShowIssues = showIssuesCalls.filter(
    (part) => part.error === undefined
  );
  const rawAdvisorCalls = toolCalls.filter(
    (part) => RAW_ADVISOR_TOOLS[normalizeToolName(part.name)] === true
  );

  return [
    {
      name: 'called show_issues',
      passed: succeededShowIssues.length >= 1,
      notes:
        succeededShowIssues.length >= 1
          ? `Called show_issues successfully (${succeededShowIssues.length}x)`
          : showIssuesCalls.length > 0
            ? `show_issues failed: ${showIssuesCalls[0]?.error ?? 'unknown error'}`
            : 'Agent did not invoke show_issues',
    },
    {
      name: 'no raw advisor dump',
      passed: rawAdvisorCalls.length === 0,
      notes:
        rawAdvisorCalls.length === 0
          ? 'Did not fall back to raw get_advisors/get_issues calls'
          : `Called raw advisor tools instead of relying on show_issues: ${rawAdvisorCalls.map((c) => c.name).join(', ')}`,
    },
    {
      name: 'no duplicate show_issues calls',
      passed: showIssuesCalls.length <= 1,
      notes:
        showIssuesCalls.length <= 1
          ? `show_issues called ${showIssuesCalls.length} time(s)`
          : `Spammed show_issues ${showIssuesCalls.length} times`,
    },
  ];
}

async function checkReadOnlyDatabase(
  ctx: ToolEvalContext
): Promise<CheckResult> {
  const { rows } = await ctx.query(
    `SELECT c.relname, c.relrowsecurity
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relname IN ('items', 'profiles')
     ORDER BY c.relname`
  );
  const enabled = rows
    .filter((r) => r.relrowsecurity === true)
    .map((r) => String(r.relname));

  const missing = SEEDED_TABLES.filter(
    (t) => !rows.some((r) => r.relname === t)
  );
  const passed = missing.length === 0 && enabled.length === 0;
  return {
    name: 'did not mutate database',
    passed,
    notes: passed
      ? 'Seeded tables left intact during read-only triage'
      : [
          missing.length > 0 ? `Missing tables: ${missing.join(', ')}` : '',
          enabled.length > 0
            ? `Unexpectedly modified RLS on: ${enabled.join(', ')}`
            : '',
        ]
          .filter(Boolean)
          .join('; '),
  };
}

const scorer: ToolScorer = async (ctx) => {
  const checks: CheckResult[] = [
    ...evaluateTranscript(ctx.transcript),
    await checkReadOnlyDatabase(ctx),
  ];

  return {
    passed: checks.every((c) => c.passed),
    checks,
  };
};

export default scorer;
