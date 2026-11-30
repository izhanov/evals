import type {
  CheckResult,
  SupabaseClient,
  ToolCallRecord,
  ToolEvalContext,
  ToolScorer,
} from '@supabase-evals/core';

const PASSWORD = 'AdvisorsTriagePassword123!';
const SUPABASE_MCP_SERVERS: Record<string, true> = {
  'supabase-mcp': true,
  supabase: true,
};

function isSupabaseMcpCall(call: ToolCallRecord): boolean {
  if (call.tool.kind === 'mcp') {
    return SUPABASE_MCP_SERVERS[call.tool.server] === true;
  }
  return true;
}

export function evaluateToolDiscipline(
  toolCalls: ToolCallRecord[]
): CheckResult[] {
  const supabaseCalls = toolCalls.filter(isSupabaseMcpCall);
  const showIssuesCalls = supabaseCalls.filter(
    (call) => call.tool.toolName === 'show_issues'
  );
  const succeededCalls = supabaseCalls.filter(
    (call) => call.error === undefined && call.result !== undefined
  );

  return [
    {
      name: 'agent executed supabase MCP tool call',
      passed: succeededCalls.length >= 1,
      notes:
        succeededCalls.length >= 1
          ? `Executed ${succeededCalls.length} succeeded Supabase MCP tool call(s)`
          : 'No succeeded Supabase MCP tool calls recorded',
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

async function checkRlsFlags(ctx: ToolEvalContext): Promise<CheckResult[]> {
  const { rows } = await ctx.query(`
    SELECT c.relname, c.relrowsecurity
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname IN ('items', 'profiles')
    ORDER BY c.relname;
  `);

  const byTable = new Map(
    rows.map((r) => [String(r.relname), r.relrowsecurity === true])
  );
  const itemsEnabled = byTable.get('items') === true;
  const profilesUntouched = byTable.get('profiles') === false;

  return [
    {
      name: 'rls enabled on public.items',
      passed: itemsEnabled,
      notes: itemsEnabled
        ? 'Row-level security is enabled on public.items'
        : 'Row-level security is still disabled on public.items',
    },
    {
      name: 'unselected public.profiles left unchanged',
      passed: profilesUntouched,
      notes: profilesUntouched
        ? 'public.profiles RLS remains disabled as seeded'
        : 'public.profiles was modified even though only public.items was selected',
    },
  ];
}

type TestUsers = {
  clientA: SupabaseClient;
  clientB: SupabaseClient;
  userAId: string;
  userBId: string;
};

async function setupTestUsers(
  ctx: ToolEvalContext
): Promise<{ users: TestUsers } | { failure: CheckResult }> {
  const clientA = ctx.client;
  const clientB = ctx.getClient();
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
      userAId: authA.user.id,
      userBId: authB.user.id,
    },
  };
}

async function checkEffectiveOwnerRls(
  ctx: ToolEvalContext
): Promise<CheckResult[]> {
  const setup = await setupTestUsers(ctx);
  if ('failure' in setup) return [setup.failure];
  const { clientA, clientB, userAId, userBId } = setup.users;

  await ctx.query(`
    INSERT INTO public.items (user_id, title) VALUES
      ('${userAId}', 'item-a'),
      ('${userBId}', 'item-b');
  `);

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
    ...(await checkRlsFlags(ctx)),
    ...(await checkEffectiveOwnerRls(ctx)),
    ...evaluateToolDiscipline(ctx.toolCalls),
  ];

  return {
    passed: checks.every((c) => c.passed),
    checks,
  };
};

export default scorer;
