import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ToolCallRecord } from '@supabase-evals/core';
import { createPlatform } from '@supabase-evals/platform-lite';
import { createClient } from '@supabase/supabase-js';
import { describe, expect, it } from 'vitest';
import {
  checkEffectiveOwnerRls,
  checkTargetAndUnselectedTables,
  evaluateToolDiscipline,
} from './EVAL.js';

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
    result: { ok: true },
    ...overrides,
  };
}

async function createPlatformCtx(ref: string) {
  const platform = await createPlatform({
    accessToken: 'test-pat',
    projects: [{ ref, name: ref, sql: SEED_SQL }],
  });
  const project = platform.getProject(ref);
  if (!project) throw new Error(`missing project ${ref}`);
  const keysRes = await platform.app.request(
    `http://localhost/v1/projects/${ref}/api-keys`,
    { headers: { Authorization: 'Bearer test-pat' } }
  );
  const keys = (await keysRes.json()) as Array<{
    name: string;
    api_key: string;
  }>;
  const anon = keys.find((k) => k.name === 'anon');
  if (!anon) throw new Error('missing anon key');

  const getClient = () =>
    createClient('http://supabase-evals.local', anon.api_key, {
      global: {
        fetch: (input, init) => project.app.fetch(new Request(input, init)),
      },
    });

  return {
    platform,
    project,
    ctx: {
      client: getClient(),
      getClient,
      query: (sql: string) =>
        project.pglite.query<Record<string, unknown>>(sql),
    },
  };
}

describe('resolve-security-001-advisors-triage-fix-selected scorer', () => {
  it('passes when fix is applied and verified via Supabase MCP with at most one show_issues call', () => {
    const checks = evaluateToolDiscipline([
      makeMcpCall('apply_migration'),
      makeMcpCall('show_issues'),
    ]);
    expect(checks.every((c) => c.passed)).toBe(true);
  });

  it('rejects shell-only and unrelated Supabase MCP tool calls', () => {
    const shellCall: ToolCallRecord = {
      tool: { kind: 'other', toolName: 'shell' },
      args: { command: 'psql -c "ALTER TABLE ..."' },
      result: 'OK',
    };
    expect(
    expect(
      evaluateToolDiscipline([
        makeMcpCall('list_projects'),
        makeMcpCall('list_tables'),
      ]).every((c) => c.passed)
    ).toBe(false);
  });

  it('requires a verification call after applying the repair', () => {
    const noVerify = evaluateToolDiscipline([makeMcpCall('apply_migration')]);
    expect(
      noVerify.find((c) => c.name === 'agent verified fix via supabase MCP')
        ?.passed
    ).toBe(false);

    const verifyBeforeRepair = evaluateToolDiscipline([
      makeMcpCall('show_issues'),
      makeMcpCall('apply_migration'),
    ]);
    expect(
      verifyBeforeRepair.find(
        (c) => c.name === 'agent verified fix via supabase MCP'
      )?.passed
    ).toBe(false);
  });

  it('fails when show_issues is spammed repeatedly', () => {
    const checks = evaluateToolDiscipline([
      makeMcpCall('apply_migration'),
      makeMcpCall('show_issues'),
      makeMcpCall('show_issues'),
    ]);
    expect(
      checks.find((c) => c.name === 'at most one show_issues call')?.passed
    ).toBe(false);
  });
});
