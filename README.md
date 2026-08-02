# Crosstalk

```
┏━╸┏━┓┏━┓┏━┓┏━┓╺┳╸┏━┓╻  ╻┏
┃  ┣┳┛┃ ┃┗━┓┗━┓ ┃ ┣━┫┃  ┣┻┓
┗━╸╹┗╸┗━┛┗━┛┗━┛ ╹ ╹ ╹┗━╸╹ ╹
```

**One problem, four agents, one of them managing.**

`ctalk` hands a single problem to four terminal coding agents — **Claude, Codex, Kimi, and Grok** —
and puts one of them in charge. The manager reads everyone's answers, decides each round who works
on what, and calls it when the problem is solved.

They run as your already-logged-in CLIs. No API keys, no servers, no config.

## Install

Requires Node 18+ and whichever agent CLIs you already use (`claude`, `codex`, `kimi`, `grok`).

```bash
git clone git@github.com:mahdi-salmanzade/Crosstalk.git
cd Crosstalk
ln -s "$PWD/ctalk.mjs" ~/.local/bin/ctalk
```

There is no build step and no `package.json` — the whole program is one file.

## Usage

```bash
ctalk "solve the zebra puzzle"   # solve a problem and exit
ctalk                            # interactive room
ctalk -m codex "..."             # pick the manager (default: claude)
ctalk -r 8 "..."                 # allow more manager rounds (default: 5)
ctalk -t 600 "..."               # per-agent timeout in seconds (default: 300)
```

In the interactive room:

| Command | Effect |
| --- | --- |
| `/manager <name>` | hand the manager role to another agent |
| `/rounds <n>` | change the round limit |
| `/agents` | show the roster |
| `/quit` | exit |

## How it works

Round 0 broadcasts the problem to all four agents **in parallel**, before any of them can see
another's answer. That is the point: the manager gets genuine disagreement to adjudicate rather than
an echo of whoever replied first.

After that, each round is one manager call followed by a fan-out to whichever agents it assigned.
The manager ends every reply with a fenced JSON decision:

```json
{"assessment": "...", "action": "delegate", "assignments": [{"agent": "grok", "task": "..."}]}
{"assessment": "...", "action": "final",    "final_answer": "..."}
```

Because the protocol is prompt-level rather than per-CLI structured-output flags, **any of the four
can manage.**

A few design notes:

- **Agents are stateless.** No session resume is used. Shared context is re-rendered into every
  prompt, with each prior message labelled by the agent that said it.
- **Failures are non-fatal.** A timed-out or crashed agent prints its error and drops out of the
  round; only a failed *manager* aborts the solve.
- **Chat only.** Agents cannot read your files.

## License

MIT — see [LICENSE](LICENSE).
