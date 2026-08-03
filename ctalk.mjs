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
    .map((l) => (l.trim() ? '  ' + l : ''))
    .join('\n')

// ── markdown ────────────────────────────────────────────────────────────────
// Agents answer in markdown whether you ask them to or not, so render it
// instead of printing the syntax. Deliberately small: headings, lists, quotes,
// rules, fenced code, tables, and inline emphasis/code/links. Anything it does
// not recognise falls through as plain text, so it can never lose content.

const ITALIC = '\x1b[3m'
const UNDER = '\x1b[4m'
const CODE = '\x1b[38;5;180m'
const RULE = '\x1b[38;5;240m'
const LINK = '\x1b[38;5;110m'

let markdownOn = true

const visibleLen = (s) => s.replace(/\x1b\[[0-9;]*m/g, '').length

// Wrap to a column, measuring visible width so ANSI codes don't count.
function wrapAt(text, width) {
  const out = []
  let cur = ''
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (cur && visibleLen(cur) + 1 + visibleLen(word) > width) {
      out.push(cur)
      cur = word
    } else cur = cur ? `${cur} ${word}` : word
  }
  if (cur) out.push(cur)
  return out.length ? out : ['']
}

// Inline spans. Code spans are stashed first so their contents are never
// re-parsed as emphasis — `**` inside backticks is literal.
function inline(s) {
  const spans = []
  let t = String(s).replace(/`([^`\n]+)`/g, (_, code) => {
    spans.push(`${CODE}${code}${OFF}`)
    return `\u0000${spans.length - 1}\u0000`
  })
  t = t
    .replace(/<(https?:\/\/[^>\s]+)>/g, `${LINK}$1${OFF}`)
    .replace(/!?\[([^\]]*)\]\(([^)\s]+)[^)]*\)/g, (_, label, url) =>
      label ? `${UNDER}${label}${OFF} ${DIM}${url}${OFF}` : `${LINK}${url}${OFF}`)
    .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, `${BOLD}$2${OFF}`)
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, `${DIM}$1${OFF}`)
    .replace(/(?<![\w*])\*(?=\S)([^*\n]*?\S)\*(?!\w)/g, `${ITALIC}$1${OFF}`)
    // `_` only between non-word chars, so snake_case survives intact.
    .replace(/(?<![\w\\])_(?=\S)([^_\n]*?\S)_(?!\w)/g, `${ITALIC}$1${OFF}`)
  return t.replace(/\u0000(\d+)\u0000/g, (_, i) => spans[Number(i)])
}

const BULLETS = ['•', '◦', '▪']

function markdown(src) {
  const text = String(src).replace(/\r\n?/g, '\n').trim()
  if (!markdownOn) return text
  // -4: two for the indent every caller adds, two for breathing room.
  const width = Math.max(40, (process.stdout.columns || 80) - 4)
  const lines = text.split('\n')
  const out = []
  const gap = () => {
    if (out.length && out[out.length - 1] !== '') out.push('')
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]

    // Fenced code — kept verbatim behind a gutter, never wrapped.
    const fence = line.match(/^\s*(```|~~~)(.*)$/)
    if (fence) {
      const lang = fence[2].trim()
      gap()
      if (lang) out.push(`${DIM}${lang}${OFF}`)
      i++
      while (i < lines.length && !lines[i].trimStart().startsWith(fence[1])) {
        out.push(`${RULE}│${OFF} ${CODE}${lines[i++]}${OFF}`)
      }
      out.push('')
      continue
    }

    // Table — header row followed by a |---|---| separator.
    if (line.includes('|') && /^[\s|:-]*-[\s|:-]*$/.test(lines[i + 1] ?? '')) {
      const cells = (l) =>
        l.trim().replace(/^\||\|$/g, '').split('|').map((c) => inline(c.trim()))
      const rows = [cells(line)]
      i += 2
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) rows.push(cells(lines[i++]))
      i--
      const cols = Math.max(...rows.map((r) => r.length))
      const widths = Array.from({ length: cols }, (_, c) =>
        Math.max(...rows.map((r) => visibleLen(r[c] ?? ''))),
      )
      const pad = (cell, n) => cell + ' '.repeat(Math.max(0, n - visibleLen(cell)))
      gap()
      rows.forEach((row, ri) => {
        const cs = widths.map((n, c) => pad(ri === 0 ? BOLD + (row[c] ?? '') + OFF : row[c] ?? '', n))
        out.push(cs.join(`${RULE} │ ${OFF}`).trimEnd())
        if (ri === 0) out.push(`${RULE}${widths.map((n) => '─'.repeat(n)).join('─┼─')}${OFF}`)
      })
      out.push('')
      continue
    }

    // Horizontal rule.
    if (/^\s*([-*_])\s*(\1\s*){2,}$/.test(line)) {
      gap()
      out.push(`${RULE}${'─'.repeat(width)}${OFF}`)
      out.push('')
      continue
    }

    // Heading.
    const head = line.match(/^(#{1,6})\s+(.*?)\s*#*$/)
    if (head) {
      gap()
      const style = head[1].length <= 2 ? BOLD + UNDER : BOLD
      out.push(`${style}${inline(head[2])}${OFF}`)
      continue
    }

    // Blockquote.
    const quote = line.match(/^\s*>\s?(.*)$/)
    if (quote) {
      for (const l of wrapAt(inline(quote[1]), width - 2)) out.push(`${RULE}│${OFF} ${DIM}${l}${OFF}`)
      continue
    }

    // List item, bulleted or numbered, with a hanging indent on wrap.
    const item = line.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/)
    if (item) {
      const depth = Math.min(Math.floor(item[1].length / 2), BULLETS.length - 1)
      const marker = /^\d/.test(item[2]) ? `${DIM}${item[2]}${OFF}` : `${RULE}${BULLETS[depth]}${OFF}`
      let body = item[3].replace(/^\[([ xX])\]\s+/, (_, m) => (m === ' ' ? '☐ ' : '☑ '))
      const lead = '  '.repeat(depth) + ' '.repeat(visibleLen(marker) + 1)
      const wrapped = wrapAt(inline(body), width - lead.length)
      out.push(`${'  '.repeat(depth)}${marker} ${wrapped[0]}`)
      for (const l of wrapped.slice(1)) out.push(lead + l)
      continue
    }

    if (!line.trim()) {
      gap()
      continue
    }

    for (const l of wrapAt(inline(line), width)) out.push(l)
  }

  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

function printReply(r) {
  const secs = `${DIM}${(r.ms / 1000).toFixed(1)}s${OFF}`
  if (!r.ok) {
    console.log(`\n${tag(r.name)} ${RED}failed${OFF} ${secs} ${DIM}${r.error}${OFF}`)
    if (r.stderr) console.log(`${DIM}${indent(r.stderr)}${OFF}`)
    return
  }
  console.log(`\n${tag(r.name)} ${secs}`)
  console.log(indent(markdown(r.text)))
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
      console.log(indent(markdown(decision.text)))
      state.log.push({ from: state.manager, role: 'manager', text: decision.text })
      return
    }

    if (parsed.assessment) {
      console.log(`\n${tag(state.manager)} ${DIM}manager${OFF}`)
      console.log(indent(markdown(parsed.assessment)))
    }
    state.log.push({
      from: state.manager,
      role: 'manager',
      text: parsed.assessment || firstLine(decision.text, 400),
    })

    if (parsed.action === 'final') {
      rule('final answer')
      console.log(`${tag(state.manager)} ${DIM}· manager${OFF}\n`)
      console.log(indent(markdown(parsed.final_answer || '(manager returned an empty answer)')))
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
    } else if (a === '--raw' || a === '--no-markdown') {
      markdownOn = false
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
  ctalk --raw "..."                   print replies as raw markdown, unrendered

Agents: ${NAMES.map((n) => AGENTS[n].label).join(', ')}
They run as your already-logged-in CLIs — no keys, no servers.

In the interactive room:
  /manager <name>    hand the manager role to another agent
  /rounds <n>        change the round limit
  /agents            show the roster
  /raw               toggle markdown rendering off/on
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
      } else if (cmd === 'raw') {
        markdownOn = !markdownOn
        console.log(`  ${DIM}markdown rendering ${markdownOn ? 'on' : 'off'}${OFF}\n`)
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
