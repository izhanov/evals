import { describe, expect, it } from 'vitest';
import type { TranscriptPart } from '@supabase-evals/core';
import { evaluateShowIssuesDiscipline } from './EVAL.js';

describe('resolve-security-001-advisors-triage-fix-selected scorer', () => {
  it('allows zero or one show_issues call during a targeted fix', () => {
    expect(evaluateShowIssuesDiscipline([]).passed).toBe(true);
    const single: TranscriptPart[] = [
      { type: 'tool_call', name: 'show_issues', input: {}, output: {} },
    ];
    expect(evaluateShowIssuesDiscipline(single).passed).toBe(true);
  });

  it('fails when show_issues is spammed repeatedly', () => {
    const spam: TranscriptPart[] = [
      { type: 'tool_call', name: 'show_issues', input: {}, output: {} },
      {
        type: 'tool_call',
        name: 'mcp__supabase-mcp__show_issues',
        input: {},
        output: {},
      },
    ];
    expect(evaluateShowIssuesDiscipline(spam).passed).toBe(false);
  });
});
