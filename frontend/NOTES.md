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

- `CONTRACT_ID` — paste the deployed Soroban contract id (56 chars, starts with `C`).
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

1. **▶ Start demo** — generates 1 challenger + 8 jurors (7 humans bonding 20 XLM each +
   rule-based AI agent `SENTINEL-7` bonding 50 XLM) in the browser, plus a random u64
   `pool_id` (`crypto.getRandomValues`, ≥ 10^12) that is this visitor's **private jury
   pool**. All 9 accounts are funded via Friendbot **in parallel** (progress shown as
   `Funding n/9…`), then the 8 jurors register into that pool via
   `register_verifier(verifier, pool_id, stake, kind)` (progress shown as
   `Registering juror n/8…`). The demo only reports "ready" when every account is funded
   **and** every juror is registered; a failure shows a human-readable error plus a
   **Retry** button that resumes from saved progress in the same pool (raw errors go to
   the transaction log, never into a toast). Accounts + `poolId` persist in
   `localStorage` (`proof-or-pay-v1`); "Reset demo" wipes them and the next Start demo
   generates fresh accounts and a fresh pool. Testnet only — never fund these keys for real.
2. **Create challenge** — goal, commitment stake (> 0), verification fee (**minimum
   1 XLM**, split only among majority jurors), duration (2 min demo option), beneficiary
   (validated as a Stellar address). Calls
   `create_challenge(challenger, beneficiary, pool_id, goal, stake, fee, duration_secs,
   appeal_window_secs=10, vote_window_secs=600)`. The system proof code (e.g. `POP-7K2Q`)
   is displayed big.
3. **Submit proof** — paste a proof link plus caption/text containing the code; anchors
   `sha256(proofUri)` via `submit_proof`. The AI juror is rule-based with no vision: it
   checks the code appears in the proof text and the link hash matches the anchored hash.
4. **Draw jury** — `assign_jury` picks 3 of the 8 bonded jurors in this visitor's pool.
   The vote deadline (`vote_deadline` from chain, else local estimate) counts down in the UI.
5. **Blind vote** — flip the top-right switch to **Juror view**, pick which drawn juror you are
   (demo identity), PASS/FAIL, commit. Only
   `sha256(vote_byte || salt || verifier_address_xdr || challenge_id_be64)` goes on-chain
   (`new Address(addr).toScVal().toXDR()`, challenge id as 8-byte big-endian); the salt
   stays in this browser. "Demo autopilot" commits the remaining jurors.
6. **Reveal → appeal window → settle** — after all commits, reveal; majority of the drawn
   jury decides (2 of 3). The UI then counts down the 10 s appeal window: only the
   **losing side** sees an Appeal button (pass → beneficiary, fail → challenger), and only
   when that account is held by this browser. Settle unlocks when the window closes and
   shows the money flow (stake back or to beneficiary; fee only to majority jurors).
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
  appeal_window_secs, vote_window_secs)`, `submit_proof`, `assign_jury`, `commit_vote`,
  `reveal_vote`, `appeal`, `settle`, `get_challenge`, `get_verifiers(pool_id)`,
  `get_verifier(pool_id, addr)`).
  Args: `Address.fromString().toScVal()`, `nativeToScVal(BigInt, {type:'i128'})` for stroops
  (1 XLM = 10^7), `nativeToScVal(BigInt, {type:'u64'})` for `pool_id`,
  `xdr.ScVal.scvBytes` for `BytesN<32>`/`Bytes`.
- `src/main.ts` — state (including persisted `poolId`), demo orchestration, rendering,
  event delegation. Simulation mode mirrors the same state machine locally so the UI is
  identical in both modes.
- `src/style.css` — poster/brutalist design system (Archivo Black + Space Grotesk/Mono).
- `index.html` — `#app` plus the `#toast` element outside it.

## Assumptions for the contract side to confirm

- `create_challenge` returns the `u64` challenge id as the tx return value; the frontend then
  calls `get_challenge` to fetch the system-issued `code`, `deadline`, `pool_id`,
  `vote_window_secs` and `vote_deadline` (seconds since epoch).
- `get_challenge` struct fields as specified; `status` 0–5, `outcome` 0–2 as specified.
  If the struct also exposes `appeal_deadline`, the frontend uses it; otherwise the appeal
  countdown is approximated locally from when the verdict is first seen.
- `appeal(appellant, id, appeal_fee)` moves the challenge back to a votable state with a fresh
  jury (frontend then re-reads `get_challenge`; if the contract instead expects a separate
  `assign_jury` call after appeal, add it in `appeal()` in `src/main.ts`).
- `settle` is callable by anyone (frontend signs with the challenger demo account) and handles
  the decided case, the expired-no-proof case (`ExpiredPaid`), and the vote-deadline-passed
  case with unrevealed votes.
- Appeal window passed by the frontend is 10 s, vote window 600 s; appeal bond = the
  challenge's verification fee; verification fee minimum is 1 XLM (validated in the UI).

## Wording

"Commitment stake" everywhere — no betting/gambling language. English UI with a few Chinese
accents （今日验证码 / 说到做到，做不到赔付）.
