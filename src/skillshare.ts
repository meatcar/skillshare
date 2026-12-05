import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  CONFIG,
  configOf,
  LOCK,
  type Lock,
  PATCHES,
  readConfig,
  readLock,
  type Source,
  writeLock,
} from "./config.ts";
import {
  checkoutTree,
  EMPTY_TREE,
  errorMessage,
  type Git,
  gitIn,
  objectAt,
  withScratchIndex,
  workTreeSnapshot,
} from "./git.ts";

/** Where to run: any directory in the host repository. Defaults to the current directory. */
type Where = { cwd?: string };

/** A skill a source selects: its name, where it lands, and its Git tree after patches. */
type Skill = { source: string; name: string; dest: string; tree: string };

function open({ cwd = process.cwd() }: Where) {
  const root = gitIn(cwd)(["rev-parse", "--show-toplevel"]);
  return { root, git: gitIn(root) };
}

/** Fetches `ref` from `repository` into this repository's objects and returns its commit. */
function resolveRef(git: Git, { repository, ref }: Source): string {
  // NOTE: never --depth: a shallow fetch makes the host repository shallow.
  git(["fetch", "--quiet", "--no-tags", repository, ref]);
  return git(["rev-parse", "--verify", "FETCH_HEAD^{commit}"]);
}

/** Fetches `rev` from `repository` unless this repository already has it. */
function ensureCommit(git: Git, repository: string, rev: string): void {
  try {
    git(["cat-file", "-e", `${rev}^{commit}`]);
  } catch {
    git(["fetch", "--quiet", "--no-tags", repository, rev]);
  }
}

/** Whether `dir` is inside `outer`, where "." is the repository root. */
const below = (dir: string, outer: string) => outer === "." || dir.startsWith(`${outer}/`);

/** The directories in `dirs` that no other directory in `dirs` contains. */
const outermost = (dirs: string[]) =>
  dirs.filter((dir) => !dirs.some((outer) => outer !== dir && below(dir, outer)));

/** Each outermost directory holding a SKILL.md at or below one of the source's paths at `rev`. */
function skillDirs(git: Git, name: string, source: Source, rev: string): string[] {
  const dirs = git(["ls-tree", "-r", "--name-only", "-z", rev])
    .split("\0")
    .filter((path) => basename(path) === "SKILL.md")
    .map(dirname);
  return source.paths.flatMap((path) => {
    const found = dirs.filter((dir) => dir === path || below(dir, path));
    if (found.length === 0) throw new Error(`source ${name}: ${path} holds no SKILL.md at ${rev}`);
    return outermost(found);
  });
}

/**
 * The skills a source selects at `rev`, by name: each directory's basename after `rename`, or
 * the source name for a SKILL.md at the repository root.
 */
function select(
  git: Git,
  name: string,
  source: Source,
  rev: string,
): Map<string, { dir: string; tree: string }> {
  const dirs = skillDirs(git, name, source, rev);
  const bases = dirs.map((dir) => (dir === "." ? name : basename(dir)));
  const unused = Object.keys(source.rename).filter((base) => !bases.includes(base));
  if (unused.length > 0)
    throw new Error(`source ${name}: rename names no selected skill: ${unused.join(", ")}`);
  const skills = new Map<string, { dir: string; tree: string }>();
  for (const [index, dir] of dirs.entries()) {
    const skill = source.rename[bases[index]!] ?? bases[index]!;
    const twin = skills.get(skill);
    if (twin) throw new Error(`source ${name}: ${twin.dir} and ${dir} are both named ${skill}`);
    skills.set(skill, {
      dir,
      tree: git(["rev-parse", dir === "." ? `${rev}^{tree}` : `${rev}:${dir}`]),
    });
  }
  return skills;
}

const patchFiles = (root: string, name: string): string[] => {
  const dir = join(root, PATCHES, name);
  return existsSync(dir)
    ? readdirSync(dir)
        .filter((file) => file.endsWith(".patch"))
        .toSorted()
    : [];
};

/** `upstream` with `patches/<name>/*.patch` applied in file-name order, as a Git tree. */
function applyPatches(git: Git, root: string, name: string, upstream: string): string {
  const files = patchFiles(root, name);
  if (files.length === 0) return upstream;
  return withScratchIndex(git, undefined, (env) => {
    git(["read-tree", upstream], env);
    for (const file of files) {
      const path = `${PATCHES}/${name}/${file}`;
      try {
        git(["apply", "--cached", "--whitespace=nowarn", path], env);
      } catch (error) {
        throw new Error(
          `${path} no longer applies; fix or delete it, then rerun\n${errorMessage(error)}`,
          {
            cause: error,
          },
        );
      }
    }
    return git(["write-tree"], env);
  });
}

/** Every skill the sources select at `revs`, patched. Names must be unique across sources. */
function build(
  git: Git,
  root: string,
  sources: Record<string, Source>,
  revs: Record<string, string>,
): Skill[] {
  const skills: Skill[] = [];
  const failures: string[] = [];
  for (const [source, config] of Object.entries(sources)) {
    for (const [name, { tree: upstream }] of select(git, source, config, revs[source]!)) {
      const twin = skills.find((skill) => skill.name === name);
      if (twin)
        throw new Error(`sources ${twin.source} and ${source} both have a skill named ${name}`);
      let tree = upstream;
      try {
        tree = applyPatches(git, root, name, upstream);
      } catch (error) {
        failures.push(errorMessage(error));
      }
      skills.push({ source, name, dest: `${config.into}/${name}`, tree });
    }
  }
  if (failures.length > 0) throw new Error(failures.join("\n"));
  return skills;
}

/** The skills in the lock, with the source that vendored each. */
const lockedSkills = (lock: Lock) =>
  Object.entries(lock.sources).flatMap(([source, locked]) =>
    Object.entries(locked.skills).map(([dest, tree]) => ({
      source,
      name: basename(dest),
      dest,
      tree,
    })),
  );

/** The tree of `patches/<name>` in `snapshot`, for each skill that has a patch directory. */
const patchTrees = (git: Git, root: string, snapshot: () => string, skills: Skill[]) =>
  Object.fromEntries(
    skills
      .filter(({ name }) => existsSync(join(root, PATCHES, name)))
      .map(({ name }) => [name, objectAt(git, snapshot(), `${PATCHES}/${name}`)]),
  );

/**
 * The commit to vendor for each source: its ref's current commit when the source is new, its
 * repository or ref changed, or `refresh` names it; otherwise the locked commit.
 */
function revisions(
  git: Git,
  config: Record<string, Source>,
  lock: Lock,
  refresh: (source: string) => boolean,
) {
  const revs: Record<string, string> = {};
  for (const [name, source] of Object.entries(config)) {
    const locked = lock.sources[name];
    const moved = !locked || locked.repository !== source.repository || locked.ref !== source.ref;
    if (moved || refresh(name)) {
      revs[name] = resolveRef(git, source);
    } else {
      ensureCommit(git, source.repository, locked.rev);
      revs[name] = locked.rev;
    }
  }
  return revs;
}

/** Replaces the skills vendored per `lock` with `skills`. Refuses to replace a directory it did not vendor. */
function replace(git: Git, root: string, lock: Lock, skills: Skill[]): void {
  const before = new Set(lockedSkills(lock).map(({ dest }) => dest));
  const taken = skills.filter(({ dest }) => !before.has(dest) && existsSync(join(root, dest)));
  if (taken.length > 0) {
    throw new Error(
      taken
        .map(
          ({ dest }) =>
            `${dest} exists and was not vendored; move it, or rename the skill in ${CONFIG}`,
        )
        .join("\n"),
    );
  }
  const after = new Set(skills.map(({ dest }) => dest));
  for (const dest of before) if (!after.has(dest)) checkoutTree(git, root, undefined, dest);
  for (const { tree, dest } of skills) checkoutTree(git, root, tree, dest);
}

function vendorSources(where: Where, refresh: (source: string) => boolean): string[] {
  const { root, git } = open(where);
  const config = readConfig(root);
  const lock = readLock(root);
  const revs = revisions(git, config, lock, refresh);
  const skills = build(git, root, config, revs);
  replace(git, root, lock, skills);

  let snapshot: string | undefined;
  const snap = () => (snapshot ??= workTreeSnapshot(git));
  const next: Lock = { sources: {} };
  for (const [name, source] of Object.entries(config)) {
    const own = skills.filter((skill) => skill.source === name);
    next.sources[name] = {
      ...source,
      rev: revs[name]!,
      skills: Object.fromEntries(own.map(({ dest, tree }) => [dest, tree])),
      patches: patchTrees(git, root, snap, own),
    };
  }
  writeLock(root, next);
  return Object.entries(next.sources).map(
    ([name, locked]) =>
      `${name}: ${Object.keys(locked.skills).length} skills at ${locked.rev.slice(0, 7)} (${locked.ref})`,
  );
}

/**
 * Makes the work tree match skillshare.json: resolves sources that are new or whose repository
 * or ref changed, keeps the locked commit of the rest, replaces vendored skills, applies patches,
 * and writes skillshare.lock.json. Refuses to replace a directory it did not vendor.
 */
export const vendor = (where: Where = {}): string[] => vendorSources(where, () => false);

/** Re-resolves the refs of `sources` (default all), then vendors. */
export function update({ sources = [], ...where }: Where & { sources?: string[] } = {}): string[] {
  const { root } = open(where);
  const config = readConfig(root);
  const unknown = sources.filter((name) => !Object.hasOwn(config, name));
  if (unknown.length > 0) throw new Error(`not in ${CONFIG}: ${unknown.join(", ")}`);
  return vendorSources(where, (name) => sources.length === 0 || sources.includes(name));
}

/**
 * Problems that mean the work tree no longer matches skillshare.lock.json, one line each naming
 * its fix. Offline.
 */
export function check(where: Where = {}): string[] {
  const { root, git } = open(where);
  const config = readConfig(root);
  const lock = readLock(root);
  const problems: string[] = [];
  for (const name of new Set([...Object.keys(config), ...Object.keys(lock.sources)])) {
    const source = config[name];
    const locked = lock.sources[name];
    if (!locked) problems.push(`source ${name} is not vendored; run \`skillshare vendor\``);
    else if (!source)
      problems.push(`source ${name} is no longer in ${CONFIG}; run \`skillshare vendor\``);
    else if (JSON.stringify(configOf(locked)) !== JSON.stringify(source)) {
      problems.push(
        `source ${name} changed in ${CONFIG} since vendoring; run \`skillshare vendor\``,
      );
    }
  }

  const snapshot = workTreeSnapshot(git);
  const skills = lockedSkills(lock);
  for (const { name, dest, tree } of skills) {
    if (objectAt(git, snapshot, dest) !== tree) {
      problems.push(
        `${dest} differs from ${LOCK}; run \`skillshare patch ${name}\` to keep the edit, or \`skillshare vendor\` to undo it`,
      );
    }
  }

  const locked = Object.fromEntries(
    Object.values(lock.sources).flatMap((l) => Object.entries(l.patches)),
  );
  const present = git(["ls-tree", "-d", "--name-only", "-z", snapshot, "--", `${PATCHES}/`])
    .split("\0")
    .filter(Boolean)
    .map((path) => basename(path));
  for (const name of new Set([...present, ...Object.keys(locked)])) {
    if (!skills.some((skill) => skill.name === name)) {
      problems.push(
        `${PATCHES}/${name} patches no vendored skill; delete it, or vendor a skill named ${name}`,
      );
    } else if (objectAt(git, snapshot, `${PATCHES}/${name}`) !== (locked[name] ?? "")) {
      problems.push(`${PATCHES}/${name} changed since vendoring; run \`skillshare vendor\``);
    }
  }
  return problems;
}

/** The next free `NNNN-local.patch` name in `patches/<name>`. */
function nextPatch(root: string, name: string): string {
  const last = Math.max(0, ...patchFiles(root, name).map((file) => Number.parseInt(file, 10) || 0));
  return `${PATCHES}/${name}/${String(last + 1).padStart(4, "0")}-local.patch`;
}

/**
 * Saves the edits to each vendored skill in `skills` (default all) as its next
 * `patches/<skill>/NNNN-local.patch`, then relocks. Returns the patches written.
 */
export function patch({ skills = [], ...where }: Where & { skills?: string[] } = {}): string[] {
  const { root, git } = open(where);
  const lock = readLock(root);
  const vendored = lockedSkills(lock);
  const unknown = skills.filter((name) => !vendored.some((skill) => skill.name === name));
  if (unknown.length > 0) throw new Error(`not vendored: ${unknown.join(", ")}`);

  const snapshot = workTreeSnapshot(git);
  const edited = vendored
    .filter(({ name }) => skills.length === 0 || skills.includes(name))
    .map((skill) =>
      Object.assign(skill, { current: objectAt(git, snapshot, skill.dest) || EMPTY_TREE }),
    )
    .filter(({ tree, current }) => current !== tree);

  const written: string[] = [];
  for (const { source, name, dest, tree, current } of edited) {
    const locked = lock.sources[source]!;
    // NOTE: rebuild the locked tree, since `git gc` may have pruned it if it was never committed.
    ensureCommit(git, locked.repository, locked.rev);
    const upstream = select(git, source, configOf(locked), locked.rev).get(name)!.tree;
    if (applyPatches(git, root, name, upstream) !== tree) {
      throw new Error(
        `${PATCHES}/${name} changed since vendoring; save your edit to ${dest}, then run \`skillshare vendor\``,
      );
    }
    const diff = git(
      [
        "diff",
        "--binary",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        tree,
        current,
      ],
      {},
      true,
    );
    const file = nextPatch(root, name);
    mkdirSync(join(root, dirname(file)), { recursive: true });
    writeFileSync(join(root, file), diff);
    if (applyPatches(git, root, name, upstream) !== current) {
      rmSync(join(root, file));
      throw new Error(`${file} would not reproduce ${dest}; save the edit as a patch by hand`);
    }
    locked.skills[dest] = current;
    written.push(file);
  }
  if (written.length > 0) {
    const after = workTreeSnapshot(git);
    for (const { source, name } of edited) {
      lock.sources[source]!.patches[name] = objectAt(git, after, `${PATCHES}/${name}`);
    }
    writeLock(root, lock);
  }
  return written;
}

type Trees = Map<string, { tree: string }>;

/** A line for each skill added (+), removed (-), or changed (~) from `before` to `after`. */
const changes = (before: Trees, after: Trees): string[] =>
  [...new Set([...before.keys(), ...after.keys()])].toSorted().flatMap((skill) => {
    const [old, now] = [before.get(skill)?.tree, after.get(skill)?.tree];
    if (old === now) return [];
    return [`  ${old ? (now ? "~" : "-") : "+"} ${skill}`];
  });

/**
 * Resolves the ref of each of `sources` (default all) upstream without changing files. For each
 * source whose commit moved, a line naming the move, then a line per skill added (+), removed
 * (-), or changed (~) upstream. Empty when every source is current.
 */
export function outdated({
  sources = [],
  ...where
}: Where & { sources?: string[] } = {}): string[] {
  const { root, git } = open(where);
  const config = readConfig(root);
  const lock = readLock(root);
  const unknown = sources.filter((name) => !Object.hasOwn(config, name));
  if (unknown.length > 0) throw new Error(`not in ${CONFIG}: ${unknown.join(", ")}`);

  const lines: string[] = [];
  for (const name of sources.length > 0 ? sources : Object.keys(config)) {
    const source = config[name]!;
    const locked = lock.sources[name];
    const rev = resolveRef(git, source);
    if (rev === locked?.rev) continue;
    if (locked) ensureCommit(git, locked.repository, locked.rev);
    const before = locked
      ? select(git, name, configOf(locked), locked.rev)
      : new Map<string, { tree: string }>();
    const after = select(git, name, source, rev);
    lines.push(
      `${name}: ${locked ? locked.rev.slice(0, 7) : "not vendored"} -> ${rev.slice(0, 7)} (${source.ref})`,
    );
    lines.push(...changes(before, after));
  }
  return lines;
}
