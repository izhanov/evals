import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { collectResultFiles } from '../lib/result-files.js';
import {
  isReferenceAgent,
  listMutants,
  type Mutant,
  parseMutant,
  REFERENCE_AGENTS,
  type ReferenceRun,
  referenceJudge,
  referenceResultName,
  referenceVerdict,
  runReferenceAgent,
  solutionSqlFiles,
} from './reference-agents.js';

let evalDir: string;

beforeEach(() => {
  evalDir = mkdtempSync(join(tmpdir(), 'reference-agents-'));
});

afterEach(() => {
  rmSync(evalDir, { recursive: true, force: true });
});

function writeFiles(dir: string, files: Record<string, string>) {
  for (const [name, content] of Object.entries(files)) {
    const path = join(evalDir, dir, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
}

const writeSolution = (files: Record<string, string>) =>
  writeFiles('solution', files);

const ORACLE: ReferenceRun = { agent: 'oracle' };
const NOP: ReferenceRun = { agent: 'nop' };

function recordingQuery(failOn?: string) {
  const applied: string[] = [];
  const query = vi.fn(async (sql: string) => {
    if (failOn && sql.includes(failOn)) throw new Error('syntax error');
    applied.push(sql);
    return { rows: [] };
  });
  return { applied, query };
}

describe('isReferenceAgent', () => {
  it('recognises exactly the built-in reference agents', () => {
    expect(REFERENCE_AGENTS.every(isReferenceAgent)).toBe(true);
    expect(isReferenceAgent('claude-code-sonnet-5.5')).toBe(false);
    expect(isReferenceAgent('_oracle')).toBe(false);
  });
});

describe('solutionSqlFiles', () => {
  it('lists solution SQL in lexical order so numbered files chain', () => {
    writeSolution({ '02-policies.sql': '', '01-schema.sql': '' });

    expect(solutionSqlFiles(evalDir)).toEqual([
      join(evalDir, 'solution', '01-schema.sql'),
      join(evalDir, 'solution', '02-policies.sql'),
    ]);
  });

  it('refuses an eval without a solution', () => {
    expect(() => solutionSqlFiles(evalDir)).toThrow(
      'no solution/ — the oracle has nothing to prove'
    );
  });

  it('refuses a solution that is a file, not a directory', () => {
    writeFileSync(join(evalDir, 'solution'), 'select 1;');

    expect(() => solutionSqlFiles(evalDir)).toThrow('no solution/');
  });

  it('refuses an empty solution', () => {
    mkdirSync(join(evalDir, 'solution'));

    expect(() => solutionSqlFiles(evalDir)).toThrow('solution/ is empty');
  });

  it('refuses anything it cannot apply instead of skipping it', () => {
    writeSolution({
      'golden.sql': '',
      'solve.sh': '',
      'functions/notes/index.ts': '',
    });

    expect(() => solutionSqlFiles(evalDir)).toThrow(
      'reference runs apply only *.sql in tools mode, found functions, solve.sh in solution/'
    );
  });
});

describe('runReferenceAgent', () => {
  it('oracle applies every solution file in order', async () => {
    writeSolution({ '02.sql': 'second;', '01.sql': 'first;' });
    const { applied, query } = recordingQuery();

    const run = await runReferenceAgent(ORACLE, { evalDir, query });

    expect(applied).toEqual(['first;', 'second;']);
    expect(run.agentReport).toBe(
      'oracle applied solution/01.sql, solution/02.sql'
    );
    expect(run.stoppedReason).toBe('oracle');
    expect(run.toolCalls).toEqual([]);
    expect(run.transcript).toEqual([]);
  });

  it('oracle stops at the first failing file and names it', async () => {
    writeSolution({
      '01.sql': 'first;',
      '02.sql': 'broken;',
      '03.sql': 'third;',
    });
    const { applied, query } = recordingQuery('broken');

    await expect(runReferenceAgent(ORACLE, { evalDir, query })).rejects.toThrow(
      'the oracle itself failed (solution/02.sql): syntax error'
    );
    expect(applied).toEqual(['first;']);
  });

  it('oracle without a solution errors instead of passing vacuously', async () => {
    const { query } = recordingQuery();

    await expect(runReferenceAgent(ORACLE, { evalDir, query })).rejects.toThrow(
      'no solution/'
    );
    expect(query).not.toHaveBeenCalled();
  });

  it('nop leaves the project untouched even when a solution exists', async () => {
    writeSolution({ 'golden.sql': 'create policy p on t;' });
    const { query } = recordingQuery();

    const run = await runReferenceAgent(NOP, { evalDir, query });

    expect(query).not.toHaveBeenCalled();
    expect(run.agentReport).toBe('nop: no changes made');
    expect(run.stoppedReason).toBe('nop');
  });
});

describe('referenceJudge', () => {
  it('passes without consulting a model and says so', async () => {
    const verdict = await referenceJudge({ input: '', rubric: 'anything' });

    expect(verdict.passed).toBe(true);
    expect(verdict.notes).toContain('not consulted');
  });
});

describe('reference results', () => {
  // Reference runs must never be published: export and the Braintrust upload
  // both read results through collectResultFiles.
  function writeResult(resultsDir: string, experiment: string) {
    const path = join(
      resultsDir,
      'benchmark',
      experiment,
      'eval',
      'run-1',
      'result.json'
    );
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      JSON.stringify({ experiment, eval: 'eval', interface: 'mcp' })
    );
  }

  const mutant: Mutant = {
    name: 'rls-disabled',
    path: 'mutants/rls-disabled.sql',
    kills: ['RLS on'],
    judgeOnly: false,
  };
  it.each([ORACLE, NOP, { agent: 'mutant', mutant } satisfies ReferenceRun])(
    '$agent results are invisible to collectResultFiles',
    async (run) => {
      const resultsDir = join(evalDir, 'results');
      writeResult(resultsDir, referenceResultName(run));
      // Control: the same result under a model's name is collected, so the
      // reference one is skipped for its name, not for a malformed fixture.
      writeResult(resultsDir, 'model');

      const files = await collectResultFiles({ resultsDir });

      expect(files.map((file) => file.result.experiment)).toEqual(['model']);
    }
  );
});

describe('parseMutant', () => {
  it('reads the checks that must kill it from the leading comment', () => {
    const mutant = parseMutant(
      '/e/mutants/rls-disabled.sql',
      [
        '-- Switches RLS off.',
        '-- kills: RLS still enabled on bookmarks',
        '--   kills:  ignored, not a kills line',
        '-- kills: user B cannot read user A bookmarks',
        '',
        'ALTER TABLE bookmarks DISABLE ROW LEVEL SECURITY;',
        '-- kills: after the SQL starts, not part of the header',
      ].join('\n')
    );

    expect(mutant).toEqual({
      name: 'rls-disabled',
      path: '/e/mutants/rls-disabled.sql',
      kills: [
        'RLS still enabled on bookmarks',
        'user B cannot read user A bookmarks',
      ],
      judgeOnly: false,
    });
  });

  it('reads a judge-only declaration', () => {
    const mutant = parseMutant(
      '/e/mutants/public.sql',
      '-- judge-only\nselect 1;'
    );

    expect(mutant).toMatchObject({ kills: [], judgeOnly: true });
  });

  it.each([
    ['neither', '-- just a description\nselect 1;'],
    ['both', '-- judge-only\n-- kills: RLS on\nselect 1;'],
  ])('refuses a mutant declaring %s', (_, sql) => {
    expect(() => parseMutant('/e/mutants/m.sql', sql)).toThrow(
      'mutants/m.sql: declare either "kills: <check>" lines or "judge-only"'
    );
  });

  it('refuses an empty kills line', () => {
    expect(() =>
      parseMutant('/e/mutants/m.sql', '-- kills:\nselect 1;')
    ).toThrow('mutants/m.sql: empty "kills:" line');
  });
});

describe('listMutants', () => {
  it('has none when the eval ships no mutants/', () => {
    expect(listMutants(evalDir)).toEqual([]);
  });

  it('lists every mutant in name order', () => {
    writeFiles('mutants', {
      'b.sql': '-- kills: two\nselect 2;',
      'a.sql': '-- judge-only\nselect 1;',
    });

    expect(listMutants(evalDir).map((m) => m.name)).toEqual(['a', 'b']);
  });

  it('refuses files it cannot apply', () => {
    writeFiles('mutants', { 'a.sql': '-- judge-only\n', 'notes.md': '' });

    expect(() => listMutants(evalDir)).toThrow('found notes.md in mutants/');
  });

  it('refuses a directory named *.sql', () => {
    mkdirSync(join(evalDir, 'mutants', 'dir.sql'), { recursive: true });

    expect(() => listMutants(evalDir)).toThrow('found dir.sql in mutants/');
  });

  it('refuses an empty mutants/ directory', () => {
    mkdirSync(join(evalDir, 'mutants'));

    expect(() => listMutants(evalDir)).toThrow('mutants/ is empty');
  });

  it('refuses mutants that is a file, not a directory', () => {
    writeFileSync(join(evalDir, 'mutants'), 'select 1;');

    expect(() => listMutants(evalDir)).toThrow('mutants must be a directory');
  });
});

describe('runReferenceAgent with a mutant', () => {
  it('applies only that mutant, never the solution', async () => {
    writeSolution({ 'golden.sql': 'golden;' });
    writeFiles('mutants', { 'bad.sql': '-- judge-only\nbad;' });
    const [mutant] = listMutants(evalDir);
    const { applied, query } = recordingQuery();

    const run = await runReferenceAgent(
      { agent: 'mutant', mutant },
      { evalDir, query }
    );

    expect(applied).toEqual(['-- judge-only\nbad;']);
    expect(run.agentReport).toBe('mutant applied mutants/bad.sql');
  });

  it('names the mutant when it fails to apply', async () => {
    writeFiles('mutants', { 'bad.sql': '-- judge-only\nbroken;' });
    const [mutant] = listMutants(evalDir);
    const { query } = recordingQuery('broken');

    await expect(
      runReferenceAgent({ agent: 'mutant', mutant }, { evalDir, query })
    ).rejects.toThrow(
      'the mutant itself failed (mutants/bad.sql): syntax error'
    );
  });
});

describe('referenceVerdict', () => {
  const score = (failing: string[], all = ['a', 'b', 'c']) => ({
    passed: failing.length === 0,
    checks: all.map((name) => ({ name, passed: !failing.includes(name) })),
  });
  const killedBy = (...kills: string[]): ReferenceRun => ({
    agent: 'mutant',
    mutant: { name: 'm', path: 'm.sql', kills, judgeOnly: false },
  });
  const judgeOnly: ReferenceRun = {
    agent: 'mutant',
    mutant: { name: 'm', path: 'm.sql', kills: [], judgeOnly: true },
  };

  it.each([
    ['oracle passing', ORACLE, score([]), true, 'oracle passes'],
    ['oracle failing', ORACLE, score(['b']), false, 'rejected by "b"'],
    ['nop failing', NOP, score(['a']), true, 'nop fails, caught by "a"'],
    [
      'nop failing without checks',
      NOP,
      { ...score([], []), passed: false },
      true,
      'nop fails, caught by the scorer',
    ],
    ['nop passing', NOP, score([]), false, 'no deterministic check catches'],
    [
      'mutant killed as declared',
      killedBy('a', 'b'),
      score(['b', 'a']),
      true,
      'killed by "a", "b"',
    ],
    ['mutant surviving', killedBy('a'), score([]), false, 'SURVIVED'],
    [
      'mutant missing a killer',
      killedBy('a', 'b'),
      score(['a']),
      false,
      'declared killers did not fire: "b"',
    ],
    [
      'mutant with an extra killer',
      killedBy('a'),
      score(['a', 'c']),
      false,
      'also killed by: "c"',
    ],
    ['judge-only surviving', judgeOnly, score([]), true, 'declared judge-only'],
    [
      'judge-only failing without failing checks',
      judgeOnly,
      { ...score([], []), passed: false },
      false,
      'the scorer failed despite no failing checks',
    ],
    [
      'judge-only caught',
      judgeOnly,
      score(['c']),
      false,
      'replace "judge-only" with these kills',
    ],
  ] as const)('%s', (_, run, result, expected, summary) => {
    const verdict = referenceVerdict(run, result);

    expect(verdict.expected).toBe(expected);
    expect(verdict.summary).toContain(summary);
  });
});
