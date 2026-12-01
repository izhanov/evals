/**
 * Reference agents prove an eval is ready to measure models, the way lemans'
 * `--agent oracle` / `--agent nop` do:
 *
 * - `oracle` applies the eval's golden `solution/` instead of running a model:
 *   it must pass, or the scorer (or the solution) is broken.
 * - `nop` does nothing: it must fail, or the eval passes an untouched project.
 * - `mutants` applies each known-bad variant in `mutants/` in turn: each must
 *   be rejected by exactly the checks it declares, or the scorer has a gap.
 *
 * They are harness built-ins, not `experiments/` files, so the CI matrix and
 * the published results never pick them up. Select one explicitly with
 * `--experiment oracle` / `--experiment nop` / `--experiment mutants`.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import type {
  AgentRunResult,
  JudgeInput,
  JudgeResult,
  ScoreResult,
} from '@supabase-evals/core';

export const REFERENCE_AGENTS = ['oracle', 'nop', 'mutants'] as const;
export type ReferenceAgent = (typeof REFERENCE_AGENTS)[number];

export function isReferenceAgent(name: string): name is ReferenceAgent {
  return (REFERENCE_AGENTS as readonly string[]).includes(name);
}

/** The golden solution an `oracle` applies. */
export const SOLUTION_DIR = 'solution';
/** Known-bad variants of the solution a scorer must reject. */
export const MUTANTS_DIR = 'mutants';
/**
 * Eval subdirectories holding reference material. They describe the answer,
 * so they must never reach an agent: CI strips them from the sandbox checkout
 * (`stripReferenceDirsScript`) and `solution-isolation.test.ts` guards that
 * nothing an agent sees resolves into them.
 */
export const REFERENCE_DIRS = [SOLUTION_DIR, MUTANTS_DIR] as const;
/** An eval lives at `evals/<suite>/<id>/`, two levels below `evals/`. */
export const EVAL_DIR_DEPTH = 2;

/**
 * A known-bad solution and what must catch it. Declared in the file's leading
 * comment block:
 *
 *     -- Why this is wrong, in a sentence or two.
 *     -- kills: <check name>        (one line per check that must fail)
 *     -- judge-only                 (instead: no deterministic check can tell)
 */
export type Mutant = {
  name: string;
  path: string;
  kills: string[];
  judgeOnly: boolean;
};

/** One reference run: what goes in the agent slot instead of a model. */
export type ReferenceRun =
  | { agent: 'oracle' }
  | { agent: 'nop' }
  | { agent: 'mutant'; mutant: Mutant };

/**
 * Results directory name. `_`-prefixed so `collectResultFiles` (results
 * export, Braintrust upload) skips it: reference runs are never published.
 */
export function referenceResultName(run: ReferenceRun): string {
  return run.agent === 'mutant'
    ? `_mutant-${run.mutant.name}`
    : `_${run.agent}`;
}

/**
 * The `*.sql` files of a reference dir, in apply order (lexical, so
 * `01-schema.sql`, `02-policies.sql` chain). Anything else is refused rather
 * than silently skipped: a run that ignores part of the material proves nothing.
 */
function sqlFiles(dir: string, label: string): string[] {
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0
  );
  const unsupported = entries
    .filter((entry) => !entry.isFile() || !entry.name.endsWith('.sql'))
    .map((entry) => entry.name);
  if (unsupported.length > 0) {
    throw new Error(
      `reference runs apply only *.sql in tools mode, found ${unsupported.join(', ')} in ${label}/`
    );
  }
  return entries.map((entry) => join(dir, entry.name));
}

/** The golden SQL files of a tools-mode eval, in apply order. */
export function solutionSqlFiles(evalDir: string): string[] {
  const dir = join(evalDir, SOLUTION_DIR);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new Error(`no ${SOLUTION_DIR}/ — the oracle has nothing to prove`);
  }
  const files = sqlFiles(dir, SOLUTION_DIR);
  if (files.length === 0) {
    throw new Error(
      `${SOLUTION_DIR}/ is empty — the oracle has nothing to prove`
    );
  }
  return files;
}

/** Parses a mutant's leading comment block; see {@link Mutant}. */
export function parseMutant(path: string, sql: string): Mutant {
  const name = basename(path, '.sql');
  const header: string[] = [];
  for (const line of sql.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    if (!trimmed.startsWith('--')) break;
    header.push(trimmed.replace(/^--\s?/, ''));
  }
  const kills = header
    .filter((line) => line.startsWith('kills:'))
    .map((line) => line.slice('kills:'.length).trim());
  const judgeOnly = header.some((line) => line.trim() === 'judge-only');

  if (kills.some((check) => check === '')) {
    throw new Error(`${MUTANTS_DIR}/${name}.sql: empty "kills:" line`);
  }
  const hasKills = kills.length > 0;
  if (judgeOnly === hasKills) {
    throw new Error(
      `${MUTANTS_DIR}/${name}.sql: declare either "kills: <check>" lines or "judge-only" in the leading comment`
    );
  }
  return { name, path, kills, judgeOnly };
}

/** The eval's mutants, or none when it ships no `mutants/`. */
export function listMutants(evalDir: string): Mutant[] {
  const dir = join(evalDir, MUTANTS_DIR);
  if (!existsSync(dir)) return [];
  if (!statSync(dir).isDirectory()) {
    throw new Error(`${MUTANTS_DIR} must be a directory`);
  }
  const files = sqlFiles(dir, MUTANTS_DIR);
  if (files.length === 0) {
    throw new Error(`${MUTANTS_DIR}/ is empty`);
  }
  return files.map((path) => parseMutant(path, readFileSync(path, 'utf8')));
}

/**
 * Applies a reference run to a tools-mode project. Throws (an ERR, not a FAIL)
 * when there is nothing to apply or the material itself fails to apply: that
 * is a broken eval, not a result.
 */
export async function runReferenceAgent(
  run: ReferenceRun,
  args: {
    evalDir: string;
    query: (sql: string) => Promise<unknown>;
  }
): Promise<AgentRunResult> {
  const startedAt = Date.now();
  const files =
    run.agent === 'oracle'
      ? solutionSqlFiles(args.evalDir)
      : run.agent === 'mutant'
        ? [run.mutant.path]
        : [];
  const dirName = run.agent === 'mutant' ? MUTANTS_DIR : SOLUTION_DIR;
  const applied: string[] = [];

  for (const path of files) {
    const name = `${dirName}/${basename(path)}`;
    try {
      await args.query(readFileSync(path, 'utf8'));
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new Error(`the ${run.agent} itself failed (${name}): ${msg}`);
    }
    applied.push(name);
  }

  return {
    agentReport:
      run.agent === 'nop'
        ? 'nop: no changes made'
        : `${run.agent} applied ${applied.join(', ')}`,
    toolCalls: [],
    transcript: [],
    stoppedReason: run.agent,
    durationMs: Date.now() - startedAt,
    startedAt,
  };
}

/**
 * A reference agent leaves no transcript for a rubric to read, so the LLM judge
 * is never consulted: judged checks pass. For `oracle` that keeps the focus on
 * whether the golden state satisfies the deterministic checks; for `nop` and
 * mutants it is the strict choice — a wrong state must be caught without help
 * from the judge, unless a mutant declares itself judge-only.
 */
export async function referenceJudge(_: JudgeInput): Promise<JudgeResult> {
  return {
    passed: true,
    notes: 'reference agent: LLM judge not consulted (stubbed to pass)',
  };
}

export type ReferenceVerdict = { expected: boolean; summary: string };

/** Whether a reference run scored the way a sound eval must score it. */
export function referenceVerdict(
  run: ReferenceRun,
  result: ScoreResult
): ReferenceVerdict {
  const failed = (result.checks ?? [])
    .filter((check) => !check.passed)
    .map((check) => check.name);
  const list = (names: string[]) => names.map((name) => `"${name}"`).join(', ');

  if (run.agent === 'oracle') {
    return result.passed
      ? { expected: true, summary: 'oracle passes' }
      : {
          expected: false,
          summary: `oracle fails — the golden solution is rejected by ${list(failed) || 'the scorer'}`,
        };
  }

  if (run.agent === 'nop') {
    return result.passed
      ? {
          expected: false,
          summary:
            'nop passes — no deterministic check catches an untouched project',
        }
      : {
          expected: true,
          summary: `nop fails, caught by ${list(failed) || 'the scorer'}`,
        };
  }

  const { mutant } = run;
  if (mutant.judgeOnly) {
    if (failed.length === 0 && result.passed) {
      return {
        expected: true,
        summary: 'survives every deterministic check (declared judge-only)',
      };
    }
    return {
      expected: false,
      summary:
        failed.length > 0
          ? `declared judge-only, but caught by ${list(failed)} — replace "judge-only" with these kills`
          : 'declared judge-only, but the scorer failed despite no failing checks',
    };
  }
  if (failed.length === 0) {
    return {
      expected: false,
      summary: `SURVIVED — expected to be killed by ${list(mutant.kills)}`,
    };
  }
  const missing = mutant.kills.filter((name) => !failed.includes(name));
  const extra = failed.filter((name) => !mutant.kills.includes(name));
  if (missing.length === 0 && extra.length === 0 && !result.passed) {
    return { expected: true, summary: `killed by ${list(failed)}` };
  }
  return {
    expected: false,
    summary:
      [
        missing.length > 0 && `declared killers did not fire: ${list(missing)}`,
        extra.length > 0 && `also killed by: ${list(extra)}`,
      ]
        .filter(Boolean)
        .join('; ') || 'the scorer passed despite failing checks',
  };
}
