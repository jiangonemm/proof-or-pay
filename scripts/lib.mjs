import {
  Address, BASE_FEE, Contract, Keypair, Networks, Operation,
  Transaction, TransactionBuilder, nativeToScVal, rpc, scValToNative, xdr,
} from "@stellar/stellar-sdk";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync, existsSync } from "node:fs";

export const RPC_URL = process.env.STELLAR_RPC_URL || "https://soroban-testnet.stellar.org";
export const PASSPHRASE = Networks.TESTNET;
export const NATIVE_TOKEN_ID = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
export const XLM = 10_000_000n;
export const server = new rpc.Server(RPC_URL);
// Verifier pools are isolated on-chain by pool_id; the demo scripts
// share pool 1 unless POOL_ID overrides it.
export const POOL_ID = BigInt(process.env.POOL_ID || "1");
// Seconds jurors get to commit after assignment, then to reveal
// after the commit deadline (reveal opens earlier once all commit).
export const COMMIT_WINDOW_SECS = 3600;
export const REVEAL_WINDOW_SECS = 3600;

export const addr = (a) => Address.fromString(a).toScVal();
export const i128 = (n) => nativeToScVal(BigInt(n), { type: "i128" });
export const u64 = (n) => nativeToScVal(BigInt(n), { type: "u64" });
export const u32 = (n) => nativeToScVal(Number(n), { type: "u32" });
export const str = (s) => nativeToScVal(s, { type: "string" });
export const bytesN32 = (buf) => xdr.ScVal.scvBytes(buf);
export const bytes = (buf) => xdr.ScVal.scvBytes(buf);

export async function friendbot(publicKey) {
  const r = await fetch(`https://friendbot.stellar.org/?addr=${publicKey}`);
  if (!r.ok) throw new Error(`friendbot ${r.status}`);
  return r.json();
}

export async function loadOrCreateAccount(envFile, name) {
  let env = {};
  if (existsSync(envFile)) {
    for (const line of readFileSync(envFile, "utf8").split("\n")) {
      const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
      if (m) env[m[1]] = m[2];
    }
  }
  if (env[name]) return Keypair.fromSecret(env[name]);
  const kp = Keypair.random();
  await friendbot(kp.publicKey());
  env[name] = kp.secret();
  writeFileSync(envFile, Object.entries(env).map(([k, v]) => `${k}=${v}`).join("\n") + "\n");
  console.log(`created+funded ${name}: ${kp.publicKey()}`);
  return kp;
}

export async function sendTx(sourceKp, operation, label) {
  const account = await server.getAccount(sourceKp.publicKey());
  let tx = new TransactionBuilder(account, { fee: "1000000", networkPassphrase: PASSPHRASE })
    .addOperation(operation)
    .setTimeout(120)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(`${label}: sim ${sim.error}`);
  try {
    tx = rpc.assembleTransaction(tx, sim).build();
    tx.sign(sourceKp);
  } catch (e) {
    if (!String(e.message).includes("exceeds the maximum uint32")) throw e;
    // CAP-66: resource fee (contract-code rent) can exceed the u32 tx
    // fee field; wrap in a fee-bump whose outer fee is i64.
    const envelope = tx.toEnvelope();
    const inner = envelope.v1.tx;
    inner.ext = xdr.TransactionExt.sorobanData(sim.transactionData.build());
    inner.fee = 100000;
    const auth = sim.result?.auth ?? [];
    if (auth.length) inner.operations[0].body.value.auth = auth;
    const innerTx = new Transaction(envelope, PASSPHRASE);
    innerTx.sign(sourceKp);
    const resourceFee = BigInt(sim.minResourceFee);
    tx = TransactionBuilder.buildFeeBumpTransaction(
      sourceKp, (resourceFee / 2n + 100000n).toString(), innerTx, PASSPHRASE);
    tx.sign(sourceKp);
    console.log(`  (fee-bump wrap, resource fee ${resourceFee} stroops)`);
  }
  const sent = await server.sendTransaction(tx);
  if (sent.status === "ERROR") throw new Error(`${label}: send error ${JSON.stringify(sent)}`);
  let res = await server.getTransaction(sent.hash);
  for (let i = 0; i < 40 && res.status === "NOT_FOUND"; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    res = await server.getTransaction(sent.hash);
  }
  if (res.status !== "SUCCESS") throw new Error(`${label}: tx ${sent.hash} status ${res.status}`);
  const value = res.returnValue ? scValToNative(res.returnValue) : null;
  console.log(`✓ ${label}  tx=${sent.hash}`);
  return { hash: sent.hash, value };
}

export function invoke(contractId, method, args) {
  return new Contract(contractId).call(method, ...args);
}

export async function readContract(contractId, method, args, sourcePublic) {
  const account = await server.getAccount(sourcePublic);
  const tx = new TransactionBuilder(account, { fee: "1000000", networkPassphrase: PASSPHRASE })
    .addOperation(invoke(contractId, method, args))
    .setTimeout(60)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(`${method} sim: ${sim.error}`);
  return scValToNative(sim.result.retval);
}

// Blind-vote commitment, bound to the juror and the challenge so a
// copied hash cannot be revealed by anyone else. Must match the
// contract's vote_commit_hash exactly:
//   sha256(vote_byte || salt || verifier_address_xdr || challenge_id_be64)
// vote_byte: 1 = pass, 0 = fail. verifier_address_xdr: ScVal XDR of
// the juror Address (contract: Address::to_xdr). challenge_id_be64:
// u64 challenge id, 8-byte big-endian.
export function commitHash(vote, salt, verifierAddress, challengeId) {
  const idBe64 = Buffer.alloc(8);
  idBe64.writeBigUInt64BE(BigInt(challengeId));
  return createHash("sha256")
    .update(Buffer.from([vote ? 1 : 0]))
    .update(salt)
    .update(Address.fromString(verifierAddress).toScVal().toXDR())
    .update(idBe64)
    .digest();
}
export const newSalt = () => randomBytes(16);
export const sha256 = (s) => createHash("sha256").update(s).digest();
