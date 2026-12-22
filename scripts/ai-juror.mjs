// SENTINEL-7 — an AI-agent juror for Proof or Pay.
//
// Registers itself in the verifier pool by bonding testnet XLM (same
// door as human jurors), then watches a challenge: if it is drawn into
// the jury it judges the proof with its own tech and votes blind via
// commit-reveal, earning the verification fee at settlement.
//
// Judging logic (honest label): rule-based, not a vision model. It
// fetches the proof URI and checks (1) the system code appears in the
// URI/content, (2) sha256(proof URI) matches the on-chain proof hash.
// A production agent would swap in a vision model; the protocol does
// not care — jurors bring their own tech, accuracy is enforced by the
// bond slash, not by the platform.
//
// Usage:
//   CONTRACT_ID=C... CHALLENGE_ID=1 node ai-juror.mjs
//   POOL_ID=1 (default) selects the verifier pool to bond into; it must
//   match the challenge's pool_id for the juror to be drawable.
// Key: AI_JUROR_SECRET in ../.env (created + Friendbot-funded if absent).
import { nativeToScVal } from "@stellar/stellar-sdk";
import {
  XLM, POOL_ID, addr, i128, u64, u32, bytesN32, bytes,
  loadOrCreateAccount, sendTx, invoke, readContract, commitHash, newSalt, sha256,
} from "./lib.mjs";

const CONTRACT_ID = process.env.CONTRACT_ID;
const CHALLENGE_ID = BigInt(process.env.CHALLENGE_ID || "1");
if (!CONTRACT_ID) throw new Error("set CONTRACT_ID");

const me = await loadOrCreateAccount(new URL("../.env", import.meta.url).pathname, "AI_JUROR_SECRET");
console.log("AI juror:", me.publicKey(), "| pool", POOL_ID.toString());

// Bond into the pool if not already registered there.
try {
  const v = await readContract(CONTRACT_ID, "get_verifier",
    [u64(POOL_ID), addr(me.publicKey())], me.publicKey());
  console.log("already in pool, bond stroops:", v.stake.toString());
} catch {
  await sendTx(me, invoke(CONTRACT_ID, "register_verifier",
    [addr(me.publicKey()), u64(POOL_ID), i128(80n * XLM), u32(1)]), "AI juror bonds 80 XLM");
}

const ch = await readContract(CONTRACT_ID, "get_challenge", [u64(CHALLENGE_ID)], me.publicKey());
console.log("challenge:", ch.goal, "| pool", ch.pool_id.toString(), "| status", ch.status,
  "| code", ch.code, "| proof", ch.proof_uri);
if (BigInt(ch.pool_id) !== POOL_ID) {
  console.log(`warning: challenge is in pool ${ch.pool_id}, juror bonded into pool ${POOL_ID} — set POOL_ID=${ch.pool_id}`);
}
if (!ch.jury.includes(me.publicKey())) {
  console.log("not drawn for this jury — nothing to do (random draw, stake-weighted)");
  process.exit(0);
}

// Judge: code present + hash matches.
let content = "";
try {
  const r = await fetch(ch.proof_uri);
  content = await r.text();
} catch { /* URI may be a placeholder; fall back to URI string checks */ }
const codeOk = ch.proof_uri.includes(ch.code) || content.includes(ch.code);
const hashOk = sha256(ch.proof_uri).equals(Buffer.from(ch.proof_hash));
const vote = codeOk && hashOk;
console.log(`judging: codeOk=${codeOk} hashOk=${hashOk} -> vote ${vote ? "PASS" : "FAIL"}`);

const salt = newSalt();
await sendTx(me, invoke(CONTRACT_ID, "commit_vote",
  [addr(me.publicKey()), u64(CHALLENGE_ID),
   bytesN32(commitHash(vote, salt, me.publicKey(), CHALLENGE_ID))]), "AI juror commits blind vote");
// In production the agent waits for all commits; reveal is safe anytime
// after committing because the hash binds the vote.
await sendTx(me, invoke(CONTRACT_ID, "reveal_vote",
  [addr(me.publicKey()), u64(CHALLENGE_ID), nativeToScVal(vote, { type: "bool" }), bytes(salt)]),
  "AI juror reveals vote");
console.log("done — verification fee lands at settle() if in the majority");
