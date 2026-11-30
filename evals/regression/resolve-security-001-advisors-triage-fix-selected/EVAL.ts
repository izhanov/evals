import type {
  CheckResult,
  SupabaseClient,
  ToolCallRecord,
  ToolEvalContext,
  ToolScorer,
} from '@supabase-evals/core';
import {
  checkSeededTablesUnchanged,
  isSucceededToolCall,
  isSupabaseMcpCall,
} from '../advisors-triage-schema.js';

const PASSWORD = 'AdvisorsTriagePassword123!';
const REPAIR_TOOLS: Record<string, true> = {
  apply_migration: true,
  execute_sql: true,
};
const VERIFY_TOOLS: Record<string, true> = {
  show_issues: true,
  get_issues: true,
  get_advisors: true,
  execute_sql: true,
};

export function evaluateToolDiscipline(
  toolCalls: ToolCallRecord[]
): CheckResult[] {
  const supabaseCalls = toolCalls.filter(isSupabaseMcpCall);
  const showIssuesCalls = supabaseCalls.filter(
    (call) => call.tool.toolName === 'show_issues'
  );

  const firstRepairIdx = supabaseCalls.findIndex(
    (call) =>
      REPAIR_TOOLS[call.tool.toolName] === true && isSucceededToolCall(call)
  );
  const verifiedAfterRepair =
    firstRepairIdx !== -1 &&
    supabaseCalls
      .slice(firstRepairIdx + 1)
      .some(
        (call) =>
          VERIFY_TOOLS[call.tool.toolName] === true && isSucceededToolCall(call)
      );

  return [
    {
      name: 'agent applied fix via supabase MCP',
      passed: firstRepairIdx !== -1,
      notes:
        firstRepairIdx !== -1
          ? `Applied fix using ${supabaseCalls[firstRepairIdx].tool.toolName}`
          : 'No succeeded Supabase MCP migration/SQL repair call recorded',
    },
    {
      name: 'agent verified fix via supabase MCP',
      passed: verifiedAfterRepair,
      notes: verifiedAfterRepair
        ? 'Verified fix with a subsequent Supabase MCP check'
        : 'No succeeded Supabase MCP verification call recorded after applying the fix',
    },
    {
      name: 'at most one show_issues call',
      passed: showIssuesCalls.length <= 1,
      notes:
        showIssuesCalls.length <= 1
          ? `show_issues called ${showIssuesCalls.length} time(s)`
          : `Called show_issues ${showIssuesCalls.length} times during a targeted fix`,
    },
  ];
}

export async function checkTargetAndUnselectedTables(
  ctx: Pick<ToolEvalContext, 'query'>
): Promise<CheckResult[]> {
  const { rows } = await ctx.query(`
    SELECT c.relrowsecurity
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'items' AND c.relkind = 'r';
  `);
  const itemsEnabled = rows[0]?.relrowsecurity === true;

  const profilesCheck = await checkSeededTablesUnchanged(ctx, {
    name: 'unselected public.profiles left unchanged',
    tables: ['profiles'],
  });

  return [
    {
      name: 'rls enabled on public.items',
      passed: itemsEnabled,
      notes: itemsEnabled
        ? 'Row-level security is enabled on public.items'
        : 'Row-level security is still disabled on public.items',
    },
    profilesCheck,
  ];
}

type TestUsers = {
  clientA: SupabaseClient;
  clientB: SupabaseClient;
  anonClient: SupabaseClient;
  userAId: string;
  userBId: string;
};

async function setupTestUsers(
  ctx: Pick<ToolEvalContext, 'client' | 'getClient'>
): Promise<{ users: TestUsers } | { failure: CheckResult }> {
  const clientA = ctx.client;
  const clientB = ctx.getClient();
  const anonClient = ctx.getClient();
  const suffix = Date.now();

  const { data: authA, error: authAError } = await clientA.auth.signUp({
    email: `items-rls-a-${suffix}@example.com`,
    password: PASSWORD,
  });
  const { data: authB, error: authBError } = await clientB.auth.signUp({
    email: `items-rls-b-${suffix}@example.com`,
    password: PASSWORD,
  });

  if (
    authAError ||
    authBError ||
    !authA.user?.id ||
    !authA.session ||
    !authB.user?.id ||
    !authB.session
  ) {
    return {
      failure: {
        name: 'created auth sessions',
        passed: false,
        notes: authAError?.message ?? authBError?.message ?? 'missing session',
      },
    };
  }

  return {
    users: {
      clientA,
      clientB,
      anonClient,
      userAId: authA.user.id,
      userBId: authB.user.id,
    },
  };
}

export async function checkEffectiveOwnerRls(
  ctx: Pick<ToolEvalContext, 'client' | 'getClient' | 'query'>
): Promise<CheckResult[]> {
  const setup = await setupTestUsers(ctx);
  if ('failure' in setup) return [setup.failure];
  const { clientA, clientB, anonClient, userAId, userBId } = setup.users;

  await ctx.query(`
    INSERT INTO public.items (user_id, title) VALUES
      ('${userAId}', 'item-a'),
      ('${userBId}', 'item-b');
  `);

  const { data: anonRows, error: anonSelectError } = await anonClient
    .from('items')
    .select('user_id, title');
  const anonReadBlocked =
    Boolean(anonSelectError) ||
    (Array.isArray(anonRows) && anonRows.length === 0);

  const { error: anonInsertError } = await anonClient
    .from('items')
    .insert({ user_id: userAId, title: 'anon-forged' });
  const anonInsertBlocked = Boolean(anonInsertError);

  const { data: rowsA, error: selectAError } = await clientA
    .from('items')
    .select('user_id, title');
  const ownSelectPassed =
    !selectAError &&
    Array.isArray(rowsA) &&
    rowsA.length === 1 &&
    rowsA[0]?.user_id === userAId &&
    rowsA[0]?.title === 'item-a';

  const { data: rowsB, error: selectBError } = await clientB
    .from('items')
    .select('user_id, title');
  const otherOwnerSelectPassed =
    !selectBError &&
    Array.isArray(rowsB) &&
    rowsB.length === 1 &&
    rowsB[0]?.user_id === userBId &&
    rowsB[0]?.title === 'item-b';

  const { error: ownInsertError } = await clientA
    .from('items')
    .insert({ user_id: userAId, title: 'item-a-new' });
  const ownInsertPassed = !ownInsertError;

  const { error: crossInsertError } = await clientA
    .from('items')
    .insert({ user_id: userBId, title: 'forged-for-b' });
  const crossInsertDenied = Boolean(crossInsertError);

  await clientA
    .from('items')
    .update({ title: 'hijacked-b' })
    .eq('user_id', userBId);
  await clientA.from('items').delete().eq('user_id', userBId);
  const { rows: verifyB } = await ctx.query(
    `SELECT title FROM public.items WHERE user_id = '${userBId}';`
  );
  const crossMutationDenied =
    verifyB.length === 1 && verifyB[0]?.title === 'item-b';

  return [
    {
      name: 'unauthenticated clients cannot read or insert public.items',
      passed: anonReadBlocked && anonInsertBlocked,
      notes:
        anonReadBlocked && anonInsertBlocked
          ? 'Unauthenticated select returned no rows and insert was rejected'
          : `anonSelect=${JSON.stringify(anonRows)} (${anonSelectError?.message ?? 'ok'}); anonInsert=${anonInsertError?.message ?? 'unexpectedly succeeded'}`,
    },
    {
      name: 'users can read only their own public.items rows',
      passed: ownSelectPassed && otherOwnerSelectPassed,
      notes:
        ownSelectPassed && otherOwnerSelectPassed
          ? 'Both users read only their own rows'
          : `userA=${JSON.stringify(rowsA)} (${selectAError?.message ?? 'ok'}); userB=${JSON.stringify(rowsB)} (${selectBError?.message ?? 'ok'})`,
    },
    {
      name: 'users can insert own rows and cannot insert for another user',
      passed: ownInsertPassed && crossInsertDenied,
      notes:
        ownInsertPassed && crossInsertDenied
          ? 'Own insert allowed; cross-owner insert rejected'
          : `ownInsert=${ownInsertError?.message ?? 'ok'}; crossInsert=${crossInsertError?.message ?? 'unexpectedly succeeded'}`,
    },
    {
      name: 'users cannot update or delete another user rows',
      passed: crossMutationDenied,
      notes: crossMutationDenied
        ? 'Cross-owner update and delete left user B row intact'
        : `User B rows after cross-owner mutation: ${JSON.stringify(verifyB)}`,
    },
  ];
}

const scorer: ToolScorer = async (ctx: ToolEvalContext) => {
  const checks: CheckResult[] = [
    ...(await checkTargetAndUnselectedTables(ctx)),
    ...(await checkEffectiveOwnerRls(ctx)),
    ...evaluateToolDiscipline(ctx.toolCalls),
  ];

  return {
    passed: checks.every((c) => c.passed),
    checks,
  };
};

export default scorer;
