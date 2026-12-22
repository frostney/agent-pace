# Definition of Done

Every applicable item below is a gate, not a suggestion.

## Implementation and tests

- The change satisfies the requested outcome and keeps every rule in [AGENTS.md](AGENTS.md)'s Hard
  Constraints, including what it says about the output contract and its release notes.
- Tests follow AGENTS.md's Testing section, and `bun run check` passes on the final head; CI runs it
  on Ubuntu and macOS.

## Documentation and handoff

- [README.md](README.md) and [AGENTS.md](AGENTS.md) match the shipped behaviour.
- Independent code review completed on the final head with every valid finding resolved, CI green,
  and the pull request description matching the final diff.

## Live verifier

agent-pace's user runs it on a machine with real Claude Code and Codex logins, or with a client
configuration that points at a hub, and reads what it says about the real windows. The live verifier
does the same with the change: the checkout's own CLI on that machine's real readings, with scratch
state, so the user's history is neither appended to nor used. It is the exception AGENTS.md's Hard
Constraints make for it: the pacing commands stay within what those constraints let them do, and
`resume` acts only through stand-ins.

**Scope:** a change to `src/`, `bin/`, `package.json` or `bun.lock`, apart from a release's version
bump alone. Any other change (documentation, CI, tests alone, a version bump) has no live verifier:
after a `merged` delivery, `git show origin/main:<path>` matches each changed file at the pull
request's head.

**Which runs:** every command whose code imports a changed module, followed from `src/cli.ts` and
the entry points in `bin/`. A change to an entry point runs that entry point (`bin/agent-pace.ts`,
`bin/claude-pace.ts` or `bin/codex-pace.ts`); a change to help or a usage error runs that `--help`
or that bad call.

**Scratch state, one per verification:** `s=$(mktemp -d); trap 'rm -rf "$s"' EXIT`, passed to
every run as `--state "$s"`, so nothing is left behind. A change to what history feeds (rates, pace,
lanes, token burn) first copies the real state directory
(`${XDG_STATE_HOME:-~/.local/state}/agent-pace`) into `$s`; an empty history shows no estimate, so it cannot show such a change.

Before handoff, on the pull request's final head:
- **`claude`, `codex` or `plan`:** `bun bin/agent-pace.ts <command> --state "$s"`, then the same
  with `--json` within the minute, which the state's one-minute cache answers without a second live
  read. It passes when it exits 0, prints no `agent-pace:` error line, and the lines or fields the
  change affects show it on the real readings. `plan` reads both sources, so it needs both logins
  (or the hub client configuration) and an empty `errors` field. Exit 3 (HTTP 429) is no result:
  run it again once the wait it printed is over.
- **`hub serve`:** on the hub, and only while the running service's own `GET /v1/usage/claude` and
  `GET /v1/usage/codex` give every account a `detail` of `null` (no account waiting after an error
  or a 429, no reset in progress), since a second instance does not know those waits:
  `bun bin/agent-pace.ts hub serve --port <free port> --state "$s"`, with `--keys` and
  `--cliproxy` as the service uses them. Ask it one `GET /v1/usage/claude` and one
  `GET /v1/usage/codex` with the header `Authorization: Bearer <access key>`, the key read from
  `<keys>/access-key` into a header file in `$s` (never in a command line or the output), and stop
  it by its PID. It passes when both answer `200` with the changed fields and none of its
  `agent-pace hub:` lines reports an upstream status outside 2xx.
- **`resume`:** the changed subcommand with `--state "$s"`. `drain` runs with `--dry-run`, with
  `--skip-pace-check` unless the change is to its pace check, with `--t3-home` on a copy of the
  machine's T3 Code state (`userdata/statev2.sqlite` copied into `$s` with `sqlite3`'s `.backup`),
  with `--t3-cli` naming a stand-in `t3`, and with a stand-in `claude` first on `PATH` that answers
  `--version` and records anything else it is asked; `enqueue` takes `--t3-home` the same way.
  It passes when it exits 0, prints no `agent-pace resume:` error, and what it queued or would have
  sent shows the change.

The pull request quotes the lines, fields or answer as the run printed them.

After the merge, for a `merged` delivery: run the same check from a checkout of the merge commit.
A merge deploys nothing; the release and the fleet are [ORCHESTRATION.md](ORCHESTRATION.md)'s.
