# Agent Instructions

## Hard Constraints

- Always validate. If source code is available, validate with source code.
- Bun is the only package manager and runtime. Keep `bun.lock`; do not add npm, pnpm or yarn
  lockfiles.
- TypeScript only for project code. Biome lints and formats; do not add ESLint or Prettier.
- No runtime dependencies. agent-pace reads credentials, so every dependency is a supply-chain
  risk for a tool that only needs Bun's own APIs.
- Output is a contract. The text lines, the `--json` fields and their types, the help and
  usage errors, and the state files (`~/.local/state/agent-pace/*.csv`, `claude-banked.json`)
  match what the Python version 1.4 printed and wrote, digit for digit, apart from the measured
  per-lane burn (its lane numbers and its `lane_basis`, `lane_rates` and `token_cost` fields),
  lane headroom over `--lane-hours` with a week paced by its running lanes (the lane numbers and
  wording, a week's rate, status and `lanes` rate basis, the `lane_hours`, `lanes.hours` and
  `window_average_rate` fields, and the `--lane-hours` help and usage error), usage credits
  once a window is at its limit (the "on usage credits" lane wording and routing, the
  `lanes.pool` and `usage_credits` fields, `<source>-credits.csv` and the `credits` key in
  `claude-banked.json`), the default `--target` of 100 and `--band` of 3 where the Python
  version had 97 and 7 (the aim, the alert band, and every number and status they set),
  "slow down" and "no lane headroom" saying how many lanes to keep, never none (the wording
  after them and the `lane_keep` field), reading a CLIProxyAPI hub's pool on a machine that
  goes through one (the pool's line name, the account lines, the `hub` field, `via: "hub"`,
  a pool window that accounts without its limit keep serving past (its `info` status, null
  target and note, and that it leads neither the alerts nor `plan` and binds the lanes only when
  every window is), the
  `<source>-pool-<window>.csv` and `<source>-pool-members` (with its blocked accounts) and
  `<source>-pool-hub` files and
  `agent-pace hub serve` with its help, errors and answer; on a machine without a hub nothing
  changes, and `hub` is dispatched before the source parser so the sources' help and usage
  errors stay as they were), `agent-pace resume` (`enqueue`, `drain`, `status`, `clear`) with its
  help, errors, text, `--json`, and state files (`resume-queue.json`, `resume-state.json`,
  `resume-history.jsonl`, `pending-auth/<provider>.json`; dispatched before the source parser
  like `hub` so the sources' help and usage errors stay as they were), and `tokens-<source>.json`,
  which the Python version did not have. Number formatting goes through `src/python-format.ts` and JSON through `src/python-json.ts`;
  never use `toFixed`, `String(number)` or `JSON.stringify` for output. A change to any of these
  is a breaking change and needs its own release note.
- The one exception to the rest of this rule is the live verifier in
  [DEFINITION_OF_DONE.md](DEFINITION_OF_DONE.md#live-verifier): real logins, scratch state, and
  `resume` only through stand-ins. Otherwise never run agent-pace against the real backends or the
  real state while developing: no `agent-pace claude` without `--state` pointing at a scratch directory and a dummy
  `CLAUDE_CODE_OAUTH_TOKEN`, and no real `codex` on `PATH`. A run without `--state` appends to
  the user's history and calls the live usage endpoint with their login. Likewise no
  `agent-pace hub serve` with the real key files or a real CLIProxyAPI, no client run with a
  real `settings.json` or `config.toml` that points at a hub, and no `agent-pace resume` against
  the real `~/.t3`, real `t3` CLI, real `claude update`, or real `--auth-notify` command.
- The pacing commands (`claude`, `codex`, `plan`, and `hub serve`) only read. They never redeem
  or claim a reset or buy credits; Claude calls stay `GET`s of the usage endpoint and the prepaid
  balance, and the Codex exchange stays `initialize`, `initialized`, `account/rateLimits/read`.
  `hub serve` makes only `GET`s upstream (through CLIProxyAPI's `api-call`), keeps the management
  key on the hub (CLIProxyAPI on 127.0.0.1 only, and it listens on 127.0.0.1 only), and never
  answers with a token, an email address or an upstream body. `agent-pace resume drain` is the
  only opt-in subcommand with side effects, strictly bounded to: sending resume prompts via local
  `t3 thread send`, running `claude update` on client-version errors, and invoking a user-supplied
  `--auth-notify` command with the path to a `0600` pending-auth file.

## Runtime / Commands

```sh
bun install
bun run check   # biome ci, tsc --noEmit, bun test
bun run build   # dist/agent-pace, a standalone binary for this machine
bun bin/agent-pace.ts --help
```

## Code Organization

- `bin/` holds one entry per command name. A script sees its own file, not the link it was run
  through, so each name has its own file; a compiled binary reads the name from `argv0`.
- `src/cli.ts` runs a command: arguments, the watch loop, alerts and exit statuses.
- `src/arguments.ts` and `src/help-format.ts` reproduce argparse's parsing, help and errors.
- `src/claude.ts` and `src/codex.ts` read the two sources, their usage credits included;
  `src/readings.ts` shares a Claude reading per machine (lock, one-minute cache, sidecar) and
  records history; `src/lanes.ts` counts active lanes; `src/history.ts` owns the CSV files.
- `src/token-ledger.ts` reads what each lane spent from the session files into
  `tokens-<source>.json`; `src/token-prices.ts` prices tokens; `src/token-burn.ts` learns
  points per dollar and gives each lane's burn.
- `src/assess.ts` turns windows and history into targets, banked-reset advice and lane
  headroom, on the plan or, once a window is at its limit, on the usage credits;
  `src/report.ts` words it as text and JSON; `src/plan.ts` is `agent-pace plan`.
- `src/hub.ts` finds a hub client (Claude Code's `settings.json`, Codex's `config.toml`), reads
  the hub and pools its accounts' windows; `src/hub-serve.ts` is `agent-pace hub serve`, the
  service on the hub. The pool's text and `--json` are in `src/report.ts`.
- `src/resume.ts`, `src/resume-parse.ts` and `src/resume-t3.ts` implement `agent-pace resume`
  (`enqueue`, `drain`, `status`, `clear`): dispatched before the source parser like `hub`, it
  queues failed agent turns (from Claude Code's `StopFailure` hook or read-only scans of T3
  Code's `userdata/statev2.sqlite`) and sends paced `t3 thread send` resumes once parsed resets
  and provider limits clear.
- `src/host.ts` is everything taken from the machine (clock, env, fetch, output). Tests pass
  their own host instead of patching globals.

## Testing

- `tests/agent-pace.test.ts` is the parity suite: the Python version's tests, one for one,
  against the same recorded responses, with a fake `codex` and `claude` on `PATH`, a fixed
  clock and a fake usage endpoint. Keep it one for one; add new tests beside it. The harness
  passes the Python version's defaults, `--target 97` and `--band 7`, except where a test gives
  its own or sets `currentDefaults`.
- Tests never touch the network, the real `~/.claude`, `~/.codex` or state directory.
- `tests/hub.test.ts` runs `hub serve`'s handler against a fake CLIProxyAPI management API, and
  hub clients through it; the one listener a test starts binds port 0 on 127.0.0.1.
- `tests/command.test.ts` covers what the Python suite did not (exit statuses, the usage
  endpoint's error answers, help, `--watch`, `--notify`, a pacing constant); its expectations
  are the Python version's output for the same inputs.
- `tests/resume.test.ts` covers `agent-pace resume`: reset-time parsing, failure classification,
  `StopFailure` enqueueing (including non-T3 sessions), paced draining, user-post skipping,
  backoff, `claude update`, OAuth expiry handoff, and read-only T3 SQLite scanning.
- The Python version is retired, so a change to `src/assess.ts` is pinned by a test that
  fails without it, as `FAR_BELOW` is in `tests/command.test.ts`.
