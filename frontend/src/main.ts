import './style.css';
import { appealFeeInRewardPool, canExportInviteSecret, idemMatches, isTerminalStatus, sanitizeInvite, settlementKind } from './logic';
import { Keypair } from '@stellar/stellar-sdk';
import { CONTRACT_ID, EXPLORER_CONTRACT_URL, GITHUB_URL, isContractDeployed } from './config';
import {
  InvokeError,
  accountExists,
  argAddress,
  argBool,
  argBytes,
  argU64,
  chain,
  checkTx,
  commitHashHex,
  explorerAccountUrl,
  explorerTxUrl,
  fundWithFriendbot,
  hexToBytes,
  bytesToHex,
  isValidAddress,
  nativeBalance,
  readContract,
  readJuryVotes,
  sha256Hex,
  sleep,
  stroopsToXlm,
  xlmToStroops,
  type InvokeOptions,
  type JuryVotes,
} from './stellar';

/* =========================================================================
   Proof or Pay — commitment stakes + random jury verification on Stellar.
   Demo accounts are generated in the browser (testnet only). When no
   contract is deployed yet (CONTRACT_ID placeholder in config.ts) the app
   runs a clearly-labelled local simulation of the exact same flow.
   ========================================================================= */

type Role = 'challenger' | 'friend' | 'juror';

interface Account {
  id: string;
  label: string;
  role: Role;
  kind: 0 | 1; // 0 human, 1 AI agent
  publicKey: string;
  secret: string; // demo only, testnet only, stored in localStorage
  stakeXlm: number; // verifier bond (jurors)
  reputation: number;
  funded: boolean;
  registered: boolean;
}

interface VoteRecord {
  commitHash?: string;
  saltHex?: string;
  vote?: boolean;
  revealed?: boolean;
  /** Commit tx sent (or attempted) but not yet confirmed on-chain. The
   *  salt/hash are persisted before sending so a retry reuses the exact
   *  same commitment instead of generating a new salt the chain would
   *  reject (AlreadyCommitted) and could never reveal. */
  pending?: boolean;
}

/**
 * Client-side idempotency record for one logical write operation.
 * Persisted in localStorage (inside State) BEFORE the tx is sent, with the
 * hash filled in the moment sendTransaction accepts it. If the UI later
 * reports failure but the tx actually landed (timeout, reload, RPC hiccup),
 * a retry finds this record, asks the chain what happened, and syncs local
 * state instead of paying twice. This matters most where the contract has
 * no replay guard: create_challenge (stake+fee again) and
 * register_verifier (bond tops up again).
 */
interface IdemRecord {
  key: string; // client-generated idempotency key (uuid)
  op: string; // e.g. 'create_challenge'
  target: string; // logical target, e.g. 'challenger:<pk>' / 'challenge:3:juror:<pk>'
  fingerprint: string; // params summary, for matching on-chain state
  status: 'pending' | 'confirmed' | 'failed' | 'unknown';
  hash?: string;
  /** Local state has been synced from this op's result. A confirmed but
   *  unsynced record (crash between confirm and sync) still blocks resend. */
  synced?: boolean;
  meta?: Record<string, string | number>;
  createdAt: number;
  updatedAt: number;
}

/** Thrown when a previous attempt may still land — retry must wait, not resend. */
class IdemPendingError extends Error {
  constructor(message: string) { super(message); this.name = 'IdemPendingError'; }
}

interface Challenge {
  id: number;
  challenger: string;
  challengerLabel: string;
  beneficiary: string;
  beneficiaryLabel: string;
  goal: string;
  stakeXlm: number;
  feeXlm: number;
  deadline: number; // ms epoch
  code: string;
  status: number; // 0 PendingAcceptance 1 ProofSubmitted(objection window) 2 JuryAssigned 3 Decided 4 Settled 5 ExpiredPaid 6 Active 7 Declined
  proofHash: string;
  proofUri: string;
  proofText?: string; // caption/text submitted with the proof (rule-based AI checks the code here)
  jury: string[]; // public keys
  round: number;
  outcome: number; // 0 undecided 1 pass 2 fail
  votes: Record<string, VoteRecord>;
  example?: boolean;
  createdAt: number;
  poolId?: string; // u64 as string (bigint-safe in localStorage)
  voteWindowSecs?: number;
  voteDeadline?: number | null; // ms epoch; settle unlocks after this even if not all revealed
  appealWindowSecs?: number;
  appealDeadline?: number | null; // ms epoch; loser may appeal until then, settle unlocks after
  votesSynced?: boolean; // votes below were read back from the chain
  durationSecs?: number; // proof time; the clock starts when the friend accepts
  appealFeeXlm?: number; // fee paid by appellant into round-2 reward pool
  proofPhoto?: string; // data URL of the proof photo (browser-stored; hash anchored on-chain)
  objectionWindowSecs?: number;
  objectionDeadline?: number | null; // ms epoch; proof passes by default after this
  acceptDeadline?: number | null;
  invited?: boolean; // opened via a friend invite link on this device
  appellant?: string; // who funded the appeal round (chain truth)
  photoHashOk?: boolean; // local photo re-hashed vs on-chain anchor (undefined = unchecked)
}

interface TxEntry {
  label: string;
  hash?: string;
  status: 'ok' | 'err' | 'pend' | 'sim';
  detail?: string;
  time: number;
}

interface State {
  accounts: Account[];
  challenges: Challenge[];
  txlog: TxEntry[];
  nextLocalId: number;
  activeChallengeId: number | null;
  role: Role;
  actingJuror: string; // publicKey
  poolId: string | null; // this visitor's private jury pool (u64 as string)
  counterparty?: string; // the other party's address from an invite, so the friend can start their own challenge back
  idem: IdemRecord[]; // idempotency records for write ops (newest first)
}

const LS_KEY = 'proof-or-pay-v2';
const STATUS_LABEL = ['Waiting for your friend', 'Proof in — objection window', 'Jury convened', 'Decided', 'Settled', 'Expired — paid out', 'Active — proof due', 'Declined — refunded'];
const STATUS_CLASS = ['open', 'proof', 'jury', 'decided', 'settled', 'expired', 'open', 'settled'];

const JUROR_SEEDS: { label: string; kind: 0 | 1; stakeXlm: number; avatar: string; blurb: string }[] = [
  { label: 'Maya', kind: 0, stakeXlm: 20, avatar: '🧑🏽‍💻', blurb: 'Marathoner. Checks timestamps twice.' },
  { label: 'Kenji', kind: 0, stakeXlm: 20, avatar: '🧑🏻‍🎨', blurb: 'Video editor. Spots recycled footage.' },
  { label: 'Priya', kind: 0, stakeXlm: 20, avatar: '👩🏾‍🔬', blurb: 'Data scientist. Trusts hashes, not vibes.' },
  { label: 'Diego', kind: 0, stakeXlm: 20, avatar: '🧔🏽', blurb: 'Gym coach. Counts every rep.' },
  { label: 'SENTINEL-7', kind: 1, stakeXlm: 50, avatar: '🤖', blurb: 'Rule-based AI agent — no eyes, just checks: is the proof code in the proof text, and does the link hash match the anchored hash? Bonds 50 XLM (humans bond 20).' },
  { label: 'Lena', kind: 0, stakeXlm: 20, avatar: '👩🏼‍🏫', blurb: 'Language teacher. Daily streaks are sacred.' },
  { label: 'Omar', kind: 0, stakeXlm: 20, avatar: '🧑🏾‍🚀', blurb: 'Indie hacker. Ships or pays.' },
  { label: 'Yuki', kind: 0, stakeXlm: 20, avatar: '👩🏻‍🍳', blurb: 'Chef. Proof must be fresh, like fish.' },
];

function exampleChallenges(): Challenge[] {
  const now = Date.now();
  return [
    {
      id: 9001, challenger: 'example-a', challengerLabel: 'Aiko (example)', beneficiary: 'example-b',
      beneficiaryLabel: 'Aiko’s friend', goal: 'Post today’s AI video before 9pm — one proof (example)',
      stakeXlm: 200, feeXlm: 9, deadline: now - 86400000, code: 'POP-7K2Q', status: 4,
      proofHash: 'a1b2…example', proofUri: '', jury: [], round: 1, outcome: 1,
      votes: {}, example: true, createdAt: now - 2 * 86400000,
    },
    {
      id: 9002, challenger: 'example-c', challengerLabel: 'Marco (example)', beneficiary: 'example-d',
      beneficiaryLabel: 'Marco’s rival gym', goal: '5:30 AM run today. No snooze. (example)',
      stakeXlm: 150, feeXlm: 9, deadline: now - 3600000, code: 'POP-9X4M', status: 5,
      proofHash: '', proofUri: '', jury: [], round: 1, outcome: 2,
      votes: {}, example: true, createdAt: now - 86400000,
    },
  ];
}

function freshState(): State {
  return {
    accounts: [], challenges: exampleChallenges(), txlog: [], nextLocalId: 1,
    activeChallengeId: null, role: 'challenger', actingJuror: '', poolId: null, idem: [], counterparty: undefined,
  };
}

function loadState(): State {
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<State>;
      const merged = { ...freshState(), ...parsed };
      if (!Array.isArray(merged.accounts)) merged.accounts = [];
      if (!Array.isArray(merged.challenges) || !merged.challenges.length) merged.challenges = exampleChallenges();
      if (!Array.isArray(merged.txlog)) merged.txlog = [];
      if (!Array.isArray(merged.idem)) merged.idem = [];
      return merged;
    }
  } catch { /* corrupted storage -> start fresh */ }
  return freshState();
}

let state: State = loadState();
let busy = '';
let demoStep = '';
let demoError = ''; // human-readable setup failure; Retry resumes from saved progress
let pendingVote: boolean | null = null;
let pendingPhoto = ''; // data URL chosen/generated for the next proof
let pendingPhotoFor: number | null = null; // challenge the pending photo belongs to
let toastTimer: number | undefined;

// Demo timing / contract minimums (kept in sync with the contract).
const APPEAL_WINDOW_SECS = 60; // long enough for a judge to read the verdict and actually click Appeal; settle unlocks after
const VOTE_WINDOW_SECS = 600;
const ACCEPT_WINDOW_SECS = 86400; // friend has 24h to accept (cross-device, real life)
const OBJECTION_WINDOW_SECS = 600; // demo-shortened to 10 min so judges can watch it close; production would be hours
const MIN_FEE_XLM = 1;
const SETTLE_GRACE_MS = 6_000; // browser clock vs ledger timestamp skew (~3.6s seen in review): settle unlocks this long after the appeal deadline so clicking at 0:00 doesn't revert TooEarly (#18) // contract rejects verification fees below 1 XLM

const form = {
  goal: 'Post today’s AI video before 9pm — one proof, today',
  stake: '100',
  fee: '6',
  durationMin: '5',
  beneficiary: '',
  proofUri: '',
  proofCaption: '',
};

let saveWarned = false;
function save(): void {
  try {
    localStorage.setItem(LS_KEY, JSON.stringify(state));
  } catch {
    if (!saveWarned) { saveWarned = true; toast('Browser storage is full — progress may not survive a reload. Reset the demo to clear space.', true); }
  }
}

const esc = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
/** Photos arrive through invite links, so only ever render a real inline image. */
const safePhoto = (src: unknown): string =>
  typeof src === 'string' && /^data:image\/(?:jpeg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(src) ? src : '';
/** http(s) links only: a proof link is typed by the other side. */
function safeHttpUrl(raw: string): string {
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : '';
  } catch { return ''; }
}
const shortAddr = (a: string): string => (a.length > 14 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);
const challengerAccount = (): Account | undefined => state.accounts.find((a) => a.role === 'challenger');
const friendAccount = (): Account | undefined => state.accounts.find((a) => a.role === 'friend');
const jurorAccounts = (): Account[] => state.accounts.filter((a) => a.role === 'juror');
const accountByKey = (pk: string): Account | undefined => state.accounts.find((a) => a.publicKey === pk);
/** Any account that exists on-chain: enough to read, or to send the permissionless settle. */
const fundedAccount = (): Account | undefined => state.accounts.find((a) => a.funded) ?? state.accounts[0];
/** Friend's side of the table: this device can't act as the challenger, or the viewer switched to Friend. */
const watching = (ch: Challenge): boolean => !ch.example && (
  !accountByKey(ch.challenger) || (state.role === 'friend' && Boolean(accountByKey(ch.beneficiary))));
const labelFor = (pk: string): string => accountByKey(pk)?.label ?? shortAddr(pk);
const activeChallenge = (): Challenge | undefined =>
  state.challenges.find((c) => c.id === state.activeChallengeId) ??
  state.challenges.find((c) => !c.example);
const deployed = (): boolean => isContractDeployed();
// Terminal statuses only: 4 Settled, 5 ExpiredPaid, 7 Declined.
// Status 6 (Active — proof due) is NOT terminal; `status >= 4` checks
// once made the timeout Settle button a no-op (round-3 review P0-2).
const isTerminal = isTerminalStatus;

/**
 * Random u64 pool id for this visitor's private jury pool. Avoids 0 and
 * small numbers so demo pools never collide with each other (or with any
 * hand-picked pool). Generated once per fresh demo; a retry after a partial
 * setup failure resumes in the same pool instead of re-registering everyone.
 */
function randomPoolId(): bigint {
  for (;;) {
    const words = crypto.getRandomValues(new BigUint64Array(1));
    if (words[0] >= 1_000_000_000_000n) return words[0];
  }
}

const poolIdBigInt = (): bigint => BigInt(state.poolId ?? '0');

/** Ready means: pool exists AND every account funded AND every juror registered. */
function demoReady(): boolean {
  // Ready with a full cast, or as an invited friend (friend + imported
  // jurors, no challenger account) who can start their own challenge back.
  const signer = challengerAccount() ?? friendAccount();
  return Boolean(
    state.poolId && signer?.funded && jurorAccounts().length >= 5 &&
    jurorAccounts().every((a) => a.funded && a.registered),
  );
}

/** Map a raw chain/network error to something a human can act on. Raw detail goes to the tx log. */
function humanizeError(e: unknown, action: string): string {
  if (e instanceof IdemPendingError) return e.message;
  const raw = String(e).toLowerCase();
  if (e instanceof InvokeError && e.ambiguous) {
    return `${action} didn't confirm — but the transaction may still have landed on-chain. ` +
      'Hit retry: it checks the chain first and will NOT charge you twice.';
  }
  if (raw.includes('insufficient') || raw.includes('balance') || raw.includes('underfunded')) {
    return `${action} failed: an account doesn't have enough testnet XLM. Top up via Start demo / Retry, then try again.`;
  }
  if (raw.includes('appeal')) {
    return `${action} failed: the appeal window may have closed (or this account isn't the side that lost). Details are in the transaction log.`;
  }
  if (raw.includes('deadline') || raw.includes('expired') || raw.includes('too late')) {
    return `${action} failed: a deadline has passed for this challenge. Details are in the transaction log.`;
  }
  if (raw.includes('fee') && (raw.includes('low') || raw.includes('minimum') || raw.includes('small'))) {
    return `${action} failed: the jury-fee deposit must be at least ${MIN_FEE_XLM} XLM.`;
  }
  if (raw.includes('timed out') || raw.includes('timeout') || raw.includes('network') || raw.includes('fetch') || raw.includes('429')) {
    return `${action} didn't confirm in time — testnet may be slow or rate-limiting. Retry is safe: it checks the chain before re-sending anything.`;
  }
  return `${action} didn't go through. The raw error is in the transaction log below — you can safely try again.`;
}

function logTx(entry: Omit<TxEntry, 'time'>): void {
  // One row per transaction: a later status update for the same hash
  // (pending -> ok/err) replaces the earlier row instead of duplicating it.
  if (entry.hash) state.txlog = state.txlog.filter((t) => t.hash !== entry.hash);
  state.txlog.unshift({ ...entry, time: Date.now() });
  state.txlog = state.txlog.slice(0, 60);
  save();
}

function toast(msg: string, isError = false): void {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = msg;
  el.className = `toast show${isError ? ' error' : ''}`;
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => { el.className = 'toast'; }, 4200);
}

function keypairOf(account: Account): Keypair {
  return Keypair.fromSecret(account.secret);
}

// ---------------------------------------------------------------------------
// Idempotent writes — never pay twice for one logical operation.
//
// Every write goes through runIdempotentTx:
//  1. Before sending, an IdemRecord (uuid key + op + target + fingerprint)
//     is persisted to localStorage with status 'pending'.
//  2. The tx hash is written into the record the moment sendTransaction
//     accepts it (onHash), before polling.
//  3. Definitive failures (simulation revert, RPC rejection, on-chain
//     revert) mark the record 'failed' — a retry may re-send.
//  4. Ambiguous failures (polling timeout, send threw) mark it 'unknown'.
//     A retry first resolves the old record against the chain — by hash
//     (getTransaction) and/or by reading contract state (checkOnChain) —
//     and only re-sends if the previous attempt provably did not land.
//     If it did land, local state syncs from chain and nothing is re-sent.
//  5. Buttons are disabled while `busy`, so a double-click can't even
//     start a second attempt; this layer covers timeout/reload retries.
// ---------------------------------------------------------------------------

type ChainCheck = { done: true; value?: unknown } | { done: false };

interface IdemSpec<T> {
  op: string;
  target: string;
  fingerprint: string;
  label: string;
  meta?: Record<string, string | number>;
  /** Extra meta captured right before a fresh attempt (e.g. challenge_count baseline). */
  prepareMeta?: () => Promise<Record<string, string | number>>;
  /** Ask contract state whether this op already landed. Throw = couldn't tell (blocks resend). */
  checkOnChain?: (rec: IdemRecord) => Promise<ChainCheck>;
  send: (opts: InvokeOptions) => Promise<{ hash: string; returnValue: unknown }>;
  simulate: () => T;
}

interface IdemResult<T> {
  hash?: string;
  value: T | unknown;
  /** True when a previous attempt had already landed and we synced instead of re-sending. */
  recovered: boolean;
  idemKey?: string;
}

const TX_VALIDITY_MS = 120_000; // invoke() sets a 120s tx timeout
const TX_GRACE_MS = 60_000; // ledger-close / RPC lag margin after expiry

function activeIdemRecord(op: string, target: string, fingerprint: string): IdemRecord | undefined {
  return (state.idem ?? []).find((r) => idemMatches(r, op, target, fingerprint));
}

function markIdemSynced(key?: string): void {
  if (!key) return;
  const rec = (state.idem ?? []).find((r) => r.key === key);
  if (rec) { rec.synced = true; rec.updatedAt = Date.now(); save(); }
}

/** True if a simulation error string carries the given contract error. */
function simErrorIs(e: unknown, code: number, name: string): boolean {
  const s = String(e);
  return s.includes(name) || new RegExp(`#${code}\\b`).test(s);
}
const looksLikeContractError = (e: unknown): boolean => /contract|#\d+/i.test(String(e));

/**
 * Resolve a previous attempt against the chain.
 * Returns 'done' (it landed — sync, don't resend), 'dead' (provably did
 * not land — safe to send a fresh attempt), or throws IdemPendingError
 * when it might still land / we cannot tell.
 */
async function resolveExisting<T>(
  rec: IdemRecord,
  spec: IdemSpec<T>,
): Promise<{ outcome: 'done'; value?: unknown } | { outcome: 'dead' }> {
  const age = Date.now() - rec.createdAt;
  const pendingMsg =
    `Your previous ${spec.op.replace(/_/g, ' ')} may still be landing on-chain — ` +
    'not re-sending, so you can’t be charged twice. Wait a few seconds and hit retry; ' +
    'it will check the chain and sync.';
  const checkState = async (): Promise<ChainCheck> => {
    if (!spec.checkOnChain) return { done: false };
    try {
      return await spec.checkOnChain(rec);
    } catch {
      throw new IdemPendingError(
        `Couldn't verify your previous ${spec.op.replace(/_/g, ' ')} against the chain just now — ` +
        'not re-sending, so you can’t be charged twice. Wait a few seconds and hit retry.');
    }
  };

  if (rec.status === 'confirmed') {
    // It landed; we just crashed before syncing local state. Recover the
    // return value from chain state if we don't have it.
    const stateCheck = await checkState();
    return { outcome: 'done', value: stateCheck.done ? stateCheck.value : undefined };
  }

  if (rec.hash) {
    // Poll the hash for up to ~30s (or until the tx can no longer land).
    const deadline = Math.min(Date.now() + 30_000, rec.createdAt + TX_VALIDITY_MS + TX_GRACE_MS);
    for (;;) {
      let tx: Awaited<ReturnType<typeof checkTx>> | null = null;
      try { tx = await checkTx(rec.hash); } catch { /* RPC hiccup — keep trying */ }
      if (tx?.status === 'SUCCESS') {
        let value = tx.returnValue;
        if (value === undefined) {
          const stateCheck = await checkState().catch(() => ({ done: false } as ChainCheck));
          if (stateCheck.done) value = stateCheck.value;
        }
        return { outcome: 'done', value };
      }
      if (tx?.status === 'FAILED') return { outcome: 'dead' };
      if (Date.now() >= deadline) break;
      await sleep(3000);
    }
    if (Date.now() - rec.createdAt > TX_VALIDITY_MS + TX_GRACE_MS) {
      // Past the tx timeout: it can never land now. One last state check
      // (covers a hash we recorded for a tx that landed under a re-send),
      // then it's safe to try again.
      const stateCheck = await checkState();
      return stateCheck.done ? { outcome: 'done', value: stateCheck.value } : { outcome: 'dead' };
    }
    throw new IdemPendingError(pendingMsg);
  }

  // No hash recorded: either we crashed before submitting, or the send
  // itself threw ambiguously. Contract state is the only witness — poll
  // it for ~24s (a submitted Soroban tx lands within a ledger or two);
  // if the op still hasn't appeared, it was not submitted.
  if (spec.checkOnChain) {
    const until = Date.now() + 24_000;
    for (;;) {
      const stateCheck = await checkState();
      if (stateCheck.done) return { outcome: 'done', value: stateCheck.value };
      if (Date.now() >= until || age > TX_VALIDITY_MS + TX_GRACE_MS) break;
      await sleep(4000);
    }
    return { outcome: 'dead' };
  }
  if (rec.status === 'unknown' && age <= TX_VALIDITY_MS + TX_GRACE_MS) {
    throw new IdemPendingError(pendingMsg);
  }
  return { outcome: 'dead' };
}

async function runIdempotentTx<T>(spec: IdemSpec<T>): Promise<IdemResult<T>> {
  if (!deployed()) {
    const value = spec.simulate();
    logTx({ label: spec.label, status: 'sim', detail: 'local simulation (contract not deployed yet)' });
    return { value, recovered: false };
  }
  writeEpoch++;
  state.idem = state.idem ?? [];

  const existing = activeIdemRecord(spec.op, spec.target, spec.fingerprint);
  if (existing) {
    const resolved = await resolveExisting(existing, spec);
    if (resolved.outcome === 'done') {
      existing.status = 'confirmed';
      existing.updatedAt = Date.now();
      save();
      logTx({
        label: spec.label, hash: existing.hash, status: 'ok',
        detail: 'previous attempt had already landed on-chain — synced, NOT re-sent (no double charge)',
      });
      toast('♻️ That had already landed on-chain — synced your view, nothing charged twice.');
      return { hash: existing.hash, value: resolved.value, recovered: true, idemKey: existing.key };
    }
    existing.status = 'failed'; // provably dead — a fresh attempt is safe
    existing.updatedAt = Date.now();
    save();
  }

  let meta = spec.meta;
  if (spec.prepareMeta) {
    // Without this snapshot a later retry can't tell a new on-chain result
    // from an older identical one, so don't send at all if it can't be taken.
    try {
      meta = { ...meta, ...(await spec.prepareMeta()) };
    } catch (e) {
      throw new InvokeError('pre-send', `${spec.op} was not submitted: network error reading the chain first: ${String(e)}`);
    }
  }
  const rec: IdemRecord = {
    key: crypto.randomUUID(),
    op: spec.op, target: spec.target, fingerprint: spec.fingerprint,
    status: 'pending', synced: false, meta,
    createdAt: Date.now(), updatedAt: Date.now(),
  };
  state.idem.unshift(rec);
  state.idem = state.idem.slice(0, 120);
  save(); // persisted BEFORE sending — a crash from here on is recoverable

  try {
    const { hash, returnValue } = await spec.send({
      onHash: (h) => {
        rec.hash = h;
        rec.updatedAt = Date.now();
        save();
        logTx({ label: spec.label, hash: h, status: 'pend', detail: 'submitted — waiting for confirmation' });
      },
      onRetry: (failed, attempt) => {
        rec.hash = undefined; // that attempt is dead; its hash must not vouch for the next one
        rec.createdAt = rec.updatedAt = Date.now();
        save();
        logTx({
          label: spec.label, hash: failed.hash, status: 'err',
          detail: `attempt ${attempt} had no effect (usually someone else’s transaction landed first) — retrying automatically`,
        });
        toast('⏳ Someone else got in at the same moment — retrying automatically. No stake has been taken.');
      },
    });
    rec.status = 'confirmed';
    rec.hash = hash;
    rec.updatedAt = Date.now();
    save();
    logTx({ label: spec.label, hash, status: 'ok' });
    return { hash, value: returnValue, recovered: false, idemKey: rec.key };
  } catch (e) {
    if (e instanceof InvokeError && e.hash) rec.hash = e.hash;
    rec.status = e instanceof InvokeError && !e.ambiguous ? 'failed' : 'unknown';
    rec.updatedAt = Date.now();
    save();
    logTx({
      label: spec.label, hash: rec.hash, status: 'err',
      detail: rec.status === 'unknown'
        ? `${String(e)} — outcome unknown; retry will check the chain before re-sending`
        : String(e),
    });
    // Ambiguous but we have a hash: one immediate chain check — if it
    // actually landed, report success instead of an error.
    if (rec.status === 'unknown' && rec.hash) {
      try {
        const tx = await checkTx(rec.hash);
        if (tx.status === 'SUCCESS') {
          rec.status = 'confirmed';
          rec.updatedAt = Date.now();
          save();
          logTx({ label: spec.label, hash: rec.hash, status: 'ok', detail: 'confirmed on re-check after ambiguous failure' });
          return { hash: rec.hash, value: tx.returnValue, recovered: true, idemKey: rec.key };
        }
        if (tx.status === 'FAILED') { rec.status = 'failed'; save(); }
      } catch { /* stay unknown — retry resolves it */ }
    }
    throw e;
  }
}

/** Bumped at every write, so a slow background read can tell it is out of date. */
let writeEpoch = 0;

/**
 * Merge the on-chain votes into ch.votes, so votes cast on another device show
 * up here too. Salts never leave the device that committed: a vote committed
 * elsewhere is visible here but can only be revealed there.
 */
function mergeVotes(ch: Challenge, chainVotes: JuryVotes): void {
  for (const juror of ch.jury) {
    const commitHash = chainVotes.commits[juror];
    if (!commitHash) continue;
    let vote = ch.votes[juror];
    if (vote?.commitHash === commitHash) vote.pending = false;
    else if (vote?.saltHex && !vote.pending) continue; // a confirmed vote can't change: that read was stale, keep the salt
    else vote = ch.votes[juror] = { commitHash };
    if (juror in chainVotes.reveals) {
      vote.revealed = true;
      vote.vote = chainVotes.reveals[juror];
    }
  }
  ch.votesSynced = true;
}

/**
 * Pull a challenge back from chain and merge it into local state. A background
 * refresh backs off when the user started an action while it was reading.
 */
async function refreshFromChain(ch: Challenge, background = false): Promise<boolean> {
  if (!deployed()) return false;
  const source = fundedAccount()?.publicKey;
  if (!source) return false;
  const epoch = writeEpoch;
  try {
    const raw = (await chain.getChallenge(source, ch.id)) as Record<string, unknown>;
    if (!raw || typeof raw !== 'object') return false;
    const chainVotes = Array.isArray(raw.jury) && raw.jury.length
      ? await readJuryVotes(ch.id).catch(() => undefined) : undefined;
    // A read that started before a write finished describes the past.
    if (background && (busy || epoch !== writeEpoch)) return false;
    if (Number(raw.round ?? ch.round) < ch.round) return false; // rounds never go back: a lagging node answered
    const num = (v: unknown, fallback: number): number =>
      v === undefined || v === null ? fallback : Number(v as bigint);
    ch.goal = String(raw.goal ?? ch.goal);
    ch.stakeXlm = Number(stroopsToXlm((raw.stake as bigint) ?? xlmToStroops(ch.stakeXlm)));
    ch.feeXlm = Number(stroopsToXlm((raw.fee as bigint) ?? xlmToStroops(ch.feeXlm)));
    if (raw.deadline) ch.deadline = num(raw.deadline, ch.deadline / 1000) * 1000;
    if (raw.code) ch.code = String(raw.code);
    ch.status = num(raw.status, ch.status);
    ch.outcome = num(raw.outcome, ch.outcome);
    const round = num(raw.round, ch.round);
    if (round !== ch.round) { // an appeal draws a new jury and empties the ballot box
      ch.round = round;
      ch.votes = {};
      ch.votesSynced = false;
      ch.appealDeadline = null;
    }
    if (raw.duration_secs) ch.durationSecs = num(raw.duration_secs, 0);
    if (raw.proof_uri) ch.proofUri = String(raw.proof_uri);
    // scValToNative may return Buffer/Uint8Array/plain array depending on
    // realm — accept any byte-like value, else fall back to the hash
    // embedded in the proof URI. (instanceof alone left friend devices
    // with an empty hash and no photo verification.)
    if (raw.proof_hash && typeof raw.proof_hash !== 'string') {
      try { ch.proofHash = bytesToHex(Uint8Array.from(raw.proof_hash as Iterable<number>)); } catch { /* keep local */ }
    } else if (typeof raw.proof_hash === 'string' && raw.proof_hash) {
      ch.proofHash = raw.proof_hash;
    }
    if ((!ch.proofHash || /^0+$/.test(ch.proofHash)) && ch.proofUri.startsWith('pop-photo://sha256/')) {
      ch.proofHash = ch.proofUri.slice('pop-photo://sha256/'.length);
    }
    if (Array.isArray(raw.jury) && raw.jury.length) ch.jury = raw.jury.map(String);
    if (ch.jury.length) {
      if (ch.id === state.activeChallengeId && !ch.jury.includes(state.actingJuror)) state.actingJuror = ch.jury[0];
      if (chainVotes) mergeVotes(ch, chainVotes);
      else ch.votesSynced = false; // the next poll tries again
    }
    if (raw.beneficiary) ch.beneficiary = String(raw.beneficiary);
    if (raw.pool_id !== undefined && raw.pool_id !== null) ch.poolId = String(raw.pool_id);
    if (raw.vote_window_secs) ch.voteWindowSecs = num(raw.vote_window_secs, ch.voteWindowSecs ?? VOTE_WINDOW_SECS);
    if (raw.vote_deadline) ch.voteDeadline = num(raw.vote_deadline, 0) * 1000;
    if (raw.appeal_fee) ch.appealFeeXlm = Number(stroopsToXlm(raw.appeal_fee as bigint));
    if (raw.appeal_window_secs) ch.appealWindowSecs = num(raw.appeal_window_secs, ch.appealWindowSecs ?? APPEAL_WINDOW_SECS);
    if (raw.objection_window_secs) ch.objectionWindowSecs = num(raw.objection_window_secs, ch.objectionWindowSecs ?? OBJECTION_WINDOW_SECS);
    if (raw.proof_at && num(raw.proof_at, 0) > 0) {
      ch.objectionDeadline = (num(raw.proof_at, 0) + (ch.objectionWindowSecs ?? OBJECTION_WINDOW_SECS)) * 1000;
    }
    if (raw.accept_deadline) ch.acceptDeadline = num(raw.accept_deadline, 0) * 1000;
    if (raw.challenger) ch.challenger = String(raw.challenger);
    ch.appellant = typeof raw.appellant === 'string' ? raw.appellant : undefined;
    if (raw.decided_at && num(raw.decided_at, 0) > 0) {
      // Chain truth: appeal deadline = decided_at + appeal_window_secs,
      // exactly what the contract enforces — countdown matches the chain.
      ch.appealDeadline = (num(raw.decided_at, 0) + (ch.appealWindowSecs ?? APPEAL_WINDOW_SECS)) * 1000;
    } else if (ch.status === 3 && !ch.appealDeadline) {
      ch.appealDeadline = Date.now() + (ch.appealWindowSecs ?? APPEAL_WINDOW_SECS) * 1000;
    }
    // Re-hash the local photo against the on-chain anchor: a swapped
    // photo in an invite link must show a warning, not pass silently.
    if (ch.proofPhoto && ch.proofHash && !/^0+$/.test(ch.proofHash)) {
      ch.photoHashOk = (await sha256Hex(ch.proofPhoto)) === ch.proofHash;
    }
    save();
    return true;
  } catch (e) {
    logTx({ label: `get_challenge(#${ch.id})`, status: 'err', detail: String(e) });
    return false;
  }
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

async function startDemo(): Promise<void> {
  if (busy) return;
  if (demoReady()) {
    document.getElementById('play')?.scrollIntoView({ behavior: 'smooth' });
    return;
  }
  busy = 'demo';
  demoError = '';
  try {
    if (!state.accounts.length) {
      demoStep = 'Generating demo accounts in your browser…';
      render();
      const mk = (label: string, role: Role, kind: 0 | 1, stakeXlm: number): Account => {
        const kp = Keypair.random();
        return {
          id: label, label, role, kind, publicKey: kp.publicKey(), secret: kp.secret(),
          stakeXlm, reputation: 0, funded: false, registered: false,
        };
      };
      state.accounts = [
        mk('You', 'challenger', 0, 0),
        mk('Your friend', 'friend', 0, 0),
        ...JUROR_SEEDS.map((s) => mk(s.label, 'juror', s.kind, s.stakeXlm)),
      ];
      // Fresh demo => fresh private jury pool, so this visitor's jurors are
      // never mixed with anyone else's. Resetting the demo regenerates it.
      state.poolId = randomPoolId().toString();
      form.beneficiary = friendAccount()?.publicKey ?? ''; // your friend watches (and gets paid if you flake)
      save();
      logTx({
        label: `Generated 1 challenger + 1 friend + 8 juror demo accounts, private jury pool #${state.poolId} (browser-local)`,
        status: 'sim',
      });
    } else if (!state.poolId) {
      // Accounts from an older version (shared global pool): give this
      // visitor a private pool and re-register the jurors into it.
      state.poolId = randomPoolId().toString();
      for (const juror of jurorAccounts()) { juror.registered = false; juror.reputation = 0; }
      for (const acc of state.accounts) acc.funded = false; // re-verify funding honestly
      save();
      logTx({ label: `Assigned private jury pool #${state.poolId} — jurors will re-register into it`, status: 'sim' });
    }

    // Fund all accounts in parallel; progress is counted as each one lands.
    const own = state.accounts;
    const total = own.length;
    let fundedCount = own.filter((a) => a.funded).length;
    const toFund = own.filter((a) => !a.funded);
    if (toFund.length) {
      demoStep = `Funding ${fundedCount}/${total} accounts via Friendbot…`;
      render();
      await Promise.all(toFund.map(async (acc) => {
        let ok = await fundWithFriendbot(acc.publicKey);
        if (!ok) ok = await accountExists(acc.publicKey); // Friendbot rejects already-funded accounts
        acc.funded = ok;
        if (ok) fundedCount += 1;
        save();
        logTx({
          label: `Friendbot → ${acc.label} (${shortAddr(acc.publicKey)})`,
          status: ok ? 'ok' : 'err',
          detail: ok ? 'account funded on testnet' : 'faucet did not fund this account (may be rate-limited)',
        });
        demoStep = `Funding ${fundedCount}/${total} accounts via Friendbot…`;
        render();
      }));
    }
    const unfunded = own.filter((a) => !a.funded);
    if (unfunded.length) {
      demoStep = '';
      demoError = `Friendbot couldn't fund ${unfunded.length} of ${total} accounts (${unfunded.map((a) => a.label).join(', ')}). ` +
        'The testnet faucet may be busy — your accounts and jury pool are saved, hit Retry to resume where it left off.';
      toast('Demo setup incomplete — some accounts are not funded yet. Hit Retry.', true);
      return;
    }

    const jurors = jurorAccounts();
    let registeredCount = jurors.filter((j) => j.registered).length;
    for (const juror of jurors) {
      if (juror.registered) continue;
      demoStep = `Registering juror ${registeredCount + 1}/${jurors.length}: ${juror.label} (bond ${juror.stakeXlm} XLM)…`;
      render();
      try {
        // Idempotency: re-registering TOPS UP the bond on-chain (double
        // charge), so ask the chain first — a previous attempt may have
        // landed even if this browser never saw the confirmation.
        const alreadyRegistered = async (): Promise<ChainCheck> => {
          try {
            await chain.getVerifier(juror.publicKey, poolIdBigInt(), juror.publicKey);
            return { done: true };
          } catch (e) {
            if (simErrorIs(e, 19, 'VerifierNotFound')) return { done: false };
            throw e; // couldn't tell — caller decides
          }
        };
        if (deployed()) {
          const pre = await alreadyRegistered().catch(() => ({ done: false } as ChainCheck));
          if (pre.done) {
            juror.registered = true;
            registeredCount += 1;
            save();
            logTx({ label: `register_verifier(${juror.label})`, status: 'ok', detail: 'already registered on-chain — synced, bond NOT paid again' });
            continue;
          }
        }
        const res = await runIdempotentTx({
          op: 'register_verifier',
          target: `pool:${state.poolId}:juror:${juror.publicKey}`,
          fingerprint: `bond=${juror.stakeXlm} kind=${juror.kind}`,
          label: `register_verifier(${juror.label}, pool #${state.poolId}, ${juror.stakeXlm} XLM, ${juror.kind === 1 ? 'AI' : 'human'})`,
          checkOnChain: alreadyRegistered,
          send: (opts) => chain.registerVerifier(keypairOf(juror), poolIdBigInt(), xlmToStroops(juror.stakeXlm), juror.kind, opts),
          simulate: () => undefined,
        });
        markIdemSynced(res.idemKey);
      } catch (e) {
        logTx({ label: `register_verifier(${juror.label})`, status: 'err', detail: String(e) });
        demoStep = '';
        demoError = humanizeError(e, `Registering juror ${juror.label}`) +
          ` ${registeredCount}/${jurors.length} jurors are already in your pool — Retry resumes with the rest.`;
        toast('Demo setup incomplete — a juror registration failed. Hit Retry.', true);
        return;
      }
      juror.registered = true;
      registeredCount += 1;
      save();
      demoStep = `Registering jurors ${registeredCount}/${jurors.length}…`;
      render();
    }

    demoStep = '';
    if (!demoReady()) { // belt and braces: never claim ready on partial setup
      demoError = 'Setup did not finish — hit Retry to resume.';
      toast('Demo setup incomplete. Hit Retry.', true);
      return;
    }
    toast(deployed()
      ? `Demo ready — ${state.accounts.length} accounts funded, ${jurorAccounts().length} jurors registered in your pool. Create your challenge!`
      : 'Demo ready (local simulation). Create your challenge!');
    document.getElementById('play')?.scrollIntoView({ behavior: 'smooth' });
  } catch (e) {
    demoStep = '';
    logTx({ label: 'Start demo', status: 'err', detail: String(e) });
    demoError = humanizeError(e, 'Demo setup') + ' Your progress is saved — hit Retry to resume.';
    toast('Demo setup hit a snag. Hit Retry to resume.', true);
  } finally {
    busy = '';
    render();
  }
}

function resetDemo(): void {
  localStorage.removeItem(LS_KEY);
  state = freshState(); // poolId back to null — next Start demo generates a new pool
  pendingVote = null;
  pendingPhoto = ''; pendingPhotoFor = null;
  demoStep = '';
  demoError = '';
  form.beneficiary = ''; form.proofCaption = ''; form.proofUri = '';
  render();
  toast('Demo reset. Fresh accounts and a fresh jury pool will be generated next time.');
}

/** Returns true only when the challenge actually went live. */
async function createChallenge(opts?: { goal: string; stake: number; fee: number; durationSecs: number; beneficiary?: string }): Promise<boolean> {
  if (busy) return false; // double-click / double-submit guard (buttons also disable)
  const me = challengerAccount() ?? friendAccount();
  if (!me || !demoReady()) {
    toast('Finish demo setup first (Start demo / Retry) — accounts must be funded and jurors registered.', true);
    return false;
  }
  const goal = (opts?.goal ?? form.goal).trim();
  const stake = opts?.stake ?? Number(form.stake);
  const fee = opts?.fee ?? Number(form.fee);
  const durationSecs = opts?.durationSecs ?? Number(form.durationMin) * 60;
  const beneficiary = (opts?.beneficiary ?? form.beneficiary).trim() || (state.counterparty ?? '');
  if (!goal) { toast('Give your goal a name first.', true); return false; }
  if (!Number.isFinite(stake) || stake <= 0) {
    toast('Stake must be more than 0 XLM — that’s the money that makes the promise hurt.', true);
    return false;
  }
  if (!Number.isFinite(fee) || fee < MIN_FEE_XLM) {
    toast(`Jury-fee deposit must be at least ${MIN_FEE_XLM} XLM (the contract minimum) — it only pays the jury if you lose a convened jury; otherwise it refunds.`, true);
    return false;
  }
  if (!Number.isFinite(durationSecs) || durationSecs <= 0) {
    toast('Pick a duration longer than zero.', true);
    return false;
  }
  if (!beneficiary) {
    toast('Enter a beneficiary address — who gets paid if you fail?', true);
    return false;
  }
  if (beneficiary === me.publicKey) {
    toast('Your friend who watches can’t be yourself — enter their address (invited friends: your challenger’s address is pre-filled).', true);
    return false;
  }
  if (!isValidAddress(beneficiary)) {
    toast('That beneficiary address doesn’t look like a valid Stellar address (it should start with G and be 56 characters).', true);
    return false;
  }
  busy = 'create';
  render();
  try {
    const target = `challenger:${me.publicKey}`;
    const fingerprint = `goal=${goal} stake=${stake} fee=${fee} beneficiary=${beneficiary} pool=${state.poolId}`;
    // An earlier attempt may already have locked the money: let the retry find it instead.
    const retrying = Boolean(activeIdemRecord('create_challenge', target, fingerprint));
    const balance = deployed() && !retrying ? await nativeBalance(me.publicKey) : null;
    const spendable = balance === null ? Infinity : Math.max(0, Math.floor(balance - 3)); // account reserve + network fees
    if (stake + fee > spendable) {
      toast(`Not enough XLM: stake + deposit is ${stake + fee}, but this account can lock about ${spendable}. Lower the stake and try again.`, true);
      return false;
    }
    // Idempotency: create_challenge has NO on-chain replay guard — a blind
    // retry after an ambiguous failure locks stake+fee a second time. The
    // record stores a challenge_count baseline; a retry scans challenges
    // created after it for this exact challenger+pool+goal+stake+beneficiary
    // and syncs that one instead of re-sending.
    const res = await runIdempotentTx({
      op: 'create_challenge',
      target,
      fingerprint,
      label: `create_challenge(“${goal.slice(0, 42)}”, pool #${state.poolId}, stake ${stake} XLM, fee ${fee} XLM)`,
      prepareMeta: async () => {
        const baseline = Number(await chain.challengeCount(me.publicKey) as bigint);
        return {
          goal, beneficiary, poolId: state.poolId ?? '',
          stakeStroops: xlmToStroops(stake).toString(), feeStroops: xlmToStroops(fee).toString(),
          baselineCount: baseline,
        };
      },
      checkOnChain: async (rec) => {
        const count = Number(await chain.challengeCount(me.publicKey) as bigint);
        const baseline = Number(rec.meta?.baselineCount);
        const from = Number.isFinite(baseline) ? baseline + 1 : Math.max(1, count - 19);
        for (let cid = count; cid >= from; cid--) {
          let raw: Record<string, unknown>;
          try {
            raw = (await chain.getChallenge(me.publicKey, cid)) as Record<string, unknown>;
          } catch { continue; }
          if (
            String(raw.challenger) === me.publicKey &&
            String(raw.pool_id) === String(rec.meta?.poolId ?? state.poolId) &&
            String(raw.goal) === String(rec.meta?.goal ?? goal) &&
            String(raw.beneficiary) === String(rec.meta?.beneficiary ?? beneficiary) &&
            String(raw.stake) === String(rec.meta?.stakeStroops ?? xlmToStroops(stake))
          ) {
            return { done: true, value: BigInt(cid) };
          }
        }
        return { done: false };
      },
      send: (opts) => chain.createChallenge(
        keypairOf(me), beneficiary, poolIdBigInt(), goal,
        xlmToStroops(stake), xlmToStroops(fee),
        durationSecs, APPEAL_WINDOW_SECS, VOTE_WINDOW_SECS, ACCEPT_WINDOW_SECS, OBJECTION_WINDOW_SECS, opts,
      ),
      simulate: () => state.nextLocalId,
    });
    const { value } = res;
    if (deployed() && (value === undefined || !Number.isFinite(Number(value as bigint)))) {
      // Landed on-chain but we couldn't recover the challenge id yet.
      // The confirmed-unsynced record blocks any re-send; retry syncs it.
      throw new IdemPendingError(
        'Your challenge landed on-chain but its id couldn’t be read back yet — ' +
        'not re-sending, so no second stake. Hit Lock my stake again to sync it.');
    }
    // Recovered attempt whose id we already synced locally: don't duplicate.
    if (res.recovered && deployed() && value !== undefined &&
        state.challenges.some((c) => c.id === Number(value as bigint) && !c.example)) {
      state.activeChallengeId = Number(value as bigint);
      markIdemSynced(res.idemKey);
      save();
      toast(`Challenge #${state.activeChallengeId} was already live on-chain — no second stake taken.`);
      return true;
    }
    const id = deployed() ? Number(value as bigint) : state.nextLocalId++;
    const ch: Challenge = {
      id, challenger: me.publicKey, challengerLabel: 'You', beneficiary,
      beneficiaryLabel: beneficiary === state.counterparty ? 'Your friend' : labelFor(beneficiary), goal, stakeXlm: stake, feeXlm: fee,
      deadline: Date.now() + durationSecs * 1000,
      code: `POP-${randomCode()}`,
      status: 0, proofHash: '', proofUri: '', jury: [], round: 1, outcome: 0,
      votes: {}, createdAt: Date.now(),
      poolId: state.poolId ?? undefined,
      voteWindowSecs: VOTE_WINDOW_SECS, voteDeadline: null,
      appealWindowSecs: APPEAL_WINDOW_SECS, appealDeadline: null,
      objectionWindowSecs: OBJECTION_WINDOW_SECS, objectionDeadline: null,
      acceptDeadline: Date.now() + ACCEPT_WINDOW_SECS * 1000,
      durationSecs,
    };
    state.challenges.unshift(ch);
    state.activeChallengeId = id;
    state.role = 'challenger'; // someone who came in as a friend is now making their own promise
    form.proofCaption = ''; // never carry a previous challenge's code into the next proof
    form.proofUri = '';
    pendingPhoto = ''; pendingPhotoFor = null;
    save();
    await refreshFromChain(ch); // on-chain: pick up the system-issued code
    markIdemSynced(res.idemKey);
    toast(res.recovered
      ? `Challenge #${id} recovered — it had already landed on-chain, no second stake taken.`
      : `Challenge #${id} created — now your friend must accept it. Send them the invite link, or switch to Friend view.`);
    return true;
  } catch (e) {
    logTx({ label: 'create_challenge', status: 'err', detail: String(e) });
    toast(e instanceof InvokeError && e.code === 'onchain-failed'
      ? 'Too many people are creating a challenge right now. No stake was taken — wait a few seconds and hit Lock my stake again.'
      : humanizeError(e, 'Creating the challenge'), true);
    return false;
  } finally {
    busy = '';
    render();
  }
}

function randomCode(): string {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  return [...crypto.getRandomValues(new Uint8Array(4))].map((b) => alphabet[b % alphabet.length]).join('');
}

async function submitProof(ch: Challenge): Promise<void> {
  if (busy) return;
  const me = accountByKey(ch.challenger);
  if (!me) { toast('Only the challenger can submit proof, and that account isn’t in this browser.', true); return; }
  const photo = pendingPhotoFor === ch.id ? pendingPhoto : '';
  const link = form.proofUri.trim();
  if (!photo && !link) { toast('Add a proof photo first (upload one, or generate a demo proof card) — or paste a proof link.', true); return; }
  if (!photo && !safeHttpUrl(link)) { toast('That proof link can’t be opened — paste the full address, starting with https://', true); return; }
  busy = 'proof';
  render();
  try {
    // The photo itself is stored in this browser (and carried in the
    // invite link so the friend sees it on their device); its sha256
    // is anchored on-chain so the photo can't be swapped later.
    // Production would put the photo in IPFS/object storage.
    const proofHash = await sha256Hex(photo || link);
    const uri = photo ? `pop-photo://sha256/${proofHash}` : link;
    const res = await runIdempotentTx({
      op: 'submit_proof', target: `challenge:${ch.id}`,
      fingerprint: `hash=${proofHash}`,
      label: `submit_proof(#${ch.id}, sha256=${proofHash.slice(0, 12)}…)`,
      checkOnChain: async () => {
        const raw = (await chain.getChallenge(me.publicKey, ch.id)) as Record<string, unknown>;
        // Proof anchored only in 1/2/3/4/5 — never in 6 (active, no
        // proof yet) or 7 (declined).
        const st = Number(raw.status);
        return [1, 2, 3, 4, 5].includes(st) ? { done: true } : { done: false };
      },
      send: (opts) => chain.submitProof(keypairOf(me), ch.id, proofHash, uri, ch.code, opts),
      simulate: () => undefined,
    });
    ch.proofUri = uri;
    ch.proofHash = proofHash;
    ch.proofPhoto = photo || ch.proofPhoto;
    ch.proofText = form.proofCaption.trim();
    ch.status = 1;
    ch.objectionDeadline = Date.now() + (ch.objectionWindowSecs ?? OBJECTION_WINDOW_SECS) * 1000;
    save();
    await refreshFromChain(ch); // recovered: chain's proof_uri/hash win
    markIdemSynced(res.idemKey);
    toast(`Proof in. Friend on another device? Send them the updated link now — they have ${fmtWindow(ch.objectionWindowSecs ?? OBJECTION_WINDOW_SECS)} to look and object.`);
  } catch (e) {
    logTx({ label: 'submit_proof', status: 'err', detail: String(e) });
    toast(humanizeError(e, 'Submitting proof'), true);
  } finally {
    busy = '';
    render();
  }
}

/** The friend accepts to watch — only then the challenge takes effect. */
async function acceptChallenge(ch: Challenge): Promise<void> {
  if (busy) return;
  const friend = accountByKey(ch.beneficiary);
  if (!friend) { toast('Only the named friend can do this, and that account isn’t in this browser — send them the invite link.', true); return; }
  busy = 'accept'; render();
  try {
    const res = await runIdempotentTx({
      op: 'accept_challenge', target: `challenge:${ch.id}`,
      fingerprint: `challenge=${ch.id}`,
      label: `accept_challenge(#${ch.id}) — friend agrees to watch`,
      checkOnChain: async () => {
        const raw = (await chain.getChallenge(friend.publicKey, ch.id)) as Record<string, unknown>;
        return [6, 1, 2, 3, 4, 5].includes(Number(raw.status)) ? { done: true } : { done: false };
      },
      send: (opts) => chain.acceptChallenge(keypairOf(friend), ch.id, opts),
      simulate: () => undefined,
    });
    ch.status = 6;
    ch.deadline = Date.now() + 5 * 60_000; // local estimate; refresh overwrites
    save();
    await refreshFromChain(ch);
    markIdemSynced(res.idemKey);
    toast(`Accepted! The clock is running — proof due ${fmtCountdown(ch.deadline - Date.now())}. Code ${ch.code} must show in the proof photo.`);
  } catch (e) {
    logTx({ label: 'accept_challenge', status: 'err', detail: String(e) });
    toast(humanizeError(e, 'Accepting the challenge'), true);
  } finally { busy = ''; render(); }
}

async function declineChallenge(ch: Challenge): Promise<void> {
  if (busy) return;
  const friend = accountByKey(ch.beneficiary);
  if (!friend) { toast('Only the named friend can do this, and that account isn’t in this browser — send them the invite link.', true); return; }
  busy = 'decline'; render();
  try {
    const res = await runIdempotentTx({
      op: 'decline_challenge', target: `challenge:${ch.id}`,
      fingerprint: `challenge=${ch.id}`,
      label: `decline_challenge(#${ch.id}) — full refund`,
      checkOnChain: async () => {
        const raw = (await chain.getChallenge(friend.publicKey, ch.id)) as Record<string, unknown>;
        return Number(raw.status) === 7 ? { done: true } : { done: false };
      },
      send: (opts) => chain.declineChallenge(keypairOf(friend), ch.id, opts),
      simulate: () => undefined,
    });
    ch.status = 7;
    save();
    await refreshFromChain(ch);
    markIdemSynced(res.idemKey);
    toast('Declined — stake and fee deposit refunded in full. No hard feelings.');
  } catch (e) {
    logTx({ label: 'decline_challenge', status: 'err', detail: String(e) });
    toast(humanizeError(e, 'Declining'), true);
  } finally { busy = ''; render(); }
}

/** The friend objects — the only way a jury convenes. Loser pays the jury. */
async function objectToProof(ch: Challenge): Promise<void> {
  if (busy) return;
  const friend = accountByKey(ch.beneficiary);
  if (!friend) { toast('Only the named friend can do this, and that account isn’t in this browser — send them the invite link.', true); return; }
  busy = 'object'; render();
  try {
    const res = await runIdempotentTx({
      op: 'object_to_proof', target: `challenge:${ch.id}`,
      fingerprint: `challenge=${ch.id}`,
      label: `object_to_proof(#${ch.id}) — friend objects, jury convenes (fee deposit ${ch.feeXlm} XLM)`,
      checkOnChain: async () => {
        const raw = (await chain.getChallenge(friend.publicKey, ch.id)) as Record<string, unknown>;
        const jury = Array.isArray(raw.jury) ? raw.jury.map(String) : [];
        return [2, 3, 4, 5].includes(Number(raw.status)) && jury.length ? { done: true, value: jury } : { done: false };
      },
      send: (opts) => chain.objectToProof(keypairOf(friend), ch.id, opts),
      simulate: () => shuffle(jurorAccounts().filter((j) => j.publicKey !== ch.beneficiary && j.publicKey !== ch.challenger).map((j) => j.publicKey)).slice(0, 3),
    });
    const { value } = res;
    ch.jury = Array.isArray(value) && value.length ? (value as string[]).map(String) : ch.jury;
    ch.status = 2;
    ch.voteDeadline = Date.now() + (ch.voteWindowSecs ?? VOTE_WINDOW_SECS) * 1000;
    ch.appealDeadline = null;
    if (!ch.jury.includes(state.actingJuror)) state.actingJuror = ch.jury[0] ?? '';
    save();
    await refreshFromChain(ch);
    markIdemSynced(res.idemKey);
    toast(`Objection filed. Jury drawn: ${ch.jury.map(labelFor).join(', ')}. Loser pays the jury.`);
  } catch (e) {
    logTx({ label: 'object_to_proof', status: 'err', detail: String(e) });
    toast(humanizeError(e, 'Objecting'), true);
  } finally { busy = ''; render(); }
}

/**
 * Invite link for the friend. Only the demo *friend* account that is this
 * challenge's beneficiary may travel as a secret in the fragment (testnet
 * only, anyone holding the link can act as the friend — that is the
 * invite). If the beneficiary is any other account (e.g. the original
 * challenger, when an invited friend starts their own challenge back) or
 * not in this browser, the link is secret-free: it carries the challenge
 * stub and the beneficiary acts with the key already on their device.
 * A tampered challenge can therefore never make this page export the
 * challenger's or a juror's secret (round-4 review A4).
 * Production would use passkeys / real wallets.
 */
function inviteLink(ch: Challenge): string {
  const beneficiaryAccount = accountByKey(ch.beneficiary);
  const exportSecret = canExportInviteSecret(beneficiaryAccount, ch.beneficiary);
  const payload: Record<string, unknown> = {
    v: 2, cid: ch.id,
    beneficiary: ch.beneficiary,
    challenger: ch.challenger,
    label: beneficiaryAccount?.label ?? ch.beneficiaryLabel,
    poolId: ch.poolId ?? state.poolId, goal: ch.goal,
    challengerLabel: ch.challengerLabel, proofPhoto: ch.proofPhoto ?? '',
    proofText: ch.proofText ?? '',
    hasProof: Boolean(ch.proofHash) && !/^0+$/.test(ch.proofHash),
  };
  if (exportSecret && beneficiaryAccount) {
    payload.secret = beneficiaryAccount.secret;
    // Demo jury keys travel with a secret invite so an objection on the
    // friend's device can run the (simulated) jury vote. Testnet only.
    payload.jurors = jurorAccounts().map((j) => ({ label: j.label, kind: j.kind, secret: j.secret, stakeXlm: j.stakeXlm }));
  }
  const b64 = btoa(unescape(encodeURIComponent(JSON.stringify(payload))))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${location.origin}${location.pathname}#invite=${b64}`;
}

async function copyInvite(ch: Challenge): Promise<void> {
  const link = inviteLink(ch);
  try {
    await navigator.clipboard.writeText(link);
    toast('Link copied — send it to your friend. They open it, no wallet needed.');
  } catch {
    toast('Copy failed — the link is shown under the challenge, copy it manually.', true);
  }
  render();
}

/** Opened via #invite=… : import the friend identity + challenge stub. */
async function importInvite(): Promise<boolean> {
  const m = location.hash.match(/#invite=([A-Za-z0-9_-]+)/);
  if (!m) return false;
  try {
    const json = decodeURIComponent(escape(atob(m[1].replace(/-/g, '+').replace(/_/g, '/'))));
    const p = JSON.parse(json) as Record<string, unknown>;
    const clean = sanitizeInvite(p);
    if (!clean) throw new Error('malformed invite');
    // Secret invites (v1/v2): the secret must belong to the named
    // beneficiary. Secret-free watch links name the beneficiary address;
    // that party acts with a key already on their device.
    let beneficiary = '';
    if (typeof p.secret === 'string' && p.secret) {
      const kp = Keypair.fromSecret(p.secret);
      beneficiary = kp.publicKey();
      if (typeof p.beneficiary === 'string' && p.beneficiary && p.beneficiary !== beneficiary) {
        throw new Error('invite secret does not match beneficiary');
      }
      if (!accountByKey(beneficiary)) {
        state.accounts.push({
          id: 'friend-invite', label: clean.label, role: 'friend', kind: 0,
          publicKey: beneficiary, secret: kp.secret(), stakeXlm: 0, reputation: 0,
          funded: true, registered: false,
        });
      }
    } else if (typeof p.beneficiary === 'string' && isValidAddress(p.beneficiary)) {
      beneficiary = p.beneficiary;
    } else {
      throw new Error('invite names no beneficiary');
    }
    const challenger = typeof p.challenger === 'string' && isValidAddress(p.challenger) ? p.challenger : '';
    // Never let an invite hijack an established demo's pool, and never
    // import foreign juror keys into a browser that already has its cast.
    const established = Boolean(challengerAccount() && jurorAccounts().length);
    if (clean.poolId && !established) state.poolId = clean.poolId;
    if (challenger && challenger !== beneficiary && !challengerAccount()) {
      state.counterparty = challenger;
      form.beneficiary = challenger; // friend can start their own challenge back
    }
    let ch = state.challenges.find((c) => c.id === clean.cid && !c.example);
    if (!ch) {
      ch = {
        id: clean.cid, challenger, // the link says "You", which is the sender
        challengerLabel: clean.challengerLabel === 'You' ? 'Your friend' : clean.challengerLabel,
        beneficiary, beneficiaryLabel: accountByKey(beneficiary) ? 'You (the friend)' : clean.label,
        goal: clean.goal, stakeXlm: 0, feeXlm: 0, deadline: 0,
        code: '', status: 0, proofHash: '', proofUri: '', jury: [], round: 1, outcome: 0,
        votes: {}, createdAt: Date.now(), poolId: clean.poolId,
        invited: true, proofPhoto: clean.proofPhoto || undefined, proofText: clean.proofText || undefined,
      };
      state.challenges.unshift(ch);
    } else {
      // Re-opening an invite must not swap the proof we already hold.
      if (!ch.proofPhoto && clean.proofPhoto) ch.proofPhoto = clean.proofPhoto;
      if (!ch.proofText && clean.proofText) ch.proofText = clean.proofText;
    }
    if (Array.isArray(p.jurors) && !jurorAccounts().length) {
      for (const j of (p.jurors as Record<string, unknown>[]).slice(0, 16)) {
        try {
          const jkp = Keypair.fromSecret(String(j.secret));
          if (!accountByKey(jkp.publicKey())) {
            state.accounts.push({
              id: String(j.label ?? 'juror').slice(0, 40), label: String(j.label ?? 'Juror').slice(0, 40), role: 'juror',
              kind: (Number(j.kind) === 1 ? 1 : 0) as 0 | 1,
              publicKey: jkp.publicKey(), secret: jkp.secret(),
              stakeXlm: Math.min(1000, Math.max(0, Number(j.stakeXlm ?? 20) || 20)), reputation: 0, funded: true, registered: true,
            });
          }
        } catch { /* skip malformed juror entry */ }
      }
    }
    // An empty caption is still evidence that the proof travelled with the link.
    if (ch.proofText === undefined && (p.hasProof || clean.proofPhoto || clean.proofText)) ch.proofText = clean.proofText;
    state.activeChallengeId = ch.id;
    if (accountByKey(beneficiary)) state.role = 'friend';
    save();
    const synced = await refreshFromChain(ch);
    if (synced && ch.beneficiary !== beneficiary) {
      toast('That invite doesn’t match the on-chain challenge — showing chain truth; only the named friend can act.', true);
    } else {
      toast(accountByKey(beneficiary)
        ? 'You’re the friend watching this promise. Accept it, or object to the proof — no wallet needed. You can also start your own challenge back below.'
        : 'Challenge loaded. Only the named friend (with their key on their device) can accept or object.');
    }
    history.replaceState(null, '', location.pathname);
    return true;
  } catch (e) {
    logTx({ label: 'invite import', status: 'err', detail: String(e) });
    toast('That invite link couldn’t be read.', true);
    return false;
  }
}

/** Downscale an uploaded photo so it fits localStorage + the invite link. */
async function fileToProofPhoto(file: File): Promise<string> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = reject;
      i.src = url;
    });
    const scale = Math.min(1, 480 / Math.max(img.width, img.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(img.width * scale));
    canvas.height = Math.max(1, Math.round(img.height * scale));
    canvas.getContext('2d')?.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', 0.55);
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** No photo handy? Generate a real proof-card image showing the code. */
function generateDemoPhoto(ch: Challenge): string {
  const canvas = document.createElement('canvas');
  canvas.width = 640; canvas.height = 480;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';
  ctx.fillStyle = '#fff8e7'; ctx.fillRect(0, 0, 640, 480);
  ctx.strokeStyle = '#0a0a0f'; ctx.lineWidth = 10; ctx.strokeRect(16, 16, 608, 448);
  ctx.fillStyle = '#0a0a0f'; ctx.textAlign = 'center';
  ctx.font = 'bold 44px sans-serif';
  ctx.fillText('PROOF OR PAY', 320, 96);
  ctx.font = '28px sans-serif';
  ctx.fillText(ch.goal.slice(0, 42), 320, 160);
  ctx.font = 'bold 96px monospace';
  ctx.fillText(ch.code, 320, 304);
  ctx.font = '26px sans-serif';
  ctx.fillText(new Date().toLocaleString(), 320, 384);
  ctx.fillText('demo proof card — code shown, hash anchored', 320, 424);
  return canvas.toDataURL('image/jpeg', 0.55);
}

function shuffle<T>(arr: T[]): T[] {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

async function commitVote(ch: Challenge, jurorKey: string, vote: boolean): Promise<void> {
  const juror = accountByKey(jurorKey);
  if (!juror) { toast('That juror is not one of the demo accounts.', true); return; }
  const existing = ch.votes[jurorKey];
  if (existing?.commitHash && !existing.pending) return; // already committed — idempotent no-op
  // Persist salt+hash BEFORE sending. A retry after an ambiguous failure
  // must reuse this exact commitment: a fresh salt would revert with
  // AlreadyCommitted on-chain and could never be revealed.
  let rec = existing;
  if (!rec?.commitHash || !rec.saltHex) {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    rec = {
      commitHash: await commitHashHex(vote, salt, jurorKey, ch.id),
      saltHex: bytesToHex(salt), vote, revealed: false, pending: true,
    };
    ch.votes[jurorKey] = rec;
    save();
  } else {
    rec.pending = true;
    save();
  }
  const commitHash = rec.commitHash as string;
  const res = await runIdempotentTx({
    op: 'commit_vote', target: `challenge:${ch.id}:round:${ch.round}:juror:${jurorKey}`,
    fingerprint: `commit=${commitHash}`,
    label: `commit_vote(${juror.label}, #${ch.id}) — blind, hash only`,
    checkOnChain: async () => {
      // No commits view on-chain; simulate the same commit — the contract
      // itself tells us if this juror already committed (error #11).
      try {
        await readContract('commit_vote',
          [argAddress(jurorKey), argU64(ch.id), argBytes(hexToBytes(commitHash))], jurorKey);
        return { done: false }; // simulation passes = not committed yet
      } catch (e) {
        if (simErrorIs(e, 11, 'AlreadyCommitted')) return { done: true };
        if (looksLikeContractError(e)) return { done: false }; // e.g. deadline — resend will surface it
        throw e; // network/RPC — couldn't tell, block resend
      }
    },
    send: (opts) => chain.commitVote(keypairOf(juror), ch.id, commitHash, opts),
    simulate: () => undefined,
  });
  rec.pending = false;
  save();
  markIdemSynced(res.idemKey);
}

async function revealVote(ch: Challenge, jurorKey: string): Promise<void> {
  const juror = accountByKey(jurorKey);
  const rec = ch.votes[jurorKey];
  if (!juror || !rec || rec.vote === undefined || !rec.saltHex) {
    toast('That juror voted on another device, so only that device can reveal the vote.', true);
    return;
  }
  const res = await runIdempotentTx({
    op: 'reveal_vote', target: `challenge:${ch.id}:round:${ch.round}:juror:${jurorKey}`,
    fingerprint: `vote=${rec.vote ? 'pass' : 'fail'}`,
    label: `reveal_vote(${juror.label}, #${ch.id}) → ${rec.vote ? 'PASS' : 'FAIL'}`,
    checkOnChain: async () => {
      try {
        await readContract('reveal_vote',
          [argAddress(jurorKey), argU64(ch.id), argBool(rec.vote as boolean), argBytes(hexToBytes(rec.saltHex as string))],
          jurorKey);
        return { done: false };
      } catch (e) {
        if (simErrorIs(e, 14, 'AlreadyRevealed')) return { done: true };
        if (simErrorIs(e, 5, 'WrongStatus')) {
          // Decided/settled already — this reveal is moot; sync from chain.
          const raw = (await chain.getChallenge(jurorKey, ch.id)) as Record<string, unknown>;
          return Number(raw.status) >= 3 ? { done: true } : { done: false };
        }
        if (looksLikeContractError(e)) return { done: false };
        throw e;
      }
    },
    send: (opts) => chain.revealVote(keypairOf(juror), ch.id, rec.vote as boolean, hexToBytes(rec.saltHex as string), opts),
    simulate: () => undefined,
  });
  rec.revealed = true;
  maybeDecide(ch);
  save();
  await refreshFromChain(ch);
  markIdemSynced(res.idemKey);
}

function maybeDecide(ch: Challenge): void {
  const revealed = ch.jury.map((k) => ch.votes[k]).filter((v) => v?.revealed);
  if (ch.jury.length > 0 && revealed.length === ch.jury.length) {
    const passes = revealed.filter((v) => v?.vote).length;
    ch.outcome = passes * 2 > revealed.length ? 1 : 2;
    if (ch.status < 3) ch.status = 3;
    if (!ch.appealDeadline) {
      ch.appealDeadline = Date.now() + (ch.appealWindowSecs ?? APPEAL_WINDOW_SECS) * 1000;
    }
  }
}

/** The side that lost the verdict — the only side the contract lets appeal. */
function loserAccount(ch: Challenge): Account | undefined {
  if (ch.outcome === 1) return accountByKey(ch.beneficiary); // pass: beneficiary loses
  if (ch.outcome === 2) return accountByKey(ch.challenger); // fail: challenger loses
  return undefined;
}

async function settle(ch: Challenge): Promise<void> {
  if (busy) return;
  // Contract settle() is permissionless — anyone may trigger the payout.
  // Sign with any funded account this device holds, so the friend's
  // device (no challenger account) can settle too (round-3 review P0-2).
  const me = fundedAccount();
  if (!me) { toast('No demo account in this browser to settle with — open the invite link or start the demo.', true); return; }
  if (isTerminal(ch.status)) { toast('Already settled on-chain.'); return; }
  busy = 'settle';
  render();
  try {
    let res;
    for (let attempt = 0; ; attempt++) {
      try {
        res = await runIdempotentTx({
      op: 'settle', target: `challenge:${ch.id}:round:${ch.round}`,
      fingerprint: `challenge=${ch.id}`,
      label: `settle(#${ch.id})`,
      checkOnChain: async () => {
        const raw = (await chain.getChallenge(me.publicKey, ch.id)) as Record<string, unknown>;
        return isTerminal(Number(raw.status)) ? { done: true } : { done: false };
      },
      send: (opts) => chain.settle(keypairOf(me), ch.id, opts),
      simulate: () => undefined,
        });
        break;
      } catch (e) {
        // TooEarly (#18): browser clock reached the deadline a few seconds
        // before the ledger clock. Nothing was charged (simulation revert);
        // wait and retry instead of surfacing a raw error at 0:00.
        if (simErrorIs(e, 18, 'TooEarly') && attempt < 6) {
          logTx({ label: 'settle', status: 'pend', detail: 'ledger clock has not reached the deadline yet — waiting for chain confirmation, auto-retrying (nothing charged)' });
          toast('⏳ Waiting for the chain clock to catch up — auto-retrying settle…');
          render();
          await sleep(5000);
          continue;
        }
        throw e;
      }
    }
    if (ch.status === 6 && Date.now() > ch.deadline) {
      ch.status = 5; // ExpiredPaid — no proof, stake goes to beneficiary
      ch.outcome = 2;
    } else if (ch.status === 0) {
      ch.status = 7; // never accepted — refunded
    } else if (ch.status === 1) {
      ch.status = 4; // objection window over — default pass
      ch.outcome = 1;
    } else {
      if (ch.status === 2) {
        // Vote deadline passed with votes unrevealed: revealed votes decide
        // locally; refreshFromChain below overwrites with the chain verdict.
        const revealed = ch.jury.map((k) => ch.votes[k]).filter((v) => v?.revealed);
        const passes = revealed.filter((v) => v?.vote).length;
        // Tie fails; zero revealed votes refunds the challenger.
        ch.outcome = revealed.length === 0 || passes * 2 > revealed.length ? 1 : 2;
      }
      ch.status = 4;
    }
    save();
    const synced = await refreshFromChain(ch);
    if (!synced) toast('Settled, but chain state couldn’t be re-read — reload to verify the verdict before trusting this view.', true);
    markIdemSynced(res.idemKey);
    // Reputation (contract rules): starts at 0, +1 with the majority, −2 against it.
    if (ch.jury.length && ch.outcome) {
      for (const key of ch.jury) {
        const acc = accountByKey(key);
        const rec = ch.votes[key];
        if (acc && rec?.revealed) {
          const agreed = (rec.vote && ch.outcome === 1) || (!rec.vote && ch.outcome === 2);
          acc.reputation += agreed ? 1 : -2;
        }
      }
      save();
    }
    toast(ch.status === 7
      ? 'Never accepted — stake and fee deposit refunded in full.'
      : ch.outcome === 1
        ? `PASS. ${ch.stakeXlm} XLM stake returns to the challenger.`
        : `FAIL. ${ch.stakeXlm} XLM goes to ${ch.beneficiaryLabel}. Proof or pay.`);
  } catch (e) {
    logTx({ label: 'settle', status: 'err', detail: String(e) });
    toast(humanizeError(e, 'Settling'), true);
  } finally {
    busy = '';
    render();
  }
}

async function appeal(ch: Challenge): Promise<void> {
  if (busy) return;
  // Only the losing side may appeal, and only an account this browser holds
  // the key for can actually sign it in the demo.
  const appellant = loserAccount(ch);
  if (!appellant) {
    toast(ch.outcome === 1
      ? 'Only the beneficiary (the losing side) can appeal a pass — and that account isn’t in this demo, so there’s no appeal button to press here.'
      : 'Only the losing side can appeal this verdict.', true);
    return;
  }
  if (ch.round >= 2) { toast('Appeal round already decided — this verdict is final. Settle instead.', true); return; }
  if (ch.appealDeadline && Date.now() > ch.appealDeadline) {
    toast('The appeal window has closed — settle instead.', true);
    return;
  }
  busy = 'appeal';
  render();
  try {
    const fromRound = ch.round;
    const res = await runIdempotentTx({
      op: 'appeal', target: `challenge:${ch.id}:round:${fromRound}`,
      fingerprint: `appellant=${appellant.publicKey} fee=${ch.feeXlm}`,
      label: `appeal(#${ch.id} by ${appellant.label}, bond ${ch.feeXlm} XLM) — fresh jury, round ${ch.round + 1}`,
      meta: { fromRound },
      checkOnChain: async (rec) => {
        const raw = (await chain.getChallenge(appellant.publicKey, ch.id)) as Record<string, unknown>;
        const jury = Array.isArray(raw.jury) ? raw.jury.map(String) : [];
        return Number(raw.round) > Number(rec.meta?.fromRound ?? fromRound)
          ? { done: true, value: jury }
          : { done: false };
      },
      send: (opts) => chain.appeal(keypairOf(appellant), ch.id, xlmToStroops(ch.feeXlm), opts),
      simulate: () => undefined,
    });
    ch.round += 1;
    ch.appealFeeXlm = ch.feeXlm;
    ch.appellant = appellant.publicKey;
    ch.votes = {};
    ch.outcome = 0;
    ch.jury = Array.isArray(res.value) && res.value.length
      ? (res.value as string[]).map(String)
      : shuffle(jurorAccounts().filter((j) => j.publicKey !== ch.beneficiary && j.publicKey !== ch.challenger).map((j) => j.publicKey)).slice(0, 7);
    ch.status = 2;
    ch.voteDeadline = Date.now() + (ch.voteWindowSecs ?? VOTE_WINDOW_SECS) * 1000;
    ch.appealDeadline = null;
    state.actingJuror = ch.jury[0] ?? '';
    save();
    await refreshFromChain(ch);
    markIdemSynced(res.idemKey);
    toast(`Appeal accepted. Round ${ch.round} — a new jury is drawn.`);
  } catch (e) {
    logTx({ label: 'appeal', status: 'err', detail: String(e) });
    toast(humanizeError(e, 'Appealing'), true);
  } finally {
    busy = '';
    render();
  }
}

/** Proof was submitted as a photo (only its hash is on-chain), not as a link. */
const isPhotoProof = (ch: Challenge): boolean => ch.proofUri.startsWith('pop-photo://');
/** Photo and caption travel in the invite link, so a friend's device may only have the hash. */
const hasEvidence = (ch: Challenge): boolean =>
  ch.proofText !== undefined && (!isPhotoProof(ch) || Boolean(safePhoto(ch.proofPhoto)));

/** Demo autopilot: remaining jurors commit. The AI juror is rule-based (see below). */
async function autoCommit(ch: Challenge): Promise<void> {
  if (busy) return;
  if (!hasEvidence(ch)) {
    toast('The proof isn’t on this device, so its jurors can’t judge it. Open the updated invite link first.', true);
    return;
  }
  busy = 'autocommit';
  render();
  try {
    await refreshFromChain(ch); // skip jurors who already voted on another device
    for (const key of ch.jury) {
      if (ch.votes[key]?.commitHash && !ch.votes[key]?.pending) continue;
      const juror = accountByKey(key);
      let vote: boolean;
      if (juror?.kind === 1) {
        // Rule-based, no vision: the code must appear in the proof text and
        // the proof link must hash to the anchored hash. It cannot see
        // inside a video or photo — that's what the human jurors are for.
        const hashOk = ch.proofPhoto ? (await sha256Hex(ch.proofPhoto)) === ch.proofHash : ch.proofUri ? (await sha256Hex(ch.proofUri)) === ch.proofHash : false;
        const codeInText = (ch.proofText ?? '').toUpperCase().includes(ch.code.toUpperCase());
        vote = Boolean((ch.proofPhoto || ch.proofUri) && hashOk && codeInText);
        logTx({
          label: `SENTINEL-7 rule check: code in proof text=${codeInText}, photo hash matches anchored hash=${hashOk}`,
          status: 'sim', detail: `verdict leaning ${vote ? 'PASS' : 'FAIL'} (still blind until reveal)`,
        });
      } else {
        // SIMULATED demo juror (not a real person): mostly kind when the
        // proof carries the code, mostly FAIL when it doesn't — a fake
        // proof without the code must not sail through.
        const codeInText = (ch.proofText ?? '').toUpperCase().includes(ch.code.toUpperCase());
        const hashOk = ch.proofPhoto ? (await sha256Hex(ch.proofPhoto)) === ch.proofHash : ch.proofUri ? (await sha256Hex(ch.proofUri)) === ch.proofHash : false;
        vote = codeInText && hashOk ? Math.random() < 0.72 : Math.random() < 0.2;
      }
      await commitVote(ch, key, vote);
      render();
      await sleep(250);
    }
    toast('All jurors committed — blind. (Demo humans are simulated; SENTINEL-7 is rule-based.) Time to reveal.');
  } catch (e) {
    logTx({ label: 'autopilot commit', status: 'err', detail: String(e) });
    toast(humanizeError(e, 'Autopilot commit'), true);
  } finally {
    busy = '';
    render();
  }
}

async function autoReveal(ch: Challenge): Promise<void> {
  if (busy) return;
  busy = 'autoreveal';
  render();
  try {
    for (const key of ch.jury) {
      if (ch.votes[key]?.saltHex && !ch.votes[key]?.revealed) {
        await revealVote(ch, key);
        render();
        await sleep(250);
      }
    }
    if (ch.status === 3) toast(ch.outcome === 1
      ? `Majority: PASS ✅ The losing side has ${APPEAL_WINDOW_SECS}s to appeal, then settle releases the stake.`
      : `Majority: FAIL ❌ You have ${APPEAL_WINDOW_SECS}s to appeal, then settle pays the beneficiary.`);
  } catch (e) {
    logTx({ label: 'autopilot reveal', status: 'err', detail: String(e) });
    toast(humanizeError(e, 'Autopilot reveal'), true);
  } finally {
    busy = '';
    render();
  }
}


// ---------------------------------------------------------------------------
// 30-second replay — real historical testnet transactions, zero chain calls.
// Data hardcoded from deployments/testnet.json (challenge #1 pass 2-1 with
// code ASPP, challenge #2 timeout payout). Judges who don't want to wait
// for Friendbot + registrations can watch the whole loop land, hash by
// hash, and click through to stellar.expert. It cannot fail: no wallet,
// no RPC, no simulation — just the receipts.
// ---------------------------------------------------------------------------

interface ReplayStep {
  icon: string;
  kicker: string;
  title: string;
  body: string;
  chips: string[];
  color: string;
  txs: { label: string; hash: string }[];
}

const REPLAY_STEPS: ReplayStep[] = [
  {
    icon: '🔥', kicker: 'Challenge #1 · Stake it', color: 'var(--lime)',
    title: 'Stake locked, friend accepts',
    body: 'The challenger locks stake + jury-fee deposit naming a friend to watch. Nothing counts until the friend accepts — then the proof clock starts and the contract’s fresh code ASPP must show in the proof.',
    chips: ['goal: day-1 proof', 'proof code: ASPP', 'friend accepted'],
    txs: [{ label: 'create_challenge #1', hash: 'be399a8b90f983757b0215ff061c6056758c32801245bfad67c0594aa7654c11' }, { label: 'accept_challenge #1 (friend)', hash: '6862bb2898fb7db6147533c5cbaafbad7186243a4fc62cac1d0a83c9d41dd09c' }],
  },
  {
    icon: '📸', kicker: 'Challenge #1 · Prove it', color: 'var(--cyan)',
    title: 'Proof anchored on-chain',
    body: 'Proof is submitted with code ASPP in it; its sha256 hash is anchored in the contract so it can’t be swapped later. Normally that’s the end: no objection from the friend, proof passes by default, everything refunds.',
    chips: ['code in proof: ASPP', 'sha256 anchored'],
    txs: [{ label: 'submit_proof #1', hash: '469de0d26d6eff02a154716e6d0a3c76a1ec8643045ba81b67f4d398dfb39ae1' }],
  },
  {
    icon: '🙋', kicker: 'Challenge #1 · Friend objects', color: 'var(--pink)',
    title: 'Objection convenes the jury',
    body: 'This time the friend objects, posting a matching fee deposit. Only now does a jury sit: 3 jurors drawn at random on-chain from the bonded pool, both parties excluded. The loser’s deposit will pay them.',
    chips: ['objection filed', '3 jurors drawn', 'loser pays jury'],
    txs: [{ label: 'object_to_proof #1', hash: 'eb0ded193cca0c2c5253115333a629dc90c653cf9fc9d56a276870ed05387c02' }],
  },
  {
    icon: '🔒', kicker: 'Challenge #1 · Blind vote', color: 'var(--paper2)',
    title: 'Three blind commits',
    body: 'Each juror posts only sha256(vote ‖ salt ‖ their address ‖ challenge id). Nobody can see, copy, or herd behind another juror’s vote — the hash is bound to the juror, so a copied commitment can’t be revealed by anyone else.',
    chips: ['commit–reveal', 'no copying', 'no herding'],
    txs: [
      { label: 'commit_vote · juror 1', hash: '62af970335bb8117273eac78632ffea3351fecd04eaf7d3d1251c72f632db89d' },
      { label: 'commit_vote · juror 2', hash: '8fabfe5bf7391782a4d17620b15791a8656735a5b02ad7a5ed969ffb37f94b8e' },
      { label: 'commit_vote · juror 3', hash: 'cea8d8f8cffab01cb80c8189bc5ba670f15bd85009302893db3c5c5ed4283891' },
    ],
  },
  {
    icon: '🔓', kicker: 'Challenge #1 · Reveal', color: '#d9d0ff',
    title: 'Revealed: 2–1 PASS',
    body: 'All three jurors reveal vote + salt; the contract recomputes each hash and counts. Two PASS, one FAIL — 2 of 3 decides, the proof stands.',
    chips: ['2 PASS · 1 FAIL', 'majority decides'],
    txs: [
      { label: 'reveal_vote · juror 1', hash: '24c43cdc1864b79e4ea67f78008056cf31e075241255722b456ddbee7c23b7cd' },
      { label: 'reveal_vote · juror 2', hash: 'a62871fdbc5e8fe23c8201b26a314ca5c52542f71e549781076ce0d7a0358c34' },
      { label: 'reveal_vote · juror 3', hash: '9b3695f172883ae39fcbc9df2d10c16dcc5b11477dd4bdb528d44b49bc7be30c' },
    ],
  },
  {
    icon: '🏁', kicker: 'Challenge #1 · Settle', color: 'var(--lime)',
    title: 'Stake back. Word kept.',
    body: 'After the appeal window, settle returns stake + fee deposit to the challenger. The objecting friend lost, so their deposit pays the majority jurors. Loser pays the jury.',
    chips: ['stake + deposit → challenger', 'objector pays jury'],
    txs: [{ label: 'settle #1', hash: 'c0432fb4f450a0671097dc4bcee989d9bbbc073466a312488aaba3cbda975726' }],
  },
  {
    icon: '⏰', kicker: 'Challenge #2 · The flake', color: 'var(--paper2)',
    title: 'No proof. Deadline passes.',
    body: 'Challenge #2 is created and accepted the same way — then nothing. No proof, silence. The deadline runs out with the stake still in escrow.',
    chips: ['proof: none', 'deadline: missed'],
    txs: [{ label: 'create_challenge #2', hash: 'c83c5eb0c6e388a3eba87a1c6f6e8ff2541933fbcda21c95f3beee96beb44440' }],
  },
  {
    icon: '💸', kicker: 'Challenge #2 · Pay', color: '#ffb3a3',
    title: 'Beneficiary gets paid',
    body: 'Anyone can settle an expired challenge — the stake pays the friend automatically. And challenge #3 in the deployment record shows the quiet path: proof in, no objection, full refund, no jury. Keep your word, or pay.',
    chips: ['stake → friend', 'automatic payout'],
    txs: [{ label: 'settle #2 (expired)', hash: 'f448235244c9abd618fa41ee1b4f92c7e373a636ea721e8971cd60cf8930f915' }],
  },
];

const REPLAY_STEP_MS = 3750; // 8 steps ≈ 30 seconds
let replayStep = 0;
let replayPlaying = false;
let replayTimer: number | undefined;

function replayStageHtml(): string {
  const step = REPLAY_STEPS[replayStep];
  const last = replayStep === REPLAY_STEPS.length - 1;
  return `
  <div class="replay-stage" style="background:${step.color}">
    <div class="replay-icon">${step.icon}</div>
    <div class="replay-copy">
      <div class="replay-kicker">${esc(step.kicker)} · step ${replayStep + 1}/${REPLAY_STEPS.length}</div>
      <div class="replay-title">${esc(step.title)}</div>
      <p>${esc(step.body)}</p>
      <div class="replay-chips">${step.chips.map((c) => `<span>${esc(c)}</span>`).join('')}</div>
      <div class="replay-txs">${step.txs.map((t) => `
        <a href="${explorerTxUrl(t.hash)}" target="_blank" rel="noopener" title="${esc(t.hash)}">
          ✓ ${esc(t.label)} · <span class="mono">${esc(t.hash.slice(0, 12))}…${esc(t.hash.slice(-6))}</span> ↗</a>`).join('')}
      </div>
    </div>
  </div>
  <div class="replay-progress"><div style="width:${((replayStep + 1) / REPLAY_STEPS.length) * 100}%"></div></div>
  <div class="replay-controls">
    <button class="btn small" data-action="replay-prev" ${replayStep === 0 ? 'disabled' : ''}>⏮ Prev</button>
    <button class="btn small coral" data-action="replay-toggle">${replayPlaying ? '⏸ Pause' : last ? '↻ Watch again' : '▶ Play'}</button>
    <button class="btn small" data-action="replay-next" ${last ? 'disabled' : ''}>Next ⏭</button>
    <button class="btn small" data-action="replay-restart">↻ Restart</button>
    <span class="replay-dots">${REPLAY_STEPS.map((_, i) =>
      `<button class="replay-dot ${i === replayStep ? 'now' : i < replayStep ? 'done' : ''}" data-action="replay-goto" data-step="${i}" aria-label="Go to replay step ${i + 1}"></button>`).join('')}</span>
    ${last ? `<button class="btn small lime" data-action="start-demo" ${busy ? 'disabled' : ''}>▶ Try it live</button>` : ''}
  </div>`;
}

function replayHtml(): string {
  return `<section class="card replay" id="replay">
    <span class="tag coral">30-second replay · real receipts</span>
    <h2>Watch it happen — twice.</h2>
    <p class="sub">A replay of two <b>real Stellar testnet challenges</b>: #1’s friend objected and the jury ruled 2–1 PASS (code ASPP),
    #2 flaked and paid out on timeout. (Deployment record also has #3 default-pass and #4 declined-refund.) Every step links to the actual transaction on stellar.expert.
    No wallet, no chain calls, nothing to fail — then <b>Try it live</b> below with your own promise.</p>
    <div id="replay-stage">${replayStageHtml()}</div>
  </section>`;
}

/** Patch only the replay stage — never clobber the live demo / form focus. */
function paintReplay(): void {
  const el = document.getElementById('replay-stage');
  if (el) el.innerHTML = replayStageHtml();
}

function stopReplay(): void {
  replayPlaying = false;
  window.clearInterval(replayTimer);
  replayTimer = undefined;
}

function setReplay(step: number, playing: boolean): void {
  replayStep = Math.max(0, Math.min(REPLAY_STEPS.length - 1, step));
  replayPlaying = playing;
  window.clearInterval(replayTimer);
  replayTimer = undefined;
  if (replayPlaying) {
    replayTimer = window.setInterval(() => {
      if (replayStep >= REPLAY_STEPS.length - 1) {
        stopReplay();
      } else {
        replayStep += 1;
        if (replayStep >= REPLAY_STEPS.length - 1) stopReplay();
      }
      paintReplay();
    }, REPLAY_STEP_MS);
  }
  paintReplay();
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function fmtCountdown(msLeft: number): string {
  if (msLeft <= 0) return 'EXPIRED';
  const s = Math.floor(msLeft / 1000);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (d > 0) return `${d}d ${h}h left`;
  if (h > 0) return `${h}h ${m}m left`;
  return `${m}:${String(sec).padStart(2, '0')} left`;
}

function fmtWindow(secs: number): string {
  if (secs >= 172800) return `${Math.round(secs / 86400)} days`;
  if (secs >= 86400) return `${Math.round(secs / 3600)} hours`;
  if (secs >= 3600) return `${Math.round(secs / 360) / 10} hours`;
  if (secs >= 60) return `${Math.round(secs / 60)} minutes`;
  return `${secs} seconds`;
}

/** The proof clock only exists between acceptance and proof. */
function deadlineHtml(ch: Challenge): string {
  if (isTerminal(ch.status)) return 'done';
  if (ch.status === 0) return `starts when accepted${ch.durationSecs ? ` (${fmtWindow(ch.durationSecs)})` : ''}`;
  if (ch.status !== 6) return 'proof is in';
  const left = ch.deadline - Date.now();
  return `<span class="countdown ${left <= 0 ? 'urgent' : ''}" data-countdown="${ch.deadline}">${fmtCountdown(left)}</span>`;
}

function stepperHtml(ch: Challenge | undefined): string {
  const steps = ['Stake it', 'Friend accepts', 'Show proof', 'Objection?', 'Jury (if any)', 'Settle'];
  let current = 0;
  if (ch) {
    if (ch.status === 4 || ch.status === 5 || ch.status === 7) current = 6;
    else if (ch.status === 3) current = 5;
    else if (ch.status === 2) current = 4;
    else if (ch.status === 1) current = 3;
    else if (ch.status === 6) current = 2;
    else current = 1;
  }
  return `<div class="stepper">${steps.map((s, i) => `
    <div class="step ${i < current ? 'done' : i === current ? 'now' : 'locked'}">
      <span class="n">${i < current ? '✓' : i + 1}</span>${s}
    </div>`).join('')}</div>`;
}

function jurorCardHtml(ch: Challenge, key: string): string {
  const acc = accountByKey(key);
  const seed = JUROR_SEEDS.find((s) => s.label === acc?.label);
  const rec = ch.votes[key];
  const kind = acc?.kind ?? 0;
  let cls = '';
  let stateText = '⏳ waiting to commit';
  let stamp = '';
  if (rec?.revealed) {
    cls = rec.vote ? 'revealed-pass' : 'revealed-fail';
    stateText = rec.vote ? '✅ voted PASS' : '❌ voted FAIL';
    stamp = `<span class="stamp ${rec.vote ? 'pass' : 'fail'}">${rec.vote ? 'Pass' : 'Fail'}</span>`;
  } else if (rec?.commitHash && rec.pending) {
    cls = 'committed';
    stateText = '⏳ commit unconfirmed — retry is safe';
  } else if (rec?.commitHash) {
    cls = 'committed';
    stateText = '🔒 committed (blind)';
  }
  const selected = state.actingJuror === key && state.role === 'juror' ? ' selected' : '';
  return `<div class="juror ${cls}${selected}">${stamp}
    <div class="avatar">${seed?.avatar ?? '🧑'}</div>
    <div class="name">${esc(acc?.label ?? shortAddr(key))}</div>
    <span class="kind ${kind === 1 ? 'ai' : 'human'}">${kind === 1 ? '🤖 AI agent' : '🧑 Human'}</span>
    <div class="small muted" style="margin-top:6px">bond ${acc?.stakeXlm ?? '—'} XLM · rep ${acc?.reputation ?? '—'}</div>
    <div class="vote-state">${stateText}</div>
    ${rec?.commitHash ? `<div class="mono small muted" title="${esc(rec.commitHash)}">commit ${esc(rec.commitHash.slice(0, 10))}…</div>` : ''}
  </div>`;
}

const fmtNum = (n: number): string => (Math.round(n * 100) / 100).toString();

function moneyFlowHtml(ch: Challenge): string {
  // Mirror the contract's settle_decided math exactly: reward pool =
  // verification fee + 5% slashes (minority + non-revealing jurors)
  // + appeal fee in round 2, split equally among majority jurors
  // (division remainder to the first majority juror).
  const majorityKeys = ch.jury.filter((k) => {
    const rec = ch.votes[k];
    return rec?.revealed && ((rec.vote && ch.outcome === 1) || (!rec.vote && ch.outcome === 2));
  });
  const revealedCount = ch.jury.filter((k) => ch.votes[k]?.revealed).length;
  const votesKnown = Boolean(ch.votesSynced) || !deployed();
  // Exact juror amounts also need every juror's bond, which only their own demo knows.
  const splitKnown = votesKnown && ch.jury.length > 0 && ch.jury.every((k) => accountByKey(k));
  const slashTotal = !splitKnown ? 0 : ch.jury
    .filter((k) => !majorityKeys.includes(k))
    .reduce((sum, k) => sum + (accountByKey(k)?.stakeXlm ?? 0) * 0.05, 0);
  const appealFee = ch.round >= 2 ? (ch.appealFeeXlm ?? ch.feeXlm) : 0;
  // Loser pays the jury: only the ultimate loser's fee deposit (+ their
  // appeal deposit if they appealed and still lost) funds the pool.
  const appealInPool = appealFeeInRewardPool({
    round: ch.round, outcome: ch.outcome, appellant: ch.appellant,
    challenger: ch.challenger, beneficiary: ch.beneficiary,
  });
  const loserDeposit = ch.feeXlm + (appealInPool ? appealFee : 0);
  const appealNote = ch.round >= 2 && !appealInPool ? ` The appeal succeeded, so its ${fmtNum(appealFee)} XLM deposit was refunded.` : '';
  const rewardPool = loserDeposit + slashTotal;
  const fmt = fmtNum;
  const perJuror = majorityKeys.length ? rewardPool / majorityKeys.length : 0;
  const breakdown = [
    `${fmt(ch.feeXlm)} loser’s fee deposit`,
    slashTotal ? `${fmt(slashTotal)} slashed bonds` : '',
    appealInPool ? `${fmt(appealFee)} appeal deposit` : '',
  ].filter(Boolean).join(' + ');
  const feeNode = splitKnown && majorityKeys.length
    ? `<div class="node"><div class="who">Juror reward pool (${breakdown}) — majority jurors only (${majorityKeys.length})</div><div class="amt">${fmt(perJuror)} XLM each</div></div>`
    : ch.jury.length
      ? `<div class="node"><div class="who">Juror reward pool — loser’s deposit${appealInPool ? ' + appeal deposit' : ''} + minority slashes, split among majority jurors</div><div class="amt">paid on-chain</div></div>`
      : '';
  const kind = settlementKind({ status: ch.status, outcome: ch.outcome, juryCount: ch.jury.length, localRevealed: revealedCount });
  if (kind === 'expired') {
    return `<div class="verdict fail">⏰ No proof — paid out</div>
      <div class="flow">
        <div class="node"><div class="who">Contract escrow</div><div class="amt">${ch.stakeXlm} XLM</div></div>
        <div class="arrow">→</div>
        <div class="node" style="background:#ffb3a3"><div class="who">Paid to ${esc(ch.beneficiaryLabel)}</div><div class="amt">+${ch.stakeXlm} XLM</div></div>
        <div class="node"><div class="who">Fee deposit refunded to challenger</div><div class="amt">+${fmt(ch.feeXlm)} XLM</div></div>
      </div>
      <p class="small muted">No proof before the deadline — the stake pays out automatically and the ${fmt(ch.feeXlm)} XLM fee deposit is refunded to the challenger (no jury convened, so nobody earned it).</p>`;
  }
  if (kind === 'declined') {
    return `<div class="verdict pass">↩️ Declined — refunded</div>
      <div class="flow"><div class="node" style="background:var(--lime)"><div class="who">Back to ${esc(ch.challengerLabel)} (stake + fee deposit)</div><div class="amt">+${fmt(ch.stakeXlm + ch.feeXlm)} XLM</div></div></div>
      <p class="small muted">${watching(ch) ? 'You' : 'Your friend'} never agreed to watch, so the challenge never took effect and everything was refunded.</p>`;
  }
  if (kind === 'default-pass') {
    return `<div class="verdict pass">✅ Proof accepted — no objection</div>
      <div class="flow"><div class="node" style="background:var(--lime)"><div class="who">Back to ${esc(ch.challengerLabel)} (stake + fee deposit)</div><div class="amt">+${fmt(ch.stakeXlm + ch.feeXlm)} XLM</div></div></div>
      <p class="small muted">${watching(ch) ? 'You' : 'Your friend'} saw the proof and didn’t object, so it passed by default. No jury sat, nobody paid a jury fee. That’s the normal path.</p>`;
  }
  if (kind === 'pass-votes-unknown' && votesKnown) {
    return `<div class="verdict pass">↩️ No votes revealed — refunded</div>
      <div class="flow">
        <div class="node"><div class="who">Contract escrow</div><div class="amt">${ch.stakeXlm} XLM</div></div>
        <div class="arrow">→</div>
        <div class="node" style="background:var(--lime)"><div class="who">Back to ${esc(ch.challengerLabel)} (stake + fee${slashTotal ? ' + jury slashes' : ''})</div><div class="amt">+${fmt(ch.stakeXlm + ch.feeXlm + slashTotal)} XLM</div></div>
        ${appealFee ? `<div class="node"><div class="who">Appeal fee back to appellant</div><div class="amt">+${fmt(appealFee)} XLM</div></div>` : ''}
      </div>
      <p class="small muted">Nobody judged the proof, so the challenger is made whole and the whole jury is slashed 5%.</p>`;
  }
  if (kind === 'pass-votes-unknown') {
    return `<div class="verdict pass">✅ Proof accepted</div>
      <div class="flow">
        <div class="node"><div class="who">Contract escrow</div><div class="amt">${ch.stakeXlm} XLM</div></div>
        <div class="arrow">→</div>
        <div class="node" style="background:var(--lime)"><div class="who">Back to ${esc(ch.challengerLabel)} (stake + fee deposit)</div><div class="amt">+${fmt(ch.stakeXlm + ch.feeXlm)} XLM</div></div>
        ${feeNode}
      </div>
      <p class="small muted">Settled PASS on-chain. This device didn’t see the jury votes, so the exact juror split isn’t shown — the chain outcome above is the truth.</p>`;
  }
  if (kind === 'pass') {
    return `<div class="verdict pass">✅ Proof accepted</div>
      <div class="flow">
        <div class="node"><div class="who">Contract escrow</div><div class="amt">${ch.stakeXlm} XLM</div></div>
        <div class="arrow">→</div>
        <div class="node" style="background:var(--lime)"><div class="who">Back to ${esc(ch.challengerLabel)}</div><div class="amt">+${ch.stakeXlm} XLM</div></div>
        ${feeNode}
      </div>
      <p class="small muted">The jury sided with the challenger: stake + fee deposit returned, and the objecting friend’s deposit pays the majority jurors${splitKnown ? ` (${breakdown})` : ''}. Minority and non-revealing jurors are slashed 5% of bond.${appealNote}</p>`;
  }
  return `<div class="verdict fail">❌ Proof or pay — pay</div>
    <div class="flow">
      <div class="node"><div class="who">Contract escrow</div><div class="amt">${ch.stakeXlm} XLM</div></div>
      <div class="arrow">→</div>
      <div class="node" style="background:#ffb3a3"><div class="who">Paid to ${esc(ch.beneficiaryLabel)}</div><div class="amt">+${ch.stakeXlm} XLM</div></div>
      ${feeNode}
    </div>
    <p class="small muted">The jury was not convinced: the stake goes to ${esc(ch.beneficiaryLabel)}, the objection deposit is refunded, and the challenger’s fee deposit pays the majority jurors${splitKnown ? ` (${breakdown})` : ''}. Loser pays the jury.${appealNote} That sting is the whole point: next time, show up.</p>`;
}

function proofHtml(ch: Challenge): string {
  if (!ch.proofHash || /^0+$/.test(ch.proofHash)) return '';
  const photo = safePhoto(ch.proofPhoto);
  const link = isPhotoProof(ch) ? '' : ch.proofUri;
  const evidence = photo
    ? `<img src="${esc(photo)}" alt="Proof photo" style="max-width:100%;border:3px solid var(--ink);border-radius:12px;margin:8px 0" />`
    : link
      ? safeHttpUrl(link)
        ? `<p>🔗 <a href="${esc(safeHttpUrl(link))}" target="_blank" rel="noopener noreferrer nofollow" style="word-break:break-all"><b>Open the proof link ↗</b><br/>${esc(link)}</a></p>`
        : `<p class="mono small" style="word-break:break-all">Proof link (can’t be opened): ${esc(link)}</p>`
      : `<p class="hint" style="color:#b00020;font-weight:700">⚠️ The photo isn’t on this device yet. Your invite link was made before it was taken —
          ask ${esc(accountByKey(ch.challenger) ? 'the challenger' : ch.challengerLabel.toLowerCase())} to send you the <u>updated link</u> and open it here before you decide.</p>`;
  return `<div class="proof-box"><h3>📸 The proof</h3>${evidence}
    ${ch.proofText ? `<p class="sub">“${esc(ch.proofText)}”</p>` : ''}
    <p class="mono small">sha256 ${esc(ch.proofHash.slice(0, 32))}…<br/>
    <span class="muted">anchored on-chain. Code ${esc(ch.code)} must show in it.</span></p>
    ${ch.photoHashOk === true ? '<p class="hint">✅ This photo re-hashes to the on-chain anchor — it is the submitted photo.</p>' : ''}
    ${ch.photoHashOk === false ? '<p class="hint" style="color:#b00020;font-weight:700">⚠️ WARNING: this photo does NOT match the on-chain hash — it was swapped after submission. Do not trust it; object.</p>' : ''}
    </div>`;
}

function inviteHtml(ch: Challenge): string {
  const link = inviteLink(ch);
  if (ch.invited && accountByKey(ch.beneficiary)) return '';
  const pitch = ch.status === 0
    ? `🔗 <b>Invite your friend:</b> send this link — they open it on any device, no wallet, no signup,
    and can accept / decline / object.`
    : `📤 <b>Friend on another device? Send them this updated link now.</b> The first link was made before your proof existed,
    so they can’t see it until they open this one.`;
  return `<div class="invite-box" style="margin-top:14px">
    <p class="hint">${pitch} ${canExportInviteSecret(accountByKey(ch.beneficiary), ch.beneficiary)
      ? 'Demo identity: the link carries testnet demo keys for the friend account and the demo jury; anyone holding it can act as your friend, so send it only to them.'
      : 'This link carries no secret keys — your friend acts with the key already on their device.'}</p>
    <div style="display:flex;gap:10px;flex-wrap:wrap;align-items:center">
      <button class="btn small lime" data-action="copy-invite">📋 Copy ${ch.status === 0 ? 'invite' : 'updated'} link</button>
      <input readonly value="${esc(link)}" style="flex:1;min-width:220px;font-size:.72rem" onclick="this.select()" />
    </div></div>`;
}

function activeChallengeHtml(): string {
  const ch = activeChallenge();
  if (!ch) {
    return `<div class="card"><span class="tag">The arena</span>
      <h2>No challenge yet</h2>
      <p class="sub">Start the demo, stake some testnet XLM on a goal, and this is where your proof faces the jury.</p>
      ${stepperHtml(undefined)}
      <div class="empty">👈 Create a challenge to enter the arena</div></div>`;
  }
  const now = Date.now();
  const expired = now > ch.deadline;
  const mine = Boolean(accountByKey(ch.challenger)); // this device can act as the challenger
  const watcher = watching(ch);
  const committed = ch.jury.filter((k) => ch.votes[k]?.commitHash && !ch.votes[k]?.pending).length;
  const revealed = ch.jury.filter((k) => ch.votes[k]?.revealed).length;
  const acting = state.actingJuror;
  const actingRec = acting ? ch.votes[acting] : undefined;
  const captionHasCode = form.proofCaption.toUpperCase().includes(ch.code.toUpperCase());

  let actionHtml = '';
  if (ch.example) {
    actionHtml = `<p class="hint">Example record — start the demo and create your own to play the full flow.</p>`;
  } else if (ch.status === 0) {
    const acceptExpired = Boolean(ch.acceptDeadline && now > ch.acceptDeadline);
    actionHtml = `
      <h3>🤝 ${watcher ? 'Will you watch this promise?' : 'Waiting for your friend to accept'}</h3>
      <p class="sub">${watcher
        ? `Accept, and you get <b>${ch.stakeXlm} XLM</b> if the proof never comes.`
        : `This challenge does nothing until <b>${esc(ch.beneficiaryLabel)}</b> agrees to watch you.`}
      ${acceptExpired ? 'The accept window has closed — settle to refund everything.'
        : `${watcher ? 'You' : 'They'} have <span class="countdown" data-countdown="${ch.acceptDeadline ?? 0}">${fmtCountdown((ch.acceptDeadline ?? now) - now)}</span> to accept.`}</p>
      <div style="display:flex;gap:12px;flex-wrap:wrap">
        <button class="btn lime big" data-action="accept" ${busy || acceptExpired ? 'disabled' : ''}>${busy === 'accept' ? '<span class="spin">◌</span> Accepting…' : `🤝 ${watcher ? '' : 'Friend: '}I’ll watch — accept`}</button>
        <button class="btn big" data-action="decline" ${busy ? 'disabled' : ''}>🙅 ${watcher ? 'Decline' : 'Friend: decline'} (full refund)</button>
        ${acceptExpired ? `<button class="btn coral big" data-action="settle" ${busy ? 'disabled' : ''}>↩️ Settle — refund</button>` : ''}
      </div>
      <div class="hint" style="border:2px dashed var(--ink);border-radius:12px;padding:10px 12px;margin:10px 0">
        <b>Terms the friend accepts:</b> stake ${ch.stakeXlm} XLM + ${ch.feeXlm} XLM jury-fee deposit are locked.
        After proof is posted, the friend has <b>${fmtWindow(ch.objectionWindowSecs ?? OBJECTION_WINDOW_SECS)}</b> to object
        (demo-shortened; production would be hours) — no objection means the proof passes by default and everything refunds.
        Objecting posts a ${ch.feeXlm} XLM deposit and convenes 3 jurors from the challenger’s demo pool
        (production: a public bonded pool); the loser pays the jury, the winner’s deposit refunds.
        No proof by the deadline pays the stake to the friend automatically.
      </div>
      ${watcher ? '' : `<p class="hint">${accountByKey(ch.beneficiary)
        ? 'Same device? Just click as your friend (demo). Real friend elsewhere? Send the invite link below.'
        : 'This address isn’t one of your demo accounts, so there is no invite link: only its owner can accept.'}</p>`}
      ${inviteHtml(ch)}`;
  } else if (ch.status === 6 && !expired && (!mine || (ch.invited && watcher))) {
    actionHtml = `
      <h3>⏳ You’re watching — waiting for the proof</h3>
      <p class="sub">The proof photo must show the code <b class="mono">${esc(ch.code)}</b>. When it’s in, ask ${esc(ch.challengerLabel.toLowerCase())}
      for the <b>updated link</b>: it carries the photo. No proof in time, and the ${ch.stakeXlm} XLM stake is yours.</p>`;
  } else if (ch.status === 6 && !expired) {
    actionHtml = `
      <div class="code-box">
        <div class="label">Your proof code · 本次验证码</div>
        <div class="code">${esc(ch.code)}</div>
        <div class="why">Write this code on paper and show it <b>in your proof photo</b> — it proves the proof is fresh, not recycled.
        Your friend sees the photo; if they don’t object, you pass by default. No jury unless they object.</div>
      </div>
      <label for="proofPhoto">Proof photo (with the code visible)</label>
      <input id="proofPhoto" type="file" accept="image/*" data-field="proofPhotoFile" />
      ${pendingPhoto ? `<img src="${pendingPhoto}" alt="Chosen proof photo" style="max-width:100%;border:3px solid var(--ink);border-radius:12px;margin:8px 0" />` : ''}
      <div style="display:flex;gap:10px;flex-wrap:wrap;margin:8px 0">
        <button class="btn small" data-action="demo-photo">🖼 No photo handy? Generate a demo proof card</button>
      </div>
      <label for="proofCaption">Caption (put the code here too — the rule-based AI juror checks this text; it cannot see inside the photo)</label>
      <input id="proofCaption" data-field="proofCaption" type="text" placeholder="Done today! ${esc(ch.code)}" value="${esc(form.proofCaption)}" />
      <p class="hint" id="caption-check">${form.proofCaption
        ? captionHasCode ? '✅ Code found in the caption.' : `⚠️ Code ${esc(ch.code)} is not in the caption yet — the AI juror will vote fail without it.`
        : 'The photo’s sha256 hash is anchored on-chain, so it can’t be swapped later. The photo itself is stored in this browser and carried in the invite link for your friend; production would use IPFS/object storage.'}</p>
      <label for="proofUri">…or a proof link instead (video / post URL)</label>
      <input id="proofUri" data-field="proofUri" type="url" placeholder="https://… (optional if you added a photo)" value="${esc(form.proofUri)}" />
      <div style="margin-top:16px;display:flex;gap:12px;flex-wrap:wrap">
        <button class="btn lime big" data-action="submit-proof" ${busy ? 'disabled' : ''}>${busy === 'proof' ? '<span class="spin">◌</span> Anchoring…' : '📸 Submit proof'}</button>
      </div>`;
  } else if (ch.status === 6 && expired) {
    actionHtml = `<div class="verdict fail">⏰ Deadline missed</div>
      <p class="sub">No proof arrived. Anyone can now settle — the stake pays ${watcher ? 'you' : 'your friend'}. That’s the deal.</p>
      <button class="btn coral big" data-action="settle" ${busy ? 'disabled' : ''}>${busy === 'settle' ? '<span class="spin">◌</span> Settling…' : '💸 Settle — pay out'}</button>`;
  } else if (ch.status === 1) {
    const objExpired = Boolean(ch.objectionDeadline && now > ch.objectionDeadline);
    actionHtml = `
      ${proofHtml(ch)}
      <h3>${objExpired ? '✅ No objection — proof passes by default' : watcher ? '👀 Your turn: is this proof real?' : '👀 Your friend is looking…'}</h3>
      <p class="sub">${objExpired
        ? 'The objection window closed with no objection. Settle to send stake + fee deposit back to the challenger. No jury ever sat.'
        : `Proof passes by default in <span class="countdown" data-countdown="${ch.objectionDeadline ?? 0}">${fmtCountdown((ch.objectionDeadline ?? now) - now)}</span>
           unless ${watcher ? 'you object' : 'your friend objects'}. ${watcher ? '<b>Happy with it? Do nothing.</b> ' : ''}Objecting posts a ${ch.feeXlm} XLM fee deposit and convenes a jury of 3 — <b>the loser pays the jury</b>, the winner’s deposit is refunded.`}</p>
      <div style="display:flex;gap:12px;flex-wrap:wrap">
        ${objExpired
          ? `<button class="btn lime big" data-action="settle" ${busy ? 'disabled' : ''}>${busy === 'settle' ? '<span class="spin">◌</span> Settling…' : '🏁 Settle — refund the challenger'}</button>`
          : `<button class="btn coral big" data-action="object" ${busy ? 'disabled' : ''}>${busy === 'object' ? '<span class="spin">◌</span> Objecting…' : `🙋 ${watcher ? '' : 'Friend: '}I object — convene the jury`}</button>`}
      </div>
      ${inviteHtml(ch)}`;
  } else if (ch.status === 2) {
    const jurySize = ch.jury.length;
    const allCommitted = jurySize > 0 && committed === jurySize;
    const voteExpired = Boolean(ch.voteDeadline && now > ch.voteDeadline);
    const votableHere = ch.jury.some((k) => accountByKey(k) && (!ch.votes[k]?.commitHash || ch.votes[k]?.pending));
    const revealableHere = ch.jury.some((k) => ch.votes[k]?.saltHex && !ch.votes[k]?.revealed);
    const majorityNeeded = Math.floor(jurySize / 2) + 1;
    actionHtml = `
      <h3>The jury · round ${ch.round}</h3>
      <div class="jury-row">${ch.jury.map((k) => jurorCardHtml(ch, k)).join('')}</div>
      ${ch.voteDeadline ? `<p class="hint">⏳ Vote deadline: <span class="countdown ${voteExpired ? 'urgent' : ''}" data-countdown="${ch.voteDeadline}">${fmtCountdown(ch.voteDeadline - now)}</span>
        — after it, anyone can settle with whatever votes were revealed.</p>` : ''}
      ${voteExpired && revealed < jurySize ? `
        <div class="verdict fail">⏰ Vote deadline passed</div>
        <p class="sub">${revealed}/${jurySize} votes were revealed in time. Settle now to decide on the revealed votes.</p>
        <button class="btn coral big" data-action="settle" ${busy ? 'disabled' : ''}>${busy === 'settle' ? '<span class="spin">◌</span> Settling…' : '🏁 Settle with revealed votes'}</button>`
      : state.role === 'juror' ? `
        <label for="actingJuror">You are voting as (demo identity)</label>
        <select id="actingJuror" data-field="actingJuror">
          ${ch.jury.map((k) => `<option value="${esc(k)}" ${k === acting ? 'selected' : ''}>${esc(labelFor(k))}${accountByKey(k)?.kind === 1 ? ' 🤖 (AI agent)' : ''}</option>`).join('')}
        </select>
        ${!actingRec?.commitHash ? `
          <div class="vote-row">
            <button class="vote-btn pass ${pendingVote === true ? 'picked' : ''}" data-action="pick-vote" data-vote="pass" ${busy ? 'disabled' : ''}>✅ Pass<small>Proof is real. Stake goes back.</small></button>
            <button class="vote-btn fail ${pendingVote === false ? 'picked' : ''}" data-action="pick-vote" data-vote="fail" ${busy ? 'disabled' : ''}>❌ Fail<small>Not convinced. Beneficiary gets paid.</small></button>
          </div>
          <button class="btn ink" data-action="commit" ${busy || pendingVote === null ? 'disabled' : ''}>🔒 Commit vote (blind)</button>
          <p class="hint">Only sha256(vote ‖ salt ‖ your address ‖ challenge id) goes on-chain. Nobody — not even the other jurors — can see or copy your vote until reveal.</p>`
        : actingRec.pending ? `
          <p class="sub" style="margin-top:12px">⏳ ${esc(labelFor(acting))}’s commit didn’t confirm yet. Retry reuses the exact same blind commitment and checks the chain first — it can’t double-commit.</p>
          <button class="btn ink" data-action="commit" ${busy ? 'disabled' : ''}>${busy === 'commit' ? '<span class="spin">◌</span> Checking chain…' : '🔒 Retry commit (same blind vote)'}</button>`
 : !actingRec.revealed && !actingRec.saltHex ? `
          <p class="sub" style="margin-top:12px">🔒 ${esc(labelFor(acting))} voted on another device. Only that device can reveal this vote.</p>`
        : !actingRec.revealed ? `
          <p class="sub" style="margin-top:12px">🔒 ${esc(labelFor(acting))} has committed. ${allCommitted ? 'All in — reveal time!' : `Waiting for ${jurySize - committed} more commit(s) before reveal.`}</p>
          <button class="btn lime" data-action="reveal" ${busy || !allCommitted ? 'disabled' : ''}>🔓 Reveal my vote</button>`
        : `<p class="sub" style="margin-top:12px">Vote revealed. ${revealed}/${jurySize} revealed.</p>`}
      ` : `
        <p class="sub">Jurors are voting blind — commit first, reveal after all ${jurySize} are in. Flip to <b>Juror view</b> (top right) to vote as any drawn juror.</p>
        <button class="btn" data-action="role-juror">⚖️ Switch to Juror view</button>`}
      ${voteExpired ? '' : `<div style="margin-top:18px;display:flex;gap:10px;flex-wrap:wrap">
        ${committed < jurySize && votableHere ? `<button class="btn small" data-action="auto-commit" ${busy ? 'disabled' : ''}>🤖 Demo autopilot: commit remaining jurors (simulated humans + rule-based AI)</button>` : ''}
        ${allCommitted && revealableHere ? `<button class="btn small lime" data-action="auto-reveal" ${busy ? 'disabled' : ''}>🔓 Reveal all (demo)</button>` : ''}
      </div>
      ${!allCommitted && !votableHere ? `<p class="hint">⚖️ The remaining ${jurySize - committed} juror(s) aren’t on this device — they vote in the challenger’s browser. Results show up here by themselves.</p>` : ''}
      ${allCommitted && !revealableHere && revealed < jurySize ? `<p class="hint">🔒 All votes are in. The ${jurySize - revealed} still hidden were cast on another device — reveal them there.</p>` : ''}`}
      <p class="hint">Committed ${committed}/${jurySize} · Revealed ${revealed}/${jurySize} · ${majorityNeeded} of ${jurySize} decides.</p>
      ${inviteHtml(ch)}`;
  } else if (ch.status === 3) {
    // Only round 1 can be appealed (contract reverts AlreadyAppealed #17
    // in round 2) and round-2 settle is immediate — no second window.
    const appealOpen = Boolean(ch.round === 1 && ch.appealDeadline && now <= ch.appealDeadline);
    const settleGraceUntil = ch.round === 1 && ch.appealDeadline ? ch.appealDeadline + SETTLE_GRACE_MS : 0;
    const settleWaiting = Boolean(settleGraceUntil && now > (ch.appealDeadline ?? 0) && now <= settleGraceUntil);
    const appellant = loserAccount(ch);
    const loserName = ch.outcome === 1 ? ch.beneficiaryLabel : mine ? 'You (the challenger)' : ch.challengerLabel;
    actionHtml = `
      <h3>The jury has spoken · round ${ch.round}</h3>
      <div class="jury-row">${ch.jury.map((k) => jurorCardHtml(ch, k)).join('')}</div>
      <div class="verdict ${ch.outcome === 1 ? 'pass' : 'fail'}">${ch.outcome === 1 ? '✅ Majority: Pass' : '❌ Majority: Fail'}</div>
      ${appealOpen && ch.appealDeadline ? `<p class="hint">📣 Appeal window: <span class="countdown" data-countdown="${ch.appealDeadline}">${fmtCountdown(ch.appealDeadline - now)}</span>
        — only the losing side (${esc(loserName)}) may appeal. Settle unlocks when the window closes.</p>` : ''}
      <div style="display:flex;gap:12px;flex-wrap:wrap">
        <button class="btn ${ch.outcome === 1 ? 'lime' : 'coral'} big" data-action="settle" ${busy || appealOpen || settleWaiting ? 'disabled' : ''}>${busy === 'settle' ? '<span class="spin">◌</span> Settling…' : appealOpen ? '🏁 Settle (after appeal window)' : settleWaiting ? '⏳ Waiting for chain clock…' : '🏁 Settle'}</button>
        ${appealOpen && appellant ? `<button class="btn" data-action="appeal" ${busy ? 'disabled' : ''}>📣 Appeal as ${esc(appellant.label)} (${ch.feeXlm} XLM bond, fresh jury)</button>` : ''}
      </div>
      <p class="hint">${appealOpen
        ? appellant
          ? `Think the jury got it wrong? ${esc(appellant.label)} — the losing side — can appeal: it posts a bond and draws a brand-new jury for round ${ch.round + 1}.`
          : `Only the losing side (${esc(loserName)}) can appeal, and that account isn't part of this demo — so no appeal button here. Settle unlocks when the window closes.`
        : ch.round >= 2
          ? 'Appeal round decided — this verdict is final, no further appeal. Settle to move the money.'
          : settleWaiting
            ? 'Appeal window closed. Waiting a few seconds for the ledger clock to catch up, then settle unlocks.'
            : 'Appeal window closed. Settle to move the money.'}</p>`;
  } else if (isTerminal(ch.status)) {
    actionHtml = `
      ${ch.jury.length ? `<div class="jury-row">${ch.jury.map((k) => jurorCardHtml(ch, k)).join('')}</div>` : ''}
      ${moneyFlowHtml(ch)}
      <button class="btn lime" data-action="scroll-create">🔁 New challenge</button>`;
  }

  // An invited friend came here to decide: put the decision above the details.
  const actionFirst = watcher && (ch.status === 0 || ch.status === 1);
  return `<div class="card" id="arena">
    <span class="tag coral">The arena</span>
    <div class="ch-head">
      <div>
        <div class="mono small muted">CHALLENGE #${ch.id}${ch.example ? ' · EXAMPLE' : ''} · ROUND ${ch.round}</div>
        <div class="ch-goal">${esc(ch.goal)}</div>
      </div>
      <span class="status ${STATUS_CLASS[ch.status]}">${STATUS_LABEL[ch.status]}</span>
    </div>
    ${actionFirst ? actionHtml : ''}
    ${stepperHtml(ch)}
    <div class="kv">
      <div class="cell"><div class="k">Commitment stake</div><div class="v">${ch.stakeXlm} XLM</div></div>
      <div class="cell"><div class="k">Jury-fee deposit</div><div class="v">${ch.feeXlm} XLM</div></div>
      <div class="cell"><div class="k">Deadline</div><div class="v">${deadlineHtml(ch)}</div></div>
      <div class="cell"><div class="k">Friend watching (paid on fail)</div><div class="v" style="font-size:.95rem">${esc(ch.beneficiaryLabel)}</div></div>
      <div class="cell"><div class="k">Challenger</div><div class="v mono">${esc(shortAddr(ch.challenger))}</div></div>
      <div class="cell"><div class="k">Proof code</div><div class="v mono">${esc(ch.code)}</div></div>
      ${ch.status === 2 && ch.voteDeadline ? `<div class="cell"><div class="k">Vote deadline</div><div class="v countdown ${now > ch.voteDeadline ? 'urgent' : ''}" data-countdown="${ch.voteDeadline}">${fmtCountdown(ch.voteDeadline - now)}</div></div>` : ''}
      ${ch.status === 3 && ch.round === 1 && ch.appealDeadline ? `<div class="cell"><div class="k">Appeal window / settle unlocks</div><div class="v countdown" data-countdown="${ch.appealDeadline}">${fmtCountdown(ch.appealDeadline - now)}</div></div>` : ''}
    </div>
    ${[2, 3, 4, 5].includes(ch.status) && ch.proofHash && !/^0+$/.test(ch.proofHash) ? proofHtml(ch) : ''}
    ${actionFirst ? '' : actionHtml}
  </div>`;
}

function createCardHtml(): string {
  const ready = demoReady();
  // One-shot goals only: one challenge = one proof = one verdict. A streak
  // is a series of challenges (stake each day), never one challenge that
  // pretends to verify seven days with a single proof.
  const presets = [
    'Post today’s AI video before 9pm — one proof, today',
    'Gym session today — photo with the code',
    'Ship my side project before Sunday — one demo link',
    'No sugar today — fridge photo with the code',
    '今天发一条AI视频，9点前交证明',
    'Submit Proof or Pay to Stellar Hacks before Dec 30 — or pay my friend',
  ];
  return `<div class="card" id="create">
    <span class="tag lime">Step 1 · Stake it</span>
    <h2>Make a promise.<br/>Back it with XLM.</h2>
    <p class="sub">Lock a <b>commitment stake</b> in the contract on <b>one verifiable promise</b> — one challenge, one proof, one verdict.
    Your friend accepts to watch you; prove it with a photo and it all comes back — no jury unless your friend objects. Flake, and your friend gets paid.
    Want a 7-day streak? Stake each day separately — today’s challenge only ever judges today’s proof.</p>
    <label for="goal">Your goal</label>
    <input id="goal" data-field="goal" type="text" value="${esc(form.goal)}" maxlength="120" />
    <div class="preset-row">${presets.map((p) => `<button class="preset" data-action="preset" data-goal="${esc(p)}">${esc(p)}</button>`).join('')}</div>
    <div class="form-row">
      <div><label for="stake">Stake (XLM)</label>
        <input id="stake" data-field="stake" type="number" min="1" step="1" value="${esc(form.stake)}" /></div>
      <div><label for="fee">Jury-fee deposit (XLM)</label>
        <input id="fee" data-field="fee" type="number" min="${MIN_FEE_XLM}" step="0.5" value="${esc(form.fee)}" />
        <p class="hint">Minimum ${MIN_FEE_XLM} XLM. Refunded unless a jury convenes and you lose — loser pays the jury.</p></div>
      <div><label for="duration">Duration</label>
        <select id="duration" data-field="durationMin">
          ${[['2', '2 minutes (demo)'], ['5', '5 minutes (demo)'], ['10', '10 minutes'], ['60', '1 hour'], ['1440', '1 day'], ['10080', '7 days']]
            .map(([v, l]) => `<option value="${v}" ${form.durationMin === v ? 'selected' : ''}>${l}</option>`).join('')}
        </select></div>
    </div>
    <label for="beneficiary">Your friend who watches (address)</label>
    <input id="beneficiary" data-field="beneficiary" type="text" placeholder="Start the demo to pre-fill your demo friend" value="${esc(form.beneficiary)}" />
    <p class="hint">They must accept before the challenge counts, they see your proof photo, and they get paid if you flake. Pick someone you’d hate to pay.${state.counterparty && !challengerAccount() ? ' <b>Invited friend?</b> Your challenger’s address is pre-filled — stake your own promise back at them.' : ''}</p>
    <div style="margin-top:18px;display:flex;gap:12px;flex-wrap:wrap">
      <button class="btn coral big" data-action="create" ${busy || !ready ? 'disabled' : ''}>
        ${busy === 'create' ? '<span class="spin">◌</span> Locking stake…' : '🔥 Lock my stake'}</button>
      <button class="btn" data-action="timeout-demo" ${busy || !ready ? 'disabled' : ''}>⏰ Timeout payout demo (15s)</button>
    </div>
    ${ready ? '' : `<p class="hint" style="margin-top:10px">👆 ${state.accounts.length
      ? 'Demo setup isn’t finished yet — hit <b>Retry / Finish setup</b> in the demo accounts card. Creating unlocks once accounts are funded and jurors are registered.'
      : 'Hit <b>Start demo</b> first — it generates accounts, funds them from Friendbot and registers the jurors. No wallet needed.'}</p>`}
  </div>`;
}

function accountsCardHtml(): string {
  if (!state.accounts.length) {
    return `<div class="card"><span class="tag">No wallet? No problem</span>
      <h2>One-click demo</h2>
      <p class="sub">We generate <b>1 challenger + 1 friend + 8 jurors</b> (7 humans bonding 20 XLM each, 1 AI agent bonding 50 XLM) right in your browser,
      fund all 10 accounts from Friendbot in parallel, and register the 8 jurors into <b>your own private jury pool</b> — nobody else's jurors can be drawn for your challenges. Judges: this is the whole setup.</p>
      <button class="btn lime big" data-action="start-demo" ${busy ? 'disabled' : ''}>${busy === 'demo' ? `<span class="spin">◌</span> ${esc(demoStep || 'Setting up…')}` : '▶ Try it live — start demo'}</button>
      ${demoStep ? `<p class="hint" style="margin-top:10px"><span class="spin">◌</span> ${esc(demoStep)}</p>` : ''}
      ${demoError ? `<p class="hint" style="margin-top:10px;color:var(--coral);font-weight:700">⚠️ ${esc(demoError)}</p>
      <button class="btn coral" data-action="start-demo" ${busy ? 'disabled' : ''} style="margin-top:8px">↻ Retry setup</button>` : ''}
      <p class="hint" style="margin-top:12px">Testnet demo accounts generated in your browser. Keys live in localStorage — never use them for real funds.</p>
    </div>`;
  }
  const rows = state.accounts.map((a) => {
    const seed = JUROR_SEEDS.find((s) => s.label === a.label);
    return `<div class="entry" style="display:flex;justify-content:space-between;gap:8px;padding:8px 0;border-bottom:2px dashed #0a0a0f22">
      <span>${a.role === 'challenger' ? '🙋' : a.role === 'friend' ? '👀' : seed?.avatar ?? '🧑'} <b>${esc(a.label)}</b>
        <span class="kind ${a.kind === 1 ? 'ai' : 'human'}" style="font-family:var(--font-mono);font-size:.62rem;font-weight:700;border:2px solid var(--ink);border-radius:999px;padding:1px 7px;${a.kind === 1 ? 'background:var(--violet);color:#fff' : 'background:var(--cyan)'}">${a.role === 'challenger' ? 'CHALLENGER' : a.role === 'friend' ? 'FRIEND' : a.kind === 1 ? 'AI AGENT' : 'HUMAN JUROR'}</span></span>
      <span class="mono small"><a href="${explorerAccountUrl(a.publicKey)}" target="_blank" rel="noopener" title="${esc(a.publicKey)}">${shortAddr(a.publicKey)}</a>
      ${a.funded ? '· ✓ funded' : '· not funded'}${a.role === 'juror' ? ` · bond ${a.stakeXlm} · rep ${a.reputation} ${a.registered ? '· ✓ in pool' : '· not registered'}` : ''}</span>
    </div>`;
  }).join('');
  const ready = demoReady();
  return `<div class="card"><span class="tag lime">Demo accounts</span>
    <h2>Your cast</h2>
    <p class="sub small">Testnet demo accounts generated in your browser (localStorage). Role switch up top flips Challenger ⇄ Juror view.
    ${state.poolId ? `<br/>Your private jury pool: <span class="mono">#${esc(state.poolId)}</span> — only these 8 jurors can be drawn for your challenges.` : ''}
    <br/>${ready
      ? `✅ Setup complete: ${state.accounts.length} accounts funded, ${jurorAccounts().length} jurors registered.`
      : `Setup progress: ${state.accounts.filter((a) => a.funded).length}/${state.accounts.length} accounts funded · ${jurorAccounts().filter((j) => j.registered).length}/${jurorAccounts().length} jurors registered.`}</p>
    ${rows}
    ${demoError ? `<p class="hint" style="margin-top:12px;color:var(--coral);font-weight:700">⚠️ ${esc(demoError)}</p>` : ''}
    <div style="margin-top:14px;display:flex;gap:10px;flex-wrap:wrap">
      <button class="btn small ${demoError ? 'coral' : ''}" data-action="start-demo" ${busy ? 'disabled' : ''}>${busy === 'demo' ? `<span class="spin">◌</span> ${esc(demoStep || 'Working…')}` : ready ? '▶ Go to the arena' : demoError ? '↻ Retry setup' : '↻ Finish setup'}</button>
      <button class="btn small" data-action="reset-demo" ${busy ? 'disabled' : ''}>🗑 Reset demo</button>
    </div>
    ${demoStep ? `<p class="hint" style="margin-top:10px"><span class="spin">◌</span> ${esc(demoStep)}</p>` : ''}
  </div>`;
}

function txLogHtml(): string {
  // Dedupe by hash at render too, so logs persisted before the logTx
  // dedupe (pending + ok rows for one tx) still show one row per tx.
  const seen = new Set<string>();
  const rows = state.txlog.filter((t) => {
    if (!t.hash) return true;
    if (seen.has(t.hash)) return false;
    seen.add(t.hash);
    return true;
  });
  const entries = rows.length
    ? rows.map((t) => `<div class="entry">
        <span class="${t.status === 'ok' ? 'ok' : t.status === 'err' ? 'err' : 'pend'}">${t.status === 'ok' ? '✓' : t.status === 'err' ? '✗' : t.status === 'sim' ? '◇' : '…'}</span>
        <span>${esc(t.label)}${t.detail ? ` <span class="muted">— ${esc(t.detail)}</span>` : ''}</span>
        ${t.hash ? `<a href="${explorerTxUrl(t.hash)}" target="_blank" rel="noopener">${esc(t.hash.slice(0, 16))}… ↗</a>` : ''}
        <span class="muted">${new Date(t.time).toLocaleTimeString()}</span>
      </div>`).join('')
    : '<div class="empty">No transactions yet. Start the demo and watch this space.</div>';
  return `<div class="card"><span class="tag">Receipts</span>
    <h2>Transaction log</h2>
    <p class="sub small">${deployed()
      ? 'Every write is a real Soroban testnet transaction — click through to stellar.expert.'
      : '◇ = local simulation step (contract not deployed yet). Once CONTRACT_ID is set in src/config.ts, these become real testnet transactions with explorer links.'}</p>
    <div class="txlog">${entries}</div></div>`;
}

function poolHtml(): string {
  const jurors = jurorAccounts();
  const cards = (jurors.length ? jurors.map((a) => ({ label: a.label, kind: a.kind, stakeXlm: a.stakeXlm, reputation: a.reputation, registered: a.registered, publicKey: a.publicKey }))
    : JUROR_SEEDS.map((s) => ({ label: s.label, kind: s.kind, stakeXlm: s.stakeXlm, reputation: 0, registered: false, publicKey: '' })))
    .map((j) => {
      const seed = JUROR_SEEDS.find((s) => s.label === j.label);
      return `<div class="juror">
        <div class="avatar">${seed?.avatar ?? '🧑'}</div>
        <div class="name">${esc(j.label)}</div>
        <span class="kind ${j.kind === 1 ? 'ai' : 'human'}">${j.kind === 1 ? '🤖 AI agent' : '🧑 Human'}</span>
        <p class="small" style="margin:10px 0;line-height:1.45">${esc(seed?.blurb ?? '')}</p>
        <div class="mono small">bond <b>${j.stakeXlm} XLM</b> · rep <b>${j.reputation}</b></div>
        <div class="small muted">${j.publicKey ? `<a href="${explorerAccountUrl(j.publicKey)}" target="_blank" rel="noopener">${shortAddr(j.publicKey)} ↗</a> · ${j.registered ? '✓ in pool' : 'not registered yet'}` : 'joins when you start the demo'}</div>
      </div>`;
    }).join('');
  return `<h2 class="section-title" id="pool">⚖️ The jury pool</h2>
    <p class="section-sub">Demo pool (private per visitor, so judges never wait on strangers): <b>8 jurors</b> — 7 simulated humans bonding <b>20 XLM</b> each and 1 rule-based AI agent bonding <b>50 XLM</b>.
    Production is one <b>public pool</b> of bonded strangers + AI agents; a pool you control could judge your own proof, and the public pool is what prevents that —
    different bonds, same blind commit–reveal vote. Jurors only sit when the friend objects, and the <b>loser’s fee deposit</b> is split only among majority jurors.
    Reputation starts at 0: <b>+1</b> for siding with the majority, <b>−2</b> against it.
    Each challenge draws 3 of the 8 at random on-chain; 2 of 3 decides. SENTINEL-7 has no eyes — it checks that the proof code
    appears in the caption and that the proof photo hashes to the anchored hash.</p>
    <div class="pool-grid">${cards}</div>`;
}

function challengesHtml(): string {
  const rows = state.challenges.map((ch) => `<tr class="clickable ${activeChallenge()?.id === ch.id ? 'active-row' : ''}" data-action="select-challenge" data-id="${ch.id}">
    <td class="mono">#${ch.id}${ch.example ? '<br/><span class="muted">example</span>' : ''}</td>
    <td><b>${esc(ch.goal)}</b><br/><span class="small muted">${esc(ch.challengerLabel)} → pays ${esc(ch.beneficiaryLabel)} on fail</span></td>
    <td><b>${ch.stakeXlm} XLM</b><br/><span class="small muted">fee ${ch.feeXlm}</span></td>
    <td><span class="status ${STATUS_CLASS[ch.status]}">${STATUS_LABEL[ch.status]}</span>
      ${ch.outcome ? `<br/><span class="small">${ch.outcome === 1 ? '✅ pass' : '❌ fail'}</span>` : ''}</td>
    <td>${isTerminal(ch.status) ? '—' : deadlineHtml(ch)}</td>
  </tr>`).join('');

  // Leaderboard: challengers by record, jurors by reputation.
  const byChallenger = new Map<string, { label: string; pass: number; fail: number; staked: number }>();
  for (const ch of state.challenges) {
    const rec = byChallenger.get(ch.challengerLabel) ?? { label: ch.challengerLabel, pass: 0, fail: 0, staked: 0 };
    rec.staked += ch.stakeXlm;
    if (isTerminal(ch.status) && ch.status !== 7) { if (ch.outcome === 1) rec.pass++; else rec.fail++; }
    byChallenger.set(ch.challengerLabel, rec);
  }
  const board = [...byChallenger.values()].sort((a, b) => b.pass - a.pass || b.staked - a.staked);
  const jurorBoard = [...jurorAccounts()].sort((a, b) => b.reputation - a.reputation);

  return `<h2 class="section-title" id="challenges">🏆 Challenges & leaderboard</h2>
    <p class="section-sub">Click any challenge to open it in the arena.</p>
    <div class="grid">
      <div class="table-wrap"><table>
        <thead><tr><th>ID</th><th>Goal</th><th>Stake</th><th>Status</th><th>Clock</th></tr></thead>
        <tbody>${rows}</tbody></table></div>
      <div>
        <div class="card" style="margin-bottom:18px"><h3>🙋 Challengers</h3>
          ${board.map((r, i) => `<div style="display:flex;justify-content:space-between;padding:7px 0;border-bottom:2px dashed #0a0a0f22">
            <span>${['🥇', '🥈', '🥉'][i] ?? '·'} <b>${esc(r.label)}</b></span>
            <span class="mono small">✅ ${r.pass} · ❌ ${r.fail} · ${r.staked} XLM staked</span></div>`).join('')}
        </div>
        <div class="card"><h3>⚖️ Jurors by reputation</h3>
          ${jurorBoard.length
            ? jurorBoard.map((j) => `<div style="display:flex;justify-content:space-between;padding:7px 0;border-bottom:2px dashed #0a0a0f22">
                <span>${j.kind === 1 ? '🤖' : '🧑'} <b>${esc(j.label)}</b></span>
                <span class="mono small">rep ${j.reputation} · bond ${j.stakeXlm} XLM</span></div>`).join('')
            : '<p class="small muted">Start the demo to seat the jury.</p>'}
        </div>
      </div>
    </div>`;
}

function howHtml(): string {
  const steps: [string, string, string][] = [
    ['1', 'Stake it 🔥', 'Lock a commitment stake + jury-fee deposit in the Soroban contract on one verifiable promise, naming a friend to watch you. One challenge, one proof. A 7-day streak means staking each day.'],
    ['2', 'Friend accepts 🤝', 'Nothing counts until your friend accepts — send them an invite link, no wallet needed. Decline or silence = full refund. Acceptance starts the proof clock.'],
    ['3', 'Prove it 📸', 'Show the contract’s fresh code in a proof photo. The photo’s sha256 hash is anchored on-chain so it can’t be swapped; your friend and any jurors see the real photo next to its hash.'],
    ['4', 'Objection? 🙋', 'Proof passes by default. Only if your friend objects in the window does a jury convene: 3 bonded jurors (humans + AI agents) drawn at random, blind commit–reveal voting, 2 of 3 decides. The loser’s fee deposit pays the jury; the winner’s refunds.'],
    ['5', 'Settle 🏁', 'No objection → everything back, no jury fee. Jury pass → stake back, objector pays. Jury fail or no proof → your friend gets the stake. Losing side may appeal once to 7 jurors, then anyone can settle.'],
  ];
  return `<h2 class="section-title" id="how">How it works</h2>
    <p class="section-sub">Self-discipline is hard. Self-discipline with money on the line and a friend watching is… also hard, but it works. The jury only shows up when you two disagree.
    自律靠意志，意志靠押金。</p>
    <div class="how-grid">${steps.map(([n, t, p]) => `<div class="how"><div class="num">${n}</div><h3>${t}</h3><p>${p}</p></div>`).join('')}</div>`;
}

function render(): void {
  const app = document.getElementById('app');
  if (!app) return;
  const tickerItems = ['Keep your word. Or pay.', 'Proof or Pay', 'Commitment stakes on Stellar', 'Humans + AI agents, one jury pool',
    'Proof passes by default', 'Objection convenes the jury', 'Loser pays the jury', 'No proof? Friend gets paid', '说到做到，做不到赔付'];
  const ticker = [...tickerItems, ...tickerItems].map((t) => `<span>${esc(t)}</span><span class="dot">✦</span>`).join('');

  app.innerHTML = `
  <header>
    <div class="logo">Proof <span class="or">or</span> <span class="pay">Pay</span></div>
    <span class="badge testnet">Stellar testnet</span>
    ${deployed()
      ? `<a class="badge live" href="${EXPLORER_CONTRACT_URL}" target="_blank" rel="noopener" title="View contract ${esc(CONTRACT_ID)} on stellar.expert">● Contract live ${shortAddr(CONTRACT_ID)} ↗</a>`
      : '<span class="badge sim">◇ Local simulation — contract not deployed yet</span>'}
    <a class="badge github" href="${GITHUB_URL}" target="_blank" rel="noopener" title="Source code on GitHub">GitHub ↗</a>
    <div class="spacer"></div>
    <div class="role-switch" role="tablist" aria-label="View as">
      <button data-action="role" data-role="challenger" class="${state.role === 'challenger' ? 'active' : ''}">🙋 Challenger</button>
      <button data-action="role" data-role="friend" class="${state.role === 'friend' ? 'active' : ''}">👀 Friend</button>
      <button data-action="role" data-role="juror" class="${state.role === 'juror' ? 'active' : ''}">⚖️ Juror</button>
    </div>
    <button class="btn lime small" data-action="start-demo" ${busy ? 'disabled' : ''}>${busy === 'demo' ? `<span class="spin">◌</span> ${esc(demoStep || 'Setting up…')}` : demoReady() ? '▶ Demo ready' : demoError ? '↻ Retry setup' : '▶ Try it live'}</button>
  </header>

  <section class="hero">
    <div class="sticker s1">No objection?<br/>You pass ✅</div>
    <div class="sticker s2">Friend watches 👀<br/>Jury if disputed ⚖️</div>
    <span class="kicker">✦ Proof or Pay · Commitment stakes · Soroban smart contract ✦</span>
    <h1>Keep your <span class="hl-lime">word</span>.<br/><span class="hl-coral">Or pay.</span></h1>
    <p class="lede"><b>Proof or Pay</b> — put XLM where your mouth is. Stake testnet XLM on one verifiable promise:
    <b>post today’s AI video before 9pm, one gym session today, ship the thing by Sunday</b>.
    Your friend accepts to watch you. Post a proof photo showing the challenge’s secret code —
    if your friend doesn’t object, it passes by default and everything refunds. Only an objection convenes a
    <b>random jury of bonded humans and AI agents</b> voting blind, and the loser pays the jury.
    Flake, and your friend gets paid instead. No excuses, just receipts.</p>
    <div class="hero-cta">
      <button class="btn coral big" data-action="replay-start">▶ 30-second replay</button>
      <button class="btn lime big" data-action="start-demo" ${busy ? 'disabled' : ''}>${busy === 'demo'
        ? `<span class="spin">◌</span> ${esc(demoStep || 'Setting up…')}`
        : demoReady() ? '▶ Try it live — demo ready'
        : demoError ? '↻ Try it live — retry setup'
        : state.accounts.length ? '↻ Try it live — finish setup'
        : '▶ Try it live (no wallet)'}</button>
      <a class="btn big" href="#how">How it works</a>
      <p class="hero-note"><b>Replay</b> replays two real testnet challenges (pass + timeout payout) in ~30 seconds — no wallet, no waiting, every hash verifiable.
      <b>Try it live</b> is honest setup work: 10 accounts funded via Friendbot in parallel, then 8 juror registrations — budget a minute or two before your first challenge. If a step fails, Retry resumes where it left off and never charges twice.</p>
    </div>
  </section>
  <div class="ticker"><div class="track">${ticker}</div></div>

  <main id="play">
    ${deployed()
      ? `<div class="banner live">🟢 <b>Live on Stellar testnet.</b> Contract <a class="mono" href="${EXPLORER_CONTRACT_URL}" target="_blank" rel="noopener">${esc(shortAddr(CONTRACT_ID))} ↗</a> — every action below is a real Soroban transaction. Demo accounts are generated in your browser and funded by Friendbot. Source: <a href="${GITHUB_URL}" target="_blank" rel="noopener">github.com/jiangonemm/proof-or-pay ↗</a></div>`
      : `<div class="banner">🟣 <b>Local simulation mode.</b> The contract isn’t deployed yet (<span class="mono">CONTRACT_ID</span> in <span class="mono">src/config.ts</span> is still a placeholder),
        so the full flow runs locally with demo data — no fake transaction hashes. Paste the deployed contract id into config and this exact UI goes live on testnet.</div>`}
    ${replayHtml()}
    <div class="grid">
      <div>${createCardHtml()}${activeChallengeHtml()}</div>
      <div>${accountsCardHtml()}${txLogHtml()}</div>
    </div>
    ${poolHtml()}
    ${challengesHtml()}
    ${howHtml()}
  </main>

  <footer><div class="inner">
    PROOF OR PAY — a Stellar Hacks project. Commitment stakes, random juries, blind commit–reveal voting.<br/>
    Testnet only · demo accounts live in your browser · RPC soroban-testnet.stellar.org ·
    <a href="${EXPLORER_CONTRACT_URL}" target="_blank" rel="noopener">contract on stellar.expert ↗</a> ·
    <a href="${GITHUB_URL}" target="_blank" rel="noopener">GitHub source ↗</a><br/>
    说到做到，做不到就赔付。Proof, or pay.
  </div></footer>`;
}

// ---------------------------------------------------------------------------
// Events (delegation — survives re-renders)
// ---------------------------------------------------------------------------

document.addEventListener('click', (ev) => {
  const target = (ev.target as HTMLElement).closest<HTMLElement>('[data-action]');
  if (!target) return;
  const action = target.dataset.action;
  const ch = activeChallenge();
  void (async () => {
    switch (action) {
      case 'start-demo':
        stopReplay();
        await startDemo(); // no-ops to a scroll when already ready; resumes partial setup otherwise
        break;
      case 'replay-start':
        document.getElementById('replay')?.scrollIntoView({ behavior: 'smooth' });
        setReplay(0, true);
        break;
      case 'replay-toggle':
        if (replayStep >= REPLAY_STEPS.length - 1 && !replayPlaying) setReplay(0, true);
        else setReplay(replayStep, !replayPlaying);
        break;
      case 'replay-restart': setReplay(0, true); break;
      case 'replay-prev': setReplay(Math.max(0, replayStep - 1), replayPlaying); break;
      case 'replay-next': setReplay(Math.min(REPLAY_STEPS.length - 1, replayStep + 1), replayPlaying); break;
      case 'replay-goto': setReplay(Number(target.dataset.step ?? 0), replayPlaying); break;
      case 'reset-demo': resetDemo(); break;
      case 'role':
        state.role = (target.dataset.role as Role) ?? 'challenger';
        save(); render();
        if (state.role === 'juror') document.getElementById('arena')?.scrollIntoView({ behavior: 'smooth' });
        break;
      case 'role-juror':
        state.role = 'juror'; save(); render();
        document.getElementById('arena')?.scrollIntoView({ behavior: 'smooth' });
        break;
      case 'preset': form.goal = target.dataset.goal ?? form.goal; render(); break;
      case 'create': await createChallenge(); break;
      case 'timeout-demo': {
        const beneficiary = challengerAccount() ? (friendAccount()?.publicKey || form.beneficiary.trim()) : (state.counterparty || form.beneficiary.trim());
        const live = await createChallenge({
          goal: 'Timeout demo: post nothing, pay your friend', stake: 25, fee: 3, durationSecs: 15, beneficiary,
        });
        if (live) {
          const created = activeChallenge();
          if (created) await acceptChallenge(created);
          toast('15-second challenge accepted by your friend. Submit nothing — watch it expire, then settle.');
        }
        break;
      }
      case 'submit-proof': if (ch) await submitProof(ch); break;
      case 'accept': if (ch) await acceptChallenge(ch); break;
      case 'decline': if (ch) await declineChallenge(ch); break;
      case 'object': if (ch) await objectToProof(ch); break;
      case 'copy-invite': if (ch) await copyInvite(ch); break;
      case 'demo-photo': if (ch) { pendingPhoto = generateDemoPhoto(ch); pendingPhotoFor = ch.id; if (!form.proofCaption) form.proofCaption = `Done! ${ch.code}`; render(); toast('Demo proof card generated — submit it, or upload a real photo instead.'); } break;
      case 'pick-vote': pendingVote = target.dataset.vote === 'pass'; render(); break;
      case 'commit': {
        const rec = ch && state.actingJuror ? ch.votes[state.actingJuror] : undefined;
        const vote = rec?.pending ? rec.vote : pendingVote;
        if (ch && state.actingJuror && vote !== null && vote !== undefined) {
          busy = 'commit'; render();
          try {
            await commitVote(ch, state.actingJuror, vote);
            toast(`🔒 ${labelFor(state.actingJuror)} committed — vote stays blind until reveal.`);
            pendingVote = null;
            const next = ch.jury.find((k) => !ch.votes[k]?.commitHash || ch.votes[k]?.pending);
            if (next) state.actingJuror = next;
            save();
          } catch (e) {
            logTx({ label: 'commit_vote', status: 'err', detail: String(e) });
            toast(humanizeError(e, 'Committing your vote'), true);
          }
          finally { busy = ''; render(); }
        }
        break;
      }
      case 'reveal':
        if (ch && state.actingJuror) {
          busy = 'reveal'; render();
          try { await revealVote(ch, state.actingJuror); toast('🔓 Vote revealed.'); }
          catch (e) {
            logTx({ label: 'reveal_vote', status: 'err', detail: String(e) });
            toast(humanizeError(e, 'Revealing your vote'), true);
          }
          finally { busy = ''; render(); }
        }
        break;
      case 'auto-commit': if (ch) await autoCommit(ch); break;
      case 'auto-reveal': if (ch) await autoReveal(ch); break;
      case 'appeal': if (ch) await appeal(ch); break;
      case 'settle': if (ch) await settle(ch); break;
      case 'select-challenge': {
        const id = Number(target.dataset.id);
        state.activeChallengeId = id;
        const sel = state.challenges.find((c) => c.id === id);
        if (sel && sel.jury.length && !sel.jury.includes(state.actingJuror)) state.actingJuror = sel.jury[0];
        pendingVote = null;
        pendingPhoto = ''; pendingPhotoFor = null;
        form.proofCaption = ''; form.proofUri = '';
        save(); render();
        document.getElementById('arena')?.scrollIntoView({ behavior: 'smooth' });
        if (sel && !sel.example) { await refreshFromChain(sel); render(); }
        break;
      }
      case 'scroll-create': document.getElementById('create')?.scrollIntoView({ behavior: 'smooth' }); break;
    }
  })();
});

document.addEventListener('change', (ev) => {
  const el = ev.target as HTMLInputElement;
  if (el.dataset?.field === 'proofPhotoFile' && el.files?.[0]) {
    const forId = activeChallenge()?.id ?? null;
    void fileToProofPhoto(el.files[0]).then((dataUrl) => {
      pendingPhoto = dataUrl; pendingPhotoFor = forId;
      render();
      toast('Proof photo ready — make sure the code shows in it, then submit.');
    }).catch(() => toast('That photo couldn’t be read — try another image.', true));
  }
});

document.addEventListener('input', (ev) => {
  const el = ev.target as HTMLInputElement | HTMLSelectElement;
  const field = el.dataset?.field;
  if (!field) return;
  if (field === 'actingJuror') {
    state.actingJuror = el.value;
    pendingVote = null;
    save(); render();
    return;
  }
  (form as Record<string, string>)[field] = el.value;
  if (field === 'proofCaption') {
    const ch = activeChallenge();
    const check = document.getElementById('caption-check');
    if (ch && check) {
      check.textContent = el.value.toUpperCase().includes(ch.code.toUpperCase())
        ? '✅ Code found in the proof text — the rule-based AI juror can verify that.'
        : `⚠️ Code ${ch.code} is not in the proof text yet — the AI juror will vote fail without it.`;
    }
  }
});

// Countdown ticker — update clocks in place; re-render once when one expires.
let expiryRenderedFor = '';
window.setInterval(() => {
  const now = Date.now();
  document.querySelectorAll<HTMLElement>('[data-countdown]').forEach((el) => {
    const deadline = Number(el.dataset.countdown);
    if (el.textContent !== 'done' && el.textContent !== '—') {
      el.textContent = fmtCountdown(deadline - now);
      el.classList.toggle('urgent', deadline - now <= 0);
    }
  });
  const ch = activeChallenge();
  if (!ch || ch.example) return;
  // Re-render once when a clock crosses zero so the right button appears:
  // proof deadline -> settle payout; vote deadline -> settle with revealed
  // votes; appeal window -> settle unlocks.
  const crossings: [boolean, string, string][] = [
    [ch.status === 6 && now > ch.deadline, `${ch.id}:proof`, '⏰ Deadline missed — settle to pay out the stake.'],
    [ch.status === 1 && Boolean(ch.objectionDeadline && now > ch.objectionDeadline), `${ch.id}:objection`, '✅ No objection — proof passes by default. Settle to refund the challenger.'],
    [ch.status === 0 && Boolean(ch.acceptDeadline && now > ch.acceptDeadline), `${ch.id}:accept`, '🤝 Accept window closed — settle to refund everything.'],
    [ch.status === 2 && Boolean(ch.voteDeadline && now > ch.voteDeadline), `${ch.id}:vote:${ch.round}`, '⏰ Vote deadline passed — settle with the revealed votes.'],
    [ch.status === 3 && ch.round === 1 && Boolean(ch.appealDeadline && now > ch.appealDeadline && now <= ch.appealDeadline + SETTLE_GRACE_MS), `${ch.id}:appeal:${ch.round}`, '📣 Appeal window closed — waiting for the chain clock, settle unlocks in a few seconds.'],
    [ch.status === 3 && Boolean(!ch.appealDeadline || ch.round >= 2 || now > ch.appealDeadline + SETTLE_GRACE_MS), `${ch.id}:settle-ready:${ch.round}`, '📣 Settle is unlocked.'],
  ];
  for (const [crossed, key, msg] of crossings) {
    if (crossed && expiryRenderedFor !== key) {
      expiryRenderedFor = key;
      render();
      toast(msg, key.includes(':proof'));
      break;
    }
  }
}, 1000);

// Chain sync (round-3 review P0-3): the friend may accept / object /
// settle from another device. Read chain state on load and poll every
// 5s while any challenge is non-terminal, so this page never sits on a
// stale "waiting for your friend" after they already accepted.
let syncing = false;
async function syncChallengesFromChain(includeTerminal = false): Promise<void> {
  if (syncing || busy || !deployed() || !state.accounts.length) return;
  // Settled ones are re-read only until their final votes are in.
  const open = state.challenges.filter((c) =>
    !c.example && (includeTerminal || !isTerminal(c.status) || (c.jury.length > 0 && !c.votesSynced)));
  if (!open.length) return;
  syncing = true;
  try {
    let changed = false;
    for (const ch of open) {
      const view = (): string => JSON.stringify([ch.outcome, ch.round, ch.jury, ch.deadline, ch.proofHash, ch.beneficiary, ch.appellant,
        ch.jury.map((k) => [ch.votes[k]?.commitHash, ch.votes[k]?.pending, ch.votes[k]?.revealed])]);
      const before = view();
      const { status, round } = ch;
      await refreshFromChain(ch, true);
      if (ch.status !== status || before !== view()) changed = true;
      if (ch.status !== status || ch.round !== round) {
        if (ch.status === 0 || ch.status === 3) continue; // nothing to announce
        if (ch.status === 1) toast(`📸 Proof is in for challenge #${ch.id}.`);
        else if (ch.round >= 2 && ch.status === 2) toast(`📣 Appeal filed on #${ch.id} — a new jury of ${ch.jury.length} is voting.`);
        else if (ch.status === 6) toast(`🤝 Your friend accepted challenge #${ch.id} — the clock is running. Proof code ${ch.code}.`);
        else if (ch.status === 2) toast(`🙋 Your friend objected on #${ch.id} — jury convened.`);
        else if (isTerminal(ch.status)) toast(`🏁 Challenge #${ch.id} settled on-chain: ${STATUS_LABEL[ch.status]}.`);
      }
    }
    if (changed) render();
  } finally {
    syncing = false;
  }
}
window.setInterval(() => { void syncChallengesFromChain(); }, 5000);
// Opening a second invite link in an already-open tab only changes the
// hash — import it without requiring a manual reload.
window.addEventListener('hashchange', () => {
  void importInvite().then(async (imported) => {
    if (imported) {
      render();
      document.getElementById('arena')?.scrollIntoView({ behavior: 'smooth' });
    }
    await syncChallengesFromChain(true);
    render();
  });
});

// Another tab of this demo saved newer state — adopt it instead of
// clobbering it with this tab's stale copy on the next save.
window.addEventListener('storage', (ev) => {
  if (ev.key !== LS_KEY || busy) return;
  state = loadState();
  render();
});

// Restore beneficiary pre-fill for returning demo users.
if (!form.beneficiary) form.beneficiary = challengerAccount() ? (friendAccount()?.publicKey ?? '') : (state.counterparty ?? '');
render();
void importInvite().then(async (imported) => {
  if (imported) {
    render();
    // Friend landed via invite: jump straight to the challenge card
    // instead of leaving them at the top of the hero on mobile.
    document.getElementById('arena')?.scrollIntoView({ behavior: 'smooth' });
  }
  await syncChallengesFromChain(true);
  render();
});
