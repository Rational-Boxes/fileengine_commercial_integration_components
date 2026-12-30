// SPDX-License-Identifier: MIT
// Hardening: seeded fuzzing of the session's postMessage gate and token state,
// and strict expected-failure pins for API_REST path handling.
// FUZZ_ITERATIONS (default 200) / FUZZ_SEED (default 20261230).
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { SessionManager } from "../src/session.js";
import { API_REST, HTTP_GET } from "../src/api.js";

const ITERATIONS = Number.parseInt(process.env.FUZZ_ITERATIONS || "200", 10);
const SEED = Number.parseInt(process.env.FUZZ_SEED || "20261230", 10);
function rng(salt) {
  let a = SEED >>> 0;
  for (const ch of salt) a = Math.imul(a ^ ch.charCodeAt(0), 2654435761) >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0; let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { random: next, pick: (xs) => xs[Math.floor(next() * xs.length)] };
}
const where = (i, t, v) => `[FUZZ_SEED=${SEED} target=${t} iteration=${i}] input=${JSON.stringify(v)?.slice(0, 300)}`;

/** Strict expected failure: passes while the bug is present, fails once fixed. */
function expectedFailure(name, reason, fn) {
  test(`[expected failure] ${name}`, async () => {
    let failed = false;
    try { await fn(); } catch (e) { if (!(e instanceof assert.AssertionError)) throw e; failed = true; }
    assert.ok(failed, `now PASSES — the product was fixed; remove the expected-failure marker. (${reason})`);
  });
}

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const CFG = {
  bridgeBase: "https://files.example.com", oauthProvider: "google",
  callbackUrl: "https://files.example.com/session/callback", hostOrigin: "https://host.example.com",
};
function fakeWin() {
  const listeners = {};
  return {
    crypto: { randomUUID: () => "nonce-1" },
    open() { return {}; },
    addEventListener(t, fn) { (listeners[t] ||= []).push(fn); },
    removeEventListener(t, fn) { listeners[t] = (listeners[t] || []).filter((f) => f !== fn); },
    emit(t, ev) { (listeners[t] || []).slice().forEach((fn) => fn(ev)); },
  };
}

test("fuzz: only a well-formed fe-oauth message from the host origin sets a session", async () => {
  const r = rng("login");
  const origins = [CFG.hostOrigin, "https://evil.example.com", "https://host.example.com.evil.com",
    "http://host.example.com", "https://HOST.example.com", "", "null", undefined, null];
  const sources = ["fe-oauth", "FE-OAUTH", "fe-oauth ", "", undefined, null, 1, ["fe-oauth"]];
  const states = ["nonce-1", "nonce-2", "", undefined, null, "nonce-1\0", "x".repeat(100000)];
  const tokens = ["tok", "", undefined, null, 0, "x".repeat(100000), "\ud800"];
  for (let i = 0; i < ITERATIONS; i++) {
    const win = fakeWin();
    const sm = new SessionManager(CFG, { win });
    const p = sm.login();
    let settled = false; p.then(() => { settled = true; }, () => { settled = true; });
    const data = r.random() < 0.1 ? r.pick([null, undefined, "fe-oauth", 42, []])
      : { source: r.pick(sources), state: r.pick(states), token: r.pick(tokens), expires_in: r.pick([900, -1, NaN, 1e308, "60"]) };
    const ev = { origin: r.pick(origins), data };
    win.emit("message", ev);
    await Promise.resolve(); await Promise.resolve();
    const accepted = ev.origin === CFG.hostOrigin && !!data && data.source === "fe-oauth"
      && (!data.state || data.state === "nonce-1");
    const ctx = where(i, "login", ev);
    assert.equal(settled, accepted, ctx);
    if (accepted && data.token) assert.equal(sm.getToken(), data.token, ctx);
    else assert.equal(sm.getToken(), null, ctx);
  }
});

test("fuzz: setSession keeps hasSession and the token consistent", () => {
  const r = rng("setSession");
  for (let i = 0; i < ITERATIONS; i++) {
    const sm = new SessionManager(CFG, { win: fakeWin() });
    const token = r.pick(["t", "", null, undefined, 0, "x".repeat(100000), "\0"]);
    const exp = r.pick([900, 0, -1, 2 ** 53, 1e308, NaN, Infinity, "900", null, undefined]);
    sm.setSession(token, exp);
    const ctx = where(i, "setSession", { token: String(token).slice(0, 5), exp: String(exp) });
    assert.equal(sm.hasSession(), !!token, ctx);
    assert.equal(sm.getToken(), token || null, ctx);
    if (!token) assert.ok(sm.msUntilExpiry() <= 0, ctx);
    else if (Number.isFinite(Number(exp ?? 0)) && Math.abs(Number(exp ?? 0)) < 1e9) {
      assert.ok(Math.abs(sm.msUntilExpiry() - Number(exp || 0) * 1000) < 1000, ctx);
    }
  }
});

test("refresh and handoff never run without a session, whatever the transport says", async () => {
  let calls = 0;
  const sm = new SessionManager(CFG, { win: fakeWin(), fetchImpl: async () => { calls++; return { ok: true, json: async () => ({ token: "t" }) }; } });
  await assert.rejects(sm.refresh(), /no session/);
  await assert.rejects(sm.handoff(), /no session/);
  assert.equal(calls, 0);
});

// ── API_REST ───────────────────────────────────────────────────────────────

const json = (b, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { "content-type": "application/json" } });

test("an undefined endpoint throws instead of fetching", () => {
  let fetched = 0;
  globalThis.fetch = async () => { fetched++; return json({}); };
  const api = new API_REST("http://x", () => {});
  assert.throws(() => api.call("/nope", HTTP_GET), /has not been defined/);
  assert.equal(fetched, 0);
});

test("a 401 with no reauthorize is reported to the error handler, not retried", async () => {
  let fetched = 0;
  globalThis.fetch = async () => { fetched++; return json({ error: "x" }, 401); };
  let resolve; const got = new Promise((r) => (resolve = r));
  const api = new API_REST("http://x", (e) => resolve(e));
  api.define_endpoint("/p", () => { throw new Error("callback must not run on a 401"); }, HTTP_GET);
  api.call("/p", HTTP_GET);
  const err = await got;
  assert.equal(err.status, 401);
  assert.equal(fetched, 1);
});

// Formerly a pinned bug: path_vars were substituted RAW ('../admin', '?', '$&').
test("path variables are URL-encoded, so a value cannot change the path", async () => {
    for (const [id, want] of [["../admin", "/docs/..%2Fadmin"], ["a?b=1", "/docs/a%3Fb%3D1"], ["$&", "/docs/%24%26"], ["a/b", "/docs/a%2Fb"], ["x#y", "/docs/x%23y"], ["{id}", "/docs/%7Bid%7D"], ["%2e%2e", "/docs/%252e%252e"], ["...", "/docs/..."]]) {
      const seen = [];
      globalThis.fetch = async (req) => { seen.push(new URL(req.url).pathname + new URL(req.url).search); return json({}); };
      const api = new API_REST("http://x", () => {});
      api.define_endpoint("/docs/{id}", () => {}, HTTP_GET);
      api.call("/docs/{id}", HTTP_GET, undefined, {}, { id });
      assert.equal(seen[0], want, id);
    }
    // A whole "." / ".." segment survives encoding, so it is refused outright.
    for (const id of [".", ".."]) {
      let sent = 0;
      globalThis.fetch = async () => { sent++; return json({}); };
      const api = new API_REST("http://x", () => {});
      api.define_endpoint("/docs/{id}", () => {}, HTTP_GET);
      assert.throws(() => api.call("/docs/{id}", HTTP_GET, undefined, {}, { id }), /dot segment/, id);
      assert.equal(sent, 0, id);
    }
});

test("fuzz: a path variable never changes the path, query or fragment", async () => {
  const r = rng("path_vars");
  const parts = ["../", "..", "/", "?", "#", "&", "=", "$&", "$1", "$`", "{id}", "%2e", "%", " ", "a", "Z", "9", "é", "\\", ";"];
  for (let i = 0; i < ITERATIONS; i++) {
    let id = "";
    const n = Math.floor(r.random() * 6) + 1;
    for (let k = 0; k < n; k++) id += r.pick(parts);
    const seen = [];
    globalThis.fetch = async (req) => { seen.push(new URL(req.url)); return json({}); };
    const api = new API_REST("http://x", () => {});
    api.define_endpoint("/docs/{id}/tail", () => {}, HTTP_GET);
    const ctx = where(i, "path_vars", id);
    if (id === "." || id === "..") {          // a whole dot segment is refused, nothing is sent
      assert.throws(() => api.call("/docs/{id}/tail", HTTP_GET, undefined, {}, { id }), /dot segment/, ctx);
      assert.equal(seen.length, 0, ctx);
      continue;
    }
    api.call("/docs/{id}/tail", HTTP_GET, undefined, {}, { id });
    assert.equal(seen.length, 1, ctx);
    assert.equal(seen[0].pathname, "/docs/" + encodeURIComponent(id) + "/tail", ctx);
    assert.equal(seen[0].search, "", ctx);
    assert.equal(seen[0].hash, "", ctx);
  }
});
