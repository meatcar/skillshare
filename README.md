# skillshare

Vendors agent skills from upstream Git repositories into your repository, pinned to exact
commits, with local patches kept beside them.

Skills are directories holding a `SKILL.md`. skillshare copies them into your work tree, so
they are committed, reviewed, and published like your own files, and it records Git tree ids
in a lock file so `skillshare check` can verify them offline, for example in CI.

It runs on [Bun](https://bun.sh) and needs only the `git` CLI.

```sh
bun add -d git+https://github.com/meatcar/skillshare.git#<commit>
bunx skillshare vendor
```

## Config

`skillshare.json` at the repository root names each source:

```json
{
  "sources": {
    "mattpocock": {
      "repository": "https://github.com/mattpocock/skills",
      "ref": "v1.3.2",
      "paths": ["skills/engineering", "skills/productivity"],
      "rename": { "react-best-practices": "vercel-react-best-practices" },
      "into": "skills/external"
    }
  }
}
```

| Key          | Default  | Meaning                                                                                                      |
| ------------ | -------- | ------------------------------------------------------------------------------------------------------------ |
| `repository` | required | Any URL `git fetch` accepts.                                                                                 |
| `ref`        | `HEAD`   | A tag, branch, or commit.                                                                                    |
| `paths`      | `["."]`  | Where to look upstream. Each path contributes every outermost directory holding a `SKILL.md` at or below it. |
| `rename`     | `{}`     | Upstream skill name to the name it gets here.                                                                |
| `into`       | `skills` | Directory the skills land in, flattened: `<into>/<name>`.                                                    |

A skill's name is its directory's basename after `rename`; a `SKILL.md` at the repository root
takes the source's name. Names must be unique across all sources: two sources or paths yielding
one name is an error, and so is a `paths` entry that holds no skill or a `rename` key that names
none. Keep `repository` and `ref` adjacent, in that order, so Renovate can bump `ref` (see
below).

## Lock

`skillshare vendor` writes `skillshare.lock.json`. Commit it with the vendored skills. For each
source it records:

- its config with defaults filled in, so `check` notices a config change without the network;
- `rev`, the commit `ref` resolved to;
- `skills`, each vendored skill's path mapped to its Git tree id after patches;
- `patches`, each patched skill's name mapped to the Git tree id of `patches/<skill>`.

```json
{
  "sources": {
    "mattpocock": {
      "repository": "https://github.com/mattpocock/skills",
      "ref": "v1.3.2",
      "paths": ["skills/engineering", "skills/productivity"],
      "rename": { "react-best-practices": "vercel-react-best-practices" },
      "into": "skills/external",
      "rev": "d1478fcb140db0b93c0c8df17bcfd311844749d0",
      "skills": { "skills/external/tdd": "84e9ffc847a339ef47e15559ccc61e9f2aa01063" },
      "patches": { "tdd": "29dbc23b354c757a4403a29a41b2042efae814a2" }
    }
  }
}
```

## Commands

Run them anywhere in the repository; they act on its top level.

- `skillshare vendor` makes the work tree match the config. It resolves sources that are new or
  whose `repository` or `ref` changed, and keeps the locked commit of the rest, fetching it only
  when this repository lacks it. It removes skills no longer selected, refuses to replace a
  directory it did not vendor, applies patches, and writes the lock. It computes everything
  before it touches the work tree, so a patch that no longer applies changes nothing.
- `skillshare update [source...]` moves the named sources (default all) to their ref's current
  commit, then vendors.
- `skillshare check` reports, offline, one line per problem with its fix, and exits 1 if there
  are any: the lock does not match the config, a vendored skill differs from the lock, a patch
  directory changed since vendoring, or a patch directory patches no vendored skill.
- `skillshare patch [skill...]` saves the edits to each vendored skill (default all) as its next
  patch and relocks, so `check` passes and `vendor` reproduces the edit.
- `skillshare outdated [source...]` resolves each ref upstream without changing files, and lists
  the skills added (`+`), removed (`-`), and changed (`~`) for each source whose commit moved.
  It exits 1 when any source is outdated. A tag never moves, so for tags rely on Renovate.

skillshare fetches upstream commits into your repository's own object database, without
creating refs and never shallowly, so your repository stays a full clone.

The same operations are exported for your own scripts, each taking an optional `cwd`:

```ts
import { check } from "@meatcar/skillshare";

const problems = check(); // string[], empty when the vendored skills match the lock
```

## Patches

Patches live in `patches/<skill>/*.patch`, outside the skill, so vendored skills stay
publishable verbatim. They apply in file-name order, with paths relative to the skill directory,
and may touch any file in it.

To change a vendored skill, edit it in place, then save the edit:

```sh
skillshare patch tdd   # writes patches/tdd/0001-local.patch and relocks
```

The patch covers changed, new, deleted, and binary files. Rename it to say what it does if you
like; `vendor` only cares about the order. When an update breaks a patch, `vendor` names each
patch that no longer applies; fix or delete it and rerun.

## Renovate

A regex manager bumps tag `ref`s of GitHub sources:

```jsonc
{
  "customManagers": [
    {
      "customType": "regex",
      "managerFilePatterns": ["/(^|/)skillshare\\.json$/"],
      "matchStrings": [
        "\"repository\":\\s*\"https://github\\.com/(?<depName>[^\"]+?)(?:\\.git)?\",\\s*\"ref\":\\s*\"(?<currentValue>[^\"]+)\"",
      ],
      "datasourceTemplate": "github-tags",
    },
  ],
}
```

Renovate changes only `skillshare.json`, so `check` fails on its PR until someone runs
`skillshare vendor` and commits the result. Automate that with a workflow that runs on Renovate
branches, and review vendored updates before merging: they change what your agents load.

## Development

Run `nix develop` or approve `.envrc` with `direnv allow`, then `bun install`. `bun test` runs
the integration tests against real Git; `nix flake check -L` runs every check, as CI does.
