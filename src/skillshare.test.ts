import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type Git, gitIn } from "./git.ts";
import { check, outdated, patch, update, vendor } from "./skillshare.ts";

type Repo = { dir: string; git: Git };

const scratch: string[] = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function repo(): Repo {
  const dir = mkdtempSync(join(tmpdir(), "skillshare-test-"));
  scratch.push(dir);
  const git = gitIn(dir);
  git(["init", "--quiet", "--initial-branch=main"]);
  git(["config", "user.name", "Test"]);
  git(["config", "user.email", "test@example.com"]);
  return { dir, git };
}

function write(root: string, files: Record<string, string | Uint8Array>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

function commit(r: Repo, files: Record<string, string> = {}): string {
  write(r.dir, files);
  r.git(["add", "--all"]);
  r.git(["commit", "--quiet", "-m", "change"]);
  return r.git(["rev-parse", "HEAD"]);
}

const skill = (name: string, body = "Body") =>
  `---\nname: ${name}\ndescription: Does ${name} things.\n---\n\n${body}\n`;

/** A patch to a skill()-made SKILL.md that replaces its body `from` with `to`. */
const swap = (from: string, to: string) =>
  `--- a/SKILL.md\n+++ b/SKILL.md\n@@ -4,3 +4,3 @@\n ---\n \n-${from}\n+${to}\n`;

/** An upstream skills repository at v1, tagged with the annotated tag `v1`. */
function upstream() {
  const up = repo();
  write(up.dir, {
    "README.md": "not a skill\n",
    "skills/engineering/alpha/SKILL.md": skill("alpha"),
    "skills/engineering/alpha/nested/SKILL.md": skill("nested"),
    "skills/misc/beta/SKILL.md": skill("beta"),
    "skills/misc/beta/scripts/run.sh": "echo beta\n",
    "skills/misc/react/SKILL.md": skill("react"),
    "skills/miscellany/delta/SKILL.md": skill("delta"),
  });
  chmodSync(join(up.dir, "skills/misc/beta/scripts/run.sh"), 0o755);
  const v1 = commit(up);
  up.git(["tag", "--annotate", "v1", "--message", "v1"]);
  return {
    up,
    url: `file://${up.dir}`,
    v1,
    tree: (rev: string, path: string) => up.git(["rev-parse", `${rev}:${path}`]),
  };
}

/** Moves upstream main to v2: alpha changes, beta goes, gamma arrives. */
function advance(up: Repo): string {
  up.git(["rm", "--quiet", "-r", "skills/misc/beta"]);
  return commit(up, {
    "skills/engineering/alpha/SKILL.md": skill("alpha", "Changed"),
    "skills/engineering/gamma/SKILL.md": skill("gamma"),
  });
}

const configure = (r: Repo, sources: Record<string, object>) =>
  write(r.dir, { "skillshare.json": JSON.stringify({ sources }, null, 2) });

const readLock = (r: Repo) => JSON.parse(readFileSync(join(r.dir, "skillshare.lock.json"), "utf8"));
const read = (r: Repo, path: string) => readFileSync(join(r.dir, path), "utf8");
const ls = (r: Repo, path: string) => readdirSync(join(r.dir, path)).toSorted();
const all = { paths: ["skills/engineering", "skills/misc"] };

describe("vendor", () => {
  test("copies the outermost skills under each path, flattened and renamed, and locks them", () => {
    const { up, url, v1, tree } = upstream();
    const r = repo();
    write(r.dir, { "skills/local/SKILL.md": skill("local") });
    configure(r, {
      up: {
        repository: url,
        ref: "v1",
        paths: ["skills/engineering", "skills/misc/"],
        rename: { react: "vercel-react" },
        into: "vendor",
      },
    });

    vendor({ cwd: join(r.dir, "skills") });

    expect(ls(r, "vendor")).toEqual(["alpha", "beta", "vercel-react"]);
    expect(read(r, "vendor/alpha/nested/SKILL.md")).toBe(skill("nested"));
    expect(statSync(join(r.dir, "vendor/beta/scripts/run.sh")).mode & 0o111).not.toBe(0);
    expect(ls(r, "skills")).toEqual(["local"]);
    expect(up.git(["rev-parse", "v1"])).not.toBe(v1);
    expect(readLock(r)).toEqual({
      sources: {
        up: {
          repository: url,
          ref: "v1",
          paths: ["skills/engineering", "skills/misc"],
          rename: { react: "vercel-react" },
          into: "vendor",
          rev: v1,
          skills: {
            "vendor/alpha": tree(v1, "skills/engineering/alpha"),
            "vendor/beta": tree(v1, "skills/misc/beta"),
            "vendor/vercel-react": tree(v1, "skills/misc/react"),
          },
          patches: {},
        },
      },
    });
    expect(r.git(["rev-parse", "--is-shallow-repository"])).toBe("false");
    expect(check({ cwd: r.dir })).toEqual([]);
  });

  test("defaults to the whole repository at HEAD, naming a root skill after its source", () => {
    const solo = repo();
    const rev = commit(solo, {
      "SKILL.md": skill("solo"),
      "references/more/SKILL.md": skill("more"),
    });
    const r = repo();
    configure(r, { solo: { repository: `file://${solo.dir}` } });

    vendor({ cwd: r.dir });

    expect(ls(r, "skills")).toEqual(["solo"]);
    expect(read(r, "skills/solo/references/more/SKILL.md")).toBe(skill("more"));
    const { skills, ...config } = readLock(r).sources.solo;
    expect(config).toEqual({
      repository: `file://${solo.dir}`,
      ref: "HEAD",
      paths: ["."],
      rename: {},
      into: "skills",
      rev,
      patches: {},
    });
    expect(Object.keys(skills)).toEqual(["skills/solo"]);
  });

  test("rejects two sources with a skill of the same name", () => {
    const { url } = upstream();
    const r = repo();
    configure(r, {
      one: { repository: url, paths: ["skills/engineering"] },
      two: { repository: url, paths: ["skills/engineering/alpha"] },
    });

    expect(() => vendor({ cwd: r.dir })).toThrow(
      "sources one and two both have a skill named alpha",
    );
    expect(existsSync(join(r.dir, "skills"))).toBe(false);
  });

  test("keeps the locked commit until the source's ref changes or update moves it", () => {
    const { up, url, v1 } = upstream();
    const r = repo();
    configure(r, { up: { repository: url, ref: "main", ...all } });
    vendor({ cwd: r.dir });
    const v2 = advance(up);

    configure(r, { up: { repository: url, ref: "main", ...all, rename: { beta: "b" } } });
    vendor({ cwd: r.dir });
    expect(readLock(r).sources.up.rev).toBe(v1);
    expect(ls(r, "skills")).toEqual(["alpha", "b", "react"]);

    configure(r, { up: { repository: url, ref: "main", ...all } });
    update({ cwd: r.dir, sources: ["up"] });
    expect(readLock(r).sources.up.rev).toBe(v2);
    expect(ls(r, "skills")).toEqual(["alpha", "gamma", "react"]);
    expect(read(r, "skills/alpha/SKILL.md")).toBe(skill("alpha", "Changed"));
    expect(check({ cwd: r.dir })).toEqual([]);

    configure(r, { up: { repository: url, ref: "v1", ...all } });
    vendor({ cwd: r.dir });
    expect(readLock(r).sources.up.rev).toBe(v1);
    expect(ls(r, "skills")).toEqual(["alpha", "beta", "react"]);
  });

  test("fetches the locked commit when this repository lacks it", () => {
    const { up, url, v1 } = upstream();
    const first = repo();
    configure(first, { up: { repository: url, ref: "main", ...all } });
    vendor({ cwd: first.dir });
    advance(up);

    const r = repo();
    for (const file of ["skillshare.json", "skillshare.lock.json"])
      cpSync(join(first.dir, file), join(r.dir, file));
    vendor({ cwd: r.dir });

    expect(readLock(r).sources.up.rev).toBe(v1);
    expect(ls(r, "skills")).toEqual(["alpha", "beta", "react"]);
    expect(check({ cwd: r.dir })).toEqual([]);
  });

  test("refuses to replace a directory it did not vendor", () => {
    const { url } = upstream();
    const r = repo();
    write(r.dir, { "skills/beta/SKILL.md": skill("beta", "Mine") });
    configure(r, { up: { repository: url, ...all } });

    expect(() => vendor({ cwd: r.dir })).toThrow("skills/beta exists and was not vendored");
    expect(ls(r, "skills")).toEqual(["beta"]);
    expect(read(r, "skills/beta/SKILL.md")).toBe(skill("beta", "Mine"));
  });

  test("applies each skill's patches in file-name order, to any file in the skill", () => {
    const { url } = upstream();
    const r = repo();
    configure(r, { up: { repository: url, ...all } });
    write(r.dir, {
      "patches/alpha/0002-second.patch": swap("First", "Second"),
      "patches/alpha/0001-first.patch": swap("Body", "First"),
      "patches/beta/0001-script.patch":
        "--- a/scripts/run.sh\n+++ b/scripts/run.sh\n@@ -1 +1 @@\n-echo beta\n+echo patched\n",
    });

    vendor({ cwd: r.dir });

    expect(read(r, "skills/alpha/SKILL.md")).toBe(skill("alpha", "Second"));
    expect(read(r, "skills/beta/scripts/run.sh")).toBe("echo patched\n");
    expect(Object.keys(readLock(r).sources.up.patches)).toEqual(["alpha", "beta"]);
    expect(check({ cwd: r.dir })).toEqual([]);
  });

  test("names each patch that no longer applies and leaves the work tree alone", () => {
    const { up, url, v1 } = upstream();
    const r = repo();
    configure(r, { up: { repository: url, ...all } });
    write(r.dir, { "patches/alpha/0001-first.patch": swap("Body", "First") });
    vendor({ cwd: r.dir });
    advance(up);

    expect(() => update({ cwd: r.dir })).toThrow(
      "patches/alpha/0001-first.patch no longer applies",
    );
    expect(ls(r, "skills")).toEqual(["alpha", "beta", "react"]);
    expect(readLock(r).sources.up.rev).toBe(v1);
  });
});

describe("check", () => {
  test("reports each way the work tree drifted from the lock, with its fix", () => {
    const { url } = upstream();
    const r = repo();
    configure(r, { up: { repository: url, ...all } });
    write(r.dir, { "patches/alpha/0001-first.patch": swap("Body", "First") });
    vendor({ cwd: r.dir });

    write(r.dir, {
      "skills/beta/scripts/run.sh": "echo edited\n",
      "patches/alpha/0002-second.patch": swap("First", "Second"),
      "patches/zeta/0001-any.patch": swap("Body", "Any"),
    });
    configure(r, { up: { repository: url, ...all, ref: "v1" } });

    expect(check({ cwd: r.dir }).toSorted()).toEqual([
      "patches/alpha changed since vendoring; run `skillshare vendor`",
      "patches/zeta patches no vendored skill; delete it, or vendor a skill named zeta",
      "skills/beta differs from skillshare.lock.json; run `skillshare patch beta` to keep the edit, or `skillshare vendor` to undo it",
      "source up changed in skillshare.json since vendoring; run `skillshare vendor`",
    ]);
  });
});

describe("patch", () => {
  test("saves edits, new, deleted, and binary files as the next patch that vendoring reproduces", () => {
    const { url } = upstream();
    const r = repo();
    configure(r, { up: { repository: url, ...all } });
    write(r.dir, { "patches/alpha/0001-first.patch": swap("Body", "First") });
    vendor({ cwd: r.dir });
    // NOTE: nothing references the fetched objects, so this prunes the locked trees.
    r.git(["gc", "--quiet", "--prune=now"]);

    const binary = new Uint8Array([0, 159, 146, 150, 255, 10, 0]);
    write(r.dir, {
      "skills/alpha/SKILL.md": skill("alpha", "Mine"),
      "skills/alpha/new.txt": "new\n",
      "skills/alpha/logo.bin": binary,
      "skills/beta/SKILL.md": skill("beta", "Edited"),
    });
    rmSync(join(r.dir, "skills/alpha/nested"), { recursive: true });

    expect(patch({ cwd: r.dir, skills: ["alpha"] })).toEqual(["patches/alpha/0002-local.patch"]);
    expect(check({ cwd: r.dir })).toEqual([
      "skills/beta differs from skillshare.lock.json; run `skillshare patch beta` to keep the edit, or `skillshare vendor` to undo it",
    ]);
    expect(patch({ cwd: r.dir })).toEqual(["patches/beta/0001-local.patch"]);
    expect(check({ cwd: r.dir })).toEqual([]);

    rmSync(join(r.dir, "skills"), { recursive: true });
    vendor({ cwd: r.dir });
    expect(read(r, "skills/alpha/SKILL.md")).toBe(skill("alpha", "Mine"));
    expect(read(r, "skills/alpha/new.txt")).toBe("new\n");
    expect(new Uint8Array(readFileSync(join(r.dir, "skills/alpha/logo.bin")))).toEqual(binary);
    expect(existsSync(join(r.dir, "skills/alpha/nested"))).toBe(false);
    expect(read(r, "skills/beta/SKILL.md")).toBe(skill("beta", "Edited"));
    expect(check({ cwd: r.dir })).toEqual([]);
  });
});

describe("outdated", () => {
  test("lists skills added, removed, and changed upstream without changing files", () => {
    const { up, url, v1 } = upstream();
    const r = repo();
    configure(r, { up: { repository: url, ref: "main", ...all } });
    vendor({ cwd: r.dir });
    const lock = read(r, "skillshare.lock.json");
    const v2 = advance(up);

    expect(outdated({ cwd: r.dir })).toEqual([
      `up: ${v1.slice(0, 7)} -> ${v2.slice(0, 7)} (main)`,
      "  ~ alpha",
      "  - beta",
      "  + gamma",
    ]);
    expect(read(r, "skillshare.lock.json")).toBe(lock);
    expect(ls(r, "skills")).toEqual(["alpha", "beta", "react"]);

    update({ cwd: r.dir });
    expect(outdated({ cwd: r.dir })).toEqual([]);
  });
});

const cli = (r: Repo, ...args: string[]) => {
  const result = Bun.spawnSync(["bun", join(import.meta.dir, "cli.ts"), ...args], { cwd: r.dir });
  return { code: result.exitCode, out: result.stdout.toString() };
};

describe("cli", () => {
  test("exits 1 with one line per problem when check fails", () => {
    const { url } = upstream();
    const r = repo();
    configure(r, { up: { repository: url, ...all } });
    expect(cli(r, "vendor")).toEqual({
      code: 0,
      out: "up: 3 skills at " + readLock(r).sources.up.rev.slice(0, 7) + " (HEAD)\n",
    });
    expect(cli(r, "check").code).toBe(0);

    write(r.dir, { "patches/zeta/0001-any.patch": swap("Body", "Any") });
    expect(cli(r, "check")).toEqual({
      code: 1,
      out: "patches/zeta patches no vendored skill; delete it, or vendor a skill named zeta\n",
    });
  });
});
