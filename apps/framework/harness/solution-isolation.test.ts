import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { EVAL_DIR_DEPTH, REFERENCE_DIRS } from './reference-agents.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const EVALS = join(ROOT, 'evals');

// What an agent can reach: local/ is copied into its sandbox, remote/ is seeded
// into the project it queries, tests/ lands in the exported workspace. A
// `solution/` inside these is scenario content, not reference material.
const EXPOSED_DIRS = ['local', 'remote', 'tests'];

function evalDirs(): string[] {
  return readdirSync(EVALS, { withFileTypes: true })
    .filter((suite) => suite.isDirectory())
    .flatMap((suite) =>
      readdirSync(join(EVALS, suite.name), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => join(EVALS, suite.name, entry.name))
    );
}

function lstatOrNull(path: string) {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? [path, ...walk(path)] : [path];
  });
}

function isInside(path: string, dir: string): boolean {
  const rel = relative(dir, path);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..');
}

describe('reference material stays out of agent reach', () => {
  const allEvalDirs = evalDirs();
  const referenceDirs = allEvalDirs.flatMap((evalDir) =>
    REFERENCE_DIRS.map((name) => join(evalDir, name))
      .map((dir) => ({ evalDir, dir, stat: lstatOrNull(dir) }))
      .filter((entry) => entry.stat !== null)
      .map(({ evalDir, dir, stat }) => ({
        evalDir,
        dir,
        stat: stat!,
        label: relative(ROOT, dir),
      }))
  );

  // The CI strip only looks at evals/<suite>/<id>/{solution,mutants}: one
  // anywhere else would silently survive into the agent's sandbox.
  it('every reference dir sits where the CI strip looks for it', () => {
    const misplaced = walk(EVALS)
      .filter((path) =>
        (REFERENCE_DIRS as readonly string[]).includes(
          path.slice(path.lastIndexOf(sep) + 1)
        )
      )
      .map((path) => relative(EVALS, path).split(sep))
      .filter((parts) => !parts.some((part) => EXPOSED_DIRS.includes(part)))
      .filter((parts) => parts.length !== EVAL_DIR_DEPTH + 1)
      .map((parts) => join('evals', ...parts));
    expect(misplaced).toEqual([]);
  });

  it('every reference dir is a plain directory', () => {
    const invalid = referenceDirs
      .filter(({ stat }) => stat.isSymbolicLink() || !stat.isDirectory())
      .map(({ label }) => label);
    expect(invalid).toEqual([]);
  });

  it('nothing exposed to the agent resolves to or above any reference dir', () => {
    const referenceRealpaths = referenceDirs
      .filter(({ stat }) => !stat.isSymbolicLink() && stat.isDirectory())
      .map(({ dir }) => realpathSync(dir));
    if (referenceRealpaths.length === 0) return;

    const leaks: string[] = [];
    for (const evalDir of allEvalDirs) {
      for (const name of EXPOSED_DIRS) {
        const exposed = join(evalDir, name);
        const stat = lstatOrNull(exposed);
        if (!stat) continue;
        const paths =
          stat.isDirectory() && !stat.isSymbolicLink()
            ? [exposed, ...walk(exposed)]
            : [exposed];
        for (const path of paths) {
          let target: string;
          try {
            target = realpathSync(path);
          } catch {
            leaks.push(`${relative(ROOT, path)} (broken symlink)`);
            continue;
          }
          if (
            referenceRealpaths.some(
              (ref) => isInside(target, ref) || isInside(ref, target)
            )
          ) {
            leaks.push(relative(ROOT, path));
          }
        }
      }
    }
    expect(leaks).toEqual([]);
  });
});
