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
needed; hit *Start Demo* and the page creates funded testnet accounts and
walks the full loop (stake → friend accepts → proof photo → objection → blind jury → settle, or the quiet default-pass path) in your browser.

## Judge Quick Start (30 seconds)

1. **Watch the replay** — open the [live demo](https://jiangonemm.github.io/proof-or-pay/)
   and hit **▶ 30-second replay**: a step-by-step replay of a real, already
   settled on-chain loop (challenge #1: friend objected, jury ruled 2–1 PASS) with every transaction
   linked to stellar.expert. No wallet, no waiting, cannot fail.
2. **Or try it live** — hit **Try it live / Start demo** on the same page:
   the browser creates funded testnet accounts, seeds your own isolated
   jury pool, and you walk stake → friend accepts → proof photo → objection/default-pass → settle yourself. You can also copy an invite link and act as the friend from another device — no wallet, no signup.
   Budget 1–2 minutes; every step shows its tx hash.
3. **Verify on-chain** — contract
   [`CDF4YLMXYUKUR4KZFMYOW5DHTBDHNZQ5ULA2PZDHHXNTTIHLJ2QTXHTA`](https://stellar.expert/explorer/testnet/contract/CDF4YLMXYUKUR4KZFMYOW5DHTBDHNZQ5ULA2PZDHHXNTTIHLJ2QTXHTA);
   key txs: [create](https://stellar.expert/explorer/testnet/tx/be399a8b90f983757b0215ff061c6056758c32801245bfad67c0594aa7654c11) ·
   [friend accepts](https://stellar.expert/explorer/testnet/tx/6862bb2898fb7db6147533c5cbaafbad7186243a4fc62cac1d0a83c9d41dd09c) ·
   [proof](https://stellar.expert/explorer/testnet/tx/469de0d26d6eff02a154716e6d0a3c76a1ec8643045ba81b67f4d398dfb39ae1) ·
   [friend objects → jury](https://stellar.expert/explorer/testnet/tx/eb0ded193cca0c2c5253115333a629dc90c653cf9fc9d56a276870ed05387c02) ·
   [settle](https://stellar.expert/explorer/testnet/tx/c0432fb4f450a0671097dc4bcee989d9bbbc073466a312488aaba3cbda975726) ·
   [timeout payout](https://stellar.expert/explorer/testnet/tx/f448235244c9abd618fa41ee1b4f92c7e373a636ea721e8971cd60cf8930f915) ·
   [default pass (no objection)](https://stellar.expert/explorer/testnet/tx/6230e5316d3ba277b4a00598898c7acfef863f39a19d1a738604fff89d5ef554) ·
   [declined → refund](https://stellar.expert/explorer/testnet/tx/e81da06d11a0d1005c84573e843391b955e0f84b304470d556b8199827785d17) ·
   all hashes in [`deployments/testnet.json`](deployments/testnet.json).
4. **Run the tests** — `cargo test` (19 contract unit tests: accept/decline/default-pass/objection
   loops, loser-pays-jury both ways, pool isolation, vote-deadline
   settlement, copied-commit rejection, party exclusion, validation) and
   `cd frontend && npm test` (5 logic tests: cross-device verdict display,
   invite secret export guard, invite sanitization, concurrent-create
   idempotency, appeal-fee pool math).

## Live on Stellar testnet

- Contract: [`CDF4YLMXYUKUR4KZFMYOW5DHTBDHNZQ5ULA2PZDHHXNTTIHLJ2QTXHTA`](https://stellar.expert/explorer/testnet/contract/CDF4YLMXYUKUR4KZFMYOW5DHTBDHNZQ5ULA2PZDHHXNTTIHLJ2QTXHTA)
  (pre-redesign v1 contract `CDB2…SURK2` is preserved at git tag
  `v1-jury-always` with its deployment record in
  `deployments/testnet-v1-jury-always.json`.)
- Challenge #1 — friend objected, jury ruled 2–1 PASS, objector paid jury:
  [create](https://stellar.expert/explorer/testnet/tx/be399a8b90f983757b0215ff061c6056758c32801245bfad67c0594aa7654c11) · [accept](https://stellar.expert/explorer/testnet/tx/6862bb2898fb7db6147533c5cbaafbad7186243a4fc62cac1d0a83c9d41dd09c) ·
  [proof](https://stellar.expert/explorer/testnet/tx/469de0d26d6eff02a154716e6d0a3c76a1ec8643045ba81b67f4d398dfb39ae1) · [object](https://stellar.expert/explorer/testnet/tx/eb0ded193cca0c2c5253115333a629dc90c653cf9fc9d56a276870ed05387c02) · [settle](https://stellar.expert/explorer/testnet/tx/c0432fb4f450a0671097dc4bcee989d9bbbc073466a312488aaba3cbda975726)
- Challenge #2 — accepted, no proof, timeout auto-payout:
  [create](https://stellar.expert/explorer/testnet/tx/c83c5eb0c6e388a3eba87a1c6f6e8ff2541933fbcda21c95f3beee96beb44440) · [accept](https://stellar.expert/explorer/testnet/tx/70071114c34058eeff157425e39e8d33e778393fe0afad567bf7ebbb1c5c2105) · [settle expired](https://stellar.expert/explorer/testnet/tx/f448235244c9abd618fa41ee1b4f92c7e373a636ea721e8971cd60cf8930f915)
- Challenge #3 — proof in, no objection, **default pass**, full refund:
  [create](https://stellar.expert/explorer/testnet/tx/777d17437b9ce5cec720cb3dc99ef4ad42b52a7d115b213bd2b97ee4b684cc84) · [accept](https://stellar.expert/explorer/testnet/tx/43376170f31902659fa3fbf907613218d1d18d670863f1fd9ce72380100ba3d7) ·
  [proof](https://stellar.expert/explorer/testnet/tx/1cdc99b923140d7950f847a6fd09be9563400fd1c00d47b3ac580df588438119) · [settle default-pass](https://stellar.expert/explorer/testnet/tx/6230e5316d3ba277b4a00598898c7acfef863f39a19d1a738604fff89d5ef554)
- Challenge #4 — friend declined, full refund:
  [create](https://stellar.expert/explorer/testnet/tx/b7cac289cbab5d81eb29d4c2cd85fbed02cf0bbd00306e5eee0cdb830a494975) · [decline](https://stellar.expert/explorer/testnet/tx/e81da06d11a0d1005c84573e843391b955e0f84b304470d556b8199827785d17)
- **Real case, live now — challenge #15**: the builder staked 100
  testnet XLM on "Submit Proof or Pay to Stellar Hacks before Dec 30 —
  or pay my friend" (code `XMM6`); a real friend holds the invite link
  and decides whether to accept, object, or collect:
  [create](https://stellar.expert/explorer/testnet/tx/890386f577e72b50f31de0678020e067b2fa239947b25ef9c27edea2e33174db).
  Testnet funds, real people, real deadline — see
  [`docs/real-case-kit.md`](docs/real-case-kit.md).
- Every hash: [`deployments/testnet.json`](deployments/testnet.json)

## How it works

1. **Commit.** Challenger locks stake + a jury-fee deposit (minimum
   1 XLM enforced on-chain) naming a friend (beneficiary) to watch.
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
   The ultimate loser's fee deposit (+ their appeal deposit if they
   appealed and still lost) pays majority jurors, plus 5% slashes from
   minority/non-voting jurors; the winner's deposits refund. Reputation
   +1/−2. Losing side may appeal once to a 7-juror round.

Humans and AI agents enter the pool through the same door
(`register_verifier` with a bond; `kind` is just a label). In the demo pool,
AI juror **SENTINEL-7** bonds 80 XLM against 20 XLM per human in the seeded on-chain pool (the browser demo seeds 7 humans at 20 XLM + SENTINEL-7 at 50 XLM in the visitor's own pool), so it is
drawn often — in challenge #1 it was drawn, voted, and got paid from the objector's deposit.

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

The UI ships in **English and 中文** (switch in the header; default follows
the browser language, choice persists in localStorage). All copy lives in
typed message catalogs — `frontend/src/i18n/en.ts` (source of truth, 510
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
- **Cold start is seeded, and the demo pool is private.** Each demo
  visitor gets an isolated pool (7 simulated humans + 1 rule-based AI
  agent) so judges never wait on strangers. That is a demo convenience,
  not the product: a pool you control could judge your own proof.
  Production is **one public pool** of bonded strangers and AI agents,
  which is what makes self-judging impossible. The demo "humans" are
  simulated voters (mostly pass when the proof carries the code, mostly
  fail when it doesn't) and are labelled as such in the UI.
- **Fee reality check (measured, testnet).** An independent review
  measured **challenger-side** transaction costs of roughly
  **17.6–18.5 XLM** across the demo flow (Soroban resource fees on
  testnet; juror-side costs measured separately at roughly 2.8–7.3 XLM
  per juror), while
  verification fees in the demo are 2–6 XLM total — jurors would net
  lose at these parameters. Earlier "low fees make small fees viable"
  wording was wrong and has been removed. Production economics need
  verification fees above juror costs, cheaper invocations, or both;
  the mechanism (loser's deposit + slashes split among majority
  jurors, only when a dispute actually happens) is implemented and
  tested, the price level is not yet viable. Note the redesign helps:
  undisputed proofs now cost no jury fee at all.
- Appeal round re-draws from the same pool (jurors may overlap round 1);
  excluding prior jurors is a mainnet refinement. Bonds cannot be withdrawn
  yet (no unbond function) — testnet demo bonds only.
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
contracts/proof-or-pay/   Soroban contract (Rust) + 19 unit tests
frontend/                 Vite + TypeScript demo UI (no wallet needed; EN/中文 i18n in src/i18n/)
scripts/                  deploy-and-demo.mjs, ai-juror.mjs (SENTINEL-7)
deployments/testnet.json  contract id + every demo tx hash
```
