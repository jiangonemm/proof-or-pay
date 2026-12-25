// Create the real case: JIANG stakes 100 testnet XLM on submitting
// Proof or Pay to Stellar Hacks before Dec 30; Daisy (demo friend
// identity) accepts via invite link. Guarded: refuses to run twice.
// Testnet only, throwaway accounts in .env. The invite link carries
// the friend's demo secret — hand it over privately, never publish.
import { readFileSync, writeFileSync } from "node:fs";
import {
  XLM, POOL_ID, addr, i128, u64, str,
  loadOrCreateAccount, sendTx, invoke, readContract,
} from "./lib.mjs";

const ENV = new URL("../.env", import.meta.url).pathname;
const DEPLOY = new URL("../deployments/testnet.json", import.meta.url).pathname;
const record = JSON.parse(readFileSync(DEPLOY, "utf8"));
const CONTRACT_ID = record.contractId;
if (record.realCase && record.realCase.contractId === CONTRACT_ID) {
  console.log("real case already created:", JSON.stringify(record.realCase, null, 2));
  process.exit(0);
}

const challenger = await loadOrCreateAccount(ENV, "CHALLENGER_SECRET");
const beneficiary = await loadOrCreateAccount(ENV, "BENEFICIARY_SECRET");

// Balances via Horizon (RPC getAccount has no balances).
async function balanceXlm(publicKey) {
  const r = await fetch(`https://horizon-testnet.stellar.org/accounts/${publicKey}`);
  const j = await r.json();
  return Number(j.balances?.find((b) => b.asset_type === "native")?.balance ?? 0);
}
const balBefore = await balanceXlm(challenger.publicKey());
console.log("challenger", challenger.publicKey(), "balance XLM:", balBefore);
if (balBefore < 200) throw new Error("balance too low; top up via friendbot first");

const goal = "Submit Proof or Pay to Stellar Hacks before Dec 30 — or pay my friend";
const stakeXlm = 100n;
const feeXlm = 10n; // jury-fee deposit, 10% of stake (loser pays)
const deadlineUtc = Date.UTC(2026, 11, 28, 17, 11, 0) / 1000; // target 2026-12-29 02:11 KST proof deadline; duration runs from Daisy's accept time, so prompt acceptance lands near the target
const durationSecs = BigInt(deadlineUtc - Math.floor(Date.now() / 1000));
// No appeal: one 3-juror round is the final verdict.
const commitWindowSecs = 43200n;     // jurors get 12h to commit
const revealWindowSecs = 43200n;     // then 12h to reveal (opens early once all commit)
const acceptWindowSecs = 86400n;     // Daisy has 24h to accept
const objectionWindowSecs = 21600n;  // Daisy has 6h to object, so it can settle Dec 29 before the video

const created = await sendTx(challenger, invoke(CONTRACT_ID, "create_challenge", [
  addr(challenger.publicKey()), addr(beneficiary.publicKey()), u64(POOL_ID), str(goal),
  i128(stakeXlm * XLM), i128(feeXlm * XLM), u64(durationSecs),
  u64(commitWindowSecs), u64(revealWindowSecs), u64(acceptWindowSecs),
  u64(objectionWindowSecs),
]), `create real case (stake ${stakeXlm} + fee deposit ${feeXlm} XLM)`);
const id = BigInt(created.value);
const ch = await readContract(CONTRACT_ID, "get_challenge", [u64(id)], challenger.publicKey());
const balAfter = await balanceXlm(challenger.publicKey());

const payload = {
  v: 3, contract: CONTRACT_ID, cid: Number(id), beneficiary: beneficiary.publicKey(), challenger: challenger.publicKey(), secret: beneficiary.secret(), label: "Daisy (friend)",
  poolId: String(POOL_ID), goal, challengerLabel: "JIANG",
  proofPhoto: "", proofText: "",
};
const b64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64")
  .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const inviteLink = `https://jiangonemm.github.io/proof-or-pay/#invite=${b64}`;

record.realCase = {
  id: Number(id), goal, stakeXlm: Number(stakeXlm), feeDepositXlm: Number(feeXlm),
  challenger: challenger.publicKey(), beneficiary: beneficiary.publicKey(),
  beneficiaryLabel: "Daisy (demo friend identity)",
  code: ch.code, status: "pending-acceptance",
  createTx: created.hash,
  durationSecs: Number(durationSecs),
  acceptWindowSecs: Number(acceptWindowSecs),
  objectionWindowSecs: Number(objectionWindowSecs),
  commitWindowSecs: Number(commitWindowSecs),
  revealWindowSecs: Number(revealWindowSecs),
  contractId: CONTRACT_ID,
  proofDeadlineNote: "duration runs from Daisy accept time; sized so prompt acceptance lands the proof deadline near 2026-12-29 02:11 KST; submit proof on the evening of Dec 28 KST to leave the full 6h objection window, settleable Dec 29 for the video; goal (submit before Dec 30) unchanged",
  createdAtUtc: new Date().toISOString(),
};
writeFileSync(DEPLOY, JSON.stringify(record, null, 2) + "\n");
writeFileSync(new URL("../.invite-link.txt", import.meta.url), inviteLink + "\n");
console.log(JSON.stringify({
  challengeId: Number(id), code: ch.code, createTx: created.hash,
  balanceBefore: balBefore, balanceAfter: balAfter,
  inviteLinkFile: ".invite-link.txt (gitignored; hand to Daisy privately, never publish)",
}, null, 2));
