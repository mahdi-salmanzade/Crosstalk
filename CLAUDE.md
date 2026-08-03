# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

`ctalk` — a CLI that hands one problem to four terminal coding agents (Claude, Codex, Kimi, Grok)
and has one of them act as **manager**, deciding each round who works on what until the problem is
solved.

The entire program is `ctalk.mjs` (~735 lines, single file; `md-test.mjs` beside it is a free
offline test for the markdown renderer). **No dependencies, no build step, no `package.json`.** It is plain Node ESM run directly. Do not add a bundler, a framework, or a
dependency without a strong reason — the value of this tool is that it is one readable file that
shells out to binaries the user already has.

## Commands

```bash
node --check ctalk.mjs          # syntax check — the only "build" step, run after every edit
ctalk "problem"                 # one-shot solve
ctalk                           # interactive room
ctalk -m codex -r 3 "problem"   # pick manager / round limit
node ctalk.mjs "problem"        # run without the shim
```

`ctalk` on PATH is a shim at `~/.local/bin/ctalk` that `exec`s this file by absolute path. Edits to
`ctalk.mjs` take effect immediately — there is nothing to reinstall.

## Testing

**There is no test suite, and no way to unit-test the core loop without spending real tokens.** Every
verification runs the four CLIs for real: a full solve takes 2–5 minutes and costs actual API usage
on the user's accounts. Budget for that; do not casually re-run full solves in a loop.

Cheap checks, in increasing cost:

```bash
node --check ctalk.mjs                                    # free
node md-test.mjs                                          # free, 26 checks on markdown rendering
ctalk --help                                              # free, catches banner/usage breakage
printf '/manager grok\n/rounds 7\n/agents\n/quit\n' | ctalk   # free, exercises REPL + arg state
ctalk -r 2 "What is 2^10 minus the days in a leap year?"  # ~1 min, full loop, verifiable answer
```

The last one is the standard smoke test: it is trivial enough that all four agents converge in
round 0, so the manager should go straight to `final`. To exercise the **delegation** branch you
need a problem the agents genuinely disagree on or that can't be one-shot (open-ended design specs
work); expect several minutes.

When grepping run output for progress markers, note that lines are prefixed with ANSI escapes —
`grep '^  → '` will not match. Use `grep -aE '→'` or strip colors first.

## Architecture

### Agents are stateless; the transcript is the memory

None of the four CLIs' session-resume features are used, even though all of them have one. Every
invocation is a fresh one-shot process. Shared context is re-rendered into each prompt by
`transcriptFor()`, which labels each prior message with the agent that said it.

This is deliberate: agents must see *each other's* answers, so the transcript has to be injected
into the prompt regardless — at which point per-CLI session resume adds four incompatible
mechanisms and buys nothing. The consequence to keep in mind: **all conversation state lives in
`state.log`, and prompt size grows every round.** Long solves eventually hit context limits before
they hit the round limit.

### The adapter layer (`AGENTS`)

The only place that knows how each CLI differs. Each entry supplies a `spawn(prompt, outFile)` and a
`parse(stdout, fileText)`. These quirks were found empirically and are easy to regress:

- **codex** — needs `--skip-git-repo-check` or it refuses to run outside a trusted dir. It reads
  stdin, so it must be spawned with stdin ignored or it hangs. Its stdout is unparseable (session
  banners, token counts, MCP errors), so the answer is read from the `--output-last-message` file
  instead. `-c mcp_servers={}` suppresses errors from MCP servers it can't authenticate against.
- **kimi** — plain `-p` output interleaves bullet-prose and a session-resume hint. `--output-format
  stream-json` gives JSONL; take `role === "assistant"` lines.
- **claude / grok** — well-behaved, `-p <prompt>`, answer is trimmed stdout.

Prompts are passed as argv elements with `shell: false`, so no quoting or escaping is needed.

Adding a fifth agent means one `AGENTS` entry and nothing else — `NAMES`, the roster display, the
manager's valid-agent list, and `BANNER` colors all derive from it. (`BANNER` indexes `NAMES` per
line, so it colors only the first three.)

### The manager protocol

The manager is just another agent, so its decisions must survive being expressed as chat text. It is
asked (`MANAGER_PROTOCOL`) to end its reply with a fenced JSON block:

```json
{"assessment": "...", "action": "delegate", "assignments": [{"agent": "grok", "task": "..."}]}
{"assessment": "...", "action": "final", "final_answer": "..."}
```

`extractDecision()` is intentionally lenient — models wrap JSON in prose and sometimes drop a fence.
It collects fenced blocks, then falls back to scanning for balanced braces, and returns the **last**
candidate that parses and has a valid `action`. `validAssignments()` then drops any assignment
naming an agent that doesn't exist.

Two fallbacks that exist for real observed failures, worth preserving:
- No parseable JSON → the manager's prose is printed as the final answer rather than discarding the
  round's work.
- `delegate` with zero valid assignments → a note is pushed into the log telling the manager to wrap
  up next round, instead of spinning.

Because the protocol is prompt-level rather than using per-CLI structured-output flags, **any of the
four can manage.** All four were verified to comply. Don't replace it with `--json-schema` /
`--output-schema` — those flags differ per CLI and would break manager portability.

### Markdown rendering

Agents answer in markdown whether asked to or not, so `markdown()` renders it to ANSI before
printing (worker replies, manager assessments, the final answer). It is a deliberately small
block-then-inline renderer: headings, lists, blockquotes, rules, fenced code, pipe tables, and
inline emphasis/code/links. Anything it doesn't recognise is passed through as text, so it can
never lose content. Two rules to preserve:

- **Only rendering is markdown-aware; `state.log` stores the raw text.** Agents must see each
  other's markdown source, not a terminal rendering of it.
- **Code spans and fenced blocks are never re-parsed or wrapped.** `inline()` stashes backtick
  spans behind NUL-delimited index sentinels before applying emphasis, so `**` inside backticks stays
  literal. Wrapping uses `visibleLen()`, which strips ANSI — measuring the styled string directly
  wraps far too early.

`--raw` (or `/raw` in the room) turns rendering off and prints the source markdown, which is the
first thing to try when output looks mangled.

### Control flow (`solve()`)

Round 0 broadcasts the problem to all four in parallel for independent first takes — this happens
*before* any agent sees another's answer, which is what gives the manager genuine disagreement to
adjudicate rather than an echo of whoever replied first. Then up to `maxRounds` manager rounds, each
being one manager call followed by a parallel fan-out to whichever agents it assigned.

Failures are non-fatal by design: a timed-out or crashed agent prints its error and its result is
excluded from the log, while the round continues. Only a failed *manager* aborts the solve.

### Constraints to respect

- **Chat-only is enforced by prompt text** (`CHAT_ONLY`), not by CLI permission flags. Agents cannot
  read the user's files. If you change this to allow tool access, the flags differ per CLI and the
  permission behavior must be re-verified per agent — don't assume it works.
- `timeoutMs` (default 300s) is a hang-catcher, not a leash. Open-ended generative work legitimately
  runs 180s+; Kimi has been observed to need it. Don't lower it to make tests faster.
- The ticker only renders when `process.stdout.isTTY`, so piped output stays clean.
- The REPL uses the `for await (const line of rl)` iterator, not `rl.question()`. This is load-
  bearing: `rl.question()` silently drops buffered lines with piped stdin (only the first command
  ran) and hangs forever on Ctrl-D. Don't refactor it back.
