// Deploy Proof or Pay to Stellar testnet and run the loops on-chain:
// register jury pool POOL_ID (default 1; 7 humans + 1 AI agent = 8), then
//  #1 beneficiary accepts -> proof -> beneficiary objects -> jury
//     blind-votes 2-1 pass -> settle (objector's deposit pays jury)
//  #2 accepted, no proof, expires, auto-pays beneficiary
//  #3 accepted -> proof -> no objection -> passes by default, refund
//  #4 beneficiary declines -> full refund
// Records contract id + tx hashes to deployments/testnet.json.
// Testnet only, throwaway accounts in .env.
import { Address, Operation, nativeToScVal } from "@stellar/stellar-sdk";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import {
  XLM, NATIVE_TOKEN_ID, POOL_ID, COMMIT_WINDOW_SECS, REVEAL_WINDOW_SECS, addr, i128, u64, u32, str, bytesN32, bytes,
  loadOrCreateAccount, sendTx, invoke, readContract, commitHash, newSalt, sha256,
} from "./lib.mjs";

const ENV = new URL("../.env", import.meta.url).pathname;
const record = { network: "testnet", poolId: Number(POOL_ID), txs: {} };
try {
  const prev = JSON.parse(readFileSync(new URL("../deployments/testnet.json", import.meta.url), "utf8"));
  if (prev.contractId) record.previousContract = { contractId: prev.contractId, note: "superseded: empty/insufficient jury pool now rejected at create/accept (PoolTooSmall); previous real case abandoned on this contract, recreated on the new contract", realCase: prev.realCase ?? null };
} catch {}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const deployer = await loadOrCreateAccount(ENV, "DEPLOYER_SECRET");
const challenger = await loadOrCreateAccount(ENV, "CHALLENGER_SECRET");
const beneficiary = await loadOrCreateAccount(ENV, "BENEFICIARY_SECRET");
const aiJuror = await loadOrCreateAccount(ENV, "AI_JUROR_SECRET");
const humans = [];
for (let i = 1; i <= 7; i++) humans.push(await loadOrCreateAccount(ENV, `JUROR${i}_SECRET`));

// 1. Upload WASM + create contract instance
const wasm = readFileSync(new URL("../target/wasm32v1-none/release/proof_or_pay.wasm", import.meta.url));
const up = await sendTx(deployer, Operation.uploadContractWasm({ wasm }), "upload wasm");
record.txs.uploadWasm = up.hash;
const wasmHash = up.value;
const { randomBytes } = await import("node:crypto");
const salt = randomBytes(32); // fresh contract id on every redeploy
const create = await sendTx(deployer, Operation.createCustomContract({
  address: Address.fromString(deployer.publicKey()),
  wasmHash, salt,
}), "create contract");
record.txs.createContract = create.hash;
// createCustomContract return value is the contract address (string)
record.contractId = typeof create.value === "string" ? create.value : null;
if (!record.contractId) throw new Error("could not parse contract id: " + JSON.stringify(create.value));
console.log("contract:", record.contractId);
const writeRecord = () => writeFileSync(new URL("../deployments/testnet.json", import.meta.url), JSON.stringify(record, null, 2) + "\n");
writeRecord();
const C = record.contractId;

// 2. Initialize with native XLM token
record.txs.initialize = (await sendTx(deployer,
  invoke(C, "initialize", [addr(deployer.publicKey()), addr(NATIVE_TOKEN_ID)]), "initialize")).hash;

// 2b. Empty-pool guard: creating against a pool with no members must
// reject PoolTooSmall (#9) in simulation, before any funds lock.
try {
  await sendTx(challenger, invoke(C, "create_challenge", [
    addr(challenger.publicKey()), addr(beneficiary.publicKey()), u64(999999), str("empty pool probe"),
    i128(20n * XLM), i128(2n * XLM), u64(3600), u64(COMMIT_WINDOW_SECS),
    u64(REVEAL_WINDOW_SECS), u64(3600), u64(3600),
  ]), "create on empty pool (must be blocked)");
  throw new Error("empty-pool create unexpectedly succeeded");
} catch (e) {
  if (!/PoolTooSmall|#9/.test(String(e))) throw e;
  record.emptyPoolCreateBlocked = "create_challenge on empty pool 999999 rejected PoolTooSmall (#9) in simulation; no tx sent, no funds locked";
  console.log("✓ empty-pool create blocked (PoolTooSmall)");
}

// 3. Register jury pool: AI agent bonds more (weighted draw), humans 20 XLM
const pool = [{ kp: aiJuror, kind: 1, bond: 80n, label: "AI juror SENTINEL-7" },
  ...humans.map((kp, i) => ({ kp, kind: 0, bond: 20n, label: `human juror ${i + 1}` }))];
record.pool = [];
for (const p of pool) {
  const r = await sendTx(p.kp, invoke(C, "register_verifier",
    [addr(p.kp.publicKey()), u64(POOL_ID), i128(p.bond * XLM), u32(p.kind)]), `register ${p.label}`);
  record.pool.push({ label: p.label, address: p.kp.publicKey(), kind: p.kind, bondXlm: Number(p.bond), tx: r.hash });
}

// 4. Challenge 1: full loop, proof passes 2-1 (one human dissents)
const goal = "Post an AI video every day for 7 days — day 1 proof";
const created = await sendTx(challenger, invoke(C, "create_challenge", [
  addr(challenger.publicKey()), addr(beneficiary.publicKey()), u64(POOL_ID), str(goal),
  i128(20n * XLM), i128(2n * XLM), u64(3600), u64(COMMIT_WINDOW_SECS),
  u64(REVEAL_WINDOW_SECS), u64(3600), u64(3600),
]), "create challenge #1 (stake 20 + fee deposit 2 XLM)");
record.txs.acceptChallenge = (await sendTx(beneficiary, invoke(C, "accept_challenge",
  [addr(beneficiary.publicKey()), u64(BigInt(created.value))]),
  "beneficiary accepts challenge #1")).hash;
record.txs.createChallenge = created.hash;
const id1 = BigInt(created.value);
let ch = await readContract(C, "get_challenge", [u64(id1)], challenger.publicKey());
console.log("system code:", ch.code);
const proofUri = `https://github.com/jiangonemm/proof-or-pay#proof-day1-code-${ch.code}`;
record.txs.submitProof = (await sendTx(challenger, invoke(C, "submit_proof", [
  addr(challenger.publicKey()), u64(id1), bytesN32(sha256(proofUri)), str(proofUri), str(ch.code),
]), "submit proof with system code")).hash;

const juryTx = await sendTx(beneficiary, invoke(C, "object_to_proof",
  [addr(beneficiary.publicKey()), u64(id1)]),
  "beneficiary objects -> jury convenes (stake-weighted draw)");
record.txs.objectToProof = juryTx.hash;
ch = await readContract(C, "get_challenge", [u64(id1)], challenger.publicKey());
console.log("jury:", ch.jury);
const byAddress = new Map(pool.map((p) => [p.kp.publicKey(), p]));
const votes = ch.jury.map((a, i) => ({ juror: byAddress.get(a), vote: i < 2, salt: newSalt() }));
record.txs.commits = [];
for (const [i, v] of votes.entries()) {
  record.txs.commits.push((await sendTx(v.juror.kp, invoke(C, "commit_vote",
    [addr(v.juror.kp.publicKey()), u64(id1),
     bytesN32(commitHash(v.vote, v.salt, v.juror.kp.publicKey(), id1))]),
    `commit ${v.juror.label}`)).hash);
  if (i === 0) {
    // Split deadlines: reveal must be blocked (TooEarly) until every
    // juror has committed or the commit deadline passes.
    try {
      await sendTx(v.juror.kp, invoke(C, "reveal_vote",
        [addr(v.juror.kp.publicKey()), u64(id1), nativeToScVal(v.vote, { type: 'bool' }), bytes(v.salt)]),
        "early reveal (must be blocked)");
      throw new Error("early reveal unexpectedly succeeded");
    } catch (e) {
      if (!/TooEarly|#18/.test(String(e))) throw e;
      record.earlyRevealBlocked = "reveal_vote after 1/3 commits rejected TooEarly (#18) in simulation; no tx sent";
      console.log("✓ early reveal blocked (TooEarly) after 1/3 commits");
    }
  }
}
record.txs.reveals = [];
for (const v of votes) {
  record.txs.reveals.push((await sendTx(v.juror.kp, invoke(C, "reveal_vote",
    [addr(v.juror.kp.publicKey()), u64(id1), nativeToScVal(v.vote, { type: 'bool' }), bytes(v.salt)]),
    `reveal ${v.juror.label} vote=${v.vote}`)).hash);
}
ch = await readContract(C, "get_challenge", [u64(id1)], challenger.publicKey());
console.log("decided outcome (1=pass):", ch.outcome);
console.log("verdict is final (no appeal) — settling immediately");
const settled = await sendTx(deployer, invoke(C, "settle", [u64(id1)]), "settle challenge #1");
record.txs.settle = settled.hash;
record.challenge1 = { id: Number(id1), goal, code: ch.code, jury: ch.jury, outcome: ch.outcome };
writeRecord();

// 5. Challenge 2: no proof, expires, auto-pays beneficiary
const created2 = await sendTx(challenger, invoke(C, "create_challenge", [
  addr(challenger.publicKey()), addr(beneficiary.publicKey()), u64(POOL_ID),
  str("Gym at 6am tomorrow"), i128(10n * XLM), i128(1n * XLM), u64(15),
  u64(COMMIT_WINDOW_SECS), u64(REVEAL_WINDOW_SECS), u64(3600), u64(3600),
]), "create challenge #2 (15s after accept, will expire)");
record.txs.createChallenge2 = created2.hash;
const id2 = BigInt(created2.value);
record.txs.acceptChallenge2 = (await sendTx(beneficiary, invoke(C, "accept_challenge",
  [addr(beneficiary.publicKey()), u64(id2)]), "beneficiary accepts challenge #2")).hash;
console.log("waiting for challenge #2 to expire…");
await sleep(35_000); // ledger clock can lag wall clock; margin over 15s duration
record.txs.settleExpired = (await sendTx(deployer, invoke(C, "settle", [u64(id2)]),
  "settle expired challenge #2 (auto-payout)")).hash;
record.challenge2 = { id: Number(id2), outcome: "expired-paid" };
writeRecord();

// 6. Challenge 3: proof passes by default (no objection, no jury; 75s window = contract minimum 60s + margin)
const created3 = await sendTx(challenger, invoke(C, "create_challenge", [
  addr(challenger.publicKey()), addr(beneficiary.publicKey()), u64(POOL_ID),
  str("Read 30 pages tonight"), i128(10n * XLM), i128(1n * XLM), u64(3600),
  u64(COMMIT_WINDOW_SECS), u64(REVEAL_WINDOW_SECS), u64(3600), u64(75),
]), "create challenge #3 (75s objection window)");
record.txs.createChallenge3 = created3.hash;
const id3 = BigInt(created3.value);
record.txs.acceptChallenge3 = (await sendTx(beneficiary, invoke(C, "accept_challenge",
  [addr(beneficiary.publicKey()), u64(id3)]), "beneficiary accepts challenge #3")).hash;
const ch3 = await readContract(C, "get_challenge", [u64(id3)], challenger.publicKey());
const proof3 = `https://github.com/jiangonemm/proof-or-pay#proof-reading-code-${ch3.code}`;
record.txs.submitProof3 = (await sendTx(challenger, invoke(C, "submit_proof", [
  addr(challenger.publicKey()), u64(id3), bytesN32(sha256(proof3)), str(proof3), str(ch3.code),
]), "submit proof #3")).hash;
console.log("waiting out 75s objection window (no objection)…");
await sleep(95_000); // 75s window + ledger-clock margin
record.txs.settleDefaultPass = (await sendTx(deployer, invoke(C, "settle", [u64(id3)]),
  "settle challenge #3 (default pass, full refund)")).hash;
record.challenge3 = { id: Number(id3), outcome: "default-pass" };
writeRecord();

// 7. Challenge 4: beneficiary declines, full refund
const created4 = await sendTx(challenger, invoke(C, "create_challenge", [
  addr(challenger.publicKey()), addr(beneficiary.publicKey()), u64(POOL_ID),
  str("No sugar for a week"), i128(10n * XLM), i128(1n * XLM), u64(3600),
  u64(COMMIT_WINDOW_SECS), u64(REVEAL_WINDOW_SECS), u64(3600), u64(3600),
]), "create challenge #4 (will be declined)");
record.txs.createChallenge4 = created4.hash;
const id4 = BigInt(created4.value);
record.txs.declineChallenge4 = (await sendTx(beneficiary, invoke(C, "decline_challenge",
  [addr(beneficiary.publicKey()), u64(id4)]), "beneficiary declines challenge #4")).hash;
record.challenge4 = { id: Number(id4), outcome: "declined-refunded" };

mkdirSync(new URL("../deployments", import.meta.url), { recursive: true });
writeFileSync(new URL("../deployments/testnet.json", import.meta.url), JSON.stringify(record, null, 2));
console.log("\nDONE. contract:", C);
console.log(JSON.stringify(record, null, 2));
