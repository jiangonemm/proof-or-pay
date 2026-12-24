// Challenge #3: the AI-agent juror (SENTINEL-7) works standalone.
// Creates a challenge in the demo pool, friend accepts, proof, friend objects (jury convenes)
// (retrying with a fresh challenge until SENTINEL-7 is drawn — the
// abandoned rounds settle via the no-votes deadline refund), then runs
// scripts/ai-juror.mjs as a separate process to judge + vote, has the
// human jurors vote, and settles. Merges the tx hashes into
// deployments/testnet.json under challenge3_aiJurorStandalone.
// Usage: CONTRACT_ID=C... node ai-juror-demo.mjs
import { nativeToScVal } from "@stellar/stellar-sdk";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import {
  XLM, POOL_ID, addr, i128, u64, str, bytesN32, bytes,
  loadOrCreateAccount, sendTx, invoke, readContract, commitHash, newSalt, sha256,
} from "./lib.mjs";

const CONTRACT_ID = process.env.CONTRACT_ID;
if (!CONTRACT_ID) throw new Error("set CONTRACT_ID");
const ENV = new URL("../.env", import.meta.url).pathname;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const deployer = await loadOrCreateAccount(ENV, "DEPLOYER_SECRET");
const challenger = await loadOrCreateAccount(ENV, "CHALLENGER_SECRET");
const beneficiary = await loadOrCreateAccount(ENV, "BENEFICIARY_SECRET");
const aiJuror = await loadOrCreateAccount(ENV, "AI_JUROR_SECRET");
const humans = [];
for (let i = 1; i <= 7; i++) humans.push(await loadOrCreateAccount(ENV, `JUROR${i}_SECRET`));
const byAddress = new Map([aiJuror, ...humans].map((kp) => [kp.publicKey(), kp]));

let record = null;
for (let attempt = 1; attempt <= 6 && !record; attempt++) {
  const created = await sendTx(challenger, invoke(CONTRACT_ID, "create_challenge", [
    addr(challenger.publicKey()), addr(beneficiary.publicKey()), u64(POOL_ID),
    str("Gym at 6am — AI juror on duty"), i128(15n * XLM), i128(2n * XLM),
    u64(3600), u64(120), u64(120), u64(3600), u64(3600),
  ]), `create challenge (attempt ${attempt})`);
  const id = BigInt(created.value);
  await sendTx(beneficiary, invoke(CONTRACT_ID, "accept_challenge",
    [addr(beneficiary.publicKey()), u64(id)]), "friend accepts");
  let ch = await readContract(CONTRACT_ID, "get_challenge", [u64(id)], challenger.publicKey());
  const proofUri = `https://github.com/jiangonemm/proof-or-pay#proof-gym-code-${ch.code}`;
  const proof = await sendTx(challenger, invoke(CONTRACT_ID, "submit_proof", [
    addr(challenger.publicKey()), u64(id), bytesN32(sha256(proofUri)), str(proofUri), str(ch.code),
  ]), "submit proof");
  const juryTx = await sendTx(beneficiary, invoke(CONTRACT_ID, "object_to_proof", [addr(beneficiary.publicKey()), u64(id)]), "friend objects -> jury convenes");
  ch = await readContract(CONTRACT_ID, "get_challenge", [u64(id)], challenger.publicKey());
  console.log("jury:", ch.jury);
  if (!ch.jury.includes(aiJuror.publicKey())) {
    console.log("SENTINEL-7 not drawn; waiting out commit+reveal deadlines (240s) to refund via no-votes settle…");
    await sleep(250_000);
    await sendTx(deployer, invoke(CONTRACT_ID, "settle", [u64(id)]), "no-votes deadline refund");
    continue;
  }
  record = { id: Number(id), create: created.hash, submitProof: proof.hash, objectToProof: juryTx.hash, jury: ch.jury };

  // SENTINEL-7 judges and commits as its own process (reveal is
  // locked until every juror commits — split deadlines).
  const runAi = (extra) => execFileSync("node", [new URL("./ai-juror.mjs", import.meta.url).pathname], {
    env: { ...process.env, CONTRACT_ID, CHALLENGE_ID: String(id), POOL_ID: String(POOL_ID), ...extra },
    encoding: "utf8",
  });
  const out = runAi({ COMMIT_ONLY: "1" });
  console.log(out);
  record.aiJurorCommit = [...out.matchAll(/tx=([0-9a-f]{64})/g)].map((m) => m[1]).at(-1);

  // Human jurors commit PASS too, then everyone reveals.
  const humanVotes = [];
  for (const a of ch.jury) {
    if (a === aiJuror.publicKey()) continue;
    const kp = byAddress.get(a);
    const salt = newSalt();
    humanVotes.push({ a, kp, salt });
    await sendTx(kp, invoke(CONTRACT_ID, "commit_vote",
      [addr(a), u64(id), bytesN32(commitHash(true, salt, a, id))]), `human commit ${a.slice(0, 6)}`);
  }
  const out2 = runAi({ REVEAL_ONLY: "1" });
  console.log(out2);
  record.aiJurorReveal = [...out2.matchAll(/tx=([0-9a-f]{64})/g)].map((m) => m[1]).at(-1);
  for (const { a, kp, salt } of humanVotes) {
    await sendTx(kp, invoke(CONTRACT_ID, "reveal_vote",
      [addr(a), u64(id), nativeToScVal(true, { type: "bool" }), bytes(salt)]), `human reveal ${a.slice(0, 6)}`);
  }
  ch = await readContract(CONTRACT_ID, "get_challenge", [u64(id)], challenger.publicKey());
  console.log("decided outcome (1=pass):", ch.outcome);
  // verdict is final (no appeal): settle immediately
  record.settle = (await sendTx(deployer, invoke(CONTRACT_ID, "settle", [u64(id)]), "settle AI-juror challenge")).hash;
  record.outcome = ch.outcome;
}
if (!record) throw new Error("SENTINEL-7 never drawn in 6 attempts");

const depPath = new URL("../deployments/testnet.json", import.meta.url).pathname;
const dep = JSON.parse(readFileSync(depPath, "utf8"));
dep.challenge3_aiJurorStandalone = record;
writeFileSync(depPath, JSON.stringify(dep, null, 2));
console.log("DONE", JSON.stringify(record, null, 2));
