#!/usr/bin/env node
// Offline test for the markdown renderer in ctalk.mjs. Costs nothing — it
// spawns no agents. Run it after touching markdown()/inline()/wrapAt():
//
//   node md-test.mjs
//
// ctalk.mjs runs a solve as soon as it is imported, so this loads everything
// above the "── cli ──" divider and re-exports the pieces it needs.

import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const src = await readFile(join(dirname(fileURLToPath(import.meta.url)), 'ctalk.mjs'), 'utf8')
const head = src.slice(0, src.indexOf('// ── cli ')) + '\nexport { markdown, visibleLen }\n'
const { markdown, visibleLen } = await import(
  'data:text/javascript;base64,' + Buffer.from(head).toString('base64')
)

const sample = `
# Final answer

Here is the **key** result, with some *emphasis*, some \`inline_code()\`, and a
value of \`**not bold**\` inside backticks. A snake_case_name and 2 * 3 * 4 = 24
must survive untouched. Sentinel collision check: 0 1 2 3 4.

## Steps

1. First step with a fairly long line that should wrap onto a second visual row so we can confirm the hanging indent lines up under the text and not under the marker.
2. Second step
   - nested bullet
     - deeper bullet
- [ ] unchecked task
- [x] checked task

> A quote from GROK, which disagrees.

---

\`\`\`js
const x = {  a: 1  }   // spacing **preserved**, not wrapped even when this line runs on and on
\`\`\`

| agent | verdict | notes |
|-------|---------|-------|
| claude | agree | with \`caveats\` |
| kimi | **disagree** | needs proof |

See [the docs](https://example.com/docs) or <https://example.com>.
Trailing ~~struck~~ text.
`

const out = markdown(sample)
const plain = out.replace(/\x1b\[[0-9;]*m/g, '')
const width = Math.max(40, (process.stdout.columns || 80) - 4)

if (process.argv.includes('-v')) console.log(out + '\n')

const checks = [
  ['no sentinel leaks', !plain.includes('\u0000')],
  ['bold consumed outside code', !plain.includes('**key**') && !plain.includes('**disagree**')],
  ['headings consumed', !/^#/m.test(plain)],
  ['snake_case intact', plain.includes('snake_case_name')],
  ['literal 2 * 3 * 4 intact', plain.includes('2 * 3 * 4 = 24')],
  ['digit run intact', plain.includes('0 1 2 3 4')],
  ['code span kept literal', plain.includes('**not bold**')],
  ['fenced code verbatim', plain.includes('const x = {  a: 1  }')],
  ['fenced code unwrapped', /const x = \{  a: 1  \}.*on and on/.test(plain)],
  ['task boxes', plain.includes('☐ unchecked') && plain.includes('☑ checked')],
  ['nested bullets step down', plain.includes('◦ nested bullet') && plain.includes('▪ deeper bullet')],
  ['ordered marker kept', /^1\. First step/m.test(plain)],
  ['table aligned', /claude .*│ agree/.test(plain)],
  ['link label and url', plain.includes('the docs') && plain.includes('https://example.com/docs')],
  ['quote gutter', plain.includes('│ A quote from GROK')],
  // Code is deliberately never wrapped, so it is the one allowed overflow.
  ['prose within width', out.split('\n').every((l) => visibleLen(l) <= width || l.includes('const x'))],
]

// Degenerate input must never throw or hang.
for (const s of ['', '   ', 'plain', '```\nunclosed', '| a | b |', '#', '- ', '> ', '***', 'a\n\n\n\nb']) {
  let ok = true
  try {
    markdown(s)
  } catch {
    ok = false
  }
  checks.push([`survives ${JSON.stringify(s)}`, ok])
}

let failed = 0
for (const [name, ok] of checks) {
  if (!ok) failed++
  console.log(`${ok ? '  ok  ' : '  FAIL'} ${name}`)
}
console.log(failed ? `\n${failed} failed` : `\n${checks.length} checks passed`)
process.exit(failed ? 1 : 0)
