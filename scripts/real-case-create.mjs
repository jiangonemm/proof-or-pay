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

const CONTRACT_ID = "CDF4YLMXYUKUR4KZFMYOW5DHTBDHNZQ5ULA2PZDHHXNTTIHLJ2QTXHTA";
const ENV = new URL("../.env", import.meta.url).pathname;
const DEPLOY = new URL("../deployments/testnet.json", import.meta.url).pathname;
const record = JSON.parse(readFileSync(DEPLOY, "utf8"));
if (record.realCase) {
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
const deadlineUtc = Date.UTC(2026, 11, 29, 20, 0, 0) / 1000; // 2026-12-30 05:00 KST
const durationSecs = BigInt(deadlineUtc - Math.floor(Date.now() / 1000));
const appealWindowSecs = 3600n;      // 1h to appeal a jury verdict
const voteWindowSecs = 86400n;       // jurors get 24h to commit+reveal
const acceptWindowSecs = 172800n;    // Daisy has 48h to accept
const objectionWindowSecs = 86400n;  // Daisy has 24h to object to proof

const created = await sendTx(challenger, invoke(CONTRACT_ID, "create_challenge", [
  addr(challenger.publicKey()), addr(beneficiary.publicKey()), u64(POOL_ID), str(goal),
  i128(stakeXlm * XLM), i128(feeXlm * XLM), u64(durationSecs),
  u64(appealWindowSecs), u64(voteWindowSecs), u64(acceptWindowSecs),
  u64(objectionWindowSecs),
]), `create real case (stake ${stakeXlm} + fee deposit ${feeXlm} XLM)`);
const id = BigInt(created.value);
const ch = await readContract(CONTRACT_ID, "get_challenge", [u64(id)], challenger.publicKey());
const balAfter = await balanceXlm(challenger.publicKey());

const payload = {
  v: 1, cid: Number(id), secret: beneficiary.secret(), label: "Daisy (friend)",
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
  voteWindowSecs: Number(voteWindowSecs),
  appealWindowSecs: Number(appealWindowSecs),
  proofDeadlineNote: "duration runs from Daisy's accept time; sized so prompt acceptance lands the deadline at 2026-12-30 05:00 KST",
  createdAtUtc: new Date().toISOString(),
};
writeFileSync(DEPLOY, JSON.stringify(record, null, 2) + "\n");
console.log(JSON.stringify({
  challengeId: Number(id), code: ch.code, createTx: created.hash,
  balanceBefore: balBefore, balanceAfter: balAfter, inviteLink,
}, null, 2));
