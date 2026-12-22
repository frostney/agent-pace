# Definition of Done

Every applicable item below is a gate, not a suggestion.

## Implementation and tests

- The change satisfies the requested outcome and keeps the hard constraints in [AGENTS.md](AGENTS.md):
  Bun only, no runtime dependencies, output as a contract, and the pacing commands only reading.
- A change to the output contract (text lines, `--json` fields, help, usage errors or state files) is
  a breaking change with its own release note.
- Meaningful tests cover new or changed behaviour; a change to `src/assess.ts` is pinned by a test that
  fails without it.
- `bun run check` passes on the final head, and CI runs it on Ubuntu and macOS.

## Documentation and handoff

- [README.md](README.md) and [AGENTS.md](AGENTS.md) match the shipped behaviour.
- Independent code review completed on the final head with every valid finding resolved, CI green,
  and the pull request description matching the final diff.

## Live verifier

agent-pace's user runs it on a machine with real Claude Code and Codex logins, or with a client
configuration that points at a hub, and reads what it says about the real windows. The live verifier
does the same with the change: the checkout's own CLI, real usage endpoints or the real hub, and a
scratch state directory, so the run neither appends to the user's history nor reads it. It is the one
exception to AGENTS.md's rule against real backends, and it stays within what the pacing commands may
do: `GET`s only.

**Scope:** every change to what the commands do (`src/`, `bin/`, `package.json`, `bun.lock`). A change that
touches none of them (documentation, CI, tests alone) is out of scope: confirm its text or check on `main`.

Before handoff, on the pull request's final head, for the part of agent-pace the change touches:
- **`claude`, `codex` or `plan`:** on a machine with that source's login, or a hub client
  configuration, run `bun bin/agent-pace.ts <command> --state "$(mktemp -d)"`, and again with
  `--json`. The pull request quotes the lines or fields the change affects as the run printed them.
- **`hub serve`:** on the hub, beside the running service, run
  `bun bin/agent-pace.ts hub serve --port <free port> --state "$(mktemp -d)"` with the hub's real key
  files and CLIProxyAPI, ask it `GET /v1/usage/claude` and `GET /v1/usage/codex` with the access key
  read from its file (never printed), stop it by its PID, and quote the changed fields of the answer.
- **`resume`:** run the changed subcommand (`drain` with `--dry-run` first) with `--state` in a scratch directory, `--t3-home` on a
  copy of the machine's real T3 Code state (its `userdata/statev2.sqlite` copied with `sqlite3`'s
  `.backup`), and stand-ins for `t3` (`--t3-cli`) and for `claude` (first on `PATH`) that record what
  they are asked, so no real thread is resumed and no client is updated. The pull request quotes what
  it queued or would have sent.

A run passes when it exits 0, prints no `agent-pace:` error, and the lines, fields or answer the change
affects show the changed behaviour on the real readings; `hub serve` answers `200` with them.

After the merge, for a `merged` delivery: a merge deploys nothing, so the delivered result is the
merged revision. Run the same check from a checkout of the merge commit. The fleet gets the change
only through a release (a `v*` tag runs `.github/workflows/release.yml`) and the dotfiles pin bump
that follows; running the released binary on the fleet, and on the hub after its service restarts,
is that release's check, not `merged`'s ([ORCHESTRATION.md](ORCHESTRATION.md)).
