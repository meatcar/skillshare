## Codebase: Direnv + Nix + Bun

```
src/skillshare.ts  # vendor, update, check, patch, outdated: the exported API
src/config.ts      # skillshare.json and skillshare.lock.json
src/git.ts         # git CLI helpers
src/cli.ts         # the `skillshare` bin
flake.nix          # inputs only
.envrc             # env init
nix/flake-modules/ # flake parts: pkgs.nix, devshell.nix, checks.nix, treefmt.nix
```

README.md documents the config, lock, and patch workflow for users; keep it in step with behavior.
No runtime dependencies beyond Bun and the `git` CLI.

## Agent skills

### Issue tracker

GitHub Issues on meatcar/skillshare; wayfinder maps are files in `docs/explorations/`. See `docs/agents/issue-tracker.md`.

### Triage labels

The five default labels. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context. See `docs/agents/domain.md`.

### Delivery

Done when merged to main through a pull request; ask before pushing to main. See `docs/agents/delivery.md`.

## Principles

- Red/Green TDD. Conventional Commits: consistent scopes, short titles. Atomic, testable, logically distinct commits.
- Tests run real Git against throwaway repositories with `file://` upstreams; no mocks.
- Ask before network or out-of-workspace actions.

## Commands (repo root)

- `direnv exec .`: run commands
- `nix fmt`: format (run after every source edit)
- `nix flake check`: validate flake outputs

## Nix

- Use `inputs'.nixpkgs-unstable.legacyPackages` only for intentional unstable packages.
- Formatters (`treefmt-nix`): `nixfmt`, `deadnix`+`statix` (lint), `oxfmt`.

## Bun / TypeScript

`bun install` / `bun test` / `bun run check`. Run inside the devshell: `treefmt` and the
nix formatters only exist there.

Code quality enforced via `bun run check`, running:

- `bun run typecheck`: `tsc --noEmit`
- `bun run lint`: `oxlint` (type-aware; `correctness`/`suspicious`/`perf` error) + `fallow` (duplicates, code health)
- `bun run format`: `treefmt`
