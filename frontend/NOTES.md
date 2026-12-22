# Proof or Pay — frontend notes

Vite + TypeScript (vanilla, no React). One dependency: `@stellar/stellar-sdk`.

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
  Until then it is the placeholder `REPLACE_WITH_DEPLOYED_CONTRACT_ID` and the UI runs in a
  clearly-labelled **local simulation mode**: full flow + demo data, `◇` log entries, **no fake tx hashes**.
- `NATIVE_TOKEN_ID` — native XLM SAC id for the deployment (placeholder until deploy).
- `NETWORK_PASSPHRASE`, `RPC_URL` (`https://soroban-testnet.stellar.org`),
  `HORIZON_URL` (`https://horizon-testnet.stellar.org`) are already set for testnet.

No other code changes needed: `isContractDeployed()` flips the UI from simulation to real
Soroban calls automatically, and every write then shows its hash linked to
`https://stellar.expert/explorer/testnet/tx/<hash>`.

## Demo flow (judges, no wallet)

1. **▶ Start demo** — generates 1 challenger + 5 jurors (4 humans + AI agent `SENTINEL-7`)
   in the browser, funds each via Friendbot, registers jurors via `register_verifier`
   (humans bond 20 XLM, the AI agent bonds 50 XLM). Accounts persist in `localStorage`
   (`proof-or-pay-v1`); "Reset demo" wipes them. Testnet only — never fund these keys for real.
2. **Create challenge** — goal, commitment stake, verification fee, duration (2 min demo option),
   beneficiary. The system proof code (e.g. `POP-7K2Q`) is displayed big.
3. **Submit proof** — paste a proof link; the UI shows the code must appear inside the proof,
   checks an optional caption for the code, and anchors `sha256(proofUri)` via `submit_proof`.
4. **Draw jury** — `assign_jury` picks 3 of the 5 bonded jurors.
5. **Blind vote** — flip the top-right switch to **Juror view**, pick which drawn juror you are
   (demo identity), PASS/FAIL, commit. Only `sha256(vote_byte || salt)` goes on-chain; the salt
   stays in this browser. "Demo autopilot" commits the remaining jurors (the AI juror actually
   checks proof presence + hash match before voting).
6. **Reveal → settle** — after all 3 commits, reveal; 2/3 decides. Settle shows the money flow
   (stake back + fee split, or stake to beneficiary + fee split). **Appeal** posts a bond
   (= verification fee) and redraws a fresh jury for the next round.
7. **⏰ Timeout payout demo** — creates a 15-second challenge; submit nothing, watch it expire,
   settle, and the stake pays the beneficiary (`ExpiredPaid`).

Also on the page: jury pool cards (human/AI, bond, reputation), challenge list + leaderboard
(click a row to open it in the arena), transaction log with explorer links, how-it-works.

## Code map

- `src/config.ts` — contract id / network constants (edit here after deploy).
- `src/stellar.ts` — all chain interaction: `rpc.Server`, `prepareTransaction` → sign with the
  local demo `Keypair` → `sendTransaction` → poll `getTransaction`; reads via `simulateTransaction`
  + `scValToNative`. Typed wrappers in `chain.*` match the contract interface exactly
  (`register_verifier`, `create_challenge`, `submit_proof`, `assign_jury`, `commit_vote`,
  `reveal_vote`, `appeal`, `settle`, `get_challenge`, `get_verifiers`, `get_verifier`).
  Args: `Address.fromString().toScVal()`, `nativeToScVal(BigInt, {type:'i128'})` for stroops
  (1 XLM = 10^7), `xdr.ScVal.scvBytes` for `BytesN<32>`/`Bytes`.
- `src/main.ts` — state, demo orchestration, rendering, event delegation. Simulation mode mirrors
  the same state machine locally so the UI is identical in both modes.
- `src/style.css` — poster/brutalist design system (Archivo Black + Space Grotesk/Mono).

## Assumptions for the contract side to confirm

- `create_challenge` returns the `u64` challenge id as the tx return value; the frontend then
  calls `get_challenge` to fetch the system-issued `code` and `deadline` (seconds since epoch).
- `get_challenge` struct fields as specified; `status` 0–5, `outcome` 0–2 as specified.
- `appeal(appellant, id, appeal_fee)` moves the challenge back to a votable state with a fresh
  jury (frontend then re-reads `get_challenge`; if the contract instead expects a separate
  `assign_jury` call after appeal, add it in `appeal()` in `src/main.ts`).
- `settle` is callable by anyone (frontend signs with the challenger demo account) and handles
  both the decided case and the expired-no-proof case (`ExpiredPaid`).
- Appeal window passed by the frontend is 120 s; appeal bond = the challenge's verification fee.

## Wording

"Commitment stake" everywhere — no betting/gambling language. English UI with a few Chinese
accents （今日验证码 / 说到做到，做不到赔付）.
