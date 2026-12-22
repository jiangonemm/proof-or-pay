/**
 * stellar.ts — all Soroban / Stellar testnet interaction for Proof or Pay.
 *
 * Writes: build tx -> rpc.prepareTransaction (simulate + assemble)
 *         -> sign with the local demo Keypair -> sendTransaction
 *         -> poll getTransaction until SUCCESS / FAILED. Returns the hash.
 * Reads:  simulateTransaction against the contract, scValToNative the result.
 *
 * Amounts on-chain are stroops (1 XLM = 10^7 stroops), i128.
 */
import {
  Address,
  BASE_FEE,
  Contract,
  Keypair,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import {
  CONTRACT_ID,
  EXPLORER_TX_BASE,
  FRIENDBOT_URL,
  HORIZON_URL,
  NETWORK_PASSPHRASE,
  RPC_URL,
  isContractDeployed,
} from './config';

export { isContractDeployed };

export const STROOPS_PER_XLM = 10_000_000n;

export function xlmToStroops(xlm: number | string): bigint {
  const [whole, frac = ''] = String(xlm).trim().split('.');
  const fracPadded = (frac + '0000000').slice(0, 7);
  const sign = whole.startsWith('-') ? -1n : 1n;
  return sign * (BigInt(whole.replace('-', '') || '0') * STROOPS_PER_XLM + BigInt(fracPadded || '0'));
}

export function stroopsToXlm(stroops: bigint | number | string): string {
  const v = BigInt(stroops);
  const whole = v / STROOPS_PER_XLM;
  const frac = (v % STROOPS_PER_XLM).toString().padStart(7, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : `${whole}`;
}

export function explorerTxUrl(hash: string): string {
  return `${EXPLORER_TX_BASE}/${hash}`;
}

export function explorerAccountUrl(publicKey: string): string {
  return `https://stellar.expert/explorer/testnet/account/${publicKey}`;
}

// ---------------------------------------------------------------------------
// ScVal argument builders (contract interface — see NOTES.md)
// ---------------------------------------------------------------------------

export const argAddress = (addr: string): xdr.ScVal => Address.fromString(addr).toScVal();
export const argI128 = (stroops: bigint): xdr.ScVal => nativeToScVal(stroops, { type: 'i128' });
export const argU64 = (n: number | bigint): xdr.ScVal => nativeToScVal(BigInt(n), { type: 'u64' });
export const argU32 = (n: number): xdr.ScVal => nativeToScVal(n, { type: 'u32' });
export const argBool = (b: boolean): xdr.ScVal => nativeToScVal(b);
export const argString = (s: string): xdr.ScVal => nativeToScVal(s, { type: 'string' });

/** BytesN<32> / Bytes from raw bytes. */
export function argBytes(bytes: Uint8Array): xdr.ScVal {
  return xdr.ScVal.scvBytes(bytes as never);
}

/** True for a well-formed Stellar account address (G…, valid checksum). */
export function isValidAddress(addr: string): boolean {
  return StrKey.isValidEd25519PublicKey(addr.trim());
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.replace(/^0x/, '');
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function sha256Hex(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource);
  return bytesToHex(new Uint8Array(digest));
}

/**
 * commit_hash = sha256( vote_byte(0/1) || salt || verifier_address_xdr
 *                       || challenge_id_be64 ) — must match the contract.
 * Binding the hash to the verifier and the challenge stops a commit from
 * being replayed by another juror or in another challenge/round.
 */
export async function commitHashHex(
  vote: boolean,
  salt: Uint8Array,
  verifierAddress: string,
  challengeId: number,
): Promise<string> {
  const addrXdr = new Address(verifierAddress).toScVal().toXDR();
  const idBe64 = new Uint8Array(8);
  new DataView(idBe64.buffer).setBigUint64(0, BigInt(challengeId));
  const buf = new Uint8Array(1 + salt.length + addrXdr.length + idBe64.length);
  buf[0] = vote ? 1 : 0;
  buf.set(salt, 1);
  buf.set(addrXdr, 1 + salt.length);
  buf.set(idBe64, 1 + salt.length + addrXdr.length);
  return sha256Hex(buf);
}

// ---------------------------------------------------------------------------
// RPC plumbing
// ---------------------------------------------------------------------------

let server: rpc.Server | null = null;
function getServer(): rpc.Server {
  if (!server) server = new rpc.Server(RPC_URL);
  return server;
}

export interface InvokeResult {
  hash: string;
  /** Decoded return value (scValToNative), when the call returns one. */
  returnValue: unknown;
}

/**
 * Invoke a contract method signed by `signer`. Throws with a readable
 * message on simulation / submission / on-chain failure.
 */
export async function invoke(
  method: string,
  args: xdr.ScVal[],
  signer: Keypair,
): Promise<InvokeResult> {
  if (!isContractDeployed()) {
    throw new Error('Contract not deployed yet — set CONTRACT_ID in src/config.ts');
  }
  const srv = getServer();
  const contract = new Contract(CONTRACT_ID);
  const account = await srv.getAccount(signer.publicKey());

  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(contract.call(method, ...args))
    .setTimeout(120)
    .build();

  // Soroban txs must be prepared: this simulates and fills in the
  // footprint, resource fees and auth entries.
  const prepared = await srv.prepareTransaction(tx);
  prepared.sign(signer);

  const sent = await srv.sendTransaction(prepared);
  if (sent.status === 'ERROR') {
    throw new Error(`sendTransaction failed for ${method}: ${JSON.stringify(sent.errorResult ?? sent)}`);
  }

  const hash = sent.hash;
  // Poll until the transaction lands (testnet ledgers close ~every 5s).
  for (let attempt = 0; attempt < 40; attempt++) {
    await sleep(1500);
    const result = await srv.getTransaction(hash);
    if (result.status === rpc.Api.GetTransactionStatus.SUCCESS) {
      return {
        hash,
        returnValue: result.returnValue ? scValToNative(result.returnValue) : undefined,
      };
    }
    if (result.status === rpc.Api.GetTransactionStatus.FAILED) {
      throw new Error(`Transaction ${method} failed on-chain (${hash})`);
    }
    // NOT_FOUND -> keep polling
  }
  throw new Error(`Timed out waiting for ${method} tx ${hash} to confirm`);
}

/** Read-only contract call via simulation. `source` just needs to exist on testnet. */
export async function readContract(
  method: string,
  args: xdr.ScVal[],
  sourcePublicKey: string,
): Promise<unknown> {
  if (!isContractDeployed()) {
    throw new Error('Contract not deployed yet — set CONTRACT_ID in src/config.ts');
  }
  const srv = getServer();
  const contract = new Contract(CONTRACT_ID);
  const account = await srv.getAccount(sourcePublicKey);
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(contract.call(method, ...args))
    .setTimeout(60)
    .build();

  const sim = await srv.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) {
    throw new Error(`Simulation of ${method} failed: ${sim.error}`);
  }
  if (!sim.result?.retval) return undefined;
  return scValToNative(sim.result.retval);
}

// ---------------------------------------------------------------------------
// Typed wrappers for the Proof or Pay contract interface
// ---------------------------------------------------------------------------

export const chain = {
  /** Register into this visitor's own jury pool (pool_id isolates demo pools). */
  registerVerifier(signer: Keypair, poolId: bigint, stakeStroops: bigint, kind: 0 | 1) {
    return invoke(
      'register_verifier',
      [argAddress(signer.publicKey()), argU64(poolId), argI128(stakeStroops), argU32(kind)],
      signer,
    );
  },
  createChallenge(
    signer: Keypair,
    beneficiary: string,
    poolId: bigint,
    goal: string,
    stakeStroops: bigint,
    feeStroops: bigint,
    durationSecs: number,
    appealWindowSecs: number,
    voteWindowSecs: number,
  ) {
    return invoke(
      'create_challenge',
      [
        argAddress(signer.publicKey()),
        argAddress(beneficiary),
        argU64(poolId),
        argString(goal),
        argI128(stakeStroops),
        argI128(feeStroops),
        argU64(durationSecs),
        argU64(appealWindowSecs),
        argU64(voteWindowSecs),
      ],
      signer,
    );
  },
  submitProof(signer: Keypair, challengeId: number, proofHashHex: string, proofUri: string, code: string) {
    return invoke(
      'submit_proof',
      [argAddress(signer.publicKey()), argU64(challengeId), argBytes(hexToBytes(proofHashHex)), argString(proofUri), argString(code)],
      signer,
    );
  },
  assignJury(signer: Keypair, challengeId: number) {
    return invoke('assign_jury', [argU64(challengeId)], signer);
  },
  commitVote(signer: Keypair, challengeId: number, commitHash: string) {
    return invoke('commit_vote', [argAddress(signer.publicKey()), argU64(challengeId), argBytes(hexToBytes(commitHash))], signer);
  },
  revealVote(signer: Keypair, challengeId: number, vote: boolean, salt: Uint8Array) {
    return invoke('reveal_vote', [argAddress(signer.publicKey()), argU64(challengeId), argBool(vote), argBytes(salt)], signer);
  },
  appeal(signer: Keypair, challengeId: number, appealFeeStroops: bigint) {
    return invoke('appeal', [argAddress(signer.publicKey()), argU64(challengeId), argI128(appealFeeStroops)], signer);
  },
  settle(signer: Keypair, challengeId: number) {
    return invoke('settle', [argU64(challengeId)], signer);
  },
  getChallenge(source: string, challengeId: number) {
    return readContract('get_challenge', [argU64(challengeId)], source);
  },
  getVerifiers(source: string, poolId: bigint) {
    return readContract('get_verifiers', [argU64(poolId)], source);
  },
  getVerifier(source: string, poolId: bigint, addr: string) {
    return readContract('get_verifier', [argU64(poolId), argAddress(addr)], source);
  },
};

// ---------------------------------------------------------------------------
// Friendbot (testnet faucet)
// ---------------------------------------------------------------------------

export async function fundWithFriendbot(publicKey: string): Promise<boolean> {
  try {
    const res = await fetch(`${FRIENDBOT_URL}/?addr=${encodeURIComponent(publicKey)}`);
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Friendbot rejects already-funded accounts, so a failed faucet call does
 * not prove the account is empty. Ask Horizon whether the account exists
 * before reporting funding as failed.
 */
export async function accountExists(publicKey: string): Promise<boolean> {
  try {
    const res = await fetch(`${HORIZON_URL}/accounts/${encodeURIComponent(publicKey)}`);
    return res.ok;
  } catch {
    return false;
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
