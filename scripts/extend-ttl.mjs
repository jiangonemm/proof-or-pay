// Extend the deployed contract instance TTL (testnet) and record it
// in deployments/testnet.json. Usage: node extend-ttl.mjs [ledgers]
import {
  Address, Operation, SorobanDataBuilder, TransactionBuilder, rpc, xdr,
} from "@stellar/stellar-sdk";
import { readFileSync, writeFileSync } from "node:fs";
import { PASSPHRASE, loadOrCreateAccount, server } from "./lib.mjs";

const ENV = new URL("../.env", import.meta.url).pathname;
const DEPLOY = new URL("../deployments/testnet.json", import.meta.url).pathname;
const record = JSON.parse(readFileSync(DEPLOY, "utf8"));
const cid = record.contractId;
const ledgers = Number(process.argv[2] || 500_000);

const instanceKey = xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
  contract: Address.fromString(cid).toScAddress(),
  key: xdr.ScVal.scvLedgerKeyContractInstance(),
  durability: xdr.ContractDataDurability.persistent,
}));

async function liveUntil() {
  const r = await server.getLedgerEntries(instanceKey);
  return { latest: r.latestLedger, liveUntil: r.entries[0]?.liveUntilLedgerSeq ?? null };
}

console.log("before", await liveUntil());
const deployer = await loadOrCreateAccount(ENV, "DEPLOYER_SECRET");
const account = await server.getAccount(deployer.publicKey());
let tx = new TransactionBuilder(account, { fee: "1000000", networkPassphrase: PASSPHRASE })
  .addOperation(Operation.extendFootprintTtl({ extendTo: ledgers }))
  .setSorobanData(new SorobanDataBuilder().setReadOnly([instanceKey]).build())
  .setTimeout(120)
  .build();
const sim = await server.simulateTransaction(tx);
if (rpc.Api.isSimulationError(sim)) throw new Error(`extend sim: ${sim.error}`);
tx = rpc.assembleTransaction(tx, sim).build();
tx.sign(deployer);
const sent = await server.sendTransaction(tx);
if (sent.status === "ERROR") throw new Error(`extend send: ${JSON.stringify(sent)}`);
let res = await server.getTransaction(sent.hash);
for (let i = 0; i < 40 && res.status === "NOT_FOUND"; i++) {
  await new Promise((r) => setTimeout(r, 1500));
  res = await server.getTransaction(sent.hash);
}
if (res.status !== "SUCCESS") throw new Error(`extend tx ${sent.hash} status ${res.status}`);
const after = await liveUntil();
console.log("after", after, "tx", sent.hash);
record.ttl = {
  extendTx: sent.hash,
  extendedToLedgers: ledgers,
  latestLedgerAtExtend: after.latest,
  liveUntilLedger: after.liveUntil,
  note: "contract instance TTL extended after redeploy; ~5s/ledger on testnet",
};
writeFileSync(DEPLOY, JSON.stringify(record, null, 2) + "\n");
console.log(JSON.stringify(record.ttl, null, 2));
