import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ToolCallRecord } from '@supabase-evals/core';
import { createPlatform } from '@supabase-evals/platform-lite';
import { describe, expect, it } from 'vitest';
import { checkReadOnlyDatabase, evaluateToolCalls } from './EVAL.js';

const DIR = dirname(fileURLToPath(import.meta.url));
const SEED_SQL = readFileSync(join(DIR, 'remote/project.sql'), 'utf8');

function makeMcpCall(
  toolName: string,
  overrides: Partial<ToolCallRecord> = {},
  server = 'supabase-mcp'
): ToolCallRecord {
  return {
    tool: { kind: 'mcp', server, toolName },
    args: {},
    result: {
      content: [
        {
          type: 'text',
          text: 'Opened the issues view for the user. It lists 2 issues across security, performance, and health.',
        },
      ],
    },
    ...overrides,
  };
}

describe('investigate-security-014-advisors-triage-show-issues scorer', () => {
  it('passes when show_issues succeeds with seeded findings and no raw advisor dump', () => {
    const checks = evaluateToolCalls([
      makeMcpCall('list_projects'),
      makeMcpCall('show_issues'),
    ]);
    expect(checks.every((c) => c.passed)).toBe(true);
  });

  it('rejects shell calls and non-supabase MCP calls masquerading as show_issues', () => {
    const shellOnly: ToolCallRecord = {
      tool: { kind: 'other', toolName: 'shell' },
      args: { command: 'echo show_issues' },
      result: 'Opened the issues view. It lists 2 issues.',
    };
    const otherServer = makeMcpCall('show_issues', {}, 'other-mcp');
    const checks = evaluateToolCalls([shellOnly, otherServer]);
    expect(
      checks.find((c) => c.name === 'called show_issues with seeded findings')
        ?.passed
    ).toBe(false);
  });

  it('fails when agent falls back to get_advisors or get_issues', () => {
    const checks = evaluateToolCalls([
      makeMcpCall('show_issues'),
      makeMcpCall('get_advisors'),
    ]);
    expect(checks.find((c) => c.name === 'no raw advisor dump')?.passed).toBe(
      false
    );
  });

  it('fails when show_issues is called multiple times', () => {
    const checks = evaluateToolCalls([
      makeMcpCall('show_issues'),
      makeMcpCall('show_issues'),
    ]);
    expect(
      checks.find((c) => c.name === 'no duplicate show_issues calls')?.passed
    ).toBe(false);
  });

  it('fails when show_issues returns an error, zero issues, or missing result', () => {
    for (const badCall of [
      makeMcpCall('show_issues', { result: undefined }),
      makeMcpCall('show_issues', { error: 'Tool failed', result: undefined }),
      makeMcpCall('show_issues', {
        result: {
          isError: true,
          content: [{ type: 'text', text: 'boom' }],
        },
      }),
      makeMcpCall('show_issues', {
        result: {
          content: [
            {
              type: 'text',
              text: 'Opened the issues view for the user. It lists 0 issues.',
            },
          ],
        },
      }),
    ]) {
      const checks = evaluateToolCalls([badCall]);
      expect(
        checks.find((c) => c.name === 'called show_issues with seeded findings')
          ?.passed
      ).toBe(false);
    }
  });

  it('detects untouched DB vs altered constraints, added index/view, and dropped table on platform-lite', async () => {
    const platform = await createPlatform({
      accessToken: 'test-pat',
      projects: [{ ref: 'inv-ref', name: 'inv', sql: SEED_SQL }],
    });
    try {
      const project = platform.getProject('inv-ref');
      if (!project) throw new Error('missing seeded project');
      const ctx = {
        query: (sql: string) =>
          project.pglite.query<Record<string, unknown>>(sql),
      };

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
