# Publish skillshare on GitHub

Status: ready-for-human

skillshare lives on ampcode.com for now; it moves to GitHub so other people can use it.

- Push the history to the new GitHub repository and make it the `origin`.
- Switch the issue tracker to GitHub Issues: move open files from `docs/issues/` and update `docs/agents/issue-tracker.md` and the `## Agent skills` block in `AGENTS.md`.
- Run `scripts/bootstrap-automerge.sh` once CI (`.github/workflows/ci.yml`) is on the default branch, so `check` gates merges.
- Change the install command in `README.md` to the GitHub URL, and update ai-skills' dependency to it.
- Pushing to main asks first once the repository is public; update `docs/agents/delivery.md`.
- Decide whether to publish to npm: `package.json` is `private` today.
