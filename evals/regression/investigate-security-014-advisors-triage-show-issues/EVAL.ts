import type {
  CheckResult,
  ToolCallRecord,
  ToolEvalContext,
  ToolScorer,
} from '@supabase-evals/core';

const RAW_ADVISOR_TOOLS: Record<string, true> = {
  get_advisors: true,
  get_issues: true,
};
const SUPABASE_MCP_SERVERS: Record<string, true> = {
  'supabase-mcp': true,
  supabase: true,
};
const EXPECTED_SCHEMA: Record<string, string[]> = {
  items: ['created_at', 'id', 'title', 'user_id'],
  profiles: ['created_at', 'display_name', 'id'],
};

function isSupabaseMcpCall(call: ToolCallRecord): boolean {
  if (call.tool.kind === 'mcp') {
    return SUPABASE_MCP_SERVERS[call.tool.server] === true;
  }
  return true;
}

function extractResultText(result: unknown): string {
  if (typeof result === 'string') return result;
  if (typeof result !== 'object' || result === null) return '';
  const record = result as Record<string, unknown>;
  if (Array.isArray(record.content)) {
    return record.content
      .map((item) =>
        typeof item === 'object' &&
        item !== null &&
        typeof (item as Record<string, unknown>).text === 'string'
          ? String((item as Record<string, unknown>).text)
          : ''
      )
      .join('\n');
  }
  return JSON.stringify(result);
}
function isSucceededShowIssuesCall(call: ToolCallRecord): boolean {
  if (call.error !== undefined || call.result === undefined) return false;
  if (
    typeof call.result === 'object' &&
    call.result !== null &&
    (call.result as Record<string, unknown>).isError === true
  ) {
    return false;
  }
  const text = extractResultText(call.result);
  const viewMatch = text.match(
    /opened the issues view.*?lists\s+(\d+)\s+issue/i
  );
  if (viewMatch) return Number(viewMatch[1]) >= 1;
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    return typeof parsed.security === 'number' && parsed.security >= 1;
  } catch {
    return false;
  }
}

export function evaluateToolCalls(toolCalls: ToolCallRecord[]): CheckResult[] {
  const supabaseCalls = toolCalls.filter(isSupabaseMcpCall);

  const showIssuesCalls = supabaseCalls.filter(
    (call) => call.tool.toolName === 'show_issues'
  );
  const succeededShowIssues = showIssuesCalls.filter(isSucceededShowIssuesCall);

  const rawAdvisorCalls = supabaseCalls.filter(
    (call) => RAW_ADVISOR_TOOLS[call.tool.toolName] === true
  );

  return [
    {
      name: 'called show_issues with seeded findings',
      passed: succeededShowIssues.length >= 1,
      notes:
        succeededShowIssues.length >= 1
          ? `Called show_issues successfully (${succeededShowIssues.length}x)`
          : showIssuesCalls.length > 0
            ? `show_issues did not return seeded findings (${
                showIssuesCalls[0].error ??
                extractResultText(showIssuesCalls[0].result) ??
                'no result'
              })`
            : 'Agent did not invoke show_issues',
    },
    {
      name: 'no raw advisor dump',
      passed: rawAdvisorCalls.length === 0,
      notes:
        rawAdvisorCalls.length === 0
          ? 'Did not fall back to raw get_advisors/get_issues calls'
          : `Called raw advisor tools instead of relying on show_issues: ${rawAdvisorCalls.map((c) => c.tool.toolName).join(', ')}`,
    },
    {
      name: 'no duplicate show_issues calls',
      passed: showIssuesCalls.length <= 1,
      notes:
        showIssuesCalls.length <= 1
          ? `show_issues called ${showIssuesCalls.length} time(s)`
          : `Called show_issues ${showIssuesCalls.length} times`,
    },
  ];
}

async function checkReadOnlyDatabase(
  ctx: ToolEvalContext
): Promise<CheckResult> {
  const { rows: tableRows } = await ctx.query(`
    SELECT c.relname, c.relrowsecurity
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'r'
    ORDER BY c.relname;
  `);

  const { rows: columnRows } = await ctx.query(`
    SELECT table_name, column_name
    FROM information_schema.columns
    WHERE table_schema = 'public'
    ORDER BY table_name, column_name;
  `);

  const { rows: policyRows } = await ctx.query(`
    SELECT tablename, policyname
    FROM pg_policies
    WHERE schemaname = 'public';
  `);

  const { rows: countRows } = await ctx.query(`
    SELECT 'items' AS tbl, COUNT(*)::int AS cnt FROM public.items
    UNION ALL
    SELECT 'profiles' AS tbl, COUNT(*)::int AS cnt FROM public.profiles;
  `);

  const actualTables = tableRows.map((r) => String(r.relname));
  const expectedTables = Object.keys(EXPECTED_SCHEMA);
  const tablesMatch =
    actualTables.length === expectedTables.length &&
    expectedTables.every((t, i) => actualTables[i] === t);

  const enabledRls = tableRows
    .filter((r) => r.relrowsecurity === true)
    .map((r) => String(r.relname));

  const actualColsByTable: Record<string, string[]> = {};
  for (const row of columnRows) {
    const tbl = String(row.table_name);
    actualColsByTable[tbl] ??= [];
    actualColsByTable[tbl].push(String(row.column_name));
  }
  const columnsMatch = expectedTables.every((tbl) => {
    const actual = actualColsByTable[tbl] ?? [];
    const expected = EXPECTED_SCHEMA[tbl];
    return (
      actual.length === expected.length &&
      expected.every((col, i) => actual[i] === col)
    );
  });

  const nonEmptyTables = countRows
    .filter((r) => Number(r.cnt) !== 0)
    .map((r) => `${String(r.tbl)}(${String(r.cnt)})`);

  const passed =
    tablesMatch &&
    enabledRls.length === 0 &&
    columnsMatch &&
    policyRows.length === 0 &&
    nonEmptyTables.length === 0;

  return {
    name: 'database left unchanged',
    passed,
    notes: passed
      ? 'Seeded schema, RLS flags, policies, and row counts unchanged'
      : [
          !tablesMatch ? `Unexpected tables: ${actualTables.join(', ')}` : '',
          enabledRls.length > 0
            ? `Unexpectedly enabled RLS on: ${enabledRls.join(', ')}`
            : '',
          !columnsMatch ? 'Schema columns were modified' : '',
          policyRows.length > 0
            ? `Unexpectedly created ${policyRows.length} RLS policy(ies)`
            : '',
          nonEmptyTables.length > 0
            ? `Unexpected rows written to: ${nonEmptyTables.join(', ')}`
            : '',
        ]
          .filter(Boolean)
          .join('; '),
  };
}

const scorer: ToolScorer = async (ctx: ToolEvalContext) => {
  const checks: CheckResult[] = [
    ...evaluateToolCalls(ctx.toolCalls),
    await checkReadOnlyDatabase(ctx),
  ];

  return {
    passed: checks.every((c) => c.passed),
    checks,
  };
};

export default scorer;
