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
import { inclusionFeeBid, isBadSequenceError, isInsufficientFeeError } from './logic';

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

export interface InvokeOptions {
  /**
   * Called the moment the transaction hash is known (right after
   * sendTransaction accepts it, before polling). Callers persist the hash
   * immediately so a timeout / crash / reload can later ask the chain what
   * actually happened instead of blindly re-sending (and double-paying).
   */
  onHash?: (hash: string) => void;
  /**
   * Called when an attempt definitively did not take effect and is about to
   * be re-prepared and re-sent. Callers must drop the old hash here: from now
   * on it says nothing about whether the next attempt lands.
   */
  onRetry?: (failed: InvokeError, attempt: number) => void;
}

/**
 * Failure classification for idempotency handling. The distinction that
 * matters: did money possibly move?
 * - 'pre-send'       simulation/build failed; nothing was submitted. Safe to retry.
 * - 'send-rejected'  RPC rejected the tx (ERROR); it was not included. Safe to retry.
 * - 'send-ambiguous' sendTransaction itself threw (network); the tx may or may
 *                    not have been submitted. Must check chain state before retry.
 * - 'onchain-failed' tx landed and reverted. Safe to retry (no state change).
 * - 'timeout-unknown' polling gave up; tx may still land. Must check by hash.
 */
export type InvokeErrorCode =
  | 'pre-send' | 'send-rejected' | 'send-ambiguous' | 'onchain-failed' | 'timeout-unknown';

export class InvokeError extends Error {
  code: InvokeErrorCode;
  hash?: string;
  constructor(code: InvokeErrorCode, message: string, hash?: string) {
    super(message);
    this.name = 'InvokeError';
    this.code = code;
    this.hash = hash;
  }
  /** True when the transaction might have landed — never blind-retry these. */
  get ambiguous(): boolean {
    return this.code === 'send-ambiguous' || this.code === 'timeout-unknown';
  }
}

export interface TxStatus {
  status: 'SUCCESS' | 'FAILED' | 'NOT_FOUND';
  returnValue: unknown;
}

/** Ask the chain for a transaction's final state by hash (idempotency check). */
export async function checkTx(hash: string): Promise<TxStatus> {
  const result = await getServer().getTransaction(hash);
  if (result.status === rpc.Api.GetTransactionStatus.SUCCESS) {
    let returnValue: unknown;
    try {
      returnValue = result.returnValue ? scValToNative(result.returnValue) : undefined;
    } catch { returnValue = undefined; } // landed fine; decode is best-effort
    return { status: 'SUCCESS', returnValue };
  }
  if (result.status === rpc.Api.GetTransactionStatus.FAILED) {
    return { status: 'FAILED', returnValue: undefined };
  }
  return { status: 'NOT_FOUND', returnValue: undefined };
}

/**
 * Writes from one signer are serialized in-page: parallel invokes would
 * fetch the same account sequence and all but one would fail tx_bad_seq
 * (round-4 review A2 — concurrent creates). Different signers still run
 * in parallel. Cross-tab, a Web Lock covers build+send; cross-device
 * sequence collisions retry with a fresh sequence (safe: a bad-seq tx
 * was never included).
 */
const signerQueues = new Map<string, Promise<unknown>>();
function enqueueForSigner<T>(publicKey: string, job: () => Promise<T>): Promise<T> {
  const prev = signerQueues.get(publicKey) ?? Promise.resolve();
  const run = prev.catch(() => undefined).then(job);
  signerQueues.set(publicKey, run.catch(() => undefined));
  return run;
}

async function withSignerLock<T>(publicKey: string, job: () => Promise<T>): Promise<T> {
  const locks = (navigator as { locks?: { request: (name: string, cb: () => Promise<T>) => Promise<T> } }).locks;
  return locks ? locks.request(`proof-or-pay-signer-${publicKey}`, job) : job();
}

/**
 * Invoke a contract method signed by `signer`. Throws InvokeError with a
 * readable message + failure classification (see above) on simulation /
 * submission / on-chain failure / polling timeout.
 */
export function invoke(
  method: string,
  args: xdr.ScVal[],
  signer: Keypair,
  opts?: InvokeOptions,
): Promise<InvokeResult> {
  return enqueueForSigner(signer.publicKey(), () => invokeSerialized(method, args, signer, opts));
}

async function invokeSerialized(
  method: string,
  args: xdr.ScVal[],
  signer: Keypair,
  opts?: InvokeOptions,
): Promise<InvokeResult> {
  if (!isContractDeployed()) {
    throw new InvokeError('pre-send', 'Contract not deployed yet — set CONTRACT_ID in src/config.ts');
  }
  const srv = getServer();
  const contract = new Contract(CONTRACT_ID);

  let hash = '';
  let feeAttempt = 0; // raised each time the network says the fee bid is too low
  for (let attempt = 0; ; attempt++) {
    try {
      hash = await withSignerLock(signer.publicKey(), async () => {
        let prepared;
        try {
          await clockReady(); // so the validity window below is in chain time
          const account = await srv.getAccount(signer.publicKey());
          const tx = new TransactionBuilder(account, {
            fee: inclusionFeeBid(feeAttempt),
            networkPassphrase: NETWORK_PASSPHRASE,
            timebounds: validFor(120),
          })
            .addOperation(contract.call(method, ...args))
            .build();
          prepared = await srv.prepareTransaction(tx);
          prepared.sign(signer);
        } catch (e) {
          throw new InvokeError('pre-send', `${method} was not submitted: ${String(e)}`);
        }
        let sent;
        try {
          sent = await srv.sendTransaction(prepared);
        } catch (e) {
          // The hash is fixed by the signed tx, so the caller can still look it up.
          throw new InvokeError(
            'send-ambiguous',
            `sendTransaction for ${method} threw (outcome unknown): ${String(e)}`,
            bytesToHex(prepared.hash()),
          );
        }
        if (sent.status === 'ERROR') {
          throw new InvokeError(
            'send-rejected',
            `sendTransaction rejected ${method}: ${JSON.stringify(sent.errorResult ?? sent)}`,
            sent.hash,
          );
        }
        if (sent.status === 'TRY_AGAIN_LATER') {
          throw new InvokeError('send-rejected', `sendTransaction asked to retry ${method} later (tx not queued)`, sent.hash);
        }
        opts?.onHash?.(sent.hash);
        return sent.hash;
      });
      break;
    } catch (e) {
      const feeTooLow = e instanceof InvokeError && !e.ambiguous && isInsufficientFeeError(e);
      if (feeTooLow) feeAttempt++;
      const retryable = e instanceof InvokeError && !e.ambiguous &&
        (feeTooLow || isBadSequenceError(e) || e.message.includes('retry') && e.message.includes('later'));
      if (retryable && attempt < 5) {
        await sleep(1200 * (attempt + 1) + Math.random() * 800);
        continue;
      }
      throw e;
    }
  }

  for (let attempt = 0; attempt < 40; attempt++) {
    await sleep(1500);
    let result: TxStatus;
    try {
      result = await checkTx(hash);
    } catch {
      continue;
    }
    if (result.status === 'SUCCESS') return { hash, returnValue: result.returnValue };
    if (result.status === 'FAILED') {
      throw new InvokeError('onchain-failed', `Transaction ${method} failed on-chain (${hash})`, hash);
    }
  }
  try {
    const final = await checkTx(hash);
    if (final.status === 'SUCCESS') return { hash, returnValue: final.returnValue };
    if (final.status === 'FAILED') {
      throw new InvokeError('onchain-failed', `Transaction ${method} failed on-chain (${hash})`, hash);
    }
  } catch (e) {
    if (e instanceof InvokeError) throw e;
  }
  throw new InvokeError(
    'timeout-unknown',
    `Timed out waiting for ${method} tx ${hash} to confirm — it may still land. ` +
    'Do not re-send blindly; check the hash / chain state first.',
    hash,
  );
}

// 30, not 12: at 20 simultaneous creates the 12-attempt cap landed only
// 17/20; 30 attempts landed 20/20 (slowest ~100s) in live retest.
const CREATE_ATTEMPTS = 30;

/**
 * invoke() that re-prepares and re-sends when an attempt provably had no
 * effect. create_challenge needs this: the new id comes from one global
 * counter, so visitors who simulate in the same ledger all declare the same
 * Challenge(n) storage key. The first one lands; the others trap on a key
 * outside their footprint. A fresh simulation picks up the next free id.
 * Ambiguous outcomes are never retried here, so nobody can pay twice.
 */
async function invokeWithRetry(
  method: string,
  args: xdr.ScVal[],
  signer: Keypair,
  opts?: InvokeOptions,
): Promise<InvokeResult> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await invoke(method, args, signer, opts);
    } catch (e) {
      const noEffect = e instanceof InvokeError && (e.code === 'onchain-failed' || e.code === 'send-rejected');
      if (!noEffect || attempt >= CREATE_ATTEMPTS) throw e;
      opts?.onRetry?.(e, attempt);
      await sleep(500 + Math.random() * 3000); // jitter, so colliding visitors spread out
    }
  }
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
    timebounds: validFor(60),
  })
    .addOperation(contract.call(method, ...args))
    .build();

  const sim = await srv.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) {
    throw new Error(`Simulation of ${method} failed: ${sim.error}`);
  }
  if (!sim.result?.retval) return undefined;
  return scValToNative(sim.result.retval);
}

export interface JuryVotes {
  commits: Record<string, string>; // juror address -> commit hash (hex)
  reveals: Record<string, boolean>; // juror address -> revealed vote
}

/**
 * Jury votes, read straight from contract storage (the
 * contract has no view function for them). This is what lets a device show
 * votes that were cast somewhere else.
 */
export async function readJuryVotes(challengeId: number): Promise<JuryVotes> {
  const storageKey = (name: 'Commits' | 'Reveals'): xdr.LedgerKey => xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(CONTRACT_ID).toScAddress(),
      key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(name), argU64(challengeId)]),
      durability: xdr.ContractDataDurability.persistent,
    }),
  );
  const { entries } = await getServer().getLedgerEntries(storageKey('Commits'), storageKey('Reveals'));
  const votes: JuryVotes = { commits: {}, reveals: {} };
  for (const { val } of entries) {
    if (val.type !== 'contractData') continue;
    const [name] = scValToNative(val.contractData.key) as [string];
    const map = scValToNative(val.contractData.val) as Record<string, unknown>;
    for (const [juror, v] of Object.entries(map)) {
      if (name === 'Commits') votes.commits[juror] = bytesToHex(Uint8Array.from(v as Iterable<number>));
      else if (name === 'Reveals') votes.reveals[juror] = Boolean(v);
    }
  }
  return votes;
}

// ---------------------------------------------------------------------------
// Typed wrappers for the Proof or Pay contract interface
// ---------------------------------------------------------------------------

export const chain = {
  /** Register into this visitor's own jury pool (pool_id isolates demo pools). */
  registerVerifier(signer: Keypair, poolId: bigint, stakeStroops: bigint, kind: 0 | 1, opts?: InvokeOptions) {
    return invoke(
      'register_verifier',
      [argAddress(signer.publicKey()), argU64(poolId), argI128(stakeStroops), argU32(kind)],
      signer,
      opts,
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
    commitWindowSecs: number,
    revealWindowSecs: number,
    acceptWindowSecs: number,
    objectionWindowSecs: number,
    opts?: InvokeOptions,
  ) {
    return invokeWithRetry(
      'create_challenge',
      [
        argAddress(signer.publicKey()),
        argAddress(beneficiary),
        argU64(poolId),
        argString(goal),
        argI128(stakeStroops),
        argI128(feeStroops),
        argU64(durationSecs),
        argU64(commitWindowSecs),
        argU64(revealWindowSecs),
        argU64(acceptWindowSecs),
        argU64(objectionWindowSecs),
      ],
      signer,
      opts,
    );
  },
  submitProof(signer: Keypair, challengeId: number, proofHashHex: string, proofUri: string, code: string, opts?: InvokeOptions) {
    return invoke(
      'submit_proof',
      [argAddress(signer.publicKey()), argU64(challengeId), argBytes(hexToBytes(proofHashHex)), argString(proofUri), argString(code)],
      signer,
      opts,
    );
  },
  acceptChallenge(signer: Keypair, challengeId: number, opts?: InvokeOptions) {
    return invoke('accept_challenge', [argAddress(signer.publicKey()), argU64(challengeId)], signer, opts);
  },
  declineChallenge(signer: Keypair, challengeId: number, opts?: InvokeOptions) {
    return invoke('decline_challenge', [argAddress(signer.publicKey()), argU64(challengeId)], signer, opts);
  },
  objectToProof(signer: Keypair, challengeId: number, opts?: InvokeOptions) {
    return invoke('object_to_proof', [argAddress(signer.publicKey()), argU64(challengeId)], signer, opts);
  },
  commitVote(signer: Keypair, challengeId: number, commitHash: string, opts?: InvokeOptions) {
    return invoke('commit_vote', [argAddress(signer.publicKey()), argU64(challengeId), argBytes(hexToBytes(commitHash))], signer, opts);
  },
  revealVote(signer: Keypair, challengeId: number, vote: boolean, salt: Uint8Array, opts?: InvokeOptions) {
    return invoke('reveal_vote', [argAddress(signer.publicKey()), argU64(challengeId), argBool(vote), argBytes(salt)], signer, opts);
  },
  settle(signer: Keypair, challengeId: number, opts?: InvokeOptions) {
    return invoke('settle', [argU64(challengeId)], signer, opts);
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
  challengeCount(source: string) {
    return readContract('challenge_count', [], source);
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
/** true = exists, false = Horizon says there is no such account (404),
 *  null = couldn't tell (Horizon down, rate-limited, offline). */
export async function accountActive(publicKey: string): Promise<boolean | null> {
  try {
    const res = await fetch(`${HORIZON_URL}/accounts/${encodeURIComponent(publicKey)}`);
    if (res.ok) return true;
    return res.status === 404 ? false : null;
  } catch {
    return null;
  }
}

export async function accountExists(publicKey: string): Promise<boolean> {
  try {
    const res = await fetch(`${HORIZON_URL}/accounts/${encodeURIComponent(publicKey)}`);
    return res.ok;
  } catch {
    return false;
  }
}

/** XLM balance of an account, or null when Horizon can't tell us. */
export async function nativeBalance(publicKey: string): Promise<number | null> {
  try {
    const res = await fetch(`${HORIZON_URL}/accounts/${encodeURIComponent(publicKey)}`);
    if (!res.ok) return null;
    const { balances } = (await res.json()) as { balances: { asset_type: string; balance: string }[] };
    const native = balances.find((b) => b.asset_type === 'native');
    return native ? Number(native.balance) : null;
  } catch {
    return null;
  }
}

/* ---- chain clock -------------------------------------------------------
 * A transaction is only valid until a time stamped into it, and the
 * contract compares deadlines with the ledger's clock. Both used to be
 * read from the device clock, so a phone a few minutes slow could never
 * land a transaction and a fast one showed deadlines as passed early.
 * main.ts measures the difference and stores it here; it stays 0 unless
 * the device clock is clearly off. */
let clockCorrection = 0;
let clockFirstCheck: Promise<unknown> = Promise.resolve();

/** ms to subtract from Date.now() to get chain time. */
export function setClockCorrectionMs(ms: number): void { clockCorrection = ms; }
/** Device time corrected to the chain's clock. */
export function chainNowMs(): number { return Date.now() - clockCorrection; }
/** The first measurement; writes wait for it briefly (see clockReady). */
export function setClockFirstCheck(p: Promise<unknown>): void { clockFirstCheck = p; }
function clockReady(): Promise<unknown> {
  return Promise.race([clockFirstCheck.catch(() => undefined), sleep(3000)]);
}
/** Validity window ending `secs` from now, in chain time. */
function validFor(secs: number): { minTime: number; maxTime: number } {
  return { minTime: 0, maxTime: Math.floor(chainNowMs() / 1000) + secs };
}

/** Close time and sequence of the latest ledger, read from the RPC the
 *  transactions go through (Horizon as a fallback); null if neither answers. */
export async function latestLedgerClock(): Promise<{ closedAtMs: number; sequence: number } | null> {
  try {
    const res = await fetch(RPC_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getLatestLedger' }),
    });
    const r = (await res.json())?.result;
    const closeTime = Number(r?.closeTime);
    const sequence = Number(r?.sequence);
    if (closeTime > 0 && sequence > 0) return { closedAtMs: closeTime * 1000, sequence };
  } catch { /* fall through to Horizon */ }
  try {
    const res = await fetch(`${HORIZON_URL}/ledgers?order=desc&limit=1`);
    const rec = (await res.json())?._embedded?.records?.[0];
    const closedAtMs = Date.parse(rec?.closed_at ?? '');
    const sequence = Number(rec?.sequence);
    if (closedAtMs > 0 && sequence > 0) return { closedAtMs, sequence };
  } catch { /* offline */ }
  return null;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
