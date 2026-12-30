#!/usr/bin/env node
// A small, curated mutation harness (no build step: the packages ship their src).
//
// Each case: a source file, an exact text that must occur in it EXACTLY once,
// the mutant text, and the node --test files expected to FAIL on the mutant.
// One mutant at a time is written into the working tree; the original bytes are
// ALWAYS restored (try/finally + exit/signal handlers). Refuses to start if a
// target file has uncommitted changes.
//
//   node scripts/mutation.mjs              # all cases
//   node scripts/mutation.mjs E03 E07      # selected cases
//   node scripts/mutation.mjs --against packages/core/test/session.test.mjs,...
//
// Exit: 0 all killed, 1 any survived, 2 setup error.
import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const MS = 'packages/components/src/media-share-model.js'
const DL = 'packages/components/src/download.js'
const UP = 'packages/components/src/uploader-model.js'
const SE = 'packages/core/src/session.js'
const API = 'packages/core/src/api.js'
const T = {
  ms: 'packages/components/test/media-share-model.test.mjs',
  fz: 'packages/components/test/hardening-fuzz.test.mjs',
  dl: 'packages/components/test/download.test.mjs',
  up: 'packages/components/test/uploader-model.test.mjs',
  se: 'packages/core/test/session.test.mjs',
  hc: 'packages/core/test/hardening.test.mjs',
  api: 'packages/core/test/api.test.mjs',
  cn: 'packages/core/test/connect.test.mjs',
}

const CASES = [
  { id: 'E01', file: MS, desc: 'plain http accepted for any host',
    find: 'if (u.protocol !== "https:" && !(u.protocol === "http:" && /^(localhost|127\\.0\\.0\\.1)$/.test(u.hostname))) return null',
    replace: 'if (u.protocol !== "https:" && u.protocol !== "http:") return null', tests: [T.ms] },
  { id: 'E02', file: MS, desc: 'loopback check unanchored (localhost.evil.com accepted)',
    find: '/^(localhost|127\\.0\\.0\\.1)$/.test(u.hostname)', replace: '/(localhost|127\\.0\\.0\\.1)/.test(u.hostname)',
    tests: [T.ms, T.fz] },
  { id: 'E03', file: MS, desc: 'media URL accepted without a secret',
    find: '  if (m && u.searchParams.get("k")) return', replace: '  if (m) return', tests: [T.ms] },
  { id: 'E04', file: MS, desc: 'a gated link renders inline',
    find: 'return peek && peek.requires === "none" ? "inline" : "iframe"',
    replace: 'return peek && peek.requires !== "email" ? "inline" : "iframe"', tests: [T.ms] },
  { id: 'E05', file: MS, desc: 'frame message origin not checked',
    find: 'return !!event && event.origin === doorOrigin && !!event.data && EVENTS.has(event.data.type)',
    replace: 'return !!event && !!event.data && EVENTS.has(event.data.type)', tests: [T.ms] },
  { id: 'E06', file: MS, desc: 'event detail copies every field (leaks the address)',
    find: '  const out = {}\n  if (data && typeof data.requires', replace: '  const out = { ...data }\n  if (data && typeof data.requires',
    tests: [T.ms] },
  { id: 'E07', file: MS, desc: 'boxStyle width regex unanchored (CSS injection)',
    find: 'const w = /^\\d+$/.test(width || "")', replace: 'const w = /\\d+/.test(width || "")', tests: [T.ms] },
  { id: 'E08', file: MS, desc: 'coverage bitmap length not capped at 1000',
    find: 'const n = Math.max(1, Math.min(1000, Math.round(durationS)))', replace: 'const n = Math.max(1, Math.round(durationS))',
    tests: [T.fz] },
  { id: 'E09', file: MS, desc: 'coverage bit order LSB-first',
    find: 'a[i >> 3] |= 0x80 >> (i & 7)', replace: 'a[i >> 3] |= 0x01 << (i & 7)', tests: [T.ms] },
  { id: 'E10', file: DL, desc: 'filename* not percent-decoded',
    find: '  if (star) { try { return decodeURIComponent(star[1]); } catch { return star[1]; } }',
    replace: '  if (star) { return star[1]; }', tests: [T.dl] },
  { id: 'E11', file: DL, desc: 'uid not encoded into the download path',
    find: '`${base}/v1/files/${encodeURIComponent(uid)}/content`', replace: '`${base}/v1/files/${uid}/content`',
    tests: [T.fz] },
  { id: 'E12', file: DL, desc: 'tenant header dropped',
    find: '  if (tenant) headers["X-Tenant"] = tenant;\n\n  const r = await f(', replace: '\n  const r = await f(', tests: [T.dl] },
  { id: 'E13', file: UP, desc: 'a failed create does not stop the content PUT',
    find: '    if (!createRes.ok) {', replace: '    if (false) {', tests: [T.up] },
  { id: 'E14', file: SE, desc: 'postMessage origin not pinned',
    find: '        if (e.origin !== this.#cfg.hostOrigin) return;', replace: '', tests: [T.se, T.hc] },
  { id: 'E15', file: SE, desc: 'nonce mismatch accepted',
    find: '        if (d.state && d.state !== nonce) return;', replace: '', tests: [T.se] },
  { id: 'E16', file: SE, desc: 'message source not checked',
    find: '        if (!d || d.source !== "fe-oauth") return;', replace: '        if (!d) return;', tests: [T.hc] },
  { id: 'E17', file: SE, desc: 'refresh allowed with no session',
    find: '    if (!this.#token) throw new Error("no session to refresh");', replace: '', tests: [T.se, T.hc] },
  { id: 'E18', file: API, desc: 'in-flight dedupe removed',
    find: '            else {\n                return false;\n            }', replace: '            else {\n            }', tests: [T.api] },
  { id: 'E19', file: API, desc: 'a 401 is passed to the endpoint callback instead of held for reauth',
    find: '                        if (!response.ok) {', replace: '                        if (!response.ok && response.status !== 401) {',
    tests: [T.api, T.hc] },
  { id: 'E20', file: API, desc: 'bearer not attached when reauth is active',
    find: "            headers['Authorization'] = \"Bearer \" + this.#bearer_token;", replace: '', tests: [T.cn] },  // fix/hardening-findings regressions
  { id: 'E21', file: API, desc: 'path variables substituted raw again',
    find: '            const value = encodeURIComponent(String(data[n]));', replace: '            const value = String(data[n]);',
    tests: [T.hc] },
  { id: 'E22', file: API, desc: 'String.replace pattern expansion ($&) back',
    find: '            path = path.replace(token, () => value);', replace: '            path = path.replace(token, value);',
    tests: [T.hc] },
  { id: 'E23', file: API, desc: 'dot-segment path variables accepted',
    find: '            if (value === "." || value === "..") {', replace: '            if (false) {',
    tests: [T.hc] },
  { id: 'E24', file: UP, desc: 'create reply without a uid is PUT to /undefined/',
    find: '    if (typeof uid !== "string" || uid === "") {', replace: '    if (false) {',
    tests: [T.fz, T.up] },
]

const pending = new Map()
const restoreAll = () => { for (const [p, d] of pending) { writeFileSync(p, d); pending.delete(p) } }
process.on('exit', restoreAll)
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => { restoreAll(); process.exit(130) })

const run = (files) => spawnSync('node', ['--test', ...files], { cwd: ROOT, encoding: 'utf8', timeout: 300000,
  env: { ...process.env, FUZZ_ITERATIONS: process.env.FUZZ_ITERATIONS || '60' } }).status === 0

let argv = process.argv.slice(2)
let against = null
const k = argv.indexOf('--against')
if (k >= 0) { against = argv[k + 1].split(',').filter(Boolean); argv = argv.filter((_, i) => i !== k && i !== k + 1) }
const cases = CASES.filter((c) => !argv.length || argv.includes(c.id)).map((c) => (against ? { ...c, tests: against } : c))

for (const c of cases) {
  if (execFileSync('git', ['status', '--porcelain', '--', c.file], { cwd: ROOT, encoding: 'utf8' }).trim()) {
    console.error(`REFUSING: ${c.file} has uncommitted changes`); process.exit(2)
  }
  const n = readFileSync(join(ROOT, c.file), 'utf8').split(c.find).length - 1
  if (n !== 1) { console.error(`SETUP ERROR ${c.id}: find text occurs ${n} times in ${c.file}`); process.exit(2) }
}
if (!run([...new Set(cases.flatMap((c) => c.tests))])) { console.error('BASELINE FAILED'); process.exit(2) }

const rows = []
for (const c of cases) {
  const p = join(ROOT, c.file)
  const original = readFileSync(p)
  pending.set(p, original)
  let verdict
  try {
    writeFileSync(p, original.toString('utf8').replace(c.find, () => c.replace))
    verdict = run(c.tests) ? 'SURVIVED' : 'killed'
  } finally { writeFileSync(p, original); pending.delete(p) }
  rows.push([c.id, c.file, c.desc, c.tests.join(' + '), verdict])
  console.log(`${c.id.padEnd(5)} ${verdict.padEnd(9)} ${c.desc}`)
}
console.log('\n| id | file | mutation | killing tests | result |\n|---|---|---|---|---|')
for (const r of rows) console.log(`| ${r.join(' | ')} |`)
const survived = rows.filter((r) => r[4] !== 'killed')
console.log(`\n${rows.length - survived.length} killed, ${survived.length} survived`)
process.exit(survived.length ? 1 : 0)
