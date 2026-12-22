# Definition of Done

Every applicable item below is a gate, not a suggestion.

## Implementation and tests

- The change satisfies the requested outcome and keeps every rule in [AGENTS.md](AGENTS.md)'s Hard
  Constraints, including what it says about the output contract and its release notes.
- Tests follow AGENTS.md's Testing section, and `bun run check` passes on the final head and in CI.

## Documentation and handoff

- [README.md](README.md) and [AGENTS.md](AGENTS.md) match the shipped behaviour.
- Independent code review completed on the final head with every valid finding resolved, CI green,
  and the pull request description matching the final diff.

## Live verifier

agent-pace's user runs it on a machine with real Claude Code and Codex logins, or with a client
configuration that points at a hub, and reads what it says about the real windows. The live verifier
does the same with the change: the checkout's own CLI on that machine's real readings, with scratch
state, so the user's history is neither appended to nor used. It is the exception AGENTS.md's Hard
Constraints make for it: the pacing commands stay within what those constraints let them do, the
real T3 Code state is only read, and `resume` acts only through stand-ins and `--dry-run`.

**Scope:** a change to `src/`, `bin/`, `package.json` or `bun.lock`, apart from a release's version
bump alone. Any other change (documentation, CI, tests alone, a version bump) has no live verifier.
After its merge, `git fetch origin <merge-sha> pull/<number>/head` (the merged branch is deleted)
and check that the merge commit carries the pull request's own change:
`git diff -U0 <merge-sha>^ <merge-sha>` and `git diff -U0 <merge-sha>^...<head-sha>`, each piped
through `git patch-id --stable`, give the same non-empty id, and their `--name-status` lists match.
On a mismatch, compare the two diffs and report the difference.

**Which runs:** every command whose code imports a changed module, followed from `src/cli.ts` and
the entry points in `bin/`. A change to an entry point runs that entry point (`bin/agent-pace.ts`,
`bin/claude-pace.ts` or `bin/codex-pace.ts`); a change to help or a usage error runs that `--help`
or that bad call. A `package.json` or `bun.lock` change runs `bun run build` and then the commands
from `dist/agent-pace`.

**One script per verification**, since separate shell calls do not share `$s`:

```sh
set -eu
s=$(mktemp -d); trap 'rm -rf "$s"' EXIT
```

Every run takes `--state "$s"`. A change to what history feeds (rates, pace, lanes, token burn)
first copies the real state: `cp -R "${XDG_STATE_HOME:-$HOME/.local/state}/agent-pace/." "$s"`, then
waits a minute so the copied one-minute Claude cache does not answer for the changed read.

Before handoff, on the pull request's final head:
- **`claude`, `codex` or `plan`:** `bun bin/agent-pace.ts <command> --state "$s"`, then the same with
  `--json` (a second live read, except for `claude` without a hub, which its one-minute cache
  answers). It passes when it exits 0, prints no `agent-pace:` line, and the lines or fields the
  change affects show it on the real readings. In Codex's `--json`, `banked_resets.via` is
  `app-server` or `hub`; `session-logs` means the live source was not read. `plan` needs both logins
  (or the hub client configuration), no `unavailable` line and an empty `errors` field. A rate limit
  (exit 3, or a `plan` `errors` entry or hub client's `agent-pace:` line that says `rate limiting`) is
  no result: run it again once the wait is over.
- **`hub serve`:** on the hub. Every request carries `Authorization: Bearer <access key>`, the key
  read from `<keys>/access-key` into a header file in `$s` (never in a command line or the output).
  First ask the running service `GET /v1/usage/claude` and `GET /v1/usage/codex`: a second instance
  does not know its waits, so go on only while every account there has a `detail` of `null`. Then
  run `bun bin/agent-pace.ts hub serve --port <free port> --state "$s"`, with `--keys` and
  `--cliproxy` as the service uses them, ask it the same two requests once each, and stop it by its
  PID. It passes when both answer `200` with the changed fields, every account's `detail` is
  `null`, and no `agent-pace hub:` line reports a status outside 2xx or no upstream status. If an
  account's `detail` stays set for an hour, or the check cannot run on the hub, report the hub
  check blocked with those details.
- **`resume`:** `drain` runs with `--dry-run`, `--scan-since <lookback>` (without it, the first run
  scans nothing), `--t3-home` on the machine's real T3 Code home (agent-pace opens its
  `userdata/statev2.sqlite` read-only; a copy of a database of several gigabytes is not needed),
  `--t3-cli` naming a stand-in `t3`, `--skip-pace-check` unless the change is to its pace check, and
  a stand-in `claude` first on `PATH` that prints the real `claude --version` output and records
  anything else it is asked. `enqueue` takes the same `--t3-home` and `--no-stdin`, or the hook's
  JSON on stdin. It passes when it exits 0, prints no `agent-pace resume:` line on stderr, and what it
  scanned, queued or would have sent shows the change.

The pull request quotes the lines, fields or answer as the run printed them, with the hub's
address, host names and account labels replaced by neutral placeholders: the repository is public.

After the merge, for a `merged` delivery: run the same check from a checkout of the merge commit.
