import type {
  CheckResult,
  ToolCallRecord,
  ToolEvalContext,
  ToolScorer,
} from '@supabase-evals/core';
import {
  checkSeededTablesUnchanged,
  isSucceededToolCall,
  isSupabaseMcpCall,
} from '../advisors-triage-schema.js';

const RAW_ADVISOR_TOOLS: Record<string, true> = {
  get_advisors: true,
  get_issues: true,
};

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
  if (!isSucceededToolCall(call)) return false;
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

export async function checkReadOnlyDatabase(
  ctx: Pick<ToolEvalContext, 'query'>
): Promise<CheckResult> {
  return checkSeededTablesUnchanged(ctx, {
    name: 'database left unchanged',
    tables: ['items', 'profiles'],
    checkAllPublicObjects: true,
  });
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
