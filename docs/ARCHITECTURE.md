# Proof or Pay — Architecture & Review Guide

This document is written for reviewers (human or AI) who want to verify what
is actually implemented, where, and what is deliberately out of scope. Every
claim below is traceable to code in this repo; known gaps are listed in
[Security assumptions & known limitations](#security-assumptions--known-limitations)
rather than hidden.

- Live demo: https://jiangonemm.github.io/proof-or-pay/
- Contract (Stellar testnet):
  [`CAEBZEHGBT6NRCJI6BJST5QLOGRNY3U47KGVUQEDNZ5F3M5SZWJBT3IH`](https://stellar.expert/explorer/testnet/contract/CAEBZEHGBT6NRCJI6BJST5QLOGRNY3U47KGVUQEDNZ5F3M5SZWJBT3IH)
  (split commit/reveal deadlines §2.5 + empty/insufficient-pool guard:
  create/accept reject `PoolTooSmall` unless the pool has ≥5 members
  and ≥3 eligible jurors; instance TTL extended after redeploy,
  live until ledger 6928545).
- Superseded note: the previous contract `CDQOG6YJJ3KFPERCARTQU4MGEYFJXKXYLE55WPGIMTWVGS2X7S6ICBEG` is superseded
  (empty-pool guard redeploy 2026-12-25; its real case #5, code
  `T29U`, was abandoned there and re-staked on the current contract
  as challenge #5, code `3U6F`), as are
  `CBXZ7CSIBZD4DQMI5IXTJK7K33TNDPWWIKEJIJJTVZ4HF4WG77QMRIAU` (real case
  #5 `V8NB` abandoned) and
  `CDF4YLMXYUKUR4KZFMYOW5DHTBDHNZQ5ULA2PZDHHXNTTIHLJ2QTXHTA` (old real
  case #15 abandoned); do not use any of them.
- All demo transaction hashes: [`deployments/testnet.json`](../deployments/testnet.json)

## 1. Concept / positioning

**Proof or Pay: a friend watches your commitment; a jury only sits when
someone objects.** A challenger locks XLM on one verifiable promise naming
a friend (beneficiary) to watch. The challenge only takes effect when the
friend accepts. Proof (photo showing a system-issued code) **passes by
default** — no objection within the window means full refund, no jury, no
jury fee. Only an objection convenes a randomly drawn jury, and the
**loser's fee deposit pays the jury**. No proof by the deadline → stake
pays the friend automatically. (Redesign 2026-12-22, after external
review: the previous "jury reviews every proof" version is preserved at
git tag `v1-jury-always`.)

Design choices that define the product:

- **No platform judge, no AI pre-screen.** The platform only issues the per-challenge
  code, anchors the proof hash, draws the jury, and settles by vote.
- **Jurors bring their own tech.** Humans and AI agents sit in the same
  verifier pool through the same entry point (`register_verifier` + bond;
  `kind` is only a label: `0` human, `1` AI agent). A human eyeballs the
  photo, an agent runs a vision model or a script — accuracy is enforced by
  bond slashing, not by the platform prescribing a method.
- **Wording is "commitment stake", not betting.** The challenger stakes on
  their own behavior; there is no counterparty market or odds.

### Differentiation vs Kleros (and vs generic escrow)

Bonded jurors, random draw and blind voting are proven
mechanics — Kleros has run them since 2018. This project does **not** claim
to invent them. The difference is the corner of the design space:

| | Kleros-style courts | Proof or Pay |
|---|---|---|
| Case size / frequency | Large, rare disputes | Small, daily proofs |
| Decision latency | Days–weeks | Hours (one proof a day) |
| Anti-replay for real-world proof | N/A (documents) | Fresh per-challenge system code (issued at creation) must appear in proof |
| Who judges | Human jurors | Humans **and AI agents** in one pool, own tech |
| Fee economics | % of a large dispute | No fee at all when undisputed; loser-pays deposit only on objection |
| Default path | Court convenes for every case | Friend watches; proof passes by default; jury only on objection |

Generic escrow (lock funds, release on condition) is trivial and crowded;
the reusable asset here is the jury pool + verification flow, which other
use cases (group buys, second-hand inspection, creator deliverables) could
plug into later. Only the commitment-stake application is built.

## 2. Mechanism, end to end

State machine (`status` in `contracts/proof-or-pay/src/lib.rs`):
`PENDING_ACCEPTANCE (0) → ACTIVE (6) → PROOF_SUBMITTED (1) → SETTLED (4)`
(default pass, no objection), or on objection
`PROOF_SUBMITTED → JURY_ASSIGNED (2) → DECIDED (3) → SETTLED (4)`;
`PENDING_ACCEPTANCE → DECLINED (7)` on decline/accept-timeout (full
refund); `ACTIVE → EXPIRED_PAID (5)` on proof timeout. `outcome`: `0`
undecided, `1` pass, `2` fail. There is exactly one jury round: `DECIDED`
is final and immediately settleable (see the finality tradeoff in §6).

1. **Join a pool.** Verifier pools are isolated on-chain by `pool_id`: a
   verifier bonds XLM via `register_verifier(verifier, pool_id, …)` into one
   pool (calling again tops up; minimum bond 1 XLM). Bond size is the draw
   weight and the slashable collateral. The browser demo generates a random
   `pool_id` per visitor and seeds 8 jurors into it, so a visitor's jury can
   only ever be drawn from accounts whose keys that browser holds — visitors
   cannot stall each other.
2. **Commit.** `create_challenge` locks `stake + fee`, where `fee` is a
   **jury-fee deposit** (minimum 1 XLM, at most the stake, and at most
   10,000 XLM; refunded unless a jury convenes and the challenger loses).
   The fee cap means the beneficiary's matching objection deposit never
   exceeds the stake at risk, so a challenger cannot price the friend out
   of objecting with an outsized fee. Names beneficiary (the friend),
   `pool_id`, `accept_window_secs` (≤ 30 days), `objection_window_secs`,
   `commit_window_secs` and `reveal_window_secs` (each 60 seconds to
   7 days; demo objection window 600s, demo commit/reveal 300s each),
   and `duration_secs` (≤ 365 days). Cap violations reject
   with `InvalidAmount`. Issues a random 4-char code. Status
   `PENDING_ACCEPTANCE`; `accept_deadline = now + accept_window_secs`.
3. **Friend accepts.** `accept_challenge` (beneficiary only, before
   accept deadline) → `ACTIVE`, proof `deadline = accept time +
   duration_secs`. `decline_challenge`, or `settle` after the accept
   deadline, → `DECLINED`, stake + deposit refunded in full. Proof
   before acceptance reverts. This kills self-judging with alt
   beneficiaries in the product flow: the watcher must opt in.
4. **Prove, pass by default, or object.** `submit_proof` (exact code,
   before deadline) anchors the proof photo's sha256 hash + URI
   (`pop-photo://sha256/<hash>` in the demo) and stamps `proof_at`.
   `settle` after `proof_at + objection_window_secs` with no objection →
   default PASS, stake + deposit refunded, jury never drawn.
   `object_to_proof` (beneficiary only, inside the window) posts a
   matching deposit (`objection_fee = fee`), draws `JURY_SIZE = 3`
   stake-weighted without replacement excluding both parties (pool ≥
   `MIN_POOL = 5`; draw happens before the deposit is taken, so a
   too-small pool never charges the objector), and stamps the split
   deadlines: `commit_deadline = assignment time + commit_window_secs`,
   `reveal_deadline = commit_deadline + reveal_window_secs`.
5. **Judge blind (commit–reveal, split deadlines).** Each juror commits
   `sha256(vote_byte ‖ salt ‖ juror_address_xdr ‖ challenge_id_be64)`
   (`vote_byte` = `1` pass / `0` fail; address XDR is the ScVal encoding of
   the juror `Address`; challenge id is 8-byte big-endian) by
   `commit_deadline`, then reveals vote + salt by `reveal_deadline`
   (= `commit_deadline + reveal_window_secs`). Reveal is locked
   (`TooEarly`) until **all 3 jurors have committed** or the commit
   deadline passes, so nobody can see another juror's vote before
   locking in their own — blindness is enforced by the contract, not
   left to UI convention. (A juror who never commits therefore cannot
   block the others past the commit deadline; they are simply slashed
   as a non-voter at settlement.) The commitment is bound to juror and
   challenge, so a copied hash cannot be revealed by anyone else, and
   nobody can flip after seeing others (`BadReveal`). When **all**
   jurors have revealed, majority decides
   (`approvals * 2 > jury.len()`, i.e. 2 of 3), status → `DECIDED`, and
   the verdict is final and immediately settleable — no waiting window.
   If the reveal deadline passes first, settlement proceeds on the
   revealed votes (§2.6) — a silent juror can no longer stall the
   challenge.
6. **Settle.** Anyone may call `settle`:
   - *Never accepted* (`PENDING_ACCEPTANCE` past accept deadline): full
     refund, status `DECLINED`.
   - *Default pass* (`PROOF_SUBMITTED` past objection window): stake +
     deposit → challenger, outcome PASS, status `SETTLED`, no jury.
   - *Timeout path* (`ACTIVE` past proof deadline): stake → beneficiary,
     deposit refunded, status `EXPIRED_PAID`.
   - *Decided path* (immediately once `DECIDED`): stake →
     challenger on PASS / beneficiary on FAIL. **Loser pays the jury:**
     reward pool = loser's fee deposit + slashed bonds, split equally
     among majority jurors (remainder to first majority juror). Winner's
     deposit refunded. Minority slashed 5% (`SLASH_BPS = 500`);
     reputation majority `+1`, minority `−2`.
   - *Reveal-deadline path* (`JURY_ASSIGNED` past `reveal_deadline`): ≥1
     revealed → revealed majority decides (tie → FAIL), non-voters
     slashed as minority. Zero revealed → stake + challenger deposit +
     jury slashes → challenger, objection deposit → beneficiary;
     outcome PASS (refund semantics).
7. **Timeout = automatic payout.** No proof by the deadline needs no
   accuser: `settle` after the deadline pays the beneficiary. This is the
   core enforcement property.

## 3. Tech stack

| Layer | Implementation |
|---|---|
| Contract | Soroban (Rust, `soroban-sdk 30`, `sha2 0.10`), single contract `contracts/proof-or-pay/src/lib.rs`, `#![no_std]`, release profile `opt-level=z`, overflow checks on |
| Network / asset | Stellar **testnet**, native XLM via its Stellar Asset Contract; contract holds all stakes/bonds/fees |
| Frontend | Vite 6 + TypeScript (`frontend/`), `@stellar/stellar-sdk ^17.5.0`; challenger/friend/juror views + invite link + proof photo upload; demo accounts generated in-browser + Friendbot-funded, no wallet/seed phrase for judges; every step links its tx hash to stellar.expert |
| Scripts | Node ESM (`scripts/`), `@stellar/stellar-sdk ^17.5.0`: `deploy-and-demo.mjs` (deploy + run on-chain loops), `ai-juror.mjs` (SENTINEL-7 agent juror), `ai-juror-demo.mjs` (challenge #3 driver), `lib.mjs` (shared tx helpers) |
| Hosting | GitHub Pages from `gh-pages` branch (built `frontend/dist`); frontend changes need a rebuild + push of that branch, no auto-deploy |
| Backend / database | **None, by architecture decision.** No server and no database are planned. Contract storage on-chain is the single source of truth (challenges, pools, votes, bonds); the browser keeps only demo keys + local UI state (localStorage) and talks to Stellar RPC directly |
| Tests | Soroban testutils unit tests in `contracts/proof-or-pay/src/test.rs` (26 tests, §7) + frontend tests `frontend/test/logic.test.mjs` (18 logic tests) and `frontend/test/i18n.test.mjs` (catalog parity), 17 in total, `npm test` |

### Internationalization (frontend)

The UI is fully localized — **English and Simplified Chinese** today, built
so a third language is a data change, not a code change:

- `frontend/src/i18n/en.ts` — source-of-truth catalog (564 strings) and the
  `MessageKey` type. `frontend/src/i18n/zh.ts` (also 564 strings) is typed
  `Record<MessageKey, string>`, so a missing or misspelled translation is a
  **compile error**, not a runtime blank.
- `frontend/src/i18n/index.ts` — the `LOCALES` registry plus `t(key, params)`
  with `{name}` interpolation and English fallback. Default locale: saved
  choice (localStorage `proof-or-pay-lang`), else browser language prefix
  match, else English. The header switch (EN / 中文） is generated from the
  registry and re-renders instantly without losing state.
- **Adding a language**: copy `en.ts` to e.g. `ko.ts`, translate the values
  (keep `{param}` placeholders; inline HTML in messages is trusted catalog
  markup, user data is escaped by callers), then add one line to `LOCALES`
  in `index.ts`. The switch button, detection, and persistence come free.
  `frontend/test/i18n.test.mjs` guards key/placeholder parity.
- Page structure (v3 layout, display only): header (logo, testnet + contract
  pills, role switch, wallet chip showing the current role's demo account
  and balance, language), slim hero (one line, one sentence, Stake it /
  See how it works), a 4-step flow bar (stake → friend accepts → proof →
  verdict/settle) with a per-role guide line that follows the case state
  (e.g. the juror guide switches once court opens), create + arena, accounts +
  transaction log (trimmed with show-more), the merged replay/how-it-works
  section (the 5 rules are chapters of the 30-second replay), jury pool
  (first 4 + expand), challenges & leaderboard (first 3 + expand), footer
  with GitHub + contract links. No marquee/banner; GitHub lives in the footer.
  Role switches scroll to that role's action area (create for the challenger,
  arena for friend/juror) with `scroll-margin-top` clearing the sticky header;
  the wallet chip balance cache is invalidated after every transaction (plus
  a delayed re-read for Horizon ingestion lag) and on role switch. A reload
  mid-create is recovered by re-scanning unsynced create idempotency records
  every 5s until the challenge lands on chain or the attempt provably
  expires — a single boot-time scan raced ledger close and lost it.
- Scope: every user-facing string goes through the catalog — nav, hero,
  replay, forms, arena states, jury pool, leaderboard, toasts, errors,
  countdowns, status labels. Proper nouns (Proof or Pay, Stellar, XLM,
  contract ids, tx function names in the log) stay untranslated. Stored demo
  labels and the two example challenges are translated at render time; real
  user goals render as written. Chinese terminology is fixed:
  挑战者 / 朋友 / 陪审员 / 押金 / 证明 / 反对 / 开庭 / 结算.

Frontend state is contract-bound: demo state persists under localStorage
key `proof-or-pay-v5`, and invite links name the contract they were
minted for. Until the friend accepts, the link is the short v4 form —
`s-<last 8 of contract id>-<challenge id>-<friend demo secret>` — and the
rest is read from chain, because chat apps cut long links; it carries no
juror keys, so a jury vote runs on the challenger's device unless the friend
has opened a long link. Once a proof exists the link is the long v3 payload
(contract id, demo juror keys, proof photo). An invite whose contract does not match the current
contract (including any pre-v3 link with no contract field) is refused
before any identity/challenge import, with an expired/invalid-link
message — challenge ids from another deployment mean something else (or
nothing) here.

Note on deployment: contract upload needed a fee-bump wrapper (code rent
pushed the resource fee past the u32 fee field, CAP-66 territory), and the
Stellar CLI could not reach RPC from the build environment, so deployment
runs through the Node SDK (`scripts/deploy-and-demo.mjs`) and is reproducible
from there.

## 4. Contract function reference

All in `contracts/proof-or-pay/src/lib.rs`. `require_auth` = the named
address must sign. Errors are the `Error` enum in the same file: codes 1–14 and 18–23 are in use (22 `NotBeneficiary`, 23 `ObjectionWindowClosed`); codes 15–17 are retired and deliberately left unused so the remaining codes keep their numbers.

| Function | Caller / auth | Responsibility & checks |
|---|---|---|
| `initialize(admin, token)` | anyone, once | Stores admin + token (XLM SAC) addresses, zeroes challenge counter. Second call → `AlreadyInitialized`. Note: `admin` is stored but never used for authorization anywhere (no admin powers exist), and the first caller wins — deploy scripts call it immediately. |
| `register_verifier(verifier, pool_id, stake_amount, kind)` | verifier (`require_auth`) | Transfers bond into contract under `(pool_id, verifier)`; creates verifier record (`reputation 0, cases 0, correct 0`) or tops up existing bond and updates `kind`. Requires `stake_amount ≥ MIN_BOND` (1 XLM) and `kind ≤ 1` (`InvalidKind`). No unbond/withdraw function (see §6). |
| `create_challenge(challenger, beneficiary, pool_id, goal, stake, fee, duration_secs, commit_window_secs, reveal_window_secs, accept_window_secs, objection_window_secs) → id` | challenger (`require_auth`) | Locks `stake + fee` (fee = jury-fee deposit); requires `stake > 0`, `MIN_FEE ≤ fee ≤ stake`, `fee ≤ MAX_FEE` (10,000 XLM), `duration_secs ≤ 365d`, `accept_window_secs ≤ 30d`, objection/commit/reveal windows each 60s–7d, `beneficiary ≠ challenger`; issues code; status `PENDING_ACCEPTANCE` (`commit_deadline`/`reveal_deadline` stay 0 until a jury is assigned). IDs sequential from 1. |
| `accept_challenge(beneficiary, challenge_id)` | beneficiary only (`require_auth`, `NotBeneficiary`) | Only from `PENDING_ACCEPTANCE` before accept deadline; status → `ACTIVE`, proof deadline = now + duration. |
| `decline_challenge(beneficiary, challenge_id)` | beneficiary only | Only from `PENDING_ACCEPTANCE`; refunds stake + deposit; status → `DECLINED`. |
| `submit_proof(challenger, challenge_id, proof_hash, proof_uri, code)` | challenger (must match) | Only from `ACTIVE`, before deadline, exact code. Anchors photo hash + URI, stamps `proof_at`; status → `PROOF_SUBMITTED` (objection window). |
| `object_to_proof(beneficiary, challenge_id) → jury` | beneficiary only (`require_auth`) | Only from `PROOF_SUBMITTED` inside objection window (`ObjectionWindowClosed` after). Draws 3 stake-weighted excluding both parties (pool ≥ 5) **before** taking the matching `fee` deposit; stamps `commit_deadline = now + commit_window_secs` and `reveal_deadline = commit_deadline + reveal_window_secs`; status → `JURY_ASSIGNED`. The only way a jury convenes. |
| `commit_vote(verifier, challenge_id, commit_hash)` | juror (`require_auth`, must be in jury) | Stores the bound commitment hash (§2.5); one commit per juror (`AlreadyCommitted`); only in `JURY_ASSIGNED` and by `commit_deadline` (`DeadlinePassed` after). |
| `reveal_vote(verifier, challenge_id, vote, salt)` | juror (`require_auth`, must be in jury) | Locked (`TooEarly`) until all 3 jurors have committed or `commit_deadline` has passed; by `reveal_deadline` (`DeadlinePassed` after). Re-hashes vote+salt+address+challenge id, must equal commitment (`BadReveal`); one reveal per juror. When all jurors revealed: majority outcome set, status → `DECIDED` (final, immediately settleable), `decided_at` recorded. |
| `settle(challenge_id) → outcome` | anyone | Never-accepted, default-pass, timeout, decided, or reveal-deadline paths as in §2.6; a `DECIDED` challenge (all revealed) settles immediately; `JURY_ASSIGNED` at or before `reveal_deadline` reverts `TooEarly`. Pays stake/refund, splits reward pool, slashes minority/non-voters, updates reputation. Terminal: `SETTLED` / `EXPIRED_PAID` / `DECLINED`. |
| `get_challenge(id)`, `challenge_count()`, `get_verifiers(pool_id)`, `get_verifier(pool_id, addr)` | views | Read-only accessors used by frontend/scripts. |

Internal helpers worth reviewing: `issue_code` (4-char code from PRNG),
`draw_jury` (stake-weighted sampling without replacement within one pool;
candidates need `stake > 0`; challenger + beneficiary excluded),
`vote_commit_hash` (bound commitment, §2.5), `settle_decided` /
`settle_no_votes` (shared settlement paths), `save_challenge` /
`save_verifier` (persistent storage with TTL extension 100k/200k ledgers).

Storage keys (`DataKey`): `Admin`, `Token`, `ChallengeCount` (instance);
`Challenge(id)`, `Verifier(pool_id, addr)`, `VerifierList(pool_id)`,
`Commits(id)`, `Reveals(id)` (persistent).

## 5. Economic parameters (as coded)

| Parameter | Value | Where |
|---|---|---|
| Jury size | 3 (single, final round) | `JURY_SIZE` |
| Minimum pool to draw | 5 verifiers in the challenge's pool list | `MIN_POOL` |
| Slash | 5% of bond (`SLASH_BPS = 500`), to majority pool | `settle` |
| Reputation | majority +1, minority −2 (does **not** affect draw weight — weight is bond only) | `settle` |
| Jury-fee deposit | Chosen by challenger at creation, `MIN_FEE` = 1 XLM ≤ `fee` ≤ stake and ≤ `MAX_FEE` = 10,000 XLM; beneficiary posts a matching deposit on objection; loser's deposit pays jury, winner's refunds; no deposit is spent when undisputed | `create_challenge`, `object_to_proof` |
| Duration / accept window caps | `duration_secs` ≤ 365 days; `accept_window_secs` ≤ 30 days (frontend demo accept 86400s = 24h) | `MAX_DURATION_SECS`, `MAX_ACCEPT_WINDOW_SECS` |
| Objection window | Per challenge, 60s–7d; frontend demo 600s (10 min, demo-shortened; production hours) | `MIN/MAX_OBJECTION_WINDOW_SECS` |
| Minimum bond | 1 XLM per `register_verifier` call (including top-ups) | `MIN_BOND` |
| Commit window | Per challenge (`commit_window_secs`), 60s–7d; `commit_deadline = assignment + commit_window_secs`; frontend demo 300s, scripts 3600s, real case 12h | `MIN/MAX_COMMIT_WINDOW_SECS` |
| Reveal window | Per challenge (`reveal_window_secs`), 60s–7d; `reveal_deadline = commit_deadline + reveal_window_secs`; reveal locked (`TooEarly`) until all 3 commit or the commit deadline passes; frontend demo 300s, scripts 3600s, real case 12h | `MIN/MAX_REVEAL_WINDOW_SECS` |
| Reward split | Equal shares among majority; integer-division remainder to first majority juror | `settle` |
| Demo bonds | Seeded on-chain pool of 8: AI juror SENTINEL-7: 80 XLM; 7 humans: 20 XLM each; frontend demo pool of 8 per visitor: 7 simulated humans × 20 XLM + AI × 50 XLM | `deployments/testnet.json`, `frontend/` |
| System code | 4 chars from 31-char alphabet | `issue_code` |

## 6. Security assumptions & known limitations

Honest list — reviewers should treat these as the current boundary, not as
oversights we are unaware of:

1. **Randomness is testnet-grade.** Jury draw and code issuance use
   Soroban's `env.prng()`, whose seed is public and validator-influenceable;
   Stellar docs advise against it for security-sensitive use. Mainnet needs
   VRF/drand. Mitigations present: stake weighting, minimum pool, challenger
   exclusion, slashing. The system code is also readable on-chain
   (`get_challenge`), so anti-replay rests on jurors checking the code is
   *inside the proof*, not on code secrecy.
2. **Finality tradeoff (honest).** There is no appeal: the single
   3-juror round is final and `DECIDED` is immediately settleable, so a
   wrong or unlucky verdict (e.g. 2–1 against honest proof) cannot be
   overturned by a larger round. In exchange settlement is fast and the
   mechanism stays simple, which fits small, friend-watched stakes where
   the watcher is trusted in the first place; larger stakes would want
   an appeal round and should not reuse this design as-is. Separately,
   blindness is now enforced on-chain rather than traded off: reveal
   stays locked (`TooEarly`) until all 3 jurors have committed or the
   commit deadline passes, so no juror can read another's vote before
   locking in their own (the earlier single-deadline design allowed
   early reveal; that tradeoff is gone). The cost is latency, not
   blindness: a juror who never commits holds reveals until the commit
   deadline, and settlement then waits for the reveal deadline unless
   everyone reveals. Commits close at `commit_deadline`, reveals at
   `reveal_deadline`; after it anyone can settle on revealed votes, and
   a zero-vote round refunds the challenger (§2.6), so funds cannot
   stall in `JURY_ASSIGNED`. Each window is capped at 7 days, bounding
   that delay.
3. **Bonds cannot be withdrawn.** There is no unbond/deregister function;
   bonded XLM (minus slashes, which only adjust internal accounting and move
   to the reward pool at settle) stays in the contract. Fine for testnet
   demo accounts, unacceptable for mainnet.
4. **No backend, no database, no IPFS — an architecture decision.**
   The system is a static frontend + the Soroban contract, and stays
   that way: contract storage is the data source, the browser holds
   demo keys/local state, and there is no server to operate. Proof
   photos live off-chain under the same decision: the photo's sha256
   is anchored (`pop-photo://sha256/<hash>`), the UI displays the real
   photo beside its hash so swapping breaks verification, and the
   photo itself is stored in the challenger browser (localStorage,
   downscaled JPEG) + carried in the invite-link fragment for the
   friend; demo jurors see it on the same device. IPFS/object storage
   is **not** planned: pinning/uploading from a static page requires a
   signing service or an exposed API key, which conflicts with the
   zero-backend structure. Accepted limitations, stated plainly: the
   photo original exists only where the browser/invite link carries
   it (clearing the browser or losing the link loses the original;
   the on-chain hash still proves what was submitted), and a juror on
   an unrelated device cannot fetch the photo independently.
5. **AI juror is rule-based, labelled as such.** `scripts/ai-juror.mjs`
   votes PASS iff the system code appears in the proof caption/URI **and**
   the proof photo/URI hash equals the on-chain hash. It cannot see
   inside the photo (no vision) — humans check the code in-frame. No vision model. Swapping
   one in is the agent operator's choice — that is the design point.
6. **The seed pool is simulated; a real pool is gated (planned, not
   built).** On-chain pool = 7 humans + 1 AI agent (8 verifiers) created by the demo
   flow; the frontend seeds a per-visitor private pool (7 simulated
   humans + 1 rule-based AI agent, labelled in the UI) so judges never
   wait on strangers. A private pool's owner could judge their own proof
   with alt accounts — which is why a real pool is not meant to be open to anyone:
   the intended design is a much larger bond, ongoing review of juror
   records, and most likely an operator-managed admission list, with
   challenger/beneficiary excluded from draws as today. None of that
   admission control is in the contract yet (see item 8). No organic
   pool exists yet.
7. **Juror economics are measured on testnet only.** Majority-juror
   net per dispute = `(loser's fee deposit + 5% slashes) / majority
   jurors − own network fees`. Measured `fee_charged` on testnet
   deployment transactions: commit 0.0012–0.0024 XLM, reveal 0.0009–0.0021 XLM,
   against a share of at least 1/3 XLM at the 1 XLM minimum deposit
   (unanimous jury; a 2–1 majority shares 1/2 XLM each). The inclusion fee
   rises under congestion (on 2026-12-22 at least thirteen transactions to earlier
   contracts were charged 1.6–30.4 XLM each), and mainnet costs are not measured. Undisputed
   proofs, the normal path, cost no jury fee at all. See README, "What
   a challenge costs".
8. **Parameter validation is capped, not complete.** Enforced: `fee` between
   1 XLM and both the stake and 10,000 XLM, duration ≤ 365 days, accept
   window ≤ 30 days, objection/commit/reveal windows 60s–7d, bond `≥ 1 XLM` per
   registration, `beneficiary ≠ challenger`, `kind ≤ 1`. Not enforced:
   goal text is free-form,
   pool_id is permissionless (anyone can create/join any pool — isolation is
   by convention of choosing an unguessable id, as the demo does). Sybil
   resistance = bond cost + stake weighting only.
9. **Testnet only, test XLM.** No real funds, no KYC, demo keys generated
   locally/in-browser and Friendbot-funded; `.env` secrets are gitignored
   and never committed.
10. **No admin powers.** `admin` is stored at initialize and never checked;
    there is no pause/upgrade/withdraw path. (Also a limitation: no way to
    rescue bonded funds, cf. #3.)

## 7. Tests & on-chain evidence

### Unit tests (26/26) — `contracts/proof-or-pay/src/test.rs`

Run with:

```bash
cargo test          # from repo root; workspace member is contracts/proof-or-pay
```

Setup mints a test SAC token, registers pool 42 (first verifier is
`KIND_AI_AGENT`, rest human, 50 XLM bond each), challenge = 20 XLM stake + 2 XLM fee deposit,
3600s commit window, 3600s reveal window, 3600s accept window, 600s
objection window; helper accepts + proves, then objecting convenes
the jury (the split-deadline tests shrink commit/reveal to 100s each).

| Test | Covers |
|---|---|
| `full_loop_pass_returns_stake_and_pays_jury` | Objection → 2–1 PASS; jury excludes both parties; stake + deposit returned (objector's deposit paid jury); minority slashed 5%, reputation −2 |
| `fail_outcome_pays_beneficiary` | 2–1 FAIL; beneficiary receives the 20 XLM stake |
| `no_proof_by_deadline_auto_pays` | Settle too early reverts; after deadline stake → beneficiary, fee refunded, status `EXPIRED_PAID` |
| `wrong_code_rejected` | Proof with wrong system code reverts (`BadCode`) |
| `pool_too_small_blocks_jury` | Pool of 4 < `MIN_POOL` 5 → `create_challenge` reverts `PoolTooSmall`, no funds lock |
| `empty_pool_create_rejected` | Empty pool → `create_challenge` reverts `PoolTooSmall`, balance unchanged (the audit-reproduced hole) |
| `pool_with_both_parties_and_three_eligible_can_create` | Exactly 5 members incl. both parties → create/accept/object work, jury is the other 3 |
| `bad_reveal_rejected_and_non_juror_blocked` | Revealing opposite vote fails hash check; pool member not drawn cannot commit |
| `verdict_is_final_and_immediately_settleable` | 0–3 FAIL → `DECIDED`; settle succeeds immediately with no time advance; beneficiary gets stake + objection deposit back; no re-settle, re-objection, or further votes |
| `decided_pass_settles_immediately_without_waiting` | Unanimous PASS settles in the same ledger time; challenger made whole, objector's deposit pays majority jurors, nobody slashed |
| `pool_isolation` | Two pools never draw each other's verifiers; creating against an undersized pool reverts; cross-pool `get_verifier` errors |
| `non_reveal_deadline_settles` | 100s commit + 100s reveal: early reveal blocked while a juror is silent; after the commit deadline commits close and reveal opens; settle too early during the reveal window; after the reveal deadline reveals close and the 1 revealed PASS settles, non-voters slashed, stake returned |
| `split_commit_reveal_deadlines` | `reveal_deadline = commit_deadline + reveal_window`; reveal before all 3 commit reverts (`TooEarly`); once all commit, reveal opens immediately; settle blocked until all reveal, then 2–1 PASS settles at once |
| `deadline_tie_fails` | Revealed tie at deadline → FAIL |
| `no_votes_refunds_challenger` | Zero votes by deadline → stake+fee refunded, all jurors slashed to challenger |
| `copied_commit_hash_rejected` | Juror B copies juror A's commitment; B revealing with A's vote+salt fails (hash binds address) |
| `beneficiary_excluded_from_jury` | Beneficiary registered in a 5-person pool is never drawn |
| `decline_refunds_everything` | Non-beneficiary cannot accept/decline; proof before acceptance reverts; decline refunds stake + deposit in full |
| `never_accepted_refunds_after_accept_deadline` | Settle too early reverts; late accept reverts; settle refunds, status `DECLINED` |
| `proof_passes_by_default_without_objection` | Settle during objection window reverts; non-beneficiary cannot object; late objection reverts; default pass refunds all, jury empty |
| `objection_loser_pays_jury_both_ways` | Jury FAIL: beneficiary gets stake + objection deposit back; challenger loses stake + deposit |
| `invalid_parameters_rejected` | Fee/bond below 1 XLM, beneficiary = challenger, kind = 2, commit/reveal window = 0 all revert; exactly 1 XLM bond accepted |
| `fee_above_stake_rejected` | Fee deposit above the stake reverts (objector's matching deposit can never exceed the stake at risk) |
| `fee_above_absolute_cap_rejected` | Fee above 10,000 XLM reverts even when the stake covers it |
| `objection_window_out_of_bounds_rejected` | Objection window below 60s or above 7d reverts; bounds accepted |
| `duration_and_other_time_caps_rejected` | Duration > 365d, accept window > 30d, and commit/reveal windows outside 60s–7d revert; caps accepted |

Not covered by unit tests (reviewers: gaps to note): top-up bonding,
draw-weight distribution.

Frontend logic tests (`cd frontend && npm test`, pure helpers in
`frontend/src/logic.ts`, 18 tests + i18n parity, 19 in total): settled-FAIL display with zero locally-known
votes (never rendered as a no-votes refund), invite secret export guard
(only the beneficiary friend account's demo secret may enter a link;
challenger/juror secrets never export, other cases get a secret-free
watch link), invite payload sanitization, contract-bound v3 invites
(mismatched/pre-v3 links refused), idempotency matching
(concurrent creates with different parameters are distinct operations;
same-signer writes are serialized in-page and bad-sequence collisions
retry with a fresh sequence), vote-pick persistence per juror identity,
and refresh-during-create recovery scanning.

Two cross-device / concurrency behaviors in the frontend (round-4
follow-ups, PR #1): challenge ids come from one global on-chain
counter, so `create_challenge` transactions simulated in the same
ledger declare the same `Challenge(n)` storage key — one lands, the
rest trap on-chain with no stake moved. The frontend re-prepares and
retries (jittered, up to 30 attempts) **only** when the previous
attempt provably had no effect (`onchain-failed` / `send-rejected`);
ambiguous outcomes are never re-sent, so a stake cannot be taken
twice. Verified on testnet: 6 simultaneous creates from fresh
accounts, 1 succeeded first-try, 6/6 after automatic retries
(challenges #88–#93); a later 20-way simultaneous create landed only
17/20 under a 12-attempt cap and 20/20 (slowest ~100s) at 30 attempts,
which is why the cap is 30. Jury votes are read back from the contract's
`Commits(id)` / `Reveals(id)` storage entries (no view function), so
every device shows the same vote count and verdict; salts never leave
the committing device, so only that device can reveal. Background
reads that started before a write are dropped so a stale read cannot
erase vote salts.

### On-chain loops (Stellar testnet)

Contract [`CAEBZEHGBT6NRCJI6BJST5QLOGRNY3U47KGVUQEDNZ5F3M5SZWJBT3IH`](https://stellar.expert/explorer/testnet/contract/CAEBZEHGBT6NRCJI6BJST5QLOGRNY3U47KGVUQEDNZ5F3M5SZWJBT3IH)
(pool_id 1 seeded demo pool). Full transaction hashes for every loop
below are recorded in
[`deployments/testnet.json`](../deployments/testnet.json) — that file,
not this document, is the hash source of truth.

- **Pool seeding:** 8 verifiers — SENTINEL-7 bonds 80 XLM, 7 humans
  20 XLM each (the frontend demo seeds a private pool of 8 per
  visitor — 7 simulated humans + 1 AI).
- **Challenge #1 — objection → jury 2–1 PASS, settled immediately:**
  create → accept → proof → object → 3 commits → 3 reveals → settle
  (stake + deposit back; objector's deposit paid jury). Scripts use
  3600s commit + 3600s reveal windows; reveal opens once all 3 commit.
- **Challenge #2 — timeout auto-payout:** create → accept → no proof →
  settle expired.
- **Challenge #3 — default pass:** create → accept → proof → no
  objection → settle (full refund, no jury).
- **Challenge #4 — declined:** create → decline (full refund).
- **Empty-pool probe:** creating on pool 999999 (no members) was
  rejected `PoolTooSmall` (#9) in simulation before seeding — no tx
  sent, no funds locked (recorded in `deployments/testnet.json`).
- **Real case, settled — challenge #5** (code `3U6F`): 100 testnet
  XLM + 10 XLM fee deposit, beneficiary Daisy (demo identity),
  recreated 2026-12-25 after the empty-pool redeploy; Daisy
  re-accepted 2026-12-25 11:45 KST. Proof submitted 2026-12-26
  18:00 KST ([proof](https://stellar.expert/explorer/testnet/tx/eee4aea5538af52cfad0e55155d6accdcc4d6528bd43e13e9b340028203c7cb0));
  no objection within the 6h window, so it settled by default pass
  2026-12-27 00:06 KST ([settle](https://stellar.expert/explorer/testnet/tx/25204662b5333406378187157e821ef792387cc118086abb740a9106e885a00b)) —
  full 110 XLM refunded, no jury, no jury fee. DoraHacks project:
  https://dorahacks.io/build/56658 See [`real-case-kit.md`](real-case-kit.md).

## 8. Reviewer checklist

Suggested order and invariants to check:

1. **`contracts/proof-or-pay/src/lib.rs`** — the whole protocol is one file.
   - Funds conservation: contract inflows = bonds + stakes + fee deposits;
     outflows only in `settle` (stake to winner/beneficiary, refunds
     on expiry/no-votes, reward pool to majority, no-votes slashes to
     challenger). Is there any path that pays out twice or strands funds
     besides bonded principal (§6.3)?
   - Auth: every state-changing function that spends someone's money has
     `require_auth` on that someone; permissionless `settle` only advances the state machine; accept/decline/object are beneficiary-only.
   - State machine: no proof before acceptance; jury only via objection
     inside the window; default-pass only after it; `DECIDED` is final
     and immediately settleable; terminal states cannot re-settle.
   - Commit–reveal binding: `sha256(vote_byte ‖ salt ‖ juror_address_xdr ‖
     challenge_id_be64)` checked exactly; commits close at
     `commit_deadline` (= assignment + `commit_window_secs`), reveal is
     locked (`TooEarly`) until all 3 commit or that deadline passes,
     reveals close at `reveal_deadline` (= `commit_deadline` +
     `reveal_window_secs`), and reveal-deadline settlement cannot stall.
   - Parameter caps: fee ≤ stake and ≤ 10,000 XLM; duration ≤ 365d;
     accept ≤ 30d; objection/commit/reveal windows 60s–7d; error codes 15–17
     retired, all other codes unchanged.
   - Draw: same pool only, challenger + beneficiary excluded, without
     replacement, weight = current bond.
2. **`contracts/proof-or-pay/src/test.rs`** — run `cargo test`; check the
   assertions match the economics in §5 (especially slash math and fee
   refund), and note the uncovered areas listed in §7.
3. **`scripts/ai-juror.mjs`** — confirm the judging rule is exactly as
   labelled (code present + hash match) and that it bonds/votes through the
   same contract entry points as humans.
4. **`deployments/testnet.json`** — spot-check hashes on stellar.expert
   against the four loops in §7; confirm contract ID matches README/demo.
5. **`frontend/src/`** (`main.ts`, `stellar.ts`, `config.ts`) — demo
   accounts are generated client-side and Friendbot-funded; contract ID in
   config matches the deployed contract; no secret keys are shipped (demo
   keys are throwaway testnet keys created in the visitor's browser).
6. **README vs code** — README is the pitch version; this document is the
   precise version. Where they differ in precision, §5/§6 here describe the
   code as-is.
