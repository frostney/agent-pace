---
endpoint: merged
---

# Orchestration

Repository-owned delivery policy for agent-pace, read by `/deliver`.

## Delivery endpoint

`endpoint: merged`: `/deliver` brings a pull request to passing CI and a completed review,
squash-merges it to `main`, and runs the live verifier in
[DEFINITION_OF_DONE.md](DEFINITION_OF_DONE.md#live-verifier) on the merge commit.

## Deployment

- **A merge deploys nothing.** `main` is not installed anywhere by itself, so `merged` ends once the
  live verifier has passed on the merge commit.
- **Release, separate from `merged`:** pushing a `v<version>` tag that matches `package.json` runs
  `.github/workflows/release.yml`, which runs `bun run check`, builds one binary per platform and
  publishes them with `SHA256SUMS`. A release is cut on its own, never as part of delivering one
  change.
- **The fleet:** the dotfiles repository pins the release version and its checksums and installs the
  binary on every machine; the hub's service restarts on the new binary. After that pin bump, the
  released binary's run on a machine and on the hub is the release's check.
