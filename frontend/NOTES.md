# Proof or Pay — frontend notes

Vite + TypeScript (vanilla, no React). One dependency: `@stellar/stellar-sdk` (^17.5.0 —
13.x could not decode newer testnet XDR and reported `Bad union switch: 4` on
transactions that had actually succeeded on-chain).

## Run it

```bash
cd frontend
npm install
npm run dev        # http://localhost:5173
npm run build      # type-check + static site in dist/ (verified passing)
npm run preview    # serve the built site
```

## Going live on testnet (the one thing to change)

Edit `src/config.ts`:

- `CONTRACT_ID` — currently
  `CBXZ7CSIBZD4DQMI5IXTJK7K33TNDPWWIKEJIJJTVZ4HF4WG77QMRIAU`
  ([explorer](https://stellar.expert/explorer/testnet/contract/CBXZ7CSIBZD4DQMI5IXTJK7K33TNDPWWIKEJIJJTVZ4HF4WG77QMRIAU));
  paste the deployed Soroban contract id (56 chars, starts with `C`) after a redeploy.
  The code always reads it from `src/config.ts`; until a real id is set there the UI runs
  in a clearly-labelled **local simulation mode**: full flow + demo data, `◇` log entries,
  **no fake tx hashes**.
- `NATIVE_TOKEN_ID` — native XLM SAC id for the deployment.
- `NETWORK_PASSPHRASE`, `RPC_URL` (`https://soroban-testnet.stellar.org`),
  `HORIZON_URL` (`https://horizon-testnet.stellar.org`) are already set for testnet.

No other code changes needed: `isContractDeployed()` flips the UI from simulation to real
Soroban calls automatically, and every write then shows its hash linked to
`https://stellar.expert/explorer/testnet/tx/<hash>`.

## Demo flow (judges, no wallet)

1. **▶ Start demo** — generates 1 challenger + 1 friend + 8 jurors (7 humans bonding 20 XLM each +
   rule-based AI agent `SENTINEL-7` bonding 50 XLM) in the browser, plus a random u64
   `pool_id` (`crypto.getRandomValues`, ≥ 10^12) that is this visitor's **private jury
   pool**. All 10 accounts are funded via Friendbot **in parallel** (progress shown as
   `Funding n/10…`), then the 8 jurors register into that pool via
   `register_verifier(verifier, pool_id, stake, kind)` (progress shown as
   `Registering juror n/8…`). The demo only reports "ready" when every account is funded
   **and** every juror is registered; a failure shows a human-readable error plus a
   **Retry** button that resumes from saved progress in the same pool (raw errors go to
   the transaction log, never into a toast). Accounts + `poolId` persist in
   `localStorage` (`proof-or-pay-v3`); "Reset demo" wipes them and the next Start demo
   generates fresh accounts and a fresh pool. Testnet only — never fund these keys for real.
2. **Create challenge** — goal, commitment stake (> 0), jury-fee deposit (**minimum 1 XLM, at most the stake and at most 10,000 XLM**, refunded unless a jury convenes and you lose), duration (≤ 365 days), friend/beneficiary address. Calls `create_challenge(..., vote_window_secs=600, accept_window_secs=86400, objection_window_secs=600)` (accept window capped at 30 days; objection/vote windows each 60s–7d, demo objection 600s). Then the friend must `accept_challenge` (same device button, or invite link `#invite=...` carrying the testnet demo friend identity + proof photo in the fragment) or `decline_challenge` for a full refund. Invite links are payload **v3** and embed the contract id; a link whose contract does not match the current contract (including any pre-v3 link) is refused before import with an expired/invalid-link message.
3. **Submit proof** — upload a proof photo showing the code (downscaled JPEG in
   localStorage; or generate a demo proof card; or paste a link) plus caption with the
   code; anchors `sha256(photo)` via `submit_proof` with URI `pop-photo://sha256/<hash>`.
   Photo is displayed next to its hash for friend/jurors. The photo travels in the invite link, so a friend on
   another device needs the **updated** link after the proof is in. AI juror is rule-based, no
   vision: code in caption + photo hash matches anchored hash.
4. **Default pass or objection** — proof passes by default after the 10-minute objection
   window (settle refunds all). Friend `object_to_proof` posts a matching deposit and
   convenes 3 of the 8 bonded jurors; loser pays the jury.
5. **Blind vote** — flip the top-right switch to **Juror view**, pick which drawn juror you are
   (demo identity), PASS/FAIL, commit. Only
   `sha256(vote_byte || salt || verifier_address_xdr || challenge_id_be64)` goes on-chain
   (`new Address(addr).toScVal().toXDR()`, challenge id as 8-byte big-endian); the salt
   stays in this browser. "Demo autopilot" commits the remaining jurors.
6. **Reveal → final verdict → settle immediately** — reveal any time after your own commit and before the vote deadline (the UI does not gate reveal on all jurors committing: if one juror never commits, timely voters must still be able to reveal or they would be slashed as unrevealed); majority of the drawn
   jury decides (2 of 3). That single 3-juror round is final (finality
   tradeoff: no appeal can overturn a wrong or unlucky verdict — the price
   of fast settlement for small, friend-watched stakes), so once `DECIDED`
   the Settle button is available right away, with no waiting window. It
   shows the money flow (stake back or to beneficiary; loser's deposit only to majority jurors, winner's deposit refunded).
   Reputation starts at 0, +1 with the majority, −2 against it.
   If the vote deadline passes with votes unrevealed, a Settle button appears and settles
   on the revealed votes.
7. **⏰ Timeout payout demo** — creates a 15-second challenge; submit nothing, watch it expire,
   settle, and the stake pays the beneficiary (`ExpiredPaid`). The "challenge live" toast
   only appears if creation actually succeeded.

Also on the page: jury pool cards (human/AI, bond, reputation), challenge list + leaderboard
(click a row to open it in the arena), transaction log with explorer links, how-it-works.
Example challenges are labelled `example`. The `#toast` element lives in `index.html`
outside `#app`, so re-rendering never wipes a toast.

## Code map

- `src/config.ts` — contract id / network constants (edit here after deploy).
- `src/stellar.ts` — all chain interaction: `rpc.Server`, `prepareTransaction` → sign with the
  local demo `Keypair` → `sendTransaction` → poll `getTransaction`; reads via `simulateTransaction`
  + `scValToNative`. Typed wrappers in `chain.*` match the contract interface exactly
  (`register_verifier(verifier, pool_id, stake, kind)`,
  `create_challenge(challenger, beneficiary, pool_id, goal, stake, fee, duration_secs,
  vote_window_secs, accept_window_secs, objection_window_secs)`, `accept_challenge`, `decline_challenge`, `submit_proof`, `object_to_proof`, `commit_vote`,
  `reveal_vote`, `settle`, `get_challenge`, `get_verifiers(pool_id)`,
  `get_verifier(pool_id, addr)`).
  Args: `Address.fromString().toScVal()`, `nativeToScVal(BigInt, {type:'i128'})` for stroops
  (1 XLM = 10^7), `nativeToScVal(BigInt, {type:'u64'})` for `pool_id`,
  `xdr.ScVal.scvBytes` for `BytesN<32>`/`Bytes`.
- `src/main.ts` — state (including persisted `poolId`), demo orchestration, rendering,
  event delegation. Simulation mode mirrors the same state machine locally so the UI is
  identical in both modes.
- `src/i18n/` — message catalogs + registry. `en.ts` is the source of truth
  (524 strings, exports `MessageKey`); `zh.ts` is `Record<MessageKey, string>`
  so missing translations fail the build; `index.ts` holds the `LOCALES`
  registry, `t(key, params)` with `{name}` interpolation, locale detection
  (saved choice → browser language → English) and persistence
  (`proof-or-pay-lang`). The header EN/中文 switch is generated from the
  registry; switching re-renders in place, state untouched, and a still-default
  goal follows the language while typed text is kept. **Add a language**: copy
  `en.ts`, translate values keeping `{param}` placeholders, add one `LOCALES`
  line. `test/i18n.test.mjs` checks key/placeholder parity.
- `src/style.css` — poster/brutalist design system (Archivo Black + Space Grotesk/Mono).
- `index.html` — `#app` plus the `#toast` element outside it.

## Assumptions for the contract side to confirm

- `create_challenge` returns the `u64` challenge id as the tx return value; the frontend then
  calls `get_challenge` to fetch the system-issued `code`, `deadline`, `pool_id`,
  `vote_window_secs` and `vote_deadline` (seconds since epoch).
- `get_challenge` struct fields as specified; `status` 0–7 (0 pending acceptance, 1 proof/objection window, 2 jury, 3 decided, 4 settled, 5 expired-paid, 6 active, 7 declined), `outcome` 0–2 as specified.
  `DECIDED` (3) is final and immediately settleable.
- `settle` is callable by anyone (frontend signs with the challenger demo account) and handles
  the decided case, the expired-no-proof case (`ExpiredPaid`), and the vote-deadline-passed
  case with unrevealed votes.
- Vote window 600 s, accept window 86400 s (24 h), objection window 600 s;
  deposit minimum 1 XLM, at most the stake and at most 10,000 XLM. Error
  codes 15–17 are retired; all other contract error codes are unchanged.

## Two devices, many visitors

- **One cast per browser.** An invite never replaces the jury pool or juror keys of a browser that already ran its own
  demo. If that visitor objects, the jurors vote in the challenger's browser and the result syncs back.
- **Votes come from the chain.** The contract has no view for votes, so `readJuryVotes()` reads the `Commits(id)` /
  `Reveals(id)` storage entries. Salts stay on the device that committed: only that device can reveal.
  Background reads that started before a write are dropped so they can't erase a salt.
- **Contract-bound state and invites.** Demo state persists under
  `proof-or-pay-v3`; invite payload v3 embeds `contract`. A mismatched or
  pre-v3 invite is refused with an expired/invalid-link message and imports
  nothing.
- **Simultaneous creates.** Challenge ids come from one global counter, so creates simulated in the same ledger collide
  and all but one trap (no stake moves). `create_challenge` re-prepares and retries (up to 30 attempts — 20 simultaneous
  creates landed 17/20 at a 12 cap, 20/20 at 30), but never after an ambiguous result.

## Wording

"Commitment stake" everywhere — no betting/gambling language. Full English and
Simplified Chinese UI (header switch, browser-language default); Chinese terms
are fixed: 挑战者 / 朋友 / 陪审员 / 押金 / 证明 / 反对 / 开庭 / 结算. Proper nouns
(Proof or Pay, Stellar, XLM, contract ids) are never translated.
