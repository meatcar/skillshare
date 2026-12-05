import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const CONFIG = "skillshare.json";
export const LOCK = "skillshare.lock.json";
export const PATCHES = "patches";

/** A source as skillshare.json may write it. */
type SourceInput = {
  repository: string;
  ref?: string;
  paths?: string[];
  rename?: Record<string, string>;
  into?: string;
};

/** A source with its defaults filled in. */
export type Source = Required<SourceInput>;

/** A source as last vendored. `skills` maps destination paths, and `patches` skill names, to Git tree ids. */
type Locked = Source & {
  rev: string;
  skills: Record<string, string>;
  patches: Record<string, string>;
};

export type Lock = { sources: Record<string, Locked> };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isStrings = (value: unknown): value is Record<string, string> =>
  isRecord(value) && Object.values(value).every((v) => typeof v === "string");

const isText = (value: unknown): value is string => typeof value === "string" && value !== "";

/** A relative path that stays inside the repository. */
const isInside = (value: unknown) =>
  isText(value) && !value.startsWith("/") && !value.split("/").includes("..");

const isName = (value: unknown) =>
  isText(value) && !value.includes("/") && value !== "." && value !== "..";

/** Each key a source may have, with its test and what it must be. */
const RULES: Record<string, [(value: unknown) => boolean, string]> = {
  repository: [isText, "repository must be a Git URL"],
  ref: [isText, "ref must be a tag, branch, or commit"],
  paths: [
    (v) => Array.isArray(v) && v.length > 0 && v.every(isInside),
    "paths must list relative paths in the repository",
  ],
  rename: [
    (v) => isStrings(v) && Object.values(v).every(isName),
    "rename must map skill names to skill names",
  ],
  into: [isInside, "into must be a relative path inside this repository"],
};

/** Why `value` is not a valid source, or undefined when it is. `extra` keys are allowed too. */
function sourceProblem(value: unknown, extra: string[] = []): string | undefined {
  if (!isRecord(value)) return "must be an object";
  if (value.repository === undefined) return "needs a repository";
  for (const [key, field] of Object.entries(value)) {
    const rule = RULES[key];
    if (!rule) {
      if (!extra.includes(key)) return `has unknown key ${key}`;
    } else if (!rule[0](field)) return rule[1];
  }
  return undefined;
}

const isSourceInput = (value: unknown, extra: string[] = []): value is SourceInput =>
  sourceProblem(value, extra) === undefined;

/** `source` with defaults filled in, in a stable key order so it compares as JSON. */
const withDefaults = (source: SourceInput): Source => ({
  repository: source.repository,
  ref: source.ref ?? "HEAD",
  paths: (source.paths ?? ["."]).map((path) => path.replace(/\/+$/, "") || "."),
  rename: Object.fromEntries(
    Object.entries(source.rename ?? {}).toSorted(([a], [b]) => a.localeCompare(b)),
  ),
  into: (source.into ?? "skills").replace(/\/+$/, ""),
});

/** The sources of skillshare.json, with defaults filled in. */
export function readConfig(root: string): Record<string, Source> {
  const path = join(root, CONFIG);
  if (!existsSync(path)) throw new Error(`${CONFIG} not found in ${root}`);
  const data: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!isRecord(data) || !isRecord(data.sources))
    throw new Error(`${CONFIG} needs a "sources" object`);
  const sources: Record<string, Source> = {};
  for (const [name, value] of Object.entries(data.sources)) {
    if (!isSourceInput(value)) throw new Error(`${CONFIG}: source ${name} ${sourceProblem(value)}`);
    sources[name] = withDefaults(value);
  }
  return sources;
}

export function readLock(root: string): Lock {
  const path = join(root, LOCK);
  if (!existsSync(path)) return { sources: {} };
  const data: unknown = JSON.parse(readFileSync(path, "utf8"));
  const isLocked = (l: unknown): l is Locked =>
    isRecord(l) &&
    typeof l.rev === "string" &&
    isStrings(l.skills) &&
    isStrings(l.patches) &&
    isSourceInput(l, ["rev", "skills", "patches"]);
  const malformed = new Error(
    `${LOCK} is malformed; fix it, or delete it and the skills it lists, then run \`skillshare vendor\``,
  );
  if (!isRecord(data) || !isRecord(data.sources)) throw malformed;
  const lock: Lock = { sources: {} };
  for (const [name, locked] of Object.entries(data.sources)) {
    if (!isLocked(locked)) throw malformed;
    lock.sources[name] = locked;
  }
  return lock;
}

const sorted = (trees: Record<string, string>) =>
  Object.fromEntries(Object.entries(trees).toSorted(([a], [b]) => a.localeCompare(b)));

export function writeLock(root: string, lock: Lock): void {
  const sources = Object.fromEntries(
    Object.entries(lock.sources).map(([name, l]) => [
      name,
      { ...withDefaults(l), rev: l.rev, skills: sorted(l.skills), patches: sorted(l.patches) },
    ]),
  );
  writeFileSync(join(root, LOCK), `${JSON.stringify({ sources }, null, 2)}\n`);
}

/** The configuration part of a locked source, to compare with skillshare.json. */
export const configOf = (locked: Locked): Source => withDefaults(locked);
