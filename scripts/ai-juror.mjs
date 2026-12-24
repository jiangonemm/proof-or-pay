// SENTINEL-7 — an AI-agent juror for Proof or Pay.
//
// Registers itself in the verifier pool by bonding testnet XLM (same
// door as human jurors), then watches a challenge: if it is drawn into
// the jury it judges the proof with its own tech and votes blind via
// commit-reveal, earning the verification fee at settlement.
//
// Judging logic (honest label): rule-based, not a vision model. It
// checks (1) the system code appears in the proof text, (2) the proof
// matches the on-chain proof hash. For a link proof it fetches the link.
// For a photo proof (pop-photo://…) only the hash is on-chain; the photo
// and caption travel in the invite link, so pass that as INVITE_LINK.
// Without it the agent abstains: it will not judge a photo it never got.
// A production agent would swap in a vision model; the protocol does
// not care — jurors bring their own tech, accuracy is enforced by the
// bond slash, not by the platform.
//
// Usage:
//   CONTRACT_ID=C... CHALLENGE_ID=1 node ai-juror.mjs
//   INVITE_LINK='https://…#invite=…' is needed for photo proofs. It holds
//   testnet demo keys: keep it out of logs and commits.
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
let proof; // what the on-chain hash was taken over
let text; // where the code has to appear
if (ch.proof_uri.startsWith("pop-photo://")) {
  const payload = (process.env.INVITE_LINK || "").split("#invite=")[1];
  const invite = payload ? JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) : {};
  if (!invite.proofPhoto || BigInt(invite.cid) !== CHALLENGE_ID) {
    console.error("photo proof: set INVITE_LINK to the updated invite link of this challenge (it carries the photo). Not voting.");
    process.exit(2);
  }
  proof = invite.proofPhoto;
  text = invite.proofText || "";
} else {
  proof = ch.proof_uri;
  text = ch.proof_uri;
  try {
    text += await (await fetch(ch.proof_uri)).text();
  } catch { /* URI may be a placeholder; fall back to URI string checks */ }
}
const codeOk = text.toUpperCase().includes(ch.code.toUpperCase());
const hashOk = sha256(proof).equals(Buffer.from(ch.proof_hash));
const vote = codeOk && hashOk;
console.log(`judging: codeOk=${codeOk} hashOk=${hashOk} -> vote ${vote ? "PASS" : "FAIL"}`);

// Split commit/reveal deadlines: reveal is locked (TooEarly) until
// every juror commits or the commit deadline passes. COMMIT_ONLY=1
// commits and saves {vote, salt} to .ai-juror-state.json (gitignored
// via .env pattern? no — keep it local, it is a vote salt, not a key);
// REVEAL_ONLY=1 loads it and reveals. Default: commit, then poll
// reveal until the gate opens or the reveal deadline passes.
import { readFileSync, writeFileSync } from "node:fs";
const STATE = new URL("../.ai-juror-state.json", import.meta.url).pathname;
let voteFinal = vote;
let salt;
if (process.env.REVEAL_ONLY) {
  const st = JSON.parse(readFileSync(STATE, "utf8"));
  if (BigInt(st.challengeId) !== CHALLENGE_ID) throw new Error("state is for another challenge");
  voteFinal = st.vote;
  salt = Buffer.from(st.saltHex, "hex");
} else {
  salt = newSalt();
  await sendTx(me, invoke(CONTRACT_ID, "commit_vote",
    [addr(me.publicKey()), u64(CHALLENGE_ID),
     bytesN32(commitHash(vote, salt, me.publicKey(), CHALLENGE_ID))]), "AI juror commits blind vote");
  writeFileSync(STATE, JSON.stringify({ challengeId: String(CHALLENGE_ID), vote, saltHex: salt.toString("hex") }) + "\n");
  if (process.env.COMMIT_ONLY) {
    console.log("committed; reveal locked until all commit or commit deadline (run REVEAL_ONLY=1 later)");
    process.exit(0);
  }
}
for (;;) {
  try {
    await sendTx(me, invoke(CONTRACT_ID, "reveal_vote",
      [addr(me.publicKey()), u64(CHALLENGE_ID), nativeToScVal(voteFinal, { type: "bool" }), bytes(salt)]),
      "AI juror reveals vote");
    break;
  } catch (e) {
    if (!/TooEarly|#18/.test(String(e))) throw e;
    const cur = await readContract(CONTRACT_ID, "get_challenge", [u64(CHALLENGE_ID)], me.publicKey());
    if (Math.floor(Date.now() / 1000) > Number(cur.reveal_deadline)) throw e;
    console.log("reveal still locked (waiting for all commits / commit deadline)…");
    await new Promise((r) => setTimeout(r, 15000));
  }
}
console.log("done — verification fee lands at settle() if in the majority");
