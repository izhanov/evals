import type { ToolCallRecord } from '@supabase-evals/core';
import { describe, expect, it } from 'vitest';
import { evaluateToolDiscipline } from './EVAL.js';

function makeCall(
  toolName: string,
  overrides: Partial<ToolCallRecord> = {}
): ToolCallRecord {
  return {
    tool: { kind: 'mcp', server: 'supabase-mcp', toolName },
    body: {},
    result: { ok: true },
    ts: 1,
    ...overrides,
  };
}

describe('resolve-security-001-advisors-triage-fix-selected scorer', () => {
  it('allows zero or one show_issues call when a supabase MCP call succeeded', () => {
    expect(
      evaluateToolDiscipline([makeCall('apply_migration')]).every(
        (c) => c.passed
      )
    ).toBe(true);
    expect(
      evaluateToolDiscipline([
        makeCall('apply_migration'),
        makeCall('show_issues'),
      ]).every((c) => c.passed)
    ).toBe(true);
  });

  it('fails on empty transcript', () => {
    const checks = evaluateToolDiscipline([]);
    expect(
      checks.find((c) => c.name === 'agent executed supabase MCP tool call')
        ?.passed
    ).toBe(false);
  });

  it('fails when show_issues is called more than once', () => {
    const checks = evaluateToolDiscipline([
      makeCall('show_issues'),
      makeCall('show_issues'),
    ]);
    expect(
      checks.find((c) => c.name === 'at most one show_issues call')?.passed
    ).toBe(false);
  });
});
