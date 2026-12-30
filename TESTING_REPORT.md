# Testing report: test/hardening-mutation-fuzz (2026-12-30, branched from main)

Scope: a review of the node:test suites under packages/*/test and
examples/host-harness/test for short-circuits, seeded fuzz tests, and a curated
mutation harness. No product source was changed. `to-migrate/*.test.js` are
legacy files outside the suite and were not reviewed.

## How to run

    (cd packages/core && node --test test/*.test.mjs)
    (cd packages/components && node --test test/*.test.mjs)
    (cd examples/host-harness && node --test test/*.test.mjs)
    node scripts/mutation.mjs                 # all mutants; or ids: E02 E08; or --against a.test.mjs,b.test.mjs
    FUZZ_ITERATIONS=2000 FUZZ_SEED=7 node --test packages/components/test/hardening-fuzz.test.mjs

The fuzz defaults are 200 iterations and seed 20261230, and failure messages name
`FUZZ_SEED`, the target and the iteration. Mutant runs use 60 iterations. The
harness refuses a dirty target and always restores the original bytes (finally
plus exit and signal handlers).

## Counts

| package | baseline | after |
|---|---|---|
| packages/core | 32 pass | 38 pass (1 is a strict expected failure) |
| packages/components | 88 pass | 97 pass (1 is a strict expected failure) |
| examples/host-harness | 4 pass | 4 pass |

There are no live suites here. Everything ran and nothing was skipped.

## Short-circuits found and fixed

| file | problem | fix |
|---|---|---|
| packages/core/test/api.test.mjs "401 triggers reauthorize once" | asserted `reauthCount === 1` at the instant the first reauth call resolved the promise, so the count was 1 by construction | lets the event loop run, then asserts once, plus no error reported and the endpoint callback never saw the 401 |
| packages/core/test/session.test.mjs "login ignores a mismatched state nonce" | checked only that the promise was still pending, not that the token was refused | also asserts `getToken() === null` |

The other files were reviewed and no short-circuit was found. All
`assert.rejects` calls are awaited, and event-callback assertions are reached
because each test awaits the promise that the callback resolves.

## Mutation testing

20 mutants on media-share-model.js, download.js, uploader-model.js,
session.js and api.js.
**Original suite (all git-tracked tests, run together): 16 killed, 4 survived. Hardened: 20 killed, 0 survived.**

| id | file | mutation | original suite | hardened suite | killed by |
|---|---|---|---|---|---|
| E01 | `media-share-model.js` | plain http accepted for any host | killed | killed | `media-share-model.test.mjs` |
| E02 | `media-share-model.js` | loopback check unanchored (localhost.evil.com accepted) | survived | killed | `media-share-model.test.mjs`, `hardening-fuzz.test.mjs` |
| E03 | `media-share-model.js` | media URL accepted without a secret | killed | killed | `media-share-model.test.mjs` |
| E04 | `media-share-model.js` | a gated link renders inline | killed | killed | `media-share-model.test.mjs` |
| E05 | `media-share-model.js` | frame message origin not checked | killed | killed | `media-share-model.test.mjs` |
| E06 | `media-share-model.js` | event detail copies every field (leaks the address) | killed | killed | `media-share-model.test.mjs` |
| E07 | `media-share-model.js` | boxStyle width regex unanchored (CSS injection) | killed | killed | `media-share-model.test.mjs` |
| E08 | `media-share-model.js` | coverage bitmap length not capped at 1000 | survived | killed | `hardening-fuzz.test.mjs` |
| E09 | `media-share-model.js` | coverage bit order LSB-first | killed | killed | `media-share-model.test.mjs` |
| E10 | `download.js` | filename* not percent-decoded | killed | killed | `download.test.mjs` |
| E11 | `download.js` | uid not encoded into the download path | survived | killed | `hardening-fuzz.test.mjs` |
| E12 | `download.js` | tenant header dropped | killed | killed | `download.test.mjs` |
| E13 | `uploader-model.js` | a failed create does not stop the content PUT | killed | killed | `uploader-model.test.mjs` |
| E14 | `session.js` | postMessage origin not pinned | killed | killed | `session.test.mjs`, `hardening.test.mjs` |
| E15 | `session.js` | nonce mismatch accepted | killed | killed | `session.test.mjs` |
| E16 | `session.js` | message source not checked | survived | killed | `hardening.test.mjs` |
| E17 | `session.js` | refresh allowed with no session | killed | killed | `session.test.mjs`, `hardening.test.mjs` |
| E18 | `api.js` | in-flight dedupe removed | killed | killed | `api.test.mjs` |
| E19 | `api.js` | a 401 is passed to the endpoint callback instead of held for reauth | killed | killed | `api.test.mjs`, `hardening.test.mjs` |
| E20 | `api.js` | bearer not attached when reauth is active | killed | killed | `connect.test.mjs` |

## Fuzz targets

| file | target | property |
|---|---|---|
| packages/components/test/hardening-fuzz.test.mjs | parseShareSrc | accepts only https, or http on exactly localhost/127.0.0.1; linkUid is a UUID and the secret is non-empty; an accepted link round-trips through peekUrl and playerUrl (a guard makes sure some inputs are accepted) |
| " | acceptFrameMessage / eventDetail | a frame message is believed only from the door origin with a known type (`__proto__` and `constructor` are not types); the detail carries only string `requires`/`state`, never email or address |
| " | boxStyle | emits only `Npx`, `100%` or `n / m`, never a `;` (no CSS injection) |
| " | quantise / bitsToBase64 | the bitmap is binary, at most 1000 long, sized round(d) for finite d > 0, and survives base64 |
| " | pickSource / absolutise | the first playable source, else the first; URLs absolute |
| " | parseFilename | never throws (malformed RFC 5987 included); plain and `filename*` names round-trip |
| " | fetchContent | the uid is always one encoded path segment (traversal, `?`, `#`, NUL) |
| packages/core/test/hardening.test.mjs | SessionManager.login | a session is set only by `source: "fe-oauth"` from exactly the host origin with a matching or absent nonce; look-alike origins, case, http and non-object data are refused |
| " | setSession | hasSession, token and expiry stay consistent for hostile tokens and expiries (NaN, Inf, 1e308, strings) |

Checked at 500 iterations on seeds 20261230 and 1 to 3.

## Product bugs (pinned as strict expected failures; each passes only while the bug exists)

- **API_REST path variables are substituted raw** (medium, `packages/core/src/api.js` `#apply_path_values`). `{id: "../admin"}` on `/docs/{id}` requests `/admin`, `"a?b=1"` injects a query, and `"$&"` is expanded by `String.replace` back into `{id}`. The values should be passed through `encodeURIComponent` with a function replacer. Pinned: `packages/core/test/hardening.test.mjs` "[expected failure] path variables are URL-encoded...".
- **UploaderModel PUTs to `/v1/files/undefined/content`** when the create reply has no uid (low). Pinned: `packages/components/test/hardening-fuzz.test.mjs` "[expected failure] an upload whose create reply carries no uid...".

## Gaps

- The fe-* custom-element tests run against a hand-rolled FakeElement and globals, not a real DOM or browser, so rendering and real event dispatch are untested.
- The host harness exchange against a live bridge was not exercised. It has no live suite.

## Resolved (fix/hardening-findings, 2026-12-30, branched from main)

| bug | fix |
|---|---|
| API_REST path variables substituted raw (P0) | `packages/core/src/api.js` `#apply_path_values`: each value is `encodeURIComponent`'d and inserted with a function replacer, so `../`, `?`, `#`, `/` and `$&` are inert. A value that is exactly `.` or `..` survives encoding and would still be resolved as a dot segment by the URL parser, so `call()` now throws `Error("path variable <n> may not be a dot segment")` and sends nothing |
| UploaderModel PUTs to /v1/files/undefined/content | `packages/components/src/uploader-model.js` `upload`: a create reply without a non-empty string `uid` emits `{phase:"error", step:"create"}` and throws; no PUT is sent |

Both expected-failure pins are now normal tests (extended with `/`, `#`,
`{id}`, `%2e%2e` and the dot-segment refusal). New fuzz target
"a path variable never changes the path, query or fragment" (found the
`..` dot-segment hole that encoding alone leaves open). New mutants E21, E23,
E24: **23 killed, 0 survived**. A mutant reverting the function replacer was
tried and is equivalent (an encoded value never contains `$`), so it is not kept.

Counts after: packages/core 39 pass, packages/components 97 pass,
examples/host-harness 4 pass, 0 fail, 0 expected failures. Fuzz at
FUZZ_ITERATIONS=1000, seeds 1 and 99: 16 pass.

Behaviour change for embedders: path variables are now percent-encoded (the
bundled models already passed raw uids/keys, so nothing double-encodes), and a
`.`/`..` path variable throws synchronously from `API_REST.call`. A metadata
key containing `/` now reaches the bridge as `%2F` rather than splitting the
path. No deploy-config impact.

### Integration run (dev infra up, 2026-12-30)

This repo has no DB/Redis/LDAP/S3-backed suites; nothing further to run. The
host-harness exchange against a live bridge remains unexercised (the bridges
are deliberately stopped).
