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

**Who it's for:** people trying to keep a small daily promise (post the
video, go to the gym, skip the sugar) who already have a friend willing
to hold them to it.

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
   [`CAEBZEHGBT6NRCJI6BJST5QLOGRNY3U47KGVUQEDNZ5F3M5SZWJBT3IH`](https://stellar.expert/explorer/testnet/contract/CAEBZEHGBT6NRCJI6BJST5QLOGRNY3U47KGVUQEDNZ5F3M5SZWJBT3IH);
   every demo transaction hash (create / accept / proof / object /
   commit / reveal / settle for each loop below) is recorded in
   [`deployments/testnet.json`](deployments/testnet.json).
4. **Run the tests** — `cargo test` (26/26 contract unit tests: accept/decline/default-pass/objection
   loops, loser-pays-jury both ways, pool isolation, empty/insufficient-pool create rejection, split
   commit/reveal deadlines with the blindness gate, reveal-deadline
   settlement, copied-commit rejection, party exclusion, parameter caps,
   and final immediately-settleable verdicts) and
   `cd frontend && npm test` (18 logic tests + i18n parity, 19 in total: cross-device verdict display,
   invite secret export guard, invite sanitization, contract-bound v3 invites,
   concurrent-create idempotency, vote-pick persistence, refresh recovery).

## Live on Stellar testnet

- Contract: [`CAEBZEHGBT6NRCJI6BJST5QLOGRNY3U47KGVUQEDNZ5F3M5SZWJBT3IH`](https://stellar.expert/explorer/testnet/contract/CAEBZEHGBT6NRCJI6BJST5QLOGRNY3U47KGVUQEDNZ5F3M5SZWJBT3IH)
  (split commit/reveal deadlines + empty/insufficient jury-pool guard: create/accept reject `PoolTooSmall` unless the pool has at least 5 members and 3 eligible jurors; see "How it works" steps 1 and 5). Contract instance TTL was extended after redeploy ([extend](https://stellar.expert/explorer/testnet/tx/ec2bbb551794e168e5bd4a82bcfc334cdd9ece46d30dc4ef49d76f32dca17146), live until ledger 6928545).
- Superseded note: the previous contract `CDQOG6YJJ3KFPERCARTQU4MGEYFJXKXYLE55WPGIMTWVGS2X7S6ICBEG` is superseded
  (empty/insufficient-pool guard added 2026-12-25; its real case #5,
  code `T29U`, was abandoned there and re-staked on the current
  contract as challenge #5, code `3U6F`); before that,
  `CBXZ7CSIBZD4DQMI5IXTJK7K33TNDPWWIKEJIJJTVZ4HF4WG77QMRIAU` (real case
  #5 `V8NB` abandoned) and
  `CDF4YLMXYUKUR4KZFMYOW5DHTBDHNZQ5ULA2PZDHHXNTTIHLJ2QTXHTA` (old real
  case #15 abandoned) are likewise superseded; the pre-redesign v1
  contract `CDB2…SURK2` is preserved at git tag `v1-jury-always` with
  its deployment record in `deployments/testnet-v1-jury-always.json`.
- Challenges #1 to #4 are scripted demo runs from
  `scripts/deploy-and-demo.mjs`: one script played the challenger, the
  friend and the jurors, and the votes in #1 were preset. The
  transactions are real.
- Challenge #1 — friend objected, jury ruled 2–1 PASS, settled
  immediately once all three had revealed, objector paid jury:
  [create](https://stellar.expert/explorer/testnet/tx/d67070c06c579bf91f8d7d634397415e61d398623c04786a60a6df30750e3abd) · [accept](https://stellar.expert/explorer/testnet/tx/8f0fb6d22edc50055cd7ebb638cb74f4ac833d4407d6eb77276d436563b47f9b) · [proof](https://stellar.expert/explorer/testnet/tx/15598b139ed725efbd2a54245de1c8ac177a31895b7b511c5b0f0a9ccc4755a7) · [object](https://stellar.expert/explorer/testnet/tx/8a1091d6c3bbb6038a828f9a6cbf18e10240796aa9bf1ed21506c722e128b0b7) ·
  [commit 1](https://stellar.expert/explorer/testnet/tx/3e782396bb88e541caf161e5595052390b0a78743c0f13585b3d83fecc7a141f) · [commit 2](https://stellar.expert/explorer/testnet/tx/66c02ea55661afc1fd8700e7de2c04cb40a8083de2fd0179875562f647ed978f) · [commit 3](https://stellar.expert/explorer/testnet/tx/ce92787d8f046fd7294f38f74a7dd793248fed46406ca6f7ffe0f85d7fd3d3d4) · [reveal 1](https://stellar.expert/explorer/testnet/tx/44ece2bd04eaf2d8a9a392d34316a9ebdca15447249768129850c755d172f9d7) · [reveal 2](https://stellar.expert/explorer/testnet/tx/1a162c34edc649b5c2e5a7374567a2a5f955b7f44397fb0ef72dd9e7898c8387) · [reveal 3](https://stellar.expert/explorer/testnet/tx/9f826418215e1ab8e7f6ff21dfc956064b63772107e97c9180cb500b4f1c32c9) · [settle](https://stellar.expert/explorer/testnet/tx/1a2fcac737c44a4f11d5c5104fa516643cf90242a49353620ae6cabb8883e483)
  (replay code `8WXV`; an early reveal after 1/3 commits was
  rejected `TooEarly` in simulation, and creating on an empty pool was
  rejected `PoolTooSmall` in simulation — both recorded in
  `deployments/testnet.json`, no tx sent for either probe)
- Challenge #2 — accepted, no proof, timeout auto-payout:
  [create](https://stellar.expert/explorer/testnet/tx/970973a522b707ed56463ddf28ee36fc68e5fef14c91935b4fb6ef580904fc22) · [accept](https://stellar.expert/explorer/testnet/tx/7d0d3d907dd20c1f365216c5fa02b0e4b3a4c6e346d830dc04c5ab7b63fa5cb5) · [settle expired](https://stellar.expert/explorer/testnet/tx/6e14be5559ac0bc5f937e092454a8568a0a091ff345a8c15edc4e9890324b816)
- Challenge #3 — proof in, no objection, **default pass**, full refund:
  [create](https://stellar.expert/explorer/testnet/tx/e0fa901aa11e781bfa2cfa56499ded04df20cc0aaf4f08a8d988cc96378ba90e) · [accept](https://stellar.expert/explorer/testnet/tx/0584c42886eef05f8ddec3d7dfb51c1e0f71d8cc42c9bc1c7658129f129e5e8f) · [proof](https://stellar.expert/explorer/testnet/tx/85c88541b4f772fe1027d3beed83c24b1ecb31bd55499d9241f99a04e88353f2) · [settle default-pass](https://stellar.expert/explorer/testnet/tx/9d2384203c2a4d90bb0e69c67de86e3197a404e457fd34e3f62bc851edef36b2)
- Challenge #4 — friend declined, full refund:
  [create](https://stellar.expert/explorer/testnet/tx/9b3863c74a879b6d35c7fee63cdd2f41ad0456ced8bdf69bb7c2c0a1dd179cee) · [decline](https://stellar.expert/explorer/testnet/tx/304910e9f2f3e7e073a028b49f63c8ac9b8026ba516c8f8d23d1150323bac1a4)
- **Real case, settled — challenge #5** (code `3U6F`) on the current
  contract: the builder staked 100 testnet XLM + 10 XLM jury-fee deposit on "Submit Proof or Pay
  to Stellar Hacks before Dec 30 — or pay my friend";
  beneficiary is Daisy (demo identity) via the private invite link;
  the builder also holds that demo account's key.
  Recreated 2026-12-25 after the empty-pool guard redeploy; Daisy
  re-accepted on 2026-12-25 11:45 KST. Proof (the DoraHacks project
  page, code `3U6F`) was submitted 2026-12-26 18:00 KST; Daisy did
  not object within the 6h objection window, so it **settled by
  default pass on 2026-12-27 00:06 KST — the full 110 XLM (stake +
  jury-fee deposit) refunded, no jury convened, no jury fee**:
  [create](https://stellar.expert/explorer/testnet/tx/806f11b06f6fab9bd0f24308319aa3bcf9308c81ffb9d8aeaea3b68ce3f845b7) ·
  [accept](https://stellar.expert/explorer/testnet/tx/dbad7b186aeac2ac2b742723e104606d75256747e2ad32488879b311c5daec30) ·
  [proof](https://stellar.expert/explorer/testnet/tx/eee4aea5538af52cfad0e55155d6accdcc4d6528bd43e13e9b340028203c7cb0) ·
  [settle default-pass](https://stellar.expert/explorer/testnet/tx/25204662b5333406378187157e821ef792387cc118086abb740a9106e885a00b).
  DoraHacks project: https://dorahacks.io/build/56658
  Testnet funds, real people, real deadline — see
  [`docs/real-case-kit.md`](docs/real-case-kit.md).
- **A friend's run, settled — challenge #9** (code `SMEQ`): Michael
  staked 100 testnet XLM + 6 XLM jury-fee deposit on "Work out today —
  gym photo proof". The watcher accepted, the proof photo's hash was
  anchored on 2026-12-25 19:38 KST, nobody objected in the 10-minute
  window, and it settled by default pass at 19:48 KST: the full
  106 XLM came back, no jury, no jury fee:
  [create](https://stellar.expert/explorer/testnet/tx/ead52a0865d2a34f2e96d04b8a2348b861e0a4993fcdb9e6bf73fee540e96c47) · [accept](https://stellar.expert/explorer/testnet/tx/1454c94def0cae2fd82987a4b19862ac1b62e694baaf2efc7235f403e3bbf714) · [proof](https://stellar.expert/explorer/testnet/tx/6c74f1967974d2438042d84374e60e58afaf5cef0c70cdbb5e78842fb18a3540) · [settle](https://stellar.expert/explorer/testnet/tx/8d649b753905da7972d6051da5d96caef240314292a1ea394e5d046516bd7297)
- **A friend's run, settled — challenge #12** (code `QRBT`): Tom staked
  100 testnet XLM on "No sugar today — fridge photo with the code" and
  submitted a photo of a coffee cup next to the handwritten code. The
  objection was planned in advance to exercise the jury path, and the
  three jurors are simulated demo accounts. They ruled 2–1 PASS: the
  stake and deposit came back, and the objector's deposit plus the
  minority slash paid the two majority jurors 3.5 XLM each, one of them
  the rule-based AI juror SENTINEL-7:
  [create](https://stellar.expert/explorer/testnet/tx/672c9ed8c58298242b5de0a2244841f2c44650ecb96712046045b2e72335b0cb) · [accept](https://stellar.expert/explorer/testnet/tx/7be3bd6fa54fda033230f483fdeb391d30f0c7645d0093fde48b410f2a86469f) · [proof](https://stellar.expert/explorer/testnet/tx/8215425dfcde01a0c0f1e5c6cb1d5703524e679504fd31ec4b53aa6fdcd73c2d) · [object](https://stellar.expert/explorer/testnet/tx/1a525a6a5000c2106286231b23d4cd7ddc9172fcb89114efcb308bfaf0561385) · [settle](https://stellar.expert/explorer/testnet/tx/b172442086694fb70819b4f147119acf04792da1c240508ab5def02611a6054b)
- Every hash for the loops above:
  [`deployments/testnet.json`](deployments/testnet.json)

## How it works

1. **Commit.** Challenger locks stake + a jury-fee deposit (minimum
   1 XLM, at most the stake and at most 10,000 XLM, enforced on-chain)
   naming a friend (beneficiary) to watch. On-chain caps also bound the
   windows: duration ≤ 365 days, accept window ≤ 30 days, and the
   objection, commit and reveal windows each 60 seconds to 7 days (the
   demo objection window is 600s; demo commit/reveal are 300s each).
   The contract issues a random code. Each challenge belongs to a
   verifier `pool_id`; pools are isolated on-chain. Creation (and
   acceptance) rejects with `PoolTooSmall` unless that pool could
   convene a jury right now — at least 5 members and at least 3
   eligible (bonded, neither party) — so an objection can never
   strand a challenge in an empty or too-small pool.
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
5. **Judge blind — split commit/reveal deadlines.** When the jury is
   assigned, `commit_deadline = assignment + commit_window_secs` and
   `reveal_deadline = commit_deadline + reveal_window_secs` (each window
   60 seconds to 7 days; demo 300s + 300s, scripts 3600s + 3600s, real
   case 12h + 12h). Jurors commit
   `sha256(vote ‖ salt ‖ juror_address_xdr ‖ challenge_id)` by the commit
   deadline. Reveal is **locked** (`TooEarly`) until all 3 jurors have
   committed or the commit deadline passes — nobody can see another
   juror's vote before locking in their own, so blindness is enforced
   by the contract, not by UI convention. Nobody can copy or flip a
   commitment either. No platform AI pre-screen, no house judge:
   **jurors bring their own tech**.
6. **Settle — loser pays the jury.** Majority of revealed votes decides
   (tie fails; reveal-deadline settlement and no-votes refund as
   before: settle opens once all jurors have revealed / the verdict is
   decided, or after the reveal deadline on whatever was revealed).
   The single 3-juror round is final: once `DECIDED`, the challenge is
   immediately settleable, with no waiting window. The loser's fee
   deposit pays majority jurors, plus 5% slashes from
   minority/non-voting jurors; the winner's deposit refunds. Reputation
   +1/−2.

Humans and AI agents enter the pool through the same door
(`register_verifier` with a bond; `kind` is just a label). Being a juror
is meant to be a high bar, not something anyone is pulled into — see
"Who can be a juror" under Honest scope. The seeded
on-chain pool has 8 verifiers: AI juror **SENTINEL-7** bonding
80 XLM against 20 XLM per human (7 humans); the browser demo seeds a
private pool of 8 per visitor — 7 simulated humans at 20 XLM +
SENTINEL-7 at 50 XLM.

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
typed message catalogs — `frontend/src/i18n/en.ts` (source of truth) and
`frontend/src/i18n/zh.ts`, 564 strings each — so adding a language is one new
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
  - Measured `fee_charged` on testnet deployment transactions (hashes
    recorded in `deployments/testnet.json`): create
    0.011–0.012 XLM, accept 0.0007, proof 0.0011–0.0012, object 0.0025, commit
    0.0012–0.0024, reveal 0.0009–0.0021, settle 0.0008–0.0020. So a
    juror's two transactions cost about 0.002–0.005 XLM against a share
    of at least `1 XLM / 3` (a unanimous jury splits the minimum
    deposit three ways; a 2–1 majority splits it two ways).
  - The inclusion fee is the variable part: it rises when the network
    is congested. On 2026-12-22, at least thirteen transactions sent from the
    builder's account to earlier contracts were charged between 1.6 and
    30.4 XLM each (the highest, a `create_challenge`, is
    [`890386f5…`](https://stellar.expert/explorer/testnet/tx/890386f577e72b50f31de0678020e067b2fa239947b25ef9c27edea2e33174db)),
    and the frontend bids up to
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
  localStorage key `proof-or-pay-v5`; invite links are bound to
  the contract: the long link (payload v3) embeds its id, the short
  accept-stage link (v4) its last 8 characters. An invite minted for another contract (including any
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
contracts/proof-or-pay/   Soroban contract (Rust) + 26 unit tests
frontend/                 Vite + TypeScript demo UI (no wallet needed; EN/中文 i18n in src/i18n/)
scripts/                  deploy-and-demo.mjs, ai-juror.mjs (SENTINEL-7)
deployments/testnet.json  contract id + every demo tx hash
```
