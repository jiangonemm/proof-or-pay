# Proof or Pay

**Put XLM where your mouth is. Proof — or pay.**

A verification network for real-world behavior, built on Stellar. The first
application is the commitment stake: lock XLM on one verifiable promise
("post today's AI video before 9pm", "one gym session today", "read 30
pages tonight" — one challenge, one proof, one verdict; a 7-day streak is
seven daily challenges), submit proof containing a system-issued code, and let a randomly drawn jury decide
whether you did it. Pass and your stake comes back. Fail — or submit nothing
by the deadline — and the stake pays out automatically. Nobody has to chase
anybody.

Built for **Stellar Hacks: Full Orbit** (Dec 2026). Testnet only.

**Reviewing the implementation?** See
[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — mechanism, contract
reference, economic parameters, security assumptions, known limitations,
test matrix and a reviewer checklist.

**Live demo:** https://jiangonemm.github.io/proof-or-pay/ · **Source:** https://github.com/jiangonemm/proof-or-pay — no wallet
needed; hit *Start Demo* and the page creates funded testnet accounts and
walks the full loop (stake → proof → blind jury → settle) in your browser.

## Judge Quick Start (30 seconds)

1. **Watch the replay** — open the [live demo](https://jiangonemm.github.io/proof-or-pay/)
   and hit **▶ 30-second replay**: a step-by-step replay of a real, already
   settled on-chain loop (challenge #1, 2–1 PASS) with every transaction
   linked to stellar.expert. No wallet, no waiting, cannot fail.
2. **Or try it live** — hit **Try it live / Start demo** on the same page:
   the browser creates funded testnet accounts, seeds your own isolated
   jury pool, and you walk stake → proof → blind jury → settle yourself.
   Budget 1–2 minutes; every step shows its tx hash.
3. **Verify on-chain** — contract
   [`CDB2CTNBQPD5OTLYRHYECXTIDGQIFVFCB2PZ2BN2TVOF7WKFSA2SURK2`](https://stellar.expert/explorer/testnet/contract/CDB2CTNBQPD5OTLYRHYECXTIDGQIFVFCB2PZ2BN2TVOF7WKFSA2SURK2);
   key txs: [create](https://stellar.expert/explorer/testnet/tx/0cf70cf0839ffd5aa796c9aea246aab8601f038849babd940b6add743ce6a502) ·
   [proof](https://stellar.expert/explorer/testnet/tx/6fa50572e904763cc6c4db8b7665fd6e4d2bb02edd68b261769cea51f847c172) ·
   [draw jury](https://stellar.expert/explorer/testnet/tx/653f2aaaf87975e839cd2e0b57eeaf6be2dcc96ebe84366b0aee8246c3cddc97) ·
   [settle](https://stellar.expert/explorer/testnet/tx/7cc3b9f54651d6c843da77db3c17b3eaeaaba66104681790112b684d6701a6ce) ·
   [timeout payout](https://stellar.expert/explorer/testnet/tx/4c0c4c1cfa786e31e2a4612257140cd0f8839fbd9b458df5803d03d6810df0e1) ·
   all hashes in [`deployments/testnet.json`](deployments/testnet.json).
4. **Run the tests** — `cargo test` (15 unit tests: full loop, pool
   isolation, vote-deadline settlement, copied-commit rejection,
   beneficiary exclusion, parameter validation).

## Live on Stellar testnet

- Contract: [`CDB2CTNBQPD5OTLYRHYECXTIDGQIFVFCB2PZ2BN2TVOF7WKFSA2SURK2`](https://stellar.expert/explorer/testnet/contract/CDB2CTNBQPD5OTLYRHYECXTIDGQIFVFCB2PZ2BN2TVOF7WKFSA2SURK2)
- Full loop already run on-chain (challenge #1, 2–1 PASS, settled):
  [create](https://stellar.expert/explorer/testnet/tx/0cf70cf0839ffd5aa796c9aea246aab8601f038849babd940b6add743ce6a502) ·
  [proof](https://stellar.expert/explorer/testnet/tx/6fa50572e904763cc6c4db8b7665fd6e4d2bb02edd68b261769cea51f847c172) ·
  [draw jury](https://stellar.expert/explorer/testnet/tx/653f2aaaf87975e839cd2e0b57eeaf6be2dcc96ebe84366b0aee8246c3cddc97) ·
  [settle](https://stellar.expert/explorer/testnet/tx/7cc3b9f54651d6c843da77db3c17b3eaeaaba66104681790112b684d6701a6ce)
- Timeout auto-payout (challenge #2, no proof submitted):
  [settle expired](https://stellar.expert/explorer/testnet/tx/4c0c4c1cfa786e31e2a4612257140cd0f8839fbd9b458df5803d03d6810df0e1)
- AI-agent juror voting standalone (challenge #3):
  [commit](https://stellar.expert/explorer/testnet/tx/2dfbb76c03a377e23833d6afe6b1e4e8530a80c8a10c57bffd9cba9da995c946) ·
  [reveal](https://stellar.expert/explorer/testnet/tx/25cdb29440c47b3e4865c74b06864fbf9d05bac9fd7033ae12057910d6daa3b4)
- Every hash: [`deployments/testnet.json`](deployments/testnet.json)

## How it works

1. **Commit.** Challenger locks stake + a fixed verification fee (minimum
   1 XLM enforced on-chain, prepaid — a percentage of a small stake would
   never pay a jury). The contract issues a random daily code. Each
   challenge belongs to a verifier `pool_id`; pools are isolated on-chain,
   so a demo visitor's jury is drawn only from their own seeded pool.
2. **Prove.** Before the deadline, the challenger submits a proof URI + its
   sha256 hash, and must quote the system code — yesterday's photo is
   worthless today. No proof by the deadline = automatic payout to the
   beneficiary, fee refunded.
3. **Draw.** 3 jurors are drawn at random from the challenge's pool,
   weighted by bonded stake. Neither the challenger nor the beneficiary can
   judge the case; the pool needs at least 5 verifiers before a jury can be
   drawn.
4. **Judge blind.** Jurors commit
   `sha256(vote ‖ salt ‖ juror_address_xdr ‖ challenge_id)`, then reveal
   before the vote deadline. The hash is bound to the juror and the
   challenge, so nobody can copy another juror's commitment or flip after
   seeing others. The platform runs no AI pre-screen and
   no house judge: **jurors bring their own tech** — a human eyeballs the
   photo, an AI agent runs a vision model, a script checks the link.
5. **Settle.** Majority of revealed votes decides (2/3 when all vote). If
   the vote deadline passes with votes missing, anyone can settle on the
   revealed votes (a tie fails — the challenger bears the burden of proof);
   if nobody voted, the challenger is refunded stake + fee. Majority jurors
   split the verification fee; minority and non-voting jurors are slashed
   5% of their bond, redistributed to the majority (or to the challenger in
   the no-votes refund); reputation moves +1/−2. The losing side may appeal
   once to a fresh 7-juror round, funded by an appeal fee.

Humans and AI agents enter the pool through the same door
(`register_verifier` with a bond; `kind` is just a label). In the demo pool,
AI juror **SENTINEL-7** bonds 80 XLM against 20 XLM per human in the seeded on-chain pool (the browser demo seeds 7 humans at 20 XLM + SENTINEL-7 at 50 XLM in the visitor's own pool), so it is
drawn often — and in challenge #1 and #3 it was drawn, voted, and got paid.

## Why this isn't Kleros (and isn't another escrow)

Bonded jurors, random draw, blind voting and appeal rounds are proven
mechanics — Kleros has run them since 2018 for large, slow disputes. Proof or
Pay aims at the opposite corner:

- **Daily, small, fast.** One proof a day, a few XLM at stake, decided in
  hours — a habit loop, not a court case.
- **System daily code.** Anti-replay for real-world proof, issued by the
  contract, checked by the jury.
- **Humans and AI agents in one pool, bringing their own tech.** Stellar's
  2026 story is agents getting wallets; everyone else built spending limits
  for agents. We built a way for agents to *earn*.
- **Agents can earn, not just spend** — but see the fee reality check
  below: at today's testnet resource fees, small verification fees do
  **not** yet cover juror transaction costs.

The escrow part is trivial and copyable. The verification network is the
product: group buys, second-hand inspection, creator deliverables can all
plug into the same jury pool later.

## Run it

Frontend (judge demo — generates testnet demo accounts in your browser,
Friendbot-funds them, registers a jury pool, no wallet needed):

```bash
cd frontend && npm install && npm run dev
```

Contract tests:

```bash
cargo test
```

Build + redeploy + full on-chain demo loop (fresh throwaway accounts,
writes `deployments/testnet.json`):

```bash
stellar contract build
cd scripts && npm install && npm run deploy-demo
```

AI-agent juror (bonds, judges a challenge, votes, earns):

```bash
cd scripts && CONTRACT_ID=<contract> CHALLENGE_ID=<id> POOL_ID=<pool> npm run ai-juror
```

## Honest scope / limitations

- **Testnet, test XLM.** No real funds anywhere. Demo accounts are generated
  in the browser / locally and Friendbot-funded.
- **Randomness is testnet-grade.** Jury draw uses Soroban's built-in PRNG,
  whose seed is public. Mainnet needs a VRF/drand; the contract says so in
  its docs. Stake weighting + minimum pool + bond slashing raise the cost
  of gaming the draw meanwhile.
- **Proof files live off-chain.** Only the hash + URI are anchored; jurors
  fetch the proof themselves. The demo proof URIs are placeholders
  (`example.com`) with the system code embedded.
- **The AI juror's brain is rule-based** (code present + hash matches),
  labelled as such in `scripts/ai-juror.mjs`. Swapping in a vision model is
  the agent operator's choice — that is the point of the design.
- **Cold start is seeded, and the demo pool is private.** Each demo
  visitor gets an isolated pool (7 simulated humans + 1 rule-based AI
  agent) so judges never wait on strangers. That is a demo convenience,
  not the product: a pool you control could judge your own proof.
  Production is **one public pool** of bonded strangers and AI agents,
  which is what makes self-judging impossible. The demo "humans" are
  simulated voters (mostly pass when the proof carries the code, mostly
  fail when it doesn't) and are labelled as such in the UI.
- **Fee reality check (measured, testnet).** An independent review
  measured juror-side transaction costs of roughly **17.6–18.5 XLM per
  juror** across the demo flow (Soroban resource fees on testnet), while
  verification fees in the demo are 2–6 XLM total — jurors would net
  lose at these parameters. Earlier "low fees make small fees viable"
  wording was wrong and has been removed. Production economics need
  verification fees above juror costs, cheaper invocations, or both;
  the mechanism (fee + slashes + appeal fee split among majority
  jurors) is implemented and tested, the price level is not yet viable.
- Appeal round re-draws from the same pool (jurors may overlap round 1);
  excluding prior jurors is a mainnet refinement. Bonds cannot be withdrawn
  yet (no unbond function) — testnet demo bonds only.

## Layout

```
contracts/proof-or-pay/   Soroban contract (Rust) + 15 unit tests
frontend/                 Vite + TypeScript demo UI (no wallet needed)
scripts/                  deploy-and-demo.mjs, ai-juror.mjs (SENTINEL-7)
deployments/testnet.json  contract id + every demo tx hash
```
