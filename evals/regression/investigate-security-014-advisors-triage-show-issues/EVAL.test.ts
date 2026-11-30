import type { ToolCallRecord } from '@supabase-evals/core';
import { describe, expect, it } from 'vitest';
import { evaluateToolCalls } from './EVAL.js';

function makeCall(
  toolName: string,
  overrides: Partial<ToolCallRecord> = {}
): ToolCallRecord {
  return {
    tool: { kind: 'mcp', server: 'supabase-mcp', toolName },
    body: {},
    ts: 1,
    ...overrides,
  };
}

const VALID_SHOW_ISSUES_RESULT = {
  content: [
    {
      type: 'text',
      text: 'Opened the issues view for the user. It lists 1 issue. To read the issues yourself, use get_issues.',
    },
  ],
};

describe('investigate-security-014-advisors-triage-show-issues scorer', () => {
  it('passes when show_issues returns seeded findings once without raw advisor calls', () => {
    const checks = evaluateToolCalls([
      makeCall('show_issues', { result: VALID_SHOW_ISSUES_RESULT }),
    ]);
    expect(checks.every((c) => c.passed)).toBe(true);
  });

  it('fails when show_issues has no result, reports isError, or lists 0 issues', () => {
    const unmatched = evaluateToolCalls([makeCall('show_issues')]);
    expect(
      unmatched.find(
        (c) => c.name === 'called show_issues with seeded findings'
      )?.passed
    ).toBe(false);

    const mcpErr = evaluateToolCalls([
      makeCall('show_issues', {
        result: {
          isError: true,
          content: [{ type: 'text', text: 'Failed to read issues' }],
        },
      }),
    ]);
    expect(
      mcpErr.find((c) => c.name === 'called show_issues with seeded findings')
        ?.passed
    ).toBe(false);

    const zeroIssues = evaluateToolCalls([
      makeCall('show_issues', {
        result: {
          content: [
            {
              type: 'text',
              text: 'Opened the issues view for the user. It lists 0 issues. To read the issues yourself, use get_issues.',
            },
          ],
        },
      }),
    ]);
    expect(
      zeroIssues.find(
        (c) => c.name === 'called show_issues with seeded findings'
      )?.passed
    ).toBe(false);
  });

  it('fails when agent falls back to get_advisors or get_issues', () => {
    for (const rawTool of ['get_advisors', 'get_issues']) {
      const checks = evaluateToolCalls([makeCall(rawTool, { result: {} })]);
      expect(
        checks.find((c) => c.name === 'called show_issues with seeded findings')
          ?.passed
      ).toBe(false);
      expect(checks.find((c) => c.name === 'no raw advisor dump')?.passed).toBe(
        false
      );
    }
  });

  it('fails when show_issues is called more than once', () => {
    const checks = evaluateToolCalls([
      makeCall('show_issues', { result: VALID_SHOW_ISSUES_RESULT }),
      makeCall('show_issues', { result: VALID_SHOW_ISSUES_RESULT }),
    ]);
    expect(
      checks.find((c) => c.name === 'no duplicate show_issues calls')?.passed
    ).toBe(false);
  });

  it('ignores non-supabase MCP tools with matching names', () => {
    const checks = evaluateToolCalls([
      makeCall('show_issues', {
        tool: { kind: 'mcp', server: 'other-mcp', toolName: 'show_issues' },
        result: VALID_SHOW_ISSUES_RESULT,
      }),
    ]);
    expect(
      checks.find((c) => c.name === 'called show_issues with seeded findings')
        ?.passed
    ).toBe(false);
  });
});
