#!/usr/bin/env bun
import { check, outdated, patch, update, vendor } from "./skillshare.ts";

const USAGE = `Usage: skillshare <command> [names...]

Vendors agent skills from upstream Git repositories at pinned commits, with local patches.

  vendor                make the work tree match skillshare.json
  update [source...]    move sources (default all) to their ref's current commit, then vendor
  check                 offline: report where the work tree no longer matches the lock
  patch [skill...]      save edits to vendored skills as patches/<skill>/NNNN-local.patch
  outdated [source...]  list skills that changed upstream since vendoring

Run anywhere in the repository that holds skillshare.json.`;

const [command, ...names] = process.argv.slice(2);

const help = (): [string[], number] => [[USAGE], 0];

/** Each command, returning the lines to print and the exit code. */
const commands: Record<string, () => [string[], number]> = {
  vendor: () => [vendor(), 0],
  update: () => [update({ sources: names }), 0],
  check: () => {
    const problems = check();
    return [problems, problems.length > 0 ? 1 : 0];
  },
  patch: () => {
    const written = patch({ skills: names }).map((file) => `wrote ${file}`);
    return [written.length > 0 ? written : ["no vendored skill was edited"], 0];
  },
  outdated: () => {
    const lines = outdated({ sources: names });
    return lines.length > 0 ? [lines, 1] : [["every source is current"], 0];
  },
  help,
  "--help": help,
  "-h": help,
};

const run =
  command !== undefined && Object.hasOwn(commands, command) ? commands[command] : undefined;

try {
  const [lines, code] = run?.() ?? [[USAGE], 2];
  if (lines.length > 0) console.log(lines.join("\n"));
  process.exit(code);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
