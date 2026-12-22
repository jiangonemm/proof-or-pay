# Proof or Pay — Architecture & Review Guide

This document is written for reviewers (human or AI) who want to verify what
is actually implemented, where, and what is deliberately out of scope. Every
claim below is traceable to code in this repo; known gaps are listed in
[Security assumptions & known limitations](#security-assumptions--known-limitations)
rather than hidden.

- Live demo: https://jiangonemm.github.io/proof-or-pay/
- Contract (Stellar testnet):
  [`CCKP2UYGTERGPQDIMIF66ZFSRJXZM76CCWNKXIZTI4ELI3HZID5Z26DR`](https://stellar.expert/explorer/testnet/contract/CCKP2UYGTERGPQDIMIF66ZFSRJXZM76CCWNKXIZTI4ELI3HZID5Z26DR)
- All demo transaction hashes: [`deployments/testnet.json`](../deployments/testnet.json)

## 1. Concept / positioning

**Proof or Pay is a verification network for real-world behavior.** The first
application is the *commitment stake*: a challenger locks XLM on a goal
("post an AI video every day for 7 days", "gym at 6am"), submits proof that
contains a system-issued code, and a randomly drawn jury decides whether the
proof holds. Pass → stake returns. Fail, or submit nothing by the deadline →
stake pays out to a beneficiary automatically. Nobody has to chase anybody.

Design choices that define the product:

- **No platform judge, no AI pre-screen.** The platform only issues the daily
  code, anchors the proof hash, draws the jury, and settles by vote.
- **Jurors bring their own tech.** Humans and AI agents sit in the same
  verifier pool through the same entry point (`register_verifier` + bond;
  `kind` is only a label: `0` human, `1` AI agent). A human eyeballs the
  photo, an agent runs a vision model or a script — accuracy is enforced by
  bond slashing, not by the platform prescribing a method.
- **Wording is "commitment stake", not betting.** The challenger stakes on
  their own behavior; there is no counterparty market or odds.

### Differentiation vs Kleros (and vs generic escrow)

Bonded jurors, random draw, blind voting and appeal expansion are proven
mechanics — Kleros has run them since 2018. This project does **not** claim
to invent them. The difference is the corner of the design space:

| | Kleros-style courts | Proof or Pay |
|---|---|---|
| Case size / frequency | Large, rare disputes | Small, daily proofs |
| Decision latency | Days–weeks | Hours (one proof a day) |
| Anti-replay for real-world proof | N/A (documents) | System-issued daily code must appear in proof |
| Who judges | Human jurors | Humans **and AI agents** in one pool, own tech |
| Fee economics | % of a large dispute | Fixed small fee prepaid; viable on Stellar's low fees |

Generic escrow (lock funds, release on condition) is trivial and crowded;
the reusable asset here is the jury pool + verification flow, which other
use cases (group buys, second-hand inspection, creator deliverables) could
plug into later. Only the commitment-stake application is built.

## 2. Mechanism, end to end

State machine (`status` in `contracts/proof-or-pay/src/lib.rs`):
`OPEN (0) → PROOF_SUBMITTED (1) → JURY_ASSIGNED (2) → DECIDED (3) → SETTLED (4)`,
or `OPEN → EXPIRED_PAID (5)` on timeout. `outcome`: `0` undecided, `1` pass,
`2` fail. `round`: `1` first jury, `2` appeal jury.

1. **Join the pool.** A verifier bonds XLM via `register_verifier` (calling
   again tops up). Bond size is the draw weight and the slashable collateral.
2. **Commit.** `create_challenge` locks `stake + fee` in the contract, where
   `fee` is a **fixed verification fee prepaid by the challenger** (not a
   percentage — a % of a small stake would never pay three jurors; the demo
   uses ~2 XLM, see §5 for what the contract does/doesn't enforce). The
   contract issues a random 4-character code (alphabet excludes look-alikes
   `I/L/O/0/1`) and sets `deadline = now + duration_secs`.
3. **Prove.** Before the deadline the challenger calls `submit_proof` with a
   proof URI, its sha256 hash, and the system code. Wrong code → `BadCode`;
   late → `DeadlinePassed`. The code must also be *in* the proof itself
   (handwritten in frame, spoken, embedded in the post) — jurors check that;
   the contract only checks the quoted code matches. Old photos are
   worthless because yesterday's code differs.
4. **Draw.** Anyone may call `assign_jury` once proof is in. Requires pool
   size ≥ `MIN_POOL = 5`; draws `JURY_SIZE = 3` jurors **stake-weighted,
   without replacement**, always excluding the challenger.
5. **Judge blind (commit–reveal).** Each juror commits
   `sha256(vote_byte ‖ salt)` (`vote_byte` = `1` pass / `0` fail), then
   reveals vote + salt. The contract re-hashes and rejects mismatches
   (`BadReveal`), so no juror can copy or flip after seeing others. When
   **all** jurors have revealed, majority decides (`approvals * 2 > jury.len()`,
   i.e. 2/3 in round 1, 4/7 on appeal), status → `DECIDED`, appeal window
   opens. (Consequence: a juror who never reveals blocks decision — see §6.)
6. **Appeal (optional, once).** The losing side only (challenger on FAIL,
   beneficiary on PASS) may call `appeal` within `appeal_window_secs`,
   paying an `appeal_fee` that funds a fresh **7-juror** round drawn the
   same way (challenger still excluded; round-1 jurors may be re-drawn).
   Commit/reveal boxes are wiped and voting repeats. Round 2 settles
   immediately after decision; there is no second appeal.
7. **Settle.** Anyone may call `settle`:
   - *Timeout path* (`OPEN` and past deadline): stake → beneficiary, fee
     refunded to challenger (no jury worked), status `EXPIRED_PAID`.
   - *Decided path* (round 1 only after appeal window closes): stake →
     challenger on PASS, beneficiary on FAIL. Reward pool =
     `fee + slashed bonds (+ appeal_fee in round 2)`, split **equally among
     majority jurors**. Minority jurors are slashed **5% of bond**
     (`SLASH_BPS = 500`), redistributed into that pool. Reputation:
     majority `+1`, minority `−2`; `cases`/`correct` counters update.
8. **Timeout = automatic payout.** No proof by the deadline needs no
   accuser: `settle` after the deadline pays the beneficiary. This is the
   core enforcement property.

## 3. Tech stack

| Layer | Implementation |
|---|---|
| Contract | Soroban (Rust, `soroban-sdk 30`, `sha2 0.10`), single contract `contracts/proof-or-pay/src/lib.rs`, `#![no_std]`, release profile `opt-level=z`, overflow checks on |
| Network / asset | Stellar **testnet**, native XLM via its Stellar Asset Contract; contract holds all stakes/bonds/fees |
| Frontend | Vite 6 + TypeScript (`frontend/`), `@stellar/stellar-sdk ^13.3.0`; challenger/juror dual view; demo accounts generated in-browser + Friendbot-funded, no wallet/seed phrase for judges; every step links its tx hash to stellar.expert |
| Scripts | Node ESM (`scripts/`), `@stellar/stellar-sdk ^17.5.0`: `deploy-and-demo.mjs` (deploy + run on-chain loops), `ai-juror.mjs` (SENTINEL-7 agent juror), `lib.mjs` (shared tx helpers) |
| Hosting | GitHub Pages from `gh-pages` branch (built `frontend/dist`); frontend changes need a rebuild + push of that branch, no auto-deploy |
| Tests | Soroban testutils unit tests in `contracts/proof-or-pay/src/test.rs` (7 tests, §7) |

Note on deployment: contract upload needed a fee-bump wrapper (code rent
pushed the resource fee past the u32 fee field, CAP-66 territory), and the
Stellar CLI could not reach RPC from the build environment, so deployment
runs through the Node SDK (`scripts/deploy-and-demo.mjs`) and is reproducible
from there.

## 4. Contract function reference

All in `contracts/proof-or-pay/src/lib.rs`. `require_auth` = the named
address must sign. Errors are the `Error` enum (codes 1–19) in the same file.

| Function | Caller / auth | Responsibility & checks |
|---|---|---|
| `initialize(admin, token)` | anyone, once | Stores admin + token (XLM SAC) addresses, zeroes challenge counter. Second call → `AlreadyInitialized`. Note: `admin` is stored but never used for authorization anywhere (no admin powers exist), and the first caller wins — deploy scripts call it immediately. |
| `register_verifier(verifier, stake_amount, kind)` | verifier (`require_auth`) | Transfers bond into contract; creates verifier record (`reputation 0, cases 0, correct 0`) or tops up existing bond and updates `kind`. `stake_amount ≤ 0` → `InvalidAmount`. No minimum bond, no unbond/withdraw function (see §6). |
| `create_challenge(challenger, beneficiary, goal, stake, fee, duration_secs, appeal_window_secs) → id` | challenger (`require_auth`) | Locks `stake + fee`; requires `stake > 0`, `fee ≥ 0`, `duration_secs > 0`; issues system code; sets deadline; status `OPEN`, round 1. IDs are sequential from 1. |
| `submit_proof(challenger, challenge_id, proof_hash, proof_uri, code)` | challenger (`require_auth`, must match) | Only from `OPEN`, only before deadline, only with the exact system code. Anchors hash + URI; status → `PROOF_SUBMITTED`. Hash is not checked against the URI on-chain (jurors verify off-chain). |
| `assign_jury(challenge_id) → jury` | anyone | Only from `PROOF_SUBMITTED`; pool list must be ≥ 5 (`PoolTooSmall`); stake-weighted draw of 3 excluding challenger; status → `JURY_ASSIGNED`. |
| `commit_vote(verifier, challenge_id, commit_hash)` | juror (`require_auth`, must be in jury) | Stores `sha256(vote_byte ‖ salt)`; one commit per juror (`AlreadyCommitted`); only in `JURY_ASSIGNED`. |
| `reveal_vote(verifier, challenge_id, vote, salt)` | juror (`require_auth`, must be in jury) | Re-hashes vote+salt, must equal commitment (`BadReveal`); one reveal per juror. When all jurors revealed: majority outcome set, status → `DECIDED`, `decided_at` recorded. |
| `appeal(appellant, challenge_id, appeal_fee) → jury` | losing party only (`require_auth`) | Only from `DECIDED`, round 1, inside appeal window; locks `appeal_fee > 0`; draws 7 jurors (challenger excluded); wipes commits/reveals; round → 2, status → `JURY_ASSIGNED`. Appeal fee is **not** refunded on a win — it joins the reward pool for the appeal jury's majority. |
| `settle(challenge_id) → outcome` | anyone | Timeout path or decided path as in §2.7; round-1 decided challenges revert `TooEarly` until appeal window closes. Pays stake, splits reward pool, slashes minority, updates reputation. Terminal: `SETTLED` / `EXPIRED_PAID`. |
| `get_challenge(id)`, `challenge_count()`, `get_verifiers()`, `get_verifier(addr)` | views | Read-only accessors used by frontend/scripts. |

Internal helpers worth reviewing: `issue_code` (4-char code from PRNG),
`draw_jury` (stake-weighted sampling without replacement; candidates need
`stake > 0`; challenger excluded), `save_challenge` / `save_verifier`
(persistent storage with TTL extension 100k/200k ledgers).

Storage keys (`DataKey`): `Admin`, `Token`, `ChallengeCount` (instance);
`Challenge(id)`, `Verifier(addr)`, `VerifierList`, `Commits(id)`,
`Reveals(id)` (persistent).

## 5. Economic parameters (as coded)

| Parameter | Value | Where |
|---|---|---|
| Jury size / appeal jury | 3 / 7 | `JURY_SIZE`, `APPEAL_JURY_SIZE` |
| Minimum pool to draw | 5 verifiers in list | `MIN_POOL` |
| Slash | 5% of bond (`SLASH_BPS = 500`), to majority pool | `settle` |
| Reputation | majority +1, minority −2 (does **not** affect draw weight — weight is bond only) | `settle` |
| Verification fee | Fixed amount chosen by challenger, prepaid; contract accepts any `fee ≥ 0` (README's "1–3 XLM range" is a product guideline/demo value, **not** enforced on-chain; demo challenges used 2 XLM, frontend default differs) | `create_challenge` |
| Appeal fee | Chosen by appellant, `> 0`, paid into reward pool either way | `appeal` |
| Reward split | Equal shares among majority; integer-division remainder (dust) stays in contract | `settle` |
| Demo bonds | AI juror SENTINEL-7: 80 XLM; humans: 20 XLM each (on-chain pool); frontend demo pool: 8 jurors so the 7-juror appeal can run | `deployments/testnet.json`, `frontend/` |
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
2. **No reveal deadline.** Decision requires *all* jurors to reveal; a juror
   who commits and never reveals (or never commits) stalls the challenge in
   `JURY_ASSIGNED` indefinitely — there is no timeout/settle path from that
   state, so the "non-revealing jurors are slashed" rule in `settle` is
   currently unreachable. This is the most important known liveness gap; a
   mainnet version needs commit/reveal deadlines with default outcomes.
3. **Bonds cannot be withdrawn.** There is no unbond/deregister function;
   bonded XLM (minus slashes, which only adjust internal accounting and move
   to the reward pool at settle) stays in the contract. Fine for testnet
   demo accounts, unacceptable for mainnet.
4. **Proof files live off-chain.** Only hash + URI are anchored. Jurors fetch
   the proof themselves; availability/privacy of the original is off-chain.
   Demo proof URIs are placeholders (`example.com/...`) with the code
   embedded in the URI string.
5. **AI juror is rule-based, labelled as such.** `scripts/ai-juror.mjs`
   votes PASS iff the system code appears in the proof URI/content **and**
   `sha256(proof_uri)` equals the on-chain hash. No vision model. Swapping
   one in is the agent operator's choice — that is the design point.
6. **Appeal jury may overlap round 1**, and only the challenger is excluded
   from draws — the beneficiary (who profits on FAIL) is not excluded if
   they are in the pool. Excluding prior jurors and both interested parties
   is a mainnet refinement.
7. **Cold start is seeded.** On-chain pool = 4 humans + 1 AI agent created
   by the demo flow; frontend demo seeds 8 jurors. No organic pool exists yet.
8. **Parameter validation is minimal.** `fee` can be 0, `beneficiary` can
   equal `challenger`, `kind` accepts any `u32`, no minimum bond, appeal
   window can be 0 (then appeal is effectively impossible and settle is
   immediate). Sybil resistance = bond cost + stake weighting only.
9. **Testnet only, test XLM.** No real funds, no KYC, demo keys generated
   locally/in-browser and Friendbot-funded; `.env` secrets are gitignored
   and never committed.
10. **No admin powers.** `admin` is stored at initialize and never checked;
    there is no pause/upgrade/withdraw path. (Also a limitation: no way to
    rescue funds from a stalled challenge, cf. #2/#3.)

## 7. Tests & on-chain evidence

### Unit tests (7) — `contracts/proof-or-pay/src/test.rs`

Run with:

```bash
cargo test          # from repo root; workspace member is contracts/proof-or-pay
```

Setup mints a test SAC token, registers a pool (first verifier is
`KIND_AI_AGENT`, rest human, 50 XLM bond each), challenge = 20 XLM stake +
2 XLM fee, 60s appeal window.

| Test | Covers |
|---|---|
| `full_loop_pass_returns_stake_and_pays_jury` | Happy path 2–1 PASS; jury excludes challenger; settle blocked during appeal window; stake returned (only fee spent); minority slashed exactly 5% and reputation −2; majority balance increased |
| `fail_outcome_pays_beneficiary` | 2–1 FAIL; beneficiary receives the 20 XLM stake |
| `no_proof_by_deadline_auto_pays` | Settle too early reverts; after deadline stake → beneficiary, fee refunded, status `EXPIRED_PAID` |
| `wrong_code_rejected` | Proof with wrong system code reverts (`BadCode`) |
| `pool_too_small_blocks_jury` | Pool of 4 < `MIN_POOL` 5 → `assign_jury` reverts |
| `bad_reveal_rejected_and_non_juror_blocked` | Revealing opposite vote fails hash check; pool member not drawn cannot commit |
| `appeal_to_seven_jurors_can_flip_outcome` | 0–3 FAIL → challenger appeals (3 XLM fee) → 7-juror round 4–3 PASS flips outcome; settles immediately; second appeal reverts |

Not covered by unit tests (reviewers: gaps to note): non-reveal stall (§6.2),
appeal by beneficiary after PASS, appeal window expiry, top-up bonding,
zero-fee challenge, draw-weight distribution.

### On-chain loops (Stellar testnet)

Contract `CCKP2UYGTERGPQDIMIF66ZFSRJXZM76CCWNKXIZTI4ELI3HZID5Z26DR`.
Full hash list in [`deployments/testnet.json`](../deployments/testnet.json);
explorer pattern: `https://stellar.expert/explorer/testnet/tx/<hash>`.

- **Pool seeding:** SENTINEL-7 bonds 80 XLM
  (`9bef46b8…`), 4 humans bond 20 XLM each.
- **Challenge #1 — full loop, 2–1 PASS** (AI juror drawn):
  create `c9f46066…` → proof (code `3GAF`) `b7a2caa7…` → draw jury
  `15955b23…` → 3 commits + 3 reveals → settle `e8373c9e…`
  (stake returned, fee to majority, minority slashed).
- **Challenge #2 — timeout auto-payout:** create `c6dfdef2…` → no proof →
  settle expired `4a484cbe…` (stake to beneficiary).
- **Challenge #3 — AI juror standalone:** create `4e3a5e4c…` → proof
  `11926ba0…` → draw `f902ff44…` → SENTINEL-7 script judges, commits
  `02232a29…`, reveals `bc94135d…` → settle `3833c61b…` (agent earned fee).

Appeal round is covered by unit test only; it has not been run on-chain
(the seeded on-chain pool of 5 is below the 7 needed — the frontend demo
pool of 8 exists for that).

## 8. Reviewer checklist

Suggested order and invariants to check:

1. **`contracts/proof-or-pay/src/lib.rs`** — the whole protocol is one file.
   - Funds conservation: contract inflows = bonds + stakes + fees + appeal
     fees; outflows only in `settle` (stake to winner/beneficiary, fee
     refund on expiry, reward pool to majority). Is there any path that
     pays out twice or strands funds besides §6.2/§6.3/dust?
   - Auth: every state-changing function that spends someone's money has
     `require_auth` on that someone; permissionless functions
     (`assign_jury`, `settle`) only advance the state machine.
   - State machine: no transition skips proof/jury/decision; terminal
     states cannot re-settle; appeal only once, only loser, only in window.
   - Commit–reveal binding: `sha256(vote_byte ‖ salt)` checked exactly;
     commits/reveals wiped on appeal so round-1 votes can't leak into round 2.
   - Draw: challenger excluded, without replacement, weight = current bond.
2. **`contracts/proof-or-pay/src/test.rs`** — run `cargo test`; check the
   assertions match the economics in §5 (especially slash math and fee
   refund), and note the uncovered areas listed in §7.
3. **`scripts/ai-juror.mjs`** — confirm the judging rule is exactly as
   labelled (code present + hash match) and that it bonds/votes through the
   same contract entry points as humans.
4. **`deployments/testnet.json`** — spot-check hashes on stellar.expert
   against the three loops in §7; confirm contract ID matches README/demo.
5. **`frontend/src/`** (`main.ts`, `stellar.ts`, `config.ts`) — demo
   accounts are generated client-side and Friendbot-funded; contract ID in
   config matches the deployed contract; no secret keys are shipped (demo
   keys are throwaway testnet keys created in the visitor's browser).
6. **README vs code** — README is the pitch version; this document is the
   precise version. Where they differ in precision (fee range, non-reveal
   slashing), §5/§6 here describe the code as-is.
