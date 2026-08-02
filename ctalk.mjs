#!/usr/bin/env node
// ctalk — one problem, four terminal agents, one manager deciding what happens next.
//
//   ctalk "solve the zebra puzzle"     one-shot
//   ctalk                              interactive room
//   ctalk -m codex "..."               make codex the manager
//
// No servers, no logins, no API keys — it shells out to the CLIs you already
// have authenticated: claude, codex, kimi, grok.

import { spawn } from 'node:child_process'
import { readFile, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import readline from 'node:readline'

// ── agent adapters ──────────────────────────────────────────────────────────
// Each CLI has its own way of doing "one prompt in, one answer out". This is
// the only place that knows about those differences.

const AGENTS = {
  claude: {
    label: 'CLAUDE',
    color: '\x1b[38;5;209m',
    spawn: (prompt) => ({ cmd: 'claude', args: ['-p', prompt] }),
    parse: (stdout) => stdout.trim(),
  },
  codex: {
    label: 'CODEX',
    color: '\x1b[38;5;79m',
    // codex is chatty on stdout (session banners, token counts, MCP errors), so
    // we take the answer from --output-last-message instead. mcp_servers={}
    // stops it dialling out to MCP endpoints it can't auth against.
    spawn: (prompt, outFile) => ({
      cmd: 'codex',
      args: [
        'exec', '--skip-git-repo-check',
        '-c', 'mcp_servers={}',
        '-c', 'sandbox_mode="read-only"',
        '--color', 'never',
        '-o', outFile,
        prompt,
      ],
      outFile,
    }),
    parse: (stdout, fileText) => (fileText ?? stdout).trim(),
  },
  kimi: {
    label: 'KIMI',
    color: '\x1b[38;5;141m',
    spawn: (prompt) => ({ cmd: 'kimi', args: ['-p', prompt, '--output-format', 'stream-json'] }),
    parse: (stdout) =>
      stdout
        .split('\n')
        .flatMap((line) => {
          if (!line.trim().startsWith('{')) return []
          try {
            const msg = JSON.parse(line)
            return msg.role === 'assistant' && typeof msg.content === 'string' ? [msg.content] : []
          } catch {
            return []
          }
        })
        .join('\n')
        .trim(),
  },
  grok: {
    label: 'GROK',
    color: '\x1b[38;5;110m',
    spawn: (prompt) => ({ cmd: 'grok', args: ['-p', prompt] }),
    parse: (stdout) => stdout.trim(),
  },
}

const NAMES = Object.keys(AGENTS)
const DIM = '\x1b[2m'
const BOLD = '\x1b[1m'
const RED = '\x1b[31m'
const OFF = '\x1b[0m'

const tag = (name) => `${AGENTS[name].color}${BOLD}${AGENTS[name].label}${OFF}`

const BANNER = [
  '┏━╸┏━┓┏━┓┏━┓┏━┓╺┳╸┏━┓╻  ╻┏ ',
  '┃  ┣┳┛┃ ┃┗━┓┗━┓ ┃ ┣━┫┃  ┣┻┓',
  '┗━╸╹┗╸┗━┛┗━┛┗━┛ ╹ ╹ ╹┗━╸╹ ╹',
]
  .map((l, i) => `${AGENTS[NAMES[i]].color}${l}${OFF}`)
  .join('\n')

// ── running one agent ───────────────────────────────────────────────────────

// Open-ended generative work (spec writing, long proofs) can legitimately run
// for minutes, so this is deliberately generous — it exists to catch a hung
// CLI, not to cut off slow thinking.
let timeoutMs = 300_000

function runAgent(name, prompt) {
  const agent = AGENTS[name]
  const outFile =
    name === 'codex' ? join(tmpdir(), `ctalk-${process.pid}-${Math.random().toString(36).slice(2)}.txt`) : null
  const { cmd, args } = agent.spawn(prompt, outFile)
  const started = Date.now()

  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let settled = false

    const finish = async (failure) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      let fileText = null
      if (outFile) {
        try {
          fileText = await readFile(outFile, 'utf8')
        } catch {
          /* agent died before writing */
        }
        unlink(outFile).catch(() => {})
      }
      const text = failure ? '' : agent.parse(stdout, fileText)
      resolve({
        name,
        ok: !failure && text.length > 0,
        text,
        error: failure ?? (text ? null : 'empty response'),
        ms: Date.now() - started,
        stderr: stderr.trim().split('\n').slice(-3).join('\n'),
      })
    }

    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      finish(`timed out after ${Math.round(timeoutMs / 1000)}s`)
    }, timeoutMs)

    child.stdout.on('data', (d) => (stdout += d))
    child.stderr.on('data', (d) => (stderr += d))
    child.on('error', (err) =>
      finish(err.code === 'ENOENT' ? `\`${cmd}\` not found on PATH` : err.message),
    )
    child.on('close', () => finish(null))
  })
}

// A round can take minutes. Without a heartbeat it reads as a hang, so show
// who we are still waiting on. Redraws in place and yields the line whenever
// a real reply needs to be printed.
function ticker(pending) {
  if (!process.stdout.isTTY) return { done() {}, clear() {}, stop() {} }
  const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
  const waiting = new Set(pending)
  const t0 = Date.now()
  let frame = 0
  const clear = () => process.stdout.write('\r\x1b[2K')
  const timer = setInterval(() => {
    if (waiting.size === 0) return
    const secs = Math.round((Date.now() - t0) / 1000)
    const who = [...waiting].map((n) => AGENTS[n].label).join(' ')
    clear()
    process.stdout.write(`${DIM}${frames[frame++ % frames.length]} ${secs}s · waiting on ${who}${OFF}`)
  }, 120)
  timer.unref?.()
  return {
    done: (name) => waiting.delete(name),
    clear,
    stop: () => {
      clearInterval(timer)
      clear()
    },
  }
}

// Fan out to several agents at once, printing each result the moment it lands.
async function runMany(jobs) {
  for (const { agent, task } of jobs) {
    console.log(`${DIM}  → ${AGENTS[agent].label}: ${firstLine(task, 68)}${OFF}`)
  }
  const tick = ticker(jobs.map((j) => j.agent))
  const results = await Promise.all(
    jobs.map(({ agent, prompt }) =>
      runAgent(agent, prompt).then((r) => {
        tick.done(agent)
        tick.clear()
        printReply(r)
        return r
      }),
    ),
  )
  tick.stop()
  return results
}

async function runOne(name, prompt) {
  const tick = ticker([name])
  const result = await runAgent(name, prompt)
  tick.stop()
  return result
}

// ── output ──────────────────────────────────────────────────────────────────

const firstLine = (s, n) => {
  const line = String(s).replace(/\s+/g, ' ').trim()
  return line.length > n ? line.slice(0, n - 1) + '…' : line
}

const indent = (s) =>
  String(s)
    .trim()
    .split('\n')
    .map((l) => '  ' + l)
    .join('\n')

function printReply(r) {
  const secs = `${DIM}${(r.ms / 1000).toFixed(1)}s${OFF}`
  if (!r.ok) {
    console.log(`\n${tag(r.name)} ${RED}failed${OFF} ${secs} ${DIM}${r.error}${OFF}`)
    if (r.stderr) console.log(`${DIM}${indent(r.stderr)}${OFF}`)
    return
  }
  console.log(`\n${tag(r.name)} ${secs}`)
  console.log(indent(r.text))
}

function rule(text) {
  const line = '─'.repeat(Math.max(4, (process.stdout.columns || 80) - text.length - 3))
  console.log(`\n${DIM}${text} ${line}${OFF}`)
}

// ── prompts ─────────────────────────────────────────────────────────────────

const CHAT_ONLY =
  'You are in a text-only discussion. Do not read, write, or edit any files, ' +
  'and do not run any commands — reason it out and answer directly in prose.'

function transcriptFor(state, forAgent) {
  if (state.log.length === 0) return ''
  const entries = state.log.map((e) => {
    const who = e.from === forAgent ? `${AGENTS[e.from].label} (you, earlier)` : AGENTS[e.from].label
    return `### ${who}${e.role === 'manager' ? ' — acting as manager' : ''}\n${e.text}`
  })
  return `\n\nHere is everything the group has said so far. Read it before answering.\n\n${entries.join('\n\n')}`
}

function workerPrompt(state, agent, task) {
  return [
    `You are ${AGENTS[agent].label}, one of ${NAMES.length} AI agents working together on a problem.`,
    `The others are: ${NAMES.filter((n) => n !== agent).map((n) => AGENTS[n].label).join(', ')}.`,
    `${AGENTS[state.manager].label} is the manager coordinating this effort.`,
    CHAT_ONLY,
    ``,
    `## The problem`,
    state.problem,
    transcriptFor(state, agent),
    ``,
    `## Your task right now`,
    task,
    ``,
    `Answer directly and concretely. If you disagree with another agent, say so by name and explain why — ` +
      `do not just agree to be agreeable. Be substantive but not padded; no preamble, no sign-off.`,
  ].join('\n')
}

const MANAGER_PROTOCOL = `
## How to reply

Think it through, then end your reply with a single fenced JSON block, exactly like this:

\`\`\`json
{
  "assessment": "one or two sentences on where the group stands",
  "action": "delegate",
  "assignments": [
    {"agent": "grok", "task": "specific instruction for this agent"},
    {"agent": "kimi", "task": "a different specific instruction"}
  ]
}
\`\`\`

Use "action": "delegate" to put the other agents to work. Give each one a *different*
task — the point is parallel progress and genuine cross-checking, not four copies of
the same question. Only assign agents who will actually add something this round.

When the problem is solved and verified, reply with:

\`\`\`json
{
  "assessment": "why you are confident this is correct",
  "action": "final",
  "final_answer": "the complete answer to the original problem, self-contained"
}
\`\`\`

The JSON block is machine-read, so it must be valid JSON and must be the last thing
in your reply. Valid agent names: ${NAMES.join(', ')}.`

function managerPrompt(state, round) {
  const roundsLeft = state.maxRounds - round
  return [
    `You are ${AGENTS[state.manager].label}, the MANAGER of a team of ${NAMES.length} AI agents.`,
    `Your team: ${NAMES.map((n) => AGENTS[n].label).join(', ')} (you may assign work to yourself too).`,
    CHAT_ONLY,
    ``,
    `## The problem you are responsible for solving`,
    state.problem,
    transcriptFor(state, state.manager),
    ``,
    `## Your job`,
    `You are on round ${round} of at most ${state.maxRounds}. ${
      roundsLeft <= 1
        ? `This is your LAST round — you must produce the final answer now.`
        : `You have ${roundsLeft} round(s) left after this one.`
    }`,
    `Judge what the team has produced: what is actually established, what is still ` +
      `unverified, and where agents contradict each other. Do not accept a claim just ` +
      `because an agent stated it confidently. Then either delegate the next round of ` +
      `work, or — if you can stand behind the answer — finish.`,
    MANAGER_PROTOCOL,
  ].join('\n')
}

// ── manager decision parsing ────────────────────────────────────────────────

// Managers are chat models, so the JSON block arrives wrapped in prose and
// sometimes with the fence half-missing. Take the last plausible object.
function extractDecision(text) {
  const candidates = []
  const fenced = /```(?:json)?\s*([\s\S]*?)```/g
  for (const m of text.matchAll(fenced)) candidates.push(m[1])

  // Fall back to scanning for balanced braces containing "action".
  for (let i = text.lastIndexOf('{'); i >= 0; i = text.lastIndexOf('{', i - 1)) {
    let depth = 0
    for (let j = i; j < text.length; j++) {
      if (text[j] === '{') depth++
      else if (text[j] === '}' && --depth === 0) {
        candidates.push(text.slice(i, j + 1))
        break
      }
    }
    if (candidates.length > 8) break
  }

  for (const raw of candidates.reverse()) {
    try {
      const parsed = JSON.parse(raw)
      if (parsed && (parsed.action === 'delegate' || parsed.action === 'final')) return parsed
    } catch {
      /* try the next candidate */
    }
  }
  return null
}

function validAssignments(decision) {
  if (!Array.isArray(decision.assignments)) return []
  return decision.assignments
    .filter((a) => a && NAMES.includes(a.agent) && typeof a.task === 'string' && a.task.trim())
    .map((a) => ({ agent: a.agent, task: a.task.trim() }))
}

// ── the solve loop ──────────────────────────────────────────────────────────

async function solve(state, problem) {
  state.problem = problem
  state.log = []

  // Round 0 — everyone sees the problem cold and takes an independent swing at
  // it. Independent-before-influenced is the whole point; it gives the manager
  // real disagreement to work with instead of an echo of whoever spoke first.
  rule('round 0 · independent first takes')
  const opening = await runMany(
    NAMES.map((agent) => ({
      agent,
      task: 'first take',
      prompt: workerPrompt(
        state,
        agent,
        'Give your initial analysis of the problem and your best attempt at a solution. ' +
          'Flag anything you are unsure about — the manager needs to know where the weak points are.',
      ),
    })),
  )
  for (const r of opening.filter((r) => r.ok)) state.log.push({ from: r.name, text: r.text })

  if (state.log.length === 0) {
    console.log(`\n${RED}Every agent failed on the opening round — nothing to manage.${OFF}`)
    return
  }

  // Manager rounds.
  for (let round = 1; round <= state.maxRounds; round++) {
    rule(`round ${round} · ${AGENTS[state.manager].label} deciding`)
    const decision = await runOne(state.manager, managerPrompt(state, round))
    if (!decision.ok) {
      console.log(`\n${tag(state.manager)} ${RED}manager failed${OFF} ${DIM}${decision.error}${OFF}`)
      return
    }

    const parsed = extractDecision(decision.text)
    if (!parsed) {
      // No usable JSON — treat the prose as the answer rather than losing the work.
      console.log(`\n${tag(state.manager)} ${DIM}(no decision block — treating as final)${OFF}`)
      console.log(indent(decision.text))
      state.log.push({ from: state.manager, role: 'manager', text: decision.text })
      return
    }

    if (parsed.assessment) {
      console.log(`\n${tag(state.manager)} ${DIM}manager${OFF}`)
      console.log(indent(parsed.assessment))
    }
    state.log.push({
      from: state.manager,
      role: 'manager',
      text: parsed.assessment || firstLine(decision.text, 400),
    })

    if (parsed.action === 'final') {
      rule('final answer')
      console.log(`${tag(state.manager)} ${DIM}· manager${OFF}\n`)
      console.log(indent(parsed.final_answer || '(manager returned an empty answer)'))
      console.log()
      state.log.push({ from: state.manager, role: 'manager', text: String(parsed.final_answer ?? '') })
      return
    }

    const assignments = validAssignments(parsed)
    if (assignments.length === 0) {
      console.log(`${DIM}  manager delegated nothing — asking it to wrap up.${OFF}`)
      state.log.push({
        from: state.manager,
        role: 'manager',
        text: 'I issued no assignments. I must produce the final answer next round.',
      })
      continue
    }

    const results = await runMany(
      assignments.map(({ agent, task }) => ({
        agent,
        task,
        prompt: workerPrompt(state, agent, task),
      })),
    )
    for (const r of results.filter((r) => r.ok)) state.log.push({ from: r.name, text: r.text })
  }

  rule('round limit reached')
  console.log(
    `${DIM}Hit the ${state.maxRounds}-round limit without a final answer. ` +
      `Re-run with --rounds N for a longer leash.${OFF}\n`,
  )
}

// ── cli ─────────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const state = { manager: 'claude', maxRounds: 5, log: [], problem: '' }
  const rest = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '-m' || a === '--manager') {
      const v = argv[++i]
      if (!NAMES.includes(v)) fail(`unknown manager "${v}". Pick one of: ${NAMES.join(', ')}`)
      state.manager = v
    } else if (a === '-r' || a === '--rounds') {
      const n = Number(argv[++i])
      if (!Number.isInteger(n) || n < 1) fail('--rounds needs a positive integer')
      state.maxRounds = n
    } else if (a === '-t' || a === '--timeout') {
      const n = Number(argv[++i])
      if (!Number.isFinite(n) || n < 1) fail('--timeout needs a positive number of seconds')
      timeoutMs = n * 1000
    } else if (a === '-h' || a === '--help') {
      usage()
      process.exit(0)
    } else {
      rest.push(a)
    }
  }
  return { state, problem: rest.join(' ').trim() }
}

function fail(msg) {
  console.error(`${RED}ctalk: ${msg}${OFF}`)
  process.exit(1)
}

function usage() {
  console.log(`
${BANNER}
${DIM}one problem, four agents, one of them managing.${OFF}

  ctalk "solve the zebra puzzle"      solve a problem and exit
  ctalk                               interactive room
  ctalk -m codex "..."                pick the manager (default: claude)
  ctalk -r 8 "..."                    allow more manager rounds (default: 5)
  ctalk -t 600 "..."                  per-agent timeout in seconds (default: 300)

Agents: ${NAMES.map((n) => AGENTS[n].label).join(', ')}
They run as your already-logged-in CLIs — no keys, no servers.

In the interactive room:
  /manager <name>    hand the manager role to another agent
  /rounds <n>        change the round limit
  /agents            show the roster
  /quit              exit
`)
}

async function repl(state) {
  console.log(`
${BANNER}

  ${NAMES.map((n) => tag(n)).join(`${DIM} · ${OFF}`)}
  ${DIM}manager: ${AGENTS[state.manager].label}   rounds: ${state.maxRounds}   /help for commands${OFF}
`)
  // The async line iterator (rather than rl.question) is what makes piped input
  // work: lines that arrive while a solve is running are queued instead of
  // dropped, and end-of-input ends the loop instead of hanging on a promise.
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: `${BOLD}you ›${OFF} `,
  })
  rl.prompt()

  for await (const raw of rl) {
    const line = raw.trim()
    if (!line) {
      rl.prompt()
      continue
    }

    if (line.startsWith('/')) {
      const [cmd, ...args] = line.slice(1).split(/\s+/)
      if (cmd === 'quit' || cmd === 'exit' || cmd === 'q') break
      if (cmd === 'help') usage()
      else if (cmd === 'agents')
        console.log(`  ${NAMES.map((n) => `${tag(n)}${n === state.manager ? `${DIM} (manager)${OFF}` : ''}`).join('  ')}\n`)
      else if (cmd === 'manager') {
        if (!NAMES.includes(args[0])) console.log(`  ${RED}pick one of: ${NAMES.join(', ')}${OFF}\n`)
        else {
          state.manager = args[0]
          console.log(`  ${DIM}manager is now ${AGENTS[state.manager].label}${OFF}\n`)
        }
      } else if (cmd === 'rounds') {
        const n = Number(args[0])
        if (!Number.isInteger(n) || n < 1) console.log(`  ${RED}/rounds needs a positive integer${OFF}\n`)
        else {
          state.maxRounds = n
          console.log(`  ${DIM}round limit is now ${n}${OFF}\n`)
        }
      } else console.log(`  ${RED}unknown command /${cmd}${OFF}\n`)
      rl.prompt()
      continue
    }

    await solve(state, line)
    rl.prompt()
  }
  rl.close()
}

const { state, problem } = parseArgs(process.argv.slice(2))
process.on('SIGINT', () => {
  console.log(`\n${DIM}stopped.${OFF}`)
  process.exit(130)
})

if (problem) await solve(state, problem)
else await repl(state)
