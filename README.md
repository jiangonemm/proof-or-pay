# Proof or Pay

**Keep your word. Or pay.**

A friend watches your commitment; a jury only sits when someone objects.

Lock XLM on one verifiable promise ("post today's AI video before 9pm",
"one gym session today" — one challenge, one proof; a 7-day streak is
seven daily challenges) and name a friend to watch you. The challenge
only counts when your friend accepts. Show a proof photo with the
system-issued code in it: **proof passes by default** — if your friend
doesn't object, everything refunds and no jury ever sits. Only an
objection convenes a randomly drawn jury of bonded humans and AI
agents voting blind, and **the loser pays the jury**. Flake — submit
nothing by the deadline — and the stake pays your friend automatically.

Built for **Stellar Hacks: Full Orbit** (Dec 2026). Testnet only.

**Reviewing the implementation?** See
[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — mechanism, contract
reference, economic parameters, security assumptions, known limitations,
test matrix and a reviewer checklist.

**Live demo:** https://jiangonemm.github.io/proof-or-pay/ · **Source:** https://github.com/jiangonemm/proof-or-pay — no wallet
needed; hit *Stake it* and the page creates funded testnet accounts and
walks the full loop (stake → friend accepts → proof photo → objection → blind jury → settle, or the quiet default-pass path) in your browser.

## Judge Quick Start (30 seconds)

1. **Watch the replay** — open the [live demo](https://jiangonemm.github.io/proof-or-pay/)
   and hit **▶ See how it works (30s)**: a step-by-step replay of a real, already
   settled on-chain loop (challenge #1: friend objected, jury ruled 2–1 PASS and settled immediately — the single 3-juror verdict is final) with every transaction
   linked to stellar.expert. No wallet, no waiting, cannot fail.
2. **Or try it live** — hit **▶ Stake it** on the same page:
   the browser creates funded testnet accounts, seeds your own isolated
   jury pool, and you walk stake → friend accepts → proof photo → objection/default-pass → settle yourself. You can also copy an invite link and act as the friend from another device — no wallet, no signup.
   Budget 1–2 minutes; every step shows its tx hash.
3. **Verify on-chain** — contract
   [`CBXZ7CSIBZD4DQMI5IXTJK7K33TNDPWWIKEJIJJTVZ4HF4WG77QMRIAU`](https://stellar.expert/explorer/testnet/contract/CBXZ7CSIBZD4DQMI5IXTJK7K33TNDPWWIKEJIJJTVZ4HF4WG77QMRIAU);
   key txs: [create](https://stellar.expert/explorer/testnet/tx/15733e8819f038cb3c0cdc64de080d208eb39bda93ce7565f4e076dc715578e1) ·
   [friend accepts](https://stellar.expert/explorer/testnet/tx/dbac967f37fb1dbec22744aa7067ee426a726851404055e62dce1d73fbfb25e7) ·
   [proof](https://stellar.expert/explorer/testnet/tx/169df4a112554f811308469a776086d561fa6645863c0461a2dc7f4ffa4ab9a1) ·
   [friend objects → jury](https://stellar.expert/explorer/testnet/tx/6859d7a015d468d11adc3da2df8d89e7206d542315a70cc0b43a898d0ea4257c) ·
   [settle](https://stellar.expert/explorer/testnet/tx/7992e5f359434006134049896e9734fd91f2d4fce4c9d1d910d86a9d3d83f541) ·
   [timeout payout](https://stellar.expert/explorer/testnet/tx/34a202e1d128a7d4eb9ab28e0b5fdd0b63485cab5170fc9ce3259afbc848c214) ·
   [default pass (no objection)](https://stellar.expert/explorer/testnet/tx/81189809942e8707ec824836f4029df6208e369855fd953712ee58210275eeb1) ·
   [declined → refund](https://stellar.expert/explorer/testnet/tx/11a6b92bbc0fb192f9df624db70ef793320a785b6697edcd1c71a45799d67de3) ·
   all hashes in [`deployments/testnet.json`](deployments/testnet.json).
4. **Run the tests** — `cargo test` (23/23 contract unit tests: accept/decline/default-pass/objection
   loops, loser-pays-jury both ways, pool isolation, vote-deadline
   settlement, copied-commit rejection, party exclusion, parameter caps,
   and final immediately-settleable verdicts) and
   `cd frontend && npm test` (14 logic tests + i18n parity, 15 in total: cross-device verdict display,
   invite secret export guard, invite sanitization, contract-bound v3 invites,
   concurrent-create idempotency, vote-pick persistence, refresh recovery).

## Live on Stellar testnet

- Contract: [`CBXZ7CSIBZD4DQMI5IXTJK7K33TNDPWWIKEJIJJTVZ4HF4WG77QMRIAU`](https://stellar.expert/explorer/testnet/contract/CBXZ7CSIBZD4DQMI5IXTJK7K33TNDPWWIKEJIJJTVZ4HF4WG77QMRIAU)
- Superseded note: the previous contract `CDF4YLMXYUKUR4KZFMYOW5DHTBDHNZQ5ULA2PZDHHXNTTIHLJ2QTXHTA` is abandoned
  (its old real case #15 was abandoned there); the pre-redesign v1 contract
  `CDB2…SURK2` is preserved at git tag `v1-jury-always` with its deployment
  record in `deployments/testnet-v1-jury-always.json`.
- Challenge #1 — friend objected, jury ruled 2–1 PASS (code `U5XF`), settled immediately, objector paid jury:
  [create](https://stellar.expert/explorer/testnet/tx/15733e8819f038cb3c0cdc64de080d208eb39bda93ce7565f4e076dc715578e1) · [accept](https://stellar.expert/explorer/testnet/tx/dbac967f37fb1dbec22744aa7067ee426a726851404055e62dce1d73fbfb25e7) ·
  [proof](https://stellar.expert/explorer/testnet/tx/169df4a112554f811308469a776086d561fa6645863c0461a2dc7f4ffa4ab9a1) · [object](https://stellar.expert/explorer/testnet/tx/6859d7a015d468d11adc3da2df8d89e7206d542315a70cc0b43a898d0ea4257c) · [settle](https://stellar.expert/explorer/testnet/tx/7992e5f359434006134049896e9734fd91f2d4fce4c9d1d910d86a9d3d83f541)
- Challenge #2 — accepted, no proof, timeout auto-payout:
  [create](https://stellar.expert/explorer/testnet/tx/2b6c1b79d906a18a4d4fd60a938352f4aff90925b63b369baecd3f1e403fd42c) · [accept](https://stellar.expert/explorer/testnet/tx/a5e95db747a9a6ace11ae5fe4efd63c035a21a2eb185dd62563b1c250191559c) · [settle expired](https://stellar.expert/explorer/testnet/tx/34a202e1d128a7d4eb9ab28e0b5fdd0b63485cab5170fc9ce3259afbc848c214)
- Challenge #3 — proof in, no objection, **default pass**, full refund:
  [create](https://stellar.expert/explorer/testnet/tx/b3556f04df44226fffe7057b59c949a0a4377ad091da080f47cbec38cf506f84) · [accept](https://stellar.expert/explorer/testnet/tx/fbe9ac0468e189e7ce54a47a500b1b69eb45870f15c84330285138230b3f3397) ·
  [proof](https://stellar.expert/explorer/testnet/tx/12ae007a6b30896806addabef348a6b628688bd9333928a44fb263554c5dc440) · [settle default-pass](https://stellar.expert/explorer/testnet/tx/81189809942e8707ec824836f4029df6208e369855fd953712ee58210275eeb1)
- Challenge #4 — friend declined, full refund:
  [create](https://stellar.expert/explorer/testnet/tx/ad933d23b89c664da32030146bfa433bd2c3ffcef875481753a821fc76f7a215) · [decline](https://stellar.expert/explorer/testnet/tx/11a6b92bbc0fb192f9df624db70ef793320a785b6697edcd1c71a45799d67de3)
- **Real case, live now — challenge #5** on the current contract: the builder
  staked 100 testnet XLM + 10 XLM jury-fee deposit on "Submit Proof or Pay
  to Stellar Hacks before Dec 30 — or pay my friend" (code `V8NB`);
  beneficiary is Daisy (demo identity) via the private invite link.
  Accept window 24h; proof duration runs from acceptance and is sized so
  prompt acceptance lands the proof deadline at **2026-12-28 21:00 KST**;
  objection window 6h, vote window 24h, so it is settleable on Dec 29 for
  the video, ahead of the Dec 30 submission goal:
  [create](https://stellar.expert/explorer/testnet/tx/5e7efdd83ed65eeb6e4813d4b7a689b4bcc367c9a2e094a1bd1c3269434eb0c0).
  Testnet funds, real people, real deadline — see
  [`docs/real-case-kit.md`](docs/real-case-kit.md).
- Every hash: [`deployments/testnet.json`](deployments/testnet.json)

## How it works

1. **Commit.** Challenger locks stake + a jury-fee deposit (minimum
   1 XLM, at most the stake and at most 10,000 XLM, enforced on-chain)
   naming a friend (beneficiary) to watch. On-chain caps also bound the
   windows: duration ≤ 365 days, accept window ≤ 30 days, objection and
   vote windows each 60 seconds to 7 days (the demo objection window is
   600s).
   The contract issues a random code. Each challenge belongs to a
   verifier `pool_id`; pools are isolated on-chain.
2. **Friend accepts.** The challenge is inert until the friend accepts
   within the accept window — declining, or never accepting, refunds
   stake + deposit in full. Acceptance starts the proof clock. In the
   demo the friend joins via an invite link (testnet demo identity in
   the URL fragment; production would use passkeys/real wallets). The
   invited friend can also stake their own challenge back from that
   device — the original challenger is pre-filled as watcher and gets a
   secret-free watch link to accept with the key already on their device.
3. **Prove.** Before the deadline, submit a proof photo showing the
   code; the photo's sha256 hash is anchored on-chain and the photo is
   displayed next to its hash for the friend and any jurors (the photo
   itself is stored in the browser and carried in the invite link; only
   its hash goes on-chain — see the architecture decision under Honest
   scope). No proof by the deadline = automatic payout
   to the friend, deposit refunded.
4. **Pass by default, or object.** If the friend doesn't object within
   the objection window, proof passes: stake + deposit refund, no jury,
   no jury fee. Objecting posts a matching fee deposit and convenes
   the jury — 3 jurors drawn at random, stake-weighted, both parties
   excluded, pool of at least 5.
5. **Judge blind.** Jurors commit
   `sha256(vote ‖ salt ‖ juror_address_xdr ‖ challenge_id)`, then reveal
   before the vote deadline; nobody can copy or flip. No platform AI
   pre-screen, no house judge: **jurors bring their own tech**.
6. **Settle — loser pays the jury.** Majority of revealed votes decides
   (tie fails; vote-deadline settlement and no-votes refund as before).
   The single 3-juror round is final: once `DECIDED`, the challenge is
   immediately settleable, with no waiting window. The loser's fee
   deposit pays majority jurors, plus 5% slashes from
   minority/non-voting jurors; the winner's deposit refunds. Reputation
   +1/−2.

Humans and AI agents enter the pool through the same door
(`register_verifier` with a bond; `kind` is just a label). Being a juror
is meant to be a high bar, not something anyone is pulled into — see
"Who can be a juror" under Honest scope. The seeded
on-chain pool has AI juror **SENTINEL-7** bonding 80 XLM against 20 XLM
per human (4 humans); the browser demo seeds a private pool of 8 per
visitor — 7 simulated humans at 20 XLM + SENTINEL-7 at 50 XLM. In
deployment challenge #1 the drawn jury was 3 humans, who were paid from
the objector's deposit.

## Why this isn't Kleros (and isn't another escrow)

Bonded jurors, random draw and blind voting are proven
mechanics — Kleros has run them since 2018 for large, slow disputes. Proof or
Pay aims at the opposite corner:

- **Daily, small, fast.** One proof a day, a few XLM at stake, decided in
  hours — a habit loop, not a court case.
- **Per-challenge system code.** Anti-replay for real-world proof: the
  contract issues a fresh random code for each challenge at creation, and
  the jury checks the proof shows it — an old photo cannot be reused.
- **Humans and AI agents in one pool, bringing their own tech.** Stellar's
  2026 story is agents getting wallets; everyone else built spending limits
  for agents. We built a way for agents to *earn*.
- **Agents can earn, not just spend** — see "What a challenge costs"
  below for the formula and the measured network fees.

The escrow part is trivial and copyable. The verification network is the
product: group buys, second-hand inspection, creator deliverables can all
plug into the same jury pool later.

## How to run

Needs Node.js 22.18 or newer (24 works): `npm test` loads the TypeScript
sources directly, which older Node versions cannot do.

Frontend (judge demo — generates testnet demo accounts in your browser,
Friendbot-funds them, registers a jury pool, no wallet needed):

```bash
cd frontend && npm install && npm run dev
```

The UI ships in **English and 中文** (switch in the header; default follows
the browser language, choice persists in localStorage). All copy lives in
typed message catalogs — `frontend/src/i18n/en.ts` (source of truth, 544
strings) and `frontend/src/i18n/zh.ts` — so adding a language is one new
catalog file plus one registry line in `frontend/src/i18n/index.ts`
(see Architecture §3).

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
- **No backend, no database — by decision, not by omission.** The
  architecture is deliberately just a static frontend + the Soroban
  contract. Contract storage on-chain is the single source of truth
  (challenges, jury pools, votes, bonds); the browser holds only demo
  keys and local UI state, and talks to Stellar RPC directly. That
  includes juror vote salts: clear the browser before revealing and
  that vote can never be revealed (the commitment stays on-chain,
  unrevealable). There is
  no server to run, secure, or pay for, and none is planned.
- **Proof photos live off-chain, and IPFS is not planned.** The photo's
  sha256 hash is anchored on-chain (`pop-photo://sha256/<hash>` URI) and
  the UI shows the real photo next to its hash; swapping the photo
  breaks the hash. The photo itself is stored in the challenger's
  browser (localStorage) and carried in the invite link fragment, so
  the friend sees it cross-device; jurors on the demo device see it
  too. IPFS/object storage was considered and rejected: pinning or
  uploading from a static page needs a signing service or an exposed
  API key, which would reintroduce exactly the backend this design
  avoids. The honest cost of that choice: the photo exists only where
  the browser/invite link carries it — clear the browser or lose the
  link and the original is gone (the on-chain hash still proves what
  was submitted), and a juror on an unrelated device cannot fetch the
  photo independently.
- **The AI juror's brain is rule-based** (code present + hash matches),
  labelled as such in `scripts/ai-juror.mjs`. Swapping in a vision model is
  the agent operator's choice — that is the point of the design.
- **The seed pool is simulated.** Each demo visitor gets an isolated
  pool (7 simulated humans + 1 rule-based AI agent) so judges never wait
  on strangers. The demo "humans" are simulated voters (mostly pass when
  the proof carries the code, mostly fail when it doesn't) and are
  labelled as such in the UI. That is a demo convenience, not the
  product: a pool you control could judge your own proof.
- **Who can be a juror (planned, not built).** A real jury pool is not
  open to anyone. The intended bar is high: a much larger XLM bond than
  the demo's, ongoing review of each juror's record, and most likely an
  operator-managed list of admitted jurors (people or AI agents). Today
  the contract does not enforce any of that: `register_verifier` accepts
  any address with a bond of 1 XLM or more into any pool, so pool
  membership is only as trustworthy as whoever seeded it. Admission
  control is the main thing between this demo and real stakes.
- **What a challenge costs (two different things).** The **jury-fee
  deposit** `F` is a deposit, not a charge: the challenger picks it (1 XLM
  up to the stake), an objecting friend matches it, the winner's comes
  back and the loser's pays the jury. No objection means no jury and no
  fee. The **network fee** is what Stellar charges per transaction
  (Soroban resource fee + inclusion fee), whoever wins.
  - Majority-juror net per dispute = `(F + slashes) / majority jurors
    − own network fees` (one commit + one reveal); minority and
    non-revealing jurors are slashed instead.
  - Challenger network cost, undisputed = create + proof + settle.
  - Measured `fee_charged` on the current contract's deployment
    transactions (all linked above, `deployments/testnet.json`): create
    0.013 XLM, accept 0.0004, proof 0.0013, object 0.0029, commit
    0.0015–0.0030, reveal 0.0011–0.0026, settle 0.0008–0.0020. So a
    juror's two transactions cost about 0.003–0.006 XLM against a share
    of at least `1 XLM / 3` (a unanimous jury splits the minimum
    deposit three ways; a 2–1 majority splits it two ways).
  - The inclusion fee is the variable part: it rises when the network
    is congested. One transaction on the superseded contract (its
    real-case create) was charged 30.4 XLM, and the frontend bids up to
    2 XLM per transaction when a ledger is full. Economics on mainnet,
    and under sustained congestion, are not measured.
- **Finality tradeoff (honest).** There is no appeal: one 3-juror round
  decides, `DECIDED` is immediately settleable, and a wrong or unlucky
  verdict (e.g. 2–1 against honest proof) cannot be overturned by a
  larger round. That is deliberate for small, fast, friend-watched
  stakes — settlement in hours and a simple mechanism, where the watcher
  is trusted in the first place — but it is a real cost: larger stakes
  would want an appeal round, and this design should not be reused for
  them as-is. Bonds cannot be withdrawn yet (no unbond function) —
  testnet demo bonds only.
- **Frontend state is contract-bound.** Demo state persists under
  localStorage key `proof-or-pay-v3`; invite links are payload v3 and embed
  the contract id. An invite minted for another contract (including any
  pre-v3 link) is refused with an expired/invalid-link message instead of
  importing a challenge id that means something else on this contract.
- **Simultaneous creates collide on-chain, then auto-retry.** Challenge
  ids come from one global counter, so visitors creating in the same
  ledger race for the same id; all but one trap with no stake taken.
  The frontend re-prepares and retries only when the failed attempt
  provably had no effect — never after an ambiguous result — so nobody
  pays twice (verified: 6 simultaneous creates, 6/6 landed; 20-way
  simultaneous create, 20/20 landed with up to 30 retries, slowest
  ~100s). Jury votes
  are read from contract storage, so challenger and friend devices show
  the same count and verdict; only the device that committed a vote can
  reveal it.

## Layout

```
contracts/proof-or-pay/   Soroban contract (Rust) + 23 unit tests
frontend/                 Vite + TypeScript demo UI (no wallet needed; EN/中文 i18n in src/i18n/)
scripts/                  deploy-and-demo.mjs, ai-juror.mjs (SENTINEL-7)
deployments/testnet.json  contract id + every demo tx hash
```
