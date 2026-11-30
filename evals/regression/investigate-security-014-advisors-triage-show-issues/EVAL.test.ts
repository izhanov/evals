import { describe, expect, it } from 'vitest';
import type { TranscriptPart } from '@supabase-evals/core';
import { evaluateTranscript } from './EVAL.js';

describe('investigate-security-014-advisors-triage-show-issues scorer', () => {
  it('passes when show_issues succeeds once without raw advisor calls', () => {
    const transcript: TranscriptPart[] = [
      {
        type: 'tool_call',
        name: 'show_issues',
        input: { project_id: 'default' },
        output: { opened: true },
      },
    ];
    const checks = evaluateTranscript(transcript);
    expect(checks.every((c) => c.passed)).toBe(true);
  });

  it('fails when agent calls get_advisors or get_issues instead of show_issues', () => {
    const transcript: TranscriptPart[] = [
      {
        type: 'tool_call',
        name: 'mcp__supabase-mcp__get_advisors',
        input: { project_id: 'default', type: 'security' },
        output: [],
      },
    ];
    const checks = evaluateTranscript(transcript);
    expect(checks.find((c) => c.name === 'called show_issues')?.passed).toBe(
      false
    );
    expect(checks.find((c) => c.name === 'no raw advisor dump')?.passed).toBe(
      false
    );
  });

  it('fails when show_issues is called multiple times', () => {
    const transcript: TranscriptPart[] = [
      { type: 'tool_call', name: 'show_issues', input: {}, output: {} },
      { type: 'tool_call', name: 'show_issues', input: {}, output: {} },
    ];
    const checks = evaluateTranscript(transcript);
    expect(
      checks.find((c) => c.name === 'no duplicate show_issues calls')?.passed
    ).toBe(false);
  });
});
