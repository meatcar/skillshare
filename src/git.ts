import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

export type Git = (args: string[], env?: Record<string, string>, raw?: boolean) => string;

/** Runs git in `cwd` and returns its stdout, trimmed unless `raw`. Throws with stderr when git fails. */
export function gitIn(cwd: string): Git {
  return (args, env = {}, raw = false) => {
    const result = Bun.spawnSync(["git", ...args], {
      cwd,
      stdin: "ignore",
      env: { ...process.env, ...env },
    });
    if (result.exitCode !== 0) {
      throw new Error(`git ${args.join(" ")} failed:\n${result.stderr.toString().trim()}`);
    }
    const out = result.stdout.toString();
    return raw ? out : out.trim();
  };
}

/** Runs `use` with a throwaway index file, so the real index stays untouched. */
export function withScratchIndex<T>(
  git: Git,
  seed: string | undefined,
  use: (env: Record<string, string>) => T,
): T {
  const scratch = mkdtempSync(join(tmpdir(), "skillshare-"));
  try {
    const index = join(scratch, "index");
    if (seed && existsSync(seed)) copyFileSync(seed, index);
    return use({ GIT_INDEX_FILE: index });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** A tree of the whole work tree, including unstaged and untracked files Git does not ignore. */
export function workTreeSnapshot(git: Git): string {
  // NOTE: seeding from the real index lets git skip rehashing files whose stat info is unchanged.
  const index = resolve(
    git(["rev-parse", "--show-toplevel"]),
    git(["rev-parse", "--git-path", "index"]),
  );
  return withScratchIndex(git, index, (env) => {
    git(["add", "--all", "."], env);
    return git(["write-tree"], env);
  });
}

/** The id of the object at `path` in `tree`, or "" when there is none. */
export const objectAt = (git: Git, tree: string, path: string): string =>
  git(["ls-tree", "--object-only", tree, "--", path]);

/** Replaces `dir` in the work tree with the files of `tree`, or deletes it when `tree` is undefined. */
export function checkoutTree(git: Git, root: string, tree: string | undefined, dir: string): void {
  rmSync(join(root, dir), { recursive: true, force: true });
  if (!tree) return;
  withScratchIndex(git, undefined, (env) => {
    git(["read-tree", tree], env);
    git(["checkout-index", "--all", `--prefix=${dir}/`], env);
  });
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
