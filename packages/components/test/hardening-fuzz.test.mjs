// SPDX-License-Identifier: MIT
// Seeded, bounded fuzzing of the components' pure input handling, plus strict
// expected-failure pins. FUZZ_ITERATIONS (default 200) / FUZZ_SEED (20261230).
import { test } from "node:test"
import assert from "node:assert/strict"
import {
  parseShareSrc, acceptFrameMessage, eventDetail, pickSource, absolutise, boxStyle, quantise,
  bitsToBase64, peekUrl, playerUrl,
} from "../src/media-share-model.js"
import { parseFilename, fetchContent } from "../src/download.js"
import { UploaderModel } from "../src/uploader-model.js"

const ITERATIONS = Number.parseInt(process.env.FUZZ_ITERATIONS || "200", 10)
const SEED = Number.parseInt(process.env.FUZZ_SEED || "20261230", 10)
function rng(salt) {
  let a = SEED >>> 0
  for (const ch of salt) a = Math.imul(a ^ ch.charCodeAt(0), 2654435761) >>> 0
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0; let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return { random: next, int: (lo, hi) => lo + Math.floor(next() * (hi - lo + 1)), pick: (xs) => xs[Math.floor(next() * xs.length)] }
}
const where = (i, t, v) => { let s; try { s = JSON.stringify(v) } catch { s = String(v) } return `[FUZZ_SEED=${SEED} target=${t} iteration=${i}] input=${String(s).slice(0, 300)}` }
const HOSTILE = ["", " ", "\0", "a\0b", "x".repeat(100000), "../", "../../etc/passwd", "/etc/passwd", "%2e%2e%2f",
  "\ud800", "a\udfffb", "аdmin", "‮txt.exe", "*", "\\", "javascript:alert(1)", "data:text/html,x",
  "null", "NaN", "-1", "9".repeat(400), "\r\nX: 1", "é", "日本語", ";", '"', "<script>"]
function text(r, max = 30) {
  const al = "abcdefghijklmnopqrstuvwxyz0123456789-_.:/\\?#&=%;\"' \0éа\ud800"
  let s = ""; for (let i = r.int(0, max); i > 0; i--) s += al[r.int(0, al.length - 1)]; return s
}
const hostile = (r) => (r.random() < 0.5 ? r.pick(HOSTILE) : text(r))
// encodeURIComponent refuses a lone surrogate, so test-side encoding uses this
const noSurrogates = (s) => s.replace(/[\ud800-\udfff]/g, "?")
function expectedFailure(name, reason, fn) {
  test(`[expected failure] ${name}`, async () => {
    let failed = false
    try { await fn() } catch (e) { if (!(e instanceof assert.AssertionError)) throw e; failed = true }
    assert.ok(failed, `now PASSES — the product was fixed; remove the expected-failure marker. (${reason})`)
  })
}

const UUID_RE = /^[0-9a-fA-F-]{36}$/
function uuid(r) { const h = "0123456789abcdef"; let s = ""; for (const n of [8, 4, 4, 4, 12]) { if (s) s += "-"; for (let k = 0; k < n; k++) s += h[r.int(0, 15)] } return s }

test("fuzz: parseShareSrc accepts only https (or loopback http) share URLs and round-trips them", () => {
  const r = rng("parseShareSrc")
  let accepted = 0
  for (let i = 0; i < ITERATIONS; i++) {
    const id = r.random() < 0.8 ? uuid(r) : r.pick(["not-a-uid", "", "../" + uuid(r), uuid(r) + "x", "%2e%2e"])
    const secret = r.random() < 0.8 ? text(r, 20).replace(/[^A-Za-z0-9_-]/g, "") || "s" : hostile(r)
    const host = r.pick(["acme-media.example.com", "localhost:8101", "127.0.0.1", "evil.example", "localhost.evil.com",
      "user:pw@acme-media.example.com", "xn--80ak6aa92e.com", "[::1]"])
    const scheme = r.pick(["https", "https", "http", "javascript", "ftp", "HTTPS"])
    const form = r.int(0, 3)
    const src = form === 0 ? `${scheme}://${host}/media/v1/${id}?k=${encodeURIComponent(noSurrogates(secret))}`
      : form === 1 ? `${scheme}://${host}/s/${id}.${secret}`
      : form === 2 ? r.pick([...HOSTILE, null, undefined, 42, {}, []])
      : `${scheme}://${host}/media/v1/${id}/../${id}?k=${secret}&k=other`
    const out = parseShareSrc(src)
    const ctx = where(i, "parseShareSrc", src)
    if (out === null) continue
    accepted++
    const u = new URL(out.origin)
    assert.ok(u.protocol === "https:" || (u.protocol === "http:" && /^(localhost|127\.0\.0\.1)$/.test(u.hostname)), ctx)
    assert.match(out.linkUid, UUID_RE, ctx)
    assert.ok(typeof out.secret === "string" && out.secret.length > 0, ctx)
    // whatever was accepted can be turned back into a URL the door will route
    const again = parseShareSrc(peekUrl(out))
    assert.deepEqual(again, out, ctx)
    assert.equal(new URL(playerUrl(out)).searchParams.get("k"), out.secret, ctx)
  }
  // the property above is vacuous if nothing was ever accepted
  if (ITERATIONS >= 50) assert.ok(accepted > 0, `no input was accepted in ${ITERATIONS} iterations`)
})

test("fuzz: frame messages are believed only from the door origin, and the detail never leaks fields", () => {
  const r = rng("frame")
  const types = ["fe:media-ready", "fe:media-play", "fe:media-ended", "fe:media-gate", "fe:media-identified",
    "fe:media-error", "fe:media-PLAY", "fe:media-ready ", "", "constructor", "__proto__", "toString"]
  for (let i = 0; i < ITERATIONS; i++) {
    const door = "https://m.example"
    const origin = r.pick([door, "https://m.example.evil", "http://m.example", "null", "", undefined, door + "/"])
    const data = r.random() < 0.15 ? r.pick([null, undefined, "fe:media-play", 1, []])
      : { type: r.pick(types), requires: r.pick(["email", 1, null, hostile(r)]), state: r.pick(["playing", {}, hostile(r)]),
        email: "a@b.c", address: "1 Main St" }
    const ev = r.random() < 0.05 ? r.pick([null, undefined]) : { origin, data }
    const got = acceptFrameMessage(ev, door)
    const ctx = where(i, "frame", ev)
    const known = new Set(types.slice(0, 6))
    assert.equal(got, !!ev && ev.origin === door && !!data && known.has(data.type), ctx)
    const d = eventDetail(data)
    assert.ok(Object.keys(d).every((k) => k === "requires" || k === "state"), ctx)
    assert.ok(Object.values(d).every((v) => typeof v === "string"), ctx)
  }
})

test("fuzz: boxStyle never emits anything but a number of px, 100%, or an n / m ratio", () => {
  const r = rng("boxStyle")
  for (let i = 0; i < ITERATIONS; i++) {
    const pick = () => r.pick([undefined, null, "", "720", "0", "-1", "1.5", "9".repeat(400), "100%;background:url(x)",
      "4:3", "16/9", "0:0", "4:3;x", " 720", "720px", hostile(r), String(r.int(0, 5000))])
    const input = { width: pick(), height: pick(), aspect: pick() }
    const out = boxStyle(input)
    const ctx = where(i, "boxStyle", input)
    assert.match(out.width, /^(\d+px|100%)$/, ctx)
    if ("height" in out) assert.match(out.height, /^\d+px$/, ctx)
    else assert.match(out.aspectRatio, /^\d+ \/ \d+$/, ctx)
    assert.ok(!JSON.stringify(out).includes(";"), ctx)
  }
})

function decodeBits(b64, n) {
  const s = atob(b64); let bits = ""
  for (let i = 0; i < n; i++) bits += (s.charCodeAt(i >> 3) & (0x80 >> (i & 7))) ? "1" : "0"
  return bits
}

test("fuzz: the coverage bitmap is bounded, binary, and survives base64", () => {
  const r = rng("quantise")
  for (let i = 0; i < ITERATIONS; i++) {
    const d = r.pick([0, 1, 10, 59.5, 600, 3600, 1e6, -5, NaN, Infinity, 2 ** 53, 0.4, r.random() * 5000])
    const played = Array.from({ length: r.int(0, 6) }, () => {
      const s = r.pick([0, -10, r.random() * 1000, NaN, 1e9]); return [s, s + r.pick([0, 1, -1, r.random() * 100, Infinity])]
    })
    const bits = quantise(played, d)
    const ctx = where(i, "quantise", { d: String(d), played: played.map(String) })
    assert.match(bits, /^[01]*$/, ctx)
    assert.ok(bits.length <= 1000, ctx)
    if (Number.isFinite(d) && d > 0) assert.equal(bits.length, Math.max(1, Math.min(1000, Math.round(d))), ctx)
    assert.equal(decodeBits(bitsToBase64(bits), bits.length), bits, ctx)
  }
  assert.equal(quantise([[0, 10]], 10), "1111111111")
  assert.equal(quantise([], 10), "0000000000")
})

test("fuzz: pickSource / absolutise", () => {
  const r = rng("sources")
  for (let i = 0; i < ITERATIONS; i++) {
    const sources = r.random() < 0.1 ? r.pick([null, undefined, "x", {}])
      : Array.from({ length: r.int(0, 5) }, () => ({ mime: r.pick(["video/mp4", "video/webm", "", undefined]), url: r.pick(["/media/v1/x", "https://cdn/x", "x"]) }))
    const playable = r.pick(["video/mp4", "video/webm", "none"])
    const got = pickSource(sources, (m) => m === playable)
    const list = Array.isArray(sources) ? sources : []
    const ctx = where(i, "sources", { sources, playable })
    if (!list.length) { assert.equal(got, null, ctx); continue }
    assert.ok(list.includes(got), ctx)
    const first = list.find((s) => !s.mime || s.mime === playable)
    assert.equal(got, first || list[0], ctx)
    for (const s of absolutise({ origin: "https://m" }, list)) assert.ok(s.url.startsWith("http"), ctx)
  }
})

test("fuzz: parseFilename never throws and round-trips plain and RFC 5987 names", () => {
  const r = rng("parseFilename")
  for (let i = 0; i < ITERATIONS; i++) {
    const name = noSurrogates(text(r, 20)).replace(/[";\0\\]/g, "") || "f"
    const form = r.int(0, 4)
    const cd = form === 0 ? `attachment; filename="${name}"`
      : form === 1 ? `attachment; filename*=UTF-8''${encodeURIComponent(name)}`
      : form === 2 ? `attachment; filename="fallback.bin"; filename*=UTF-8''${encodeURIComponent(name)}`
      : form === 3 ? `attachment; filename*=UTF-8''%E0%A4%A` // malformed percent-encoding
      : r.pick([...HOSTILE, null, undefined])
    let out
    assert.doesNotThrow(() => { out = parseFilename(cd) }, where(i, "parseFilename", cd))
    assert.equal(typeof out, "string")
    const ctx = where(i, "parseFilename", cd)
    if (form === 0 && name.trim() === name) assert.equal(out, name, ctx)
    if (form === 1 || form === 2) assert.equal(out, name, ctx)
  }
})

test("fuzz: fetchContent always encodes the uid into one path segment", async () => {
  const r = rng("fetchContent")
  for (let i = 0; i < ITERATIONS; i++) {
    const uid = hostile(r)
    let seen
    await fetchContent({ base: "https://f.example", getToken: () => "t" }, uid, {
      fetchImpl: async (url) => { seen = url; return { ok: true, status: 200, blob: async () => "B", headers: { get: () => null } } },
    }).catch((e) => { if (!/URI malformed/.test(String(e))) throw e })
    if (!seen) continue                                         // lone surrogate: encodeURIComponent refuses
    const ctx = where(i, "fetchContent", uid)
    const path = new URL(seen).pathname
    assert.match(path, /^\/v1\/files\/[^/]*\/content$/, ctx)
    assert.equal(decodeURIComponent(path.split("/")[3]), uid, ctx)
  }
})

// Formerly a pinned bug: a 201 with {} sent the content to /v1/files/undefined/content.
test("an upload whose create reply carries no uid fails instead of PUTting to /v1/files/undefined", async () => {
    const urls = []
    const fetchImpl = async (url) => { urls.push(url); return { ok: true, status: 201, json: async () => ({}) } }
    const m = new UploaderModel({ base: "https://f.example", getToken: () => "t" }, { fetchImpl })
    await assert.rejects(m.upload("dir-1", "a.txt", "x"))
    assert.ok(!urls.some((u) => u.includes("/undefined/")), urls.join(" "))
    assert.equal(urls.length, 1, "only the create request is sent")
})

test("loopback http means exactly localhost / 127.0.0.1, not a name containing it", () => {
  const id = "3f2a1b9c-0d4e-4f5a-8b6c-7d8e9f0a1b2c"
  for (const host of ["localhost.evil.com", "evil-localhost", "127.0.0.1.nip.io", "x127.0.0.1"]) {
    assert.equal(parseShareSrc(`http://${host}/media/v1/${id}?k=s`), null, host)
  }
  assert.equal(parseShareSrc(`http://127.0.0.1:9/media/v1/${id}?k=s`).origin, "http://127.0.0.1:9")
})
