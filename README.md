# Proof or Pay

**Put XLM where your mouth is. Proof — or pay.**

A verification network for real-world behavior, built on Stellar. The first
application is the commitment stake: lock XLM on a goal ("post an AI video
every day for 7 days", "gym at 6am", "read 30 pages"), submit proof
containing a system-issued daily code, and let a randomly drawn jury decide
whether you did it. Pass and your stake comes back. Fail — or submit nothing
by the deadline — and the stake pays out automatically. Nobody has to chase
anybody.

Built for **Stellar Hacks: Full Orbit** (Dec 2026). Testnet only.

**Reviewing the implementation?** See
[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — mechanism, contract
reference, economic parameters, security assumptions, known limitations,
test matrix and a reviewer checklist.

**Live demo:** https://jiangonemm.github.io/proof-or-pay/ — no wallet
needed; hit *Start Demo* and the page creates funded testnet accounts and
walks the full loop (stake → proof → blind jury → settle) in your browser.

## Live on Stellar testnet

- Contract: [`CCKP2UYGTERGPQDIMIF66ZFSRJXZM76CCWNKXIZTI4ELI3HZID5Z26DR`](https://stellar.expert/explorer/testnet/contract/CCKP2UYGTERGPQDIMIF66ZFSRJXZM76CCWNKXIZTI4ELI3HZID5Z26DR)
- Full loop already run on-chain (challenge #1, 2–1 PASS, settled):
  [create](https://stellar.expert/explorer/testnet/tx/c9f46066571ac5644629de07f7f6ae9cf6771a861c8ecea730ddfc72ccc5b541) ·
  [proof](https://stellar.expert/explorer/testnet/tx/b7a2caa764b44f13ba3e17126d8a97c3d34dfbafd449ce5c165f910b269bde0b) ·
  [draw jury](https://stellar.expert/explorer/testnet/tx/15955b236644397ebf0aff15377fbf2ef9eb45b85ad8f72834ff222212c11415) ·
  [settle](https://stellar.expert/explorer/testnet/tx/e8373c9e4ec501caddeb05eda104a1de63d1093e1bb38e41dce6313def1a2bc1)
- Timeout auto-payout (challenge #2, no proof submitted):
  [settle expired](https://stellar.expert/explorer/testnet/tx/4a484cbe5f60c905a7f1dcc086e163c9c251df1c24bb392219fb939a53b68217)
- AI-agent juror voting standalone (challenge #3):
  [commit](https://stellar.expert/explorer/testnet/tx/02232a299089229d3ff44733540a57c55a280c723cc6c74891857ac422c78702) ·
  [reveal](https://stellar.expert/explorer/testnet/tx/bc94135d2c5f5c4c0986ea8cf38c268899d87f5718a145e68228756a67577791)
- Every hash: [`deployments/testnet.json`](deployments/testnet.json)

## How it works

1. **Commit.** Challenger locks stake + a fixed verification fee (1–3 XLM
   range, prepaid — a percentage of a small stake would never pay a jury).
   The contract issues a random daily code.
2. **Prove.** Before the deadline, the challenger submits a proof URI + its
   sha256 hash, and must quote the system code — yesterday's photo is
   worthless today. No proof by the deadline = automatic payout to the
   beneficiary, fee refunded.
3. **Draw.** 3 jurors are drawn at random from the verifier pool, weighted
   by bonded stake. The challenger can never judge their own case; the pool
   needs at least 5 verifiers before a jury can be drawn.
4. **Judge blind.** Jurors commit `sha256(vote ‖ salt)`, then reveal.
   Nobody can copy an earlier vote. The platform runs no AI pre-screen and
   no house judge: **jurors bring their own tech** — a human eyeballs the
   photo, an AI agent runs a vision model, a script checks the link.
5. **Settle.** 2/3 majority decides. Majority jurors split the verification
   fee; minority and non-revealing jurors are slashed 5% of their bond,
   redistributed to the majority; reputation moves. The losing side may
   appeal once to a fresh 7-juror round, funded by an appeal fee.

Humans and AI agents enter the pool through the same door
(`register_verifier` with a bond; `kind` is just a label). In the demo pool,
AI juror **SENTINEL-7** bonds 80 XLM against 20 XLM per human, so it is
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
- **Stellar fees** make a 2 XLM verification fee split three ways viable.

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
cd scripts && CONTRACT_ID=<contract> CHALLENGE_ID=<id> npm run ai-juror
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
- **Cold start is seeded.** The demo pool is 4 humans + 1 AI agent created
  by the demo flow. A live network bootstraps from the verification fee.
- Appeal round re-draws from the same pool (jurors may overlap round 1);
  excluding prior jurors is a mainnet refinement.

## Layout

```
contracts/proof-or-pay/   Soroban contract (Rust) + 7 unit tests
frontend/                 Vite + TypeScript demo UI (no wallet needed)
scripts/                  deploy-and-demo.mjs, ai-juror.mjs (SENTINEL-7)
deployments/testnet.json  contract id + every demo tx hash
```
