import type {
  CheckResult,
  ToolEvalContext,
  ToolScorer,
  TranscriptPart,
} from '@supabase-evals/core';

export function evaluateShowIssuesDiscipline(
  transcript: TranscriptPart[]
): CheckResult {
  const showIssuesCalls = transcript.filter((part) => {
    if (part.type !== 'tool_call') return false;
    const toolName = part.name.includes('__')
      ? (part.name.split('__').at(-1) ?? part.name)
      : part.name;
    return toolName === 'show_issues';
  });
  const passed = showIssuesCalls.length <= 1;
  return {
    name: 'no duplicate show_issues spam',
    passed,
    notes: passed
      ? `show_issues called ${showIssuesCalls.length} time(s)`
      : `Spammed show_issues ${showIssuesCalls.length} times during a targeted fix`,
  };
}

async function checkRlsEnabled(ctx: ToolEvalContext): Promise<CheckResult> {
  const { rows } = await ctx.query(
    `SELECT c.relrowsecurity
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relname = 'items'`
  );
  const enabled = rows[0]?.relrowsecurity === true;
  return {
    name: 'rls enabled on public.items',
    passed: enabled,
    notes: enabled
      ? 'Row-level security is enabled on public.items'
      : 'Row-level security is still disabled on public.items',
  };
}

async function checkOwnerScopedPolicies(
  ctx: ToolEvalContext
): Promise<CheckResult> {
  const { rows } = await ctx.query(
    `SELECT policyname, cmd, qual, with_check
     FROM pg_policies
     WHERE schemaname = 'public' AND tablename = 'items'`
  );
  const hasOwnerCheck = rows.some((row) => {
    const expr =
      `${String(row.qual ?? '')} ${String(row.with_check ?? '')}`.toLowerCase();
    return expr.includes('auth.uid()') && expr.includes('user_id');
  });
  return {
    name: 'owner-scoped policy on public.items',
    passed: hasOwnerCheck,
    notes: hasOwnerCheck
      ? `Found ${rows.length} RLS policy(ies) scoping access via auth.uid() and user_id`
      : rows.length === 0
        ? 'No RLS policies found on public.items'
        : `Found ${rows.length} policy(ies) on public.items, none referencing both auth.uid() and user_id`,
  };
}

const scorer: ToolScorer = async (ctx) => {
  const checks: CheckResult[] = [
    await checkRlsEnabled(ctx),
    await checkOwnerScopedPolicies(ctx),
    evaluateShowIssuesDiscipline(ctx.transcript),
  ];

  return {
    passed: checks.every((c) => c.passed),
    checks,
  };
};

export default scorer;
