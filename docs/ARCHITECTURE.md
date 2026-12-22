# Proof or Pay — Architecture & Review Guide

This document is written for reviewers (human or AI) who want to verify what
is actually implemented, where, and what is deliberately out of scope. Every
claim below is traceable to code in this repo; known gaps are listed in
[Security assumptions & known limitations](#security-assumptions--known-limitations)
rather than hidden.

- Live demo: https://jiangonemm.github.io/proof-or-pay/
- Contract (Stellar testnet):
  [`CDB2CTNBQPD5OTLYRHYECXTIDGQIFVFCB2PZ2BN2TVOF7WKFSA2SURK2`](https://stellar.expert/explorer/testnet/contract/CDB2CTNBQPD5OTLYRHYECXTIDGQIFVFCB2PZ2BN2TVOF7WKFSA2SURK2)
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

1. **Join a pool.** Verifier pools are isolated on-chain by `pool_id`: a
   verifier bonds XLM via `register_verifier(verifier, pool_id, …)` into one
   pool (calling again tops up; minimum bond 1 XLM). Bond size is the draw
   weight and the slashable collateral. The browser demo generates a random
   `pool_id` per visitor and seeds 8 jurors into it, so a visitor's jury can
   only ever be drawn from accounts whose keys that browser holds — visitors
   cannot stall each other.
2. **Commit.** `create_challenge` locks `stake + fee` in the contract, where
   `fee` is a **fixed verification fee prepaid by the challenger** (not a
   percentage — a % of a small stake would never pay three jurors; minimum
   1 XLM enforced on-chain, demo uses 2 XLM). The challenge names its
   `pool_id` and a `vote_window_secs`. The contract issues a random
   4-character code (alphabet excludes look-alikes `I/L/O/0/1`) and sets
   `deadline = now + duration_secs`.
3. **Prove.** Before the deadline the challenger calls `submit_proof` with a
   proof URI, its sha256 hash, and the system code. Wrong code → `BadCode`;
   late → `DeadlinePassed`. The code must also be *in* the proof itself
   (handwritten in frame, spoken, embedded in the post) — jurors check that;
   the contract only checks the quoted code matches. Old photos are
   worthless because yesterday's code differs.
4. **Draw.** Anyone may call `assign_jury` once proof is in. Requires the
   challenge's pool size ≥ `MIN_POOL = 5`; draws `JURY_SIZE = 3` jurors
   **stake-weighted, without replacement**, always excluding both the
   challenger and the beneficiary. Sets
   `vote_deadline = now + vote_window_secs`.
5. **Judge blind (commit–reveal).** Each juror commits
   `sha256(vote_byte ‖ salt ‖ juror_address_xdr ‖ challenge_id_be64)`
   (`vote_byte` = `1` pass / `0` fail; address XDR is the ScVal encoding of
   the juror `Address`; challenge id is 8-byte big-endian), then reveals
   vote + salt. The commitment is bound to juror and challenge, so a copied
   hash cannot be revealed by anyone else, and nobody can flip after seeing
   others (`BadReveal`). Commit and reveal both close at `vote_deadline`.
   When **all** jurors have revealed, majority decides
   (`approvals * 2 > jury.len()`, i.e. 2/3 in round 1, 4/7 on appeal),
   status → `DECIDED`, appeal window opens. If the deadline passes first,
   settlement proceeds on the revealed votes (§2.7) — a silent juror can no
   longer stall the challenge.
6. **Appeal (optional, once).** The losing side only (challenger on FAIL,
   beneficiary on PASS) may call `appeal` within `appeal_window_secs`,
   paying an `appeal_fee` that funds a fresh **7-juror** round drawn the
   same way from the same pool (challenger and beneficiary excluded;
   round-1 jurors may be re-drawn; a new `vote_deadline` is set).
   Commit/reveal boxes are wiped and voting repeats. Round 2 settles
   immediately after decision; there is no second appeal.
7. **Settle.** Anyone may call `settle`:
   - *Timeout path* (`OPEN` and past deadline): stake → beneficiary, fee
     refunded to challenger (no jury worked), status `EXPIRED_PAID`.
   - *Decided path* (round 1 only after appeal window closes): stake →
     challenger on PASS, beneficiary on FAIL. Reward pool =
     `fee + slashed bonds (+ appeal_fee in round 2)`, split **equally among
     majority jurors** (division remainder goes to the first majority juror,
     no dust stranded). Minority jurors are slashed **5% of bond**
     (`SLASH_BPS = 500`), redistributed into that pool. Reputation:
     majority `+1`, minority `−2`; `cases`/`correct` counters update.
   - *Vote-deadline path* (`JURY_ASSIGNED` and past `vote_deadline`, anyone
     may call): with ≥1 revealed vote, the revealed majority decides (tie →
     FAIL; the challenger bears the burden of proof) and settlement proceeds
     as the decided path, with minority **and** non-committing /
     non-revealing jurors slashed 5% and reputation `−2`. With **zero**
     revealed votes, the challenger is refunded `stake + fee` (round 2 also
     refunds `appeal_fee` to the appellant), all jurors are slashed 5% /
     reputation `−2`, and the slashed total is paid to the challenger;
     outcome is recorded as PASS (refund semantics).
8. **Timeout = automatic payout.** No proof by the deadline needs no
   accuser: `settle` after the deadline pays the beneficiary. This is the
   core enforcement property.

## 3. Tech stack

| Layer | Implementation |
|---|---|
| Contract | Soroban (Rust, `soroban-sdk 30`, `sha2 0.10`), single contract `contracts/proof-or-pay/src/lib.rs`, `#![no_std]`, release profile `opt-level=z`, overflow checks on |
| Network / asset | Stellar **testnet**, native XLM via its Stellar Asset Contract; contract holds all stakes/bonds/fees |
| Frontend | Vite 6 + TypeScript (`frontend/`), `@stellar/stellar-sdk ^17.5.0`; challenger/juror dual view; demo accounts generated in-browser + Friendbot-funded, no wallet/seed phrase for judges; every step links its tx hash to stellar.expert |
| Scripts | Node ESM (`scripts/`), `@stellar/stellar-sdk ^17.5.0`: `deploy-and-demo.mjs` (deploy + run on-chain loops), `ai-juror.mjs` (SENTINEL-7 agent juror), `ai-juror-demo.mjs` (challenge #3 driver), `lib.mjs` (shared tx helpers) |
| Hosting | GitHub Pages from `gh-pages` branch (built `frontend/dist`); frontend changes need a rebuild + push of that branch, no auto-deploy |
| Tests | Soroban testutils unit tests in `contracts/proof-or-pay/src/test.rs` (15 tests, §7) |

Note on deployment: contract upload needed a fee-bump wrapper (code rent
pushed the resource fee past the u32 fee field, CAP-66 territory), and the
Stellar CLI could not reach RPC from the build environment, so deployment
runs through the Node SDK (`scripts/deploy-and-demo.mjs`) and is reproducible
from there.

## 4. Contract function reference

All in `contracts/proof-or-pay/src/lib.rs`. `require_auth` = the named
address must sign. Errors are the `Error` enum (codes 1–21) in the same file.

| Function | Caller / auth | Responsibility & checks |
|---|---|---|
| `initialize(admin, token)` | anyone, once | Stores admin + token (XLM SAC) addresses, zeroes challenge counter. Second call → `AlreadyInitialized`. Note: `admin` is stored but never used for authorization anywhere (no admin powers exist), and the first caller wins — deploy scripts call it immediately. |
| `register_verifier(verifier, pool_id, stake_amount, kind)` | verifier (`require_auth`) | Transfers bond into contract under `(pool_id, verifier)`; creates verifier record (`reputation 0, cases 0, correct 0`) or tops up existing bond and updates `kind`. Requires `stake_amount ≥ MIN_BOND` (1 XLM) and `kind ≤ 1` (`InvalidKind`). No unbond/withdraw function (see §6). |
| `create_challenge(challenger, beneficiary, pool_id, goal, stake, fee, duration_secs, appeal_window_secs, vote_window_secs) → id` | challenger (`require_auth`) | Locks `stake + fee`; requires `stake > 0`, `fee ≥ MIN_FEE` (1 XLM), `duration_secs > 0`, `vote_window_secs > 0`, `beneficiary ≠ challenger` (`InvalidParty`); issues system code; sets deadline; status `OPEN`, round 1. IDs are sequential from 1. |
| `submit_proof(challenger, challenge_id, proof_hash, proof_uri, code)` | challenger (`require_auth`, must match) | Only from `OPEN`, only before deadline, only with the exact system code. Anchors hash + URI; status → `PROOF_SUBMITTED`. Hash is not checked against the URI on-chain (jurors verify off-chain). |
| `assign_jury(challenge_id) → jury` | anyone | Only from `PROOF_SUBMITTED`; the challenge's pool list must be ≥ 5 and post-exclusion candidates ≥ 3 (`PoolTooSmall`); stake-weighted draw of 3 excluding challenger and beneficiary; sets `vote_deadline`; status → `JURY_ASSIGNED`. |
| `commit_vote(verifier, challenge_id, commit_hash)` | juror (`require_auth`, must be in jury) | Stores the bound commitment hash (§2.5); one commit per juror (`AlreadyCommitted`); only in `JURY_ASSIGNED` and before `vote_deadline` (`DeadlinePassed`). |
| `reveal_vote(verifier, challenge_id, vote, salt)` | juror (`require_auth`, must be in jury) | Re-hashes vote+salt+address+challenge id, must equal commitment (`BadReveal`); one reveal per juror; before `vote_deadline`. When all jurors revealed: majority outcome set, status → `DECIDED`, `decided_at` recorded. |
| `appeal(appellant, challenge_id, appeal_fee) → jury` | losing party only (`require_auth`) | Only from `DECIDED`, round 1, inside appeal window; draws 7 jurors first (challenger + beneficiary excluded; no fee taken if the pool cannot field 7), then locks `appeal_fee > 0`; records `appellant`; new `vote_deadline`; wipes commits/reveals; round → 2, status → `JURY_ASSIGNED`. Appeal fee is **not** refunded on a win — it joins the reward pool for the appeal jury's majority. |
| `settle(challenge_id) → outcome` | anyone | Timeout, decided, or vote-deadline paths as in §2.7; round-1 decided challenges revert `TooEarly` until appeal window closes; `JURY_ASSIGNED` before `vote_deadline` reverts `TooEarly`. Pays stake/refund, splits reward pool, slashes minority/non-voters, updates reputation. Terminal: `SETTLED` / `EXPIRED_PAID`. |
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
| Jury size / appeal jury | 3 / 7 | `JURY_SIZE`, `APPEAL_JURY_SIZE` |
| Minimum pool to draw | 5 verifiers in the challenge's pool list | `MIN_POOL` |
| Slash | 5% of bond (`SLASH_BPS = 500`), to majority pool | `settle` |
| Reputation | majority +1, minority −2 (does **not** affect draw weight — weight is bond only) | `settle` |
| Verification fee | Fixed amount chosen by challenger, prepaid; contract enforces `fee ≥ MIN_FEE` = 1 XLM (10,000,000 stroops); demo challenges use 2 XLM | `create_challenge` |
| Minimum bond | 1 XLM per `register_verifier` call (including top-ups) | `MIN_BOND` |
| Vote window | Per challenge (`vote_window_secs`); frontend demo 600s, scripts 3600s | `create_challenge` |
| Appeal fee | Chosen by appellant, `> 0`, paid into reward pool either way | `appeal` |
| Reward split | Equal shares among majority; integer-division remainder to first majority juror | `settle` |
| Demo bonds | AI juror SENTINEL-7: 80 XLM; humans: 20 XLM each (on-chain pool); frontend demo pool: 7 humans × 20 XLM + AI × 50 XLM in a per-visitor pool, so the 7-juror appeal can run even with the beneficiary excluded | `deployments/testnet.json`, `frontend/` |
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
2. **Vote deadline exists; appeal overlap remains.** Commit/reveal close at
   `vote_deadline`; after it anyone can settle on revealed votes, and a
   zero-vote round refunds the challenger (§2.7), so funds cannot stall in
   `JURY_ASSIGNED`. The window length is chosen by the challenger — a very
   long window delays that protection.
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
6. **Appeal jury may overlap round 1.** Both interested parties
   (challenger and beneficiary) are excluded from every draw, but round-1
   jurors may be re-drawn on appeal. Excluding prior jurors is a mainnet
   refinement.
7. **Cold start is seeded; demo pool is private, production pool is
   public.** On-chain pool = 4 humans + 1 AI agent created by the demo
   flow; the frontend seeds a per-visitor private pool (7 simulated
   humans + 1 rule-based AI agent, labelled in the UI) so judges never
   wait on strangers. A private pool's owner could judge their own proof
   with alt accounts — that is precisely what the production design (one
   public pool of bonded strangers + agents, challenger/beneficiary
   excluded from draws) prevents. No organic pool exists yet.
8. **Juror economics are not yet viable at demo parameters.** Measured
   juror-side testnet transaction costs ≈ 17.6–18.5 XLM per juror across
   the flow vs 2–6 XLM total verification fees in the demo: jurors net
   lose today. The payout mechanism (fee + 5% slashes + appeal fee,
   split among majority jurors) is implemented; viable pricing needs
   higher fees and/or cheaper invocations.
9. **Parameter validation is basic.** Enforced: `fee ≥ 1 XLM`,
   bond `≥ 1 XLM` per registration, `beneficiary ≠ challenger`,
   `kind ≤ 1`, `vote_window_secs > 0`. Not enforced: appeal window can be 0
   (appeal effectively impossible, settle immediate), goal text is free-form,
   pool_id is permissionless (anyone can create/join any pool — isolation is
   by convention of choosing an unguessable id, as the demo does). Sybil
   resistance = bond cost + stake weighting only.
10. **Testnet only, test XLM.** No real funds, no KYC, demo keys generated
   locally/in-browser and Friendbot-funded; `.env` secrets are gitignored
   and never committed.
11. **No admin powers.** `admin` is stored at initialize and never checked;
    there is no pause/upgrade/withdraw path. (Also a limitation: no way to
    rescue bonded funds, cf. #3.)

## 7. Tests & on-chain evidence

### Unit tests (15) — `contracts/proof-or-pay/src/test.rs`

Run with:

```bash
cargo test          # from repo root; workspace member is contracts/proof-or-pay
```

Setup mints a test SAC token, registers pool 42 (first verifier is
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
| `pool_isolation` | Two pools never draw each other's verifiers; undersized pool cannot assign; cross-pool `get_verifier` errors |
| `non_reveal_deadline_settles` | 1 reveals PASS, 1 commits-only, 1 silent; commit/reveal after deadline rejected; settle succeeds, non-voters slashed, majority paid, stake returned |
| `deadline_tie_fails` | Revealed tie at deadline → FAIL |
| `no_votes_refunds_challenger` | Zero votes by deadline → stake+fee refunded, all jurors slashed to challenger |
| `appeal_no_votes_refunds_appellant` | Appeal round zero votes → stake+fee+appeal_fee refunded plus juror slashes |
| `copied_commit_hash_rejected` | Juror B copies juror A's commitment; B revealing with A's vote+salt fails (hash binds address) |
| `beneficiary_excluded_from_jury` | Beneficiary registered in a 5-person pool is never drawn |
| `invalid_parameters_rejected` | Fee/bond below 1 XLM, beneficiary = challenger, kind = 2, vote_window = 0 all revert; exactly 1 XLM bond accepted |

Not covered by unit tests (reviewers: gaps to note): appeal by beneficiary
after PASS, appeal window expiry, top-up bonding, draw-weight distribution.

### On-chain loops (Stellar testnet)

Contract `CDB2CTNBQPD5OTLYRHYECXTIDGQIFVFCB2PZ2BN2TVOF7WKFSA2SURK2` (pool_id 1 for the seeded demo pool).
Full hash list in [`deployments/testnet.json`](../deployments/testnet.json);
explorer pattern: `https://stellar.expert/explorer/testnet/tx/<hash>`.

- **Pool seeding:** SENTINEL-7 bonds 80 XLM
  (`cf98341e…`), 4 humans bond 20 XLM each.
- **Challenge #1 — full loop, 2–1 PASS** (AI juror drawn):
  create `0cf70cf0…` → proof (code `NQJ6`)
  `6fa50572…` → draw jury `653f2aaa…` →
  3 commits + 3 reveals → settle `7cc3b9f5…`
  (stake returned, fee to majority, minority slashed).
- **Challenge #2 — timeout auto-payout:** create `ba7c4570…`
  → no proof → settle expired `4c0c4c1c…`
  (stake to beneficiary, fee refunded).
- **Challenge #3 — AI juror standalone:** create `7ee5f7d7…` →
  proof `d287b477…` → draw `94410274…` →
  SENTINEL-7 script judges, commits `2dfbb76c…`, reveals
  `25cdb294…` → settle `df278912…`
  (agent in majority, earned fee share).

Appeal round is covered by unit test only; it has not been run on-chain
(the seeded on-chain pool of 5 is below the 7 needed — the frontend demo
pool of 8 exists for that).

## 8. Reviewer checklist

Suggested order and invariants to check:

1. **`contracts/proof-or-pay/src/lib.rs`** — the whole protocol is one file.
   - Funds conservation: contract inflows = bonds + stakes + fees + appeal
     fees; outflows only in `settle` (stake to winner/beneficiary, refunds
     on expiry/no-votes, reward pool to majority, no-votes slashes to
     challenger). Is there any path that pays out twice or strands funds
     besides bonded principal (§6.3)?
   - Auth: every state-changing function that spends someone's money has
     `require_auth` on that someone; permissionless functions
     (`assign_jury`, `settle`) only advance the state machine.
   - State machine: no transition skips proof/jury/decision; terminal
     states cannot re-settle; appeal only once, only loser, only in window.
   - Commit–reveal binding: `sha256(vote_byte ‖ salt ‖ juror_address_xdr ‖
     challenge_id_be64)` checked exactly; commits/reveals wiped on appeal so
     round-1 votes can't leak into round 2; commit/reveal close at
     `vote_deadline` and deadline settlement cannot stall.
   - Draw: same pool only, challenger + beneficiary excluded, without
     replacement, weight = current bond.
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
   precise version. Where they differ in precision, §5/§6 here describe the
   code as-is.
