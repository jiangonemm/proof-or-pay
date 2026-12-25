import './style.css';
import { LOCALES, getLocale, setLocale, t, type Locale, type MessageKey } from './i18n';
import {
  MAX_FEE_XLM, canExportInviteSecret, clearVoteSelection, decodeInviteText, shortInvitePayload, clockCorrectionMsFor, clockSkewProblem, clockSkewSecs, feeCapError, getVoteSelection, idemMatches, inviteMatchesContract, isTerminalStatus, pendingCreateRecoveryState, sanitizeInvite, setVoteSelection, settlementKind, type VoteSelections, isInsufficientFeeError, proofDeadlineMissed, revealIsOpen, commitIsOpen, isDeadlinePassedError, MIN_PROOF_PHOTO_PX, proofPhotoTooSmall,
} from './logic';
import { Keypair } from '@stellar/stellar-sdk';
import { CONTRACT_ID, EXPLORER_CONTRACT_URL, GITHUB_URL, isContractDeployed } from './config';
import {
  InvokeError,
  accountActive,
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
  chainNowMs,
  isValidAddress,
  latestLedgerClock,
  nativeBalance,
  setClockCorrectionMs,
  setClockFirstCheck,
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
  jury: string[]; // public keys (3 jurors; their verdict is final)
  outcome: number; // 0 undecided 1 pass 2 fail
  votes: Record<string, VoteRecord>;
  example?: boolean;
  createdAt: number;
  poolId?: string; // u64 as string (bigint-safe in localStorage)
  commitWindowSecs?: number;
  revealWindowSecs?: number;
  commitDeadline?: number | null; // ms epoch; reveal opens after this (or when all committed)
  revealDeadline?: number | null; // ms epoch; settle unlocks after this even if not all revealed
  votesSynced?: boolean; // votes below were read back from the chain
  durationSecs?: number; // proof time; the clock starts when the friend accepts
  proofPhoto?: string; // data URL of the proof photo (browser-stored; hash anchored on-chain)
  objectionWindowSecs?: number;
  objectionDeadline?: number | null; // ms epoch; proof passes by default after this
  acceptDeadline?: number | null;
  invited?: boolean; // opened via a friend invite link on this device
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

// v3: the no-appeal redeploy moved to a new contract, so challenges,
// accounts and idempotency records saved against the old contract must not
// carry over — a fresh key starts clean instead of resurrecting them.
// (The language preference keeps its own separate key in i18n/index.ts.)
const LS_KEY = 'proof-or-pay-v5'; // v5: empty-pool guard redeploy, new contract
const statusLabel = (status: number): string => t(`status.${status}` as MessageKey);
const STATUS_CLASS = ['open', 'proof', 'jury', 'decided', 'settled', 'expired', 'open', 'settled'];

const JUROR_SEEDS: { label: string; kind: 0 | 1; stakeXlm: number; avatar: string }[] = [
  { label: 'Maya', kind: 0, stakeXlm: 20, avatar: '🧑🏽‍💻' },
  { label: 'Kenji', kind: 0, stakeXlm: 20, avatar: '🧑🏻‍🎨' },
  { label: 'Priya', kind: 0, stakeXlm: 20, avatar: '👩🏾‍🔬' },
  { label: 'Diego', kind: 0, stakeXlm: 20, avatar: '🧔🏽' },
  { label: 'SENTINEL-7', kind: 1, stakeXlm: 50, avatar: '🤖' },
  { label: 'Lena', kind: 0, stakeXlm: 20, avatar: '👩🏼‍🏫' },
  { label: 'Omar', kind: 0, stakeXlm: 20, avatar: '🧑🏾‍🚀' },
  { label: 'Yuki', kind: 0, stakeXlm: 20, avatar: '👩🏻‍🍳' },
];
/** Juror blurbs are catalog strings keyed by the juror's (untranslated) name. */
const blurbFor = (label: string): string => t(`blurb.${label}` as MessageKey);

function exampleChallenges(): Challenge[] {
  const now = Date.now();
  return [
    {
      id: 9001, challenger: 'example-a', challengerLabel: 'Aiko (example)', beneficiary: 'example-b',
      beneficiaryLabel: 'Aiko’s friend', goal: 'Post today’s AI video before 9pm — one proof (example)',
      stakeXlm: 200, feeXlm: 9, deadline: now - 86400000, code: 'POP-7K2Q', status: 4,
      proofHash: 'a1b2…example', proofUri: '', jury: [], outcome: 1,
      votes: {}, example: true, createdAt: now - 2 * 86400000,
    },
    {
      id: 9002, challenger: 'example-c', challengerLabel: 'Marco (example)', beneficiary: 'example-d',
      beneficiaryLabel: 'Marco’s rival gym', goal: '5:30 AM run today. No snooze. (example)',
      stakeXlm: 150, feeXlm: 9, deadline: now - 3600000, code: 'POP-9X4M', status: 5,
      proofHash: '', proofUri: '', jury: [], outcome: 2,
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
      // Saves from before the no-appeal rules carry round/appeal fields on
      // each challenge — drop them so they can never drive UI or settle
      // timing again. Everything else about the challenge is untouched.
      for (const ch of merged.challenges) {
        const legacy = ch as unknown as Record<string, unknown>;
        delete legacy.round;
        delete legacy.appealWindowSecs;
        delete legacy.appealDeadline;
        delete legacy.appealFeeXlm;
        delete legacy.appellant;
      }
      return merged;
    }
  } catch { /* corrupted storage -> start fresh */ }
  return freshState();
}

let state: State = loadState();
let busy = '';
let demoStep = '';
let demoError = ''; // human-readable setup failure; Retry resumes from saved progress
// Uncommitted picks keyed by challenge + juror identity: switching the
// demo juror identity must neither lose a pick nor leak it to another juror.
const pendingVotes: VoteSelections = new Map();
// After a commit auto-selects the next uncommitted juror, remember who we
// are prompting for so the jury card can say "pick for the next juror"
// until they pick (the toast alone disappears in a few seconds).
let pickNextJurorFor = '';
let pendingPhoto = ''; // data URL chosen/generated for the next proof
let pendingPhotoFor: number | null = null; // challenge the pending photo belongs to
let toastTimer: number | undefined;
// "Paste an invite" box: folded until asked for, forced open when a link fails.
let pasteInviteOpen = false;
let pasteInviteText = '';
let inviteProblem: '' | 'missing' | 'unreadable' | 'expired' | 'network' = '';
// Display-only view state (v3 layout): show-more toggles + wallet balance.
let showAllPool = false;
let showAllBoard = false;
let showAllTx = false;
let showAllAccounts = false;
// phones only: longer explanations start folded (see .only-phone in style.css)
let showCreateMore = false;
let showCastMore = false;
let replayOpen = false;
let showPoolMore = false;
const balanceCache = new Map<string, { amount: number | null; at: number }>();
let balanceRefreshTimer: number | undefined;
/** Drop cached wallet balances so the chip re-reads Horizon after money
 *  moves (create/accept/settle/…), plus one delayed re-read because
 *  Horizon ingestion can lag the RPC confirmation by a few seconds and
 *  would otherwise re-cache the pre-tx balance for the full 20s TTL. */
function invalidateBalances(): void {
  balanceCache.clear();
  window.clearTimeout(balanceRefreshTimer);
  balanceRefreshTimer = window.setTimeout(() => {
    balanceCache.clear();
    const el = document.activeElement;
    if (!(el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement)) render();
  }, 6000);
}

// Demo timing / contract minimums (kept in sync with the contract).
const COMMIT_WINDOW_SECS = 300; // demo: 5 min to commit, then reveal opens
const REVEAL_WINDOW_SECS = 300; // demo: 5 min to reveal after the commit deadline
const ACCEPT_WINDOW_SECS = 86400; // friend has 24h to accept (cross-device, real life)
const OBJECTION_WINDOW_SECS = 600; // demo-shortened to 10 min so judges can watch it close; production would be hours
const MIN_FEE_XLM = 1; // contract rejects verification fees below 1 XLM

const form = {
  goal: t('preset.1'),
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
    if (!saveWarned) { saveWarned = true; toast(t('err.storageFull'), true); }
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
const labelFor = (pk: string): string => displayLabel(accountByKey(pk)?.label ?? shortAddr(pk));
/** Demo account labels are stored in English; translate the known ones at render time. */
function displayLabel(label: string): string {
  if (label === 'You') return t('label.you');
  if (label === 'Your friend') return t('label.yourFriend');
  if (label === 'You (the friend)') return t('label.youTheFriend');
  if (label === 'Aiko’s friend') return t('example.9001.beneficiary');
  if (label === 'Marco’s rival gym') return t('example.9002.beneficiary');
  if (label.endsWith(' (example)')) return `${label.slice(0, -' (example)'.length)} ${t('label.exampleSuffix')}`;
  return label;
}
/** Example goals are catalog strings; real goals are user text, shown as written. */
const displayGoal = (ch: Challenge): string =>
  ch.example && (ch.id === 9001 || ch.id === 9002) ? t(`example.${ch.id}.goal` as MessageKey) : ch.goal;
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
/** Dates and times follow the page language, not the device language. */
function dateLocaleTag(): string {
  return getLocale() === 'zh' ? 'zh-CN' : 'en-US';
}

function humanizeError(e: unknown, action: string): string {
  if (e instanceof IdemPendingError) return e.message;
  const raw = String(e).toLowerCase();
  if (e instanceof InvokeError && e.ambiguous) return t('err.ambiguous', { action });
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return t('err.offline', { action });
  if (raw.includes('pooltoosmall') || raw.includes('error(contract, #9)')) return t('err.poolTooSmall', { action });
  if (isInsufficientFeeError(e)) return t('err.networkBusy', { action });
  if (raw.includes('insufficient') || raw.includes('balance') || raw.includes('underfunded')) {
    return t('err.insufficient', { action });
  }
  if (isDeadlinePassedError(e) || raw.includes('deadline') || raw.includes('expired') || raw.includes('too late')) {
    return t('err.deadline', { action });
  }
  if (raw.includes('fee') && (raw.includes('low') || raw.includes('minimum') || raw.includes('small'))) {
    return t('err.feeLow', { action, min: MIN_FEE_XLM });
  }
  if (raw.includes('timed out') || raw.includes('timeout') || raw.includes('network') || raw.includes('fetch') || raw.includes('429')) {
    return t('err.timeout', { action });
  }
  return t('err.generic', { action });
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
  // phones: the toast drops in from the top. While the header is on screen, sit
  // just below it, so it does not hide the role switch it often points to.
  const headerBottom = document.querySelector('header')?.getBoundingClientRect().bottom ?? 0;
  el.style.top = window.matchMedia('(max-width: 640px)').matches && headerBottom > 0
    ? `${Math.round(headerBottom + 8)}px` : '';
  el.className = `toast show${isError ? ' error' : ''}`;
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => { el.className = 'toast'; }, 4200);
}

/**
 * After an action whose result shows up in the arena, bring the arena into
 * view when it is off screen (on a phone it sits below the whole create form).
 */
function revealArena(): void {
  window.requestAnimationFrame(() => {
    const el = document.getElementById('arena');
    if (!el) return;
    const top = el.getBoundingClientRect().top;
    if (top < 0 || top > window.innerHeight * 0.6) el.scrollIntoView({ behavior: 'smooth' });
  });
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
  /** Errors the caller handles and logs itself (kept out of the receipts log). */
  quietError?: (e: unknown) => boolean;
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
  const pendingMsg = t('err.idemPending', { op: spec.op.replace(/_/g, ' ') });
  const checkState = async (): Promise<ChainCheck> => {
    if (!spec.checkOnChain) return { done: false };
    try {
      return await spec.checkOnChain(rec);
    } catch {
      throw new IdemPendingError(t('err.idemUnverifiable', { op: spec.op.replace(/_/g, ' ') }));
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
    logTx({ label: spec.label, status: 'sim', detail: t('log.localSim') });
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
        detail: t('log.alreadyLanded'),
      });
      toast(t('toast.alreadyLanded'));
      invalidateBalances();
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
        logTx({ label: spec.label, hash: h, status: 'pend', detail: t('log.submitted') });
      },
      onRetry: (failed, attempt) => {
        rec.hash = undefined; // that attempt is dead; its hash must not vouch for the next one
        rec.createdAt = rec.updatedAt = Date.now();
        save();
        logTx({
          label: spec.label, hash: failed.hash, status: 'err',
          detail: t('log.attemptNoEffect', { n: attempt }),
        });
        toast(t('toast.retryingConcurrent'));
      },
    });
    rec.status = 'confirmed';
    rec.hash = hash;
    rec.updatedAt = Date.now();
    save();
    logTx({ label: spec.label, hash, status: 'ok' });
    invalidateBalances();
    return { hash, value: returnValue, recovered: false, idemKey: rec.key };
  } catch (e) {
    if (e instanceof InvokeError && e.hash) rec.hash = e.hash;
    rec.status = e instanceof InvokeError && !e.ambiguous ? 'failed' : 'unknown';
    rec.updatedAt = Date.now();
    save();
    if (!spec.quietError?.(e)) logTx({
      label: spec.label, hash: rec.hash, status: 'err',
      detail: rec.status === 'unknown'
        ? t('log.outcomeUnknown', { error: String(e) })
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
          logTx({ label: spec.label, hash: rec.hash, status: 'ok', detail: t('log.confirmedRecheck') });
          invalidateBalances();
          return { hash: rec.hash, value: tx.returnValue, recovered: true, idemKey: rec.key };
        }
        if (tx.status === 'FAILED') { rec.status = 'failed'; save(); }
      } catch { /* stay unknown — retry resolves it */ }
    }
    invalidateBalances(); // a failed attempt may still have paid network fees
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
    const num = (v: unknown, fallback: number): number =>
      v === undefined || v === null ? fallback : Number(v as bigint);
    ch.goal = String(raw.goal ?? ch.goal);
    ch.stakeXlm = Number(stroopsToXlm((raw.stake as bigint) ?? xlmToStroops(ch.stakeXlm)));
    ch.feeXlm = Number(stroopsToXlm((raw.fee as bigint) ?? xlmToStroops(ch.feeXlm)));
    if (raw.deadline) ch.deadline = num(raw.deadline, ch.deadline / 1000) * 1000;
    if (raw.code) ch.code = String(raw.code);
    ch.status = num(raw.status, ch.status);
    ch.outcome = num(raw.outcome, ch.outcome);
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
    if (raw.commit_window_secs) ch.commitWindowSecs = num(raw.commit_window_secs, ch.commitWindowSecs ?? COMMIT_WINDOW_SECS);
    if (raw.reveal_window_secs) ch.revealWindowSecs = num(raw.reveal_window_secs, ch.revealWindowSecs ?? REVEAL_WINDOW_SECS);
    if (raw.commit_deadline) ch.commitDeadline = num(raw.commit_deadline, 0) * 1000;
    if (raw.reveal_deadline) ch.revealDeadline = num(raw.reveal_deadline, 0) * 1000;
    if (raw.objection_window_secs) ch.objectionWindowSecs = num(raw.objection_window_secs, ch.objectionWindowSecs ?? OBJECTION_WINDOW_SECS);
    if (raw.proof_at && num(raw.proof_at, 0) > 0) {
      ch.objectionDeadline = (num(raw.proof_at, 0) + (ch.objectionWindowSecs ?? OBJECTION_WINDOW_SECS)) * 1000;
    }
    if (raw.accept_deadline) ch.acceptDeadline = num(raw.accept_deadline, 0) * 1000;
    if (raw.challenger) ch.challenger = String(raw.challenger);
    // DECIDED (3) is final and settleable immediately — no window to track.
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
      demoStep = t('demo.generating');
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
      logTx({ label: t('log.generatedAccounts', { pool: state.poolId ?? '' }), status: 'sim' });
    } else if (!state.poolId) {
      // Accounts from an older version (shared global pool): give this
      // visitor a private pool and re-register the jurors into it.
      state.poolId = randomPoolId().toString();
      for (const juror of jurorAccounts()) { juror.registered = false; juror.reputation = 0; }
      for (const acc of state.accounts) acc.funded = false; // re-verify funding honestly
      save();
      logTx({ label: t('log.assignedPool', { pool: state.poolId }), status: 'sim' });
    }

    // Fund all accounts in parallel; progress is counted as each one lands.
    const own = state.accounts;
    const total = own.length;
    let fundedCount = own.filter((a) => a.funded).length;
    const toFund = own.filter((a) => !a.funded);
    if (toFund.length) {
      demoStep = t('demo.funding', { done: fundedCount, total });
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
          detail: ok ? t('log.funded') : t('log.notFunded'),
        });
        demoStep = t('demo.funding', { done: fundedCount, total });
        render();
      }));
    }
    const unfunded = own.filter((a) => !a.funded);
    if (unfunded.length) {
      demoStep = '';
      demoError = t('demo.unfundedError', { n: unfunded.length, total, names: unfunded.map((a) => displayLabel(a.label)).join(', ') });
      toast(t('demo.unfundedToast'), true);
      return;
    }

    const jurors = jurorAccounts();
    let registeredCount = jurors.filter((j) => j.registered).length;
    for (const juror of jurors) {
      if (juror.registered) continue;
      demoStep = t('demo.registeringOne', { n: registeredCount + 1, total: jurors.length, name: juror.label, bond: juror.stakeXlm });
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
            logTx({ label: `register_verifier(${juror.label})`, status: 'ok', detail: t('log.alreadyRegistered') });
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
        demoError = t('demo.jurorFailedError', {
          error: humanizeError(e, t('action.registerJuror', { name: juror.label })),
          done: registeredCount, total: jurors.length,
        });
        toast(t('demo.jurorFailedToast'), true);
        return;
      }
      juror.registered = true;
      registeredCount += 1;
      save();
      demoStep = t('demo.registering', { done: registeredCount, total: jurors.length });
      render();
    }

    demoStep = '';
    if (!demoReady()) { // belt and braces: never claim ready on partial setup
      demoError = t('demo.notFinishedError');
      toast(t('demo.notFinishedToast'), true);
      return;
    }
    toast(deployed()
      ? t('demo.readyToast', { accounts: state.accounts.length, jurors: jurorAccounts().length })
      : t('demo.readySimToast'));
    document.getElementById('play')?.scrollIntoView({ behavior: 'smooth' });
  } catch (e) {
    demoStep = '';
    logTx({ label: 'Start demo', status: 'err', detail: String(e) });
    demoError = t('demo.snagError', { error: humanizeError(e, t('action.demoSetup')) });
    toast(t('demo.snagToast'), true);
  } finally {
    busy = '';
    invalidateBalances(); // Friendbot funding + juror bonds moved money
    render();
  }
}

function resetDemo(): void {
  // Reset deletes the keys in this browser. With a challenge still in
  // flight that strands its stake, so ask first (one mis-tap otherwise).
  const open = state.challenges.filter((c) => !c.example && !isTerminal(c.status)).length;
  if (open > 0 && !window.confirm(t('demo.resetConfirm', { n: open }))) return;
  localStorage.removeItem(LS_KEY);
  state = freshState(); // poolId back to null — next Start demo generates a new pool
  pendingVotes.clear();
  pendingPhoto = ''; pendingPhotoFor = null;
  demoStep = '';
  demoError = '';
  form.beneficiary = ''; form.proofCaption = ''; form.proofUri = '';
  invalidateBalances();
  render();
  toast(t('demo.resetToast'));
}

/** 1e-8 → "0.00000001": numbers shown in messages never use exponent form. */
const plainNumber = (n: number): string =>
  /e/i.test(String(n)) ? n.toFixed(8).replace(/\.?0+$/, '') : String(n);

/** Returns true only when the challenge actually went live. */
async function createChallenge(opts?: { goal: string; stake: number; fee: number; durationSecs: number; beneficiary?: string }): Promise<boolean> {
  if (busy) return false; // double-click / double-submit guard (buttons also disable)
  const me = challengerAccount() ?? friendAccount();
  if (!me || !demoReady()) {
    toast(t('create.finishSetupToast'), true);
    return false;
  }
  const goal = (opts?.goal ?? form.goal).trim();
  const stake = opts?.stake ?? Number(form.stake);
  const fee = opts?.fee ?? Number(form.fee);
  const durationSecs = opts?.durationSecs ?? Number(form.durationMin) * 60;
  const beneficiary = (opts?.beneficiary ?? form.beneficiary).trim() || (state.counterparty ?? '');
  if (!goal) { toast(t('create.goalRequired'), true); return false; }
  if (!Number.isFinite(stake) || stake <= 0) {
    toast(t('create.stakePositive'), true);
    return false;
  }
  if (!Number.isFinite(fee) || fee < MIN_FEE_XLM) {
    toast(t('create.feeMinimum', { min: MIN_FEE_XLM }), true);
    return false;
  }
  // The contract caps the deposit at the stake (and at MAX_FEE_XLM): say so
  // here instead of letting it revert with a raw InvalidAmount error.
  const feeCap = feeCapError(stake, fee);
  if (feeCap) {
    toast(feeCap === 'aboveStake' ? t('create.feeAboveStake', { stake: plainNumber(stake) }) : t('create.feeAboveMax', { max: MAX_FEE_XLM }), true);
    return false;
  }
  if (!Number.isFinite(durationSecs) || durationSecs <= 0) {
    toast(t('create.durationPositive'), true);
    return false;
  }
  if (!beneficiary) {
    toast(t('create.beneficiaryRequired'), true);
    return false;
  }
  if (beneficiary === me.publicKey) {
    toast(t('create.beneficiarySelf'), true);
    return false;
  }
  if (!isValidAddress(beneficiary)) {
    toast(t('create.beneficiaryInvalid'), true);
    return false;
  }
  busy = 'create';
  render();
  try {
    const target = `challenger:${me.publicKey}`;
    const fingerprint = `goal=${goal} stake=${stake} fee=${fee} beneficiary=${beneficiary} pool=${state.poolId}`;
    // An earlier attempt may already have locked the money: let the retry find it instead.
    const retrying = Boolean(activeIdemRecord('create_challenge', target, fingerprint));
    const [balance, friendActive] = deployed() && !retrying
      ? await Promise.all([nativeBalance(me.publicKey), accountActive(beneficiary)])
      : [null, null];
    // An address nobody has funded can't sign the accept, so the stake
    // would just sit locked until the accept window runs out.
    if (friendActive === false) {
      toast(t('create.beneficiaryNotActive'), true);
      return false;
    }
    const spendable = balance === null ? Infinity : Math.max(0, Math.floor(balance - 3)); // account reserve + network fees
    if (stake + fee > spendable) {
      toast(t('create.notEnough', { total: stake + fee, spendable }), true);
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
      label: t('log.createLabel', { goal: goal.slice(0, 42), pool: state.poolId ?? '', stake, fee }),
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
        durationSecs, COMMIT_WINDOW_SECS, REVEAL_WINDOW_SECS, ACCEPT_WINDOW_SECS, OBJECTION_WINDOW_SECS, opts,
      ),
      simulate: () => state.nextLocalId,
    });
    const { value } = res;
    if (deployed() && (value === undefined || !Number.isFinite(Number(value as bigint)))) {
      // Landed on-chain but we couldn't recover the challenge id yet.
      // The confirmed-unsynced record blocks any re-send; retry syncs it.
      throw new IdemPendingError(t('create.landedNoId'));
    }
    // Recovered attempt whose id we already synced locally: don't duplicate.
    if (res.recovered && deployed() && value !== undefined &&
        state.challenges.some((c) => c.id === Number(value as bigint) && !c.example)) {
      state.activeChallengeId = Number(value as bigint);
      markIdemSynced(res.idemKey);
      save();
      toast(t('create.alreadyLive', { id: state.activeChallengeId }));
      return true;
    }
    const id = deployed() ? Number(value as bigint) : state.nextLocalId++;
    const ch: Challenge = {
      id, challenger: me.publicKey, challengerLabel: 'You', beneficiary,
      beneficiaryLabel: beneficiary === state.counterparty ? 'Your friend' : labelFor(beneficiary), goal, stakeXlm: stake, feeXlm: fee,
      deadline: chainNowMs() + durationSecs * 1000,
      code: `POP-${randomCode()}`,
      status: 0, proofHash: '', proofUri: '', jury: [], outcome: 0,
      votes: {}, createdAt: Date.now(),
      poolId: state.poolId ?? undefined,
      commitWindowSecs: COMMIT_WINDOW_SECS, revealWindowSecs: REVEAL_WINDOW_SECS, commitDeadline: null, revealDeadline: null,
      objectionWindowSecs: OBJECTION_WINDOW_SECS, objectionDeadline: null,
      acceptDeadline: chainNowMs() + ACCEPT_WINDOW_SECS * 1000,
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
    toast(res.recovered ? t('create.recovered', { id }) : t('create.created', { id }));
    return true;
  } catch (e) {
    logTx({ label: 'create_challenge', status: 'err', detail: String(e) });
    toast(e instanceof InvokeError && e.code === 'onchain-failed'
      ? t('create.tooMany')
      : humanizeError(e, t('action.create')), true);
    return false;
  } finally {
    busy = '';
    render();
    // Ambiguous failure may still land: keep scanning for it (same
    // recovery as refresh-during-create) instead of waiting for a reload.
    scheduleCreateRecovery();
  }
}

function randomCode(): string {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  return [...crypto.getRandomValues(new Uint8Array(4))].map((b) => alphabet[b % alphabet.length]).join('');
}

async function submitProof(ch: Challenge): Promise<void> {
  if (busy) return;
  const me = accountByKey(ch.challenger);
  if (!me) { toast(t('toast.onlyChallengerProof'), true); return; }
  const photo = pendingPhotoFor === ch.id ? pendingPhoto : '';
  const link = form.proofUri.trim();
  if (!photo && !link) { toast(t('toast.proofRequired'), true); return; }
  if (!photo && !safeHttpUrl(link)) { toast(t('toast.proofLinkInvalid'), true); return; }
  busy = 'proof';
  render();
  try {
    // The photo itself is stored in this browser (and carried in the
    // invite link so the friend sees it on their device); its sha256
    // is anchored on-chain so the photo can't be swapped later.
    // No backend by decision (see README, Honest scope): the photo stays off-chain.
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
    ch.objectionDeadline = chainNowMs() + (ch.objectionWindowSecs ?? OBJECTION_WINDOW_SECS) * 1000;
    save();
    await refreshFromChain(ch); // recovered: chain's proof_uri/hash win
    markIdemSynced(res.idemKey);
    toast(t('toast.proofIn', { window: fmtWindow(ch.objectionWindowSecs ?? OBJECTION_WINDOW_SECS) }));
  } catch (e) {
    logTx({ label: 'submit_proof', status: 'err', detail: String(e) });
    toast(humanizeError(e, t('action.submitProof')), true);
  } finally {
    busy = '';
    render();
  }
}

/** The friend accepts to watch — only then the challenge takes effect. */
async function acceptChallenge(ch: Challenge): Promise<void> {
  if (busy) return;
  const friend = accountByKey(ch.beneficiary);
  if (!friend) { toast(t('toast.onlyFriend'), true); return; }
  busy = 'accept'; render();
  try {
    const res = await runIdempotentTx({
      op: 'accept_challenge', target: `challenge:${ch.id}`,
      fingerprint: `challenge=${ch.id}`,
      label: t('log.acceptLabel', { id: ch.id }),
      checkOnChain: async () => {
        const raw = (await chain.getChallenge(friend.publicKey, ch.id)) as Record<string, unknown>;
        return [6, 1, 2, 3, 4, 5].includes(Number(raw.status)) ? { done: true } : { done: false };
      },
      send: (opts) => chain.acceptChallenge(keypairOf(friend), ch.id, opts),
      simulate: () => undefined,
    });
    ch.status = 6;
    ch.deadline = chainNowMs() + 5 * 60_000; // local estimate; refresh overwrites
    save();
    await refreshFromChain(ch);
    markIdemSynced(res.idemKey);
    toast(t('toast.accepted', { left: fmtCountdown(ch.deadline - chainNowMs()), code: ch.code }));
  } catch (e) {
    logTx({ label: 'accept_challenge', status: 'err', detail: String(e) });
    toast(humanizeError(e, t('action.accept')), true);
  } finally { busy = ''; render(); }
}

async function declineChallenge(ch: Challenge): Promise<void> {
  if (busy) return;
  const friend = accountByKey(ch.beneficiary);
  if (!friend) { toast(t('toast.onlyFriend'), true); return; }
  busy = 'decline'; render();
  try {
    const res = await runIdempotentTx({
      op: 'decline_challenge', target: `challenge:${ch.id}`,
      fingerprint: `challenge=${ch.id}`,
      label: t('log.declineLabel', { id: ch.id }),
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
    toast(t('toast.declined'));
  } catch (e) {
    logTx({ label: 'decline_challenge', status: 'err', detail: String(e) });
    toast(humanizeError(e, t('action.decline')), true);
  } finally { busy = ''; render(); }
}

/** The friend objects — the only way a jury convenes. Loser pays the jury. */
async function objectToProof(ch: Challenge): Promise<void> {
  if (busy) return;
  const friend = accountByKey(ch.beneficiary);
  if (!friend) { toast(t('toast.onlyFriend'), true); return; }
  busy = 'object'; render();
  try {
    const res = await runIdempotentTx({
      op: 'object_to_proof', target: `challenge:${ch.id}`,
      fingerprint: `challenge=${ch.id}`,
      label: t('log.objectLabel', { id: ch.id, fee: ch.feeXlm }),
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
    ch.commitDeadline = chainNowMs() + (ch.commitWindowSecs ?? COMMIT_WINDOW_SECS) * 1000;
    ch.revealDeadline = ch.commitDeadline + (ch.revealWindowSecs ?? REVEAL_WINDOW_SECS) * 1000;
    if (!ch.jury.includes(state.actingJuror)) state.actingJuror = ch.jury[0] ?? '';
    save();
    await refreshFromChain(ch);
    markIdemSynced(res.idemKey);
    toast(t('toast.objected', { jurors: ch.jury.map(labelFor).join(', ') }));
  } catch (e) {
    logTx({ label: 'object_to_proof', status: 'err', detail: String(e) });
    toast(humanizeError(e, t('action.object')), true);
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
 * While the friend has yet to accept, the link is the short v4 form: the
 * long one gets cut by chat apps, and there is no photo to carry yet.
 * Production would use passkeys / real wallets.
 */
function inviteLink(ch: Challenge): string {
  const beneficiaryAccount = accountByKey(ch.beneficiary);
  const exportSecret = canExportInviteSecret(beneficiaryAccount, ch.beneficiary);
  if (ch.status === 0 && exportSecret && beneficiaryAccount) {
    return `${location.origin}${location.pathname}#invite=${shortInvitePayload(CONTRACT_ID, ch.id, beneficiaryAccount.secret)}`;
  }
  const payload: Record<string, unknown> = {
    // v3 binds the link to this contract: after a redeploy, old links are
    // refused on import instead of pointing at a same-numbered challenge
    // on a different contract.
    v: 3, contract: CONTRACT_ID, cid: ch.id,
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
    toast(t('invite.copiedToast'));
  } catch {
    toast(t('invite.copyFailedToast'), true);
  }
  render();
}

/** A link that failed to import opens the paste box, with the reason in it. */
function showInviteProblem(problem: typeof inviteProblem): void {
  inviteProblem = problem;
  pasteInviteOpen = true;
  render();
  // On a phone the box sits below the fold; the toast alone fades in seconds.
  document.getElementById('paste-invite')?.scrollIntoView({ block: 'center' });
}

/**
 * A short invite carries no challenge details: read them from chain before
 * anything is imported. Null when the network does not answer.
 */
async function readInvitedChallenge(reader: string, cid: number): Promise<Record<string, unknown> | null> {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 1000 * attempt));
    try {
      const raw = (await chain.getChallenge(reader, cid)) as Record<string, unknown> | null;
      if (raw && typeof raw === 'object') return raw;
    } catch (e) {
      logTx({ label: `get_challenge(#${cid})`, status: 'err', detail: String(e) });
    }
  }
  return null;
}

/**
 * Import the friend identity + challenge stub from an invite: the #invite=…
 * this page was opened with, or a message pasted into the paste box.
 */
async function importInvite(source = location.hash): Promise<boolean> {
  if (!source.includes('#invite=')) return false;
  try {
    const p = decodeInviteText(source);
    if (!p) throw new Error('no complete invite in the link');
    let clean = sanitizeInvite(p, CONTRACT_ID);
    if (!clean) {
      // A link minted for another contract (or a pre-v3 link with no
      // contract at all) is expired, not merely unreadable — say so, and
      // import nothing: no friend identity, no juror keys, no challenge.
      if (!inviteMatchesContract(p, CONTRACT_ID)) {
        logTx({ label: 'invite import', status: 'err', detail: 'invite link expired: contract mismatch' });
        showInviteProblem('expired');
        return false;
      }
      throw new Error('malformed invite');
    }
    if (p.v === 4) {
      toast(t('pasteInvite.opening'));
      const raw = await readInvitedChallenge(Keypair.fromSecret(String(p.secret)).publicKey(), clean.cid);
      if (!raw) {
        pasteInviteText = source; // "Open invite" retries without going back to the chat
        showInviteProblem('network');
        return false;
      }
      // The key is checked against the on-chain friend just below.
      Object.assign(p, {
        beneficiary: String(raw.beneficiary), challenger: String(raw.challenger),
        poolId: String(raw.pool_id), goal: String(raw.goal),
      });
      clean = sanitizeInvite(p, CONTRACT_ID) ?? clean;
    }
    // Secret invites: the secret must belong to the named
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
        code: '', status: 0, proofHash: '', proofUri: '', jury: [], outcome: 0,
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
      toast(t('invite.mismatchToast'), true);
    } else {
      toast(accountByKey(beneficiary) ? t('invite.welcomeToast') : t('invite.loadedToast'));
    }
    history.replaceState(null, '', location.pathname);
    pasteInviteOpen = false; pasteInviteText = ''; inviteProblem = '';
    return true;
  } catch (e) {
    logTx({ label: 'invite import', status: 'err', detail: String(e) });
    showInviteProblem('unreadable');
    return false;
  }
}

async function openPastedInvite(): Promise<void> {
  if (busy) return;
  if (!pasteInviteText.includes('#invite=')) { showInviteProblem('missing'); return; }
  busy = 'invite'; render();
  let imported = false;
  try {
    imported = await importInvite(pasteInviteText);
  } finally {
    busy = ''; render();
  }
  if (imported) document.getElementById('arena')?.scrollIntoView({ behavior: 'smooth' });
}

function pasteInviteHtml(): string {
  if (!pasteInviteOpen) {
    return `<button class="more-btn" data-action="toggle-paste-invite" aria-expanded="false">${t('pasteInvite.open')}</button>`;
  }
  const problem = inviteProblem === 'missing' ? t('pasteInvite.missing')
    : inviteProblem === 'unreadable' ? t('pasteInvite.unreadable')
    : inviteProblem === 'network' ? t('pasteInvite.network')
    : inviteProblem === 'expired' ? t('invite.expiredToast') : '';
  return `<div class="card paste-invite" id="paste-invite">
    ${problem ? `<p class="paste-problem" role="alert">${problem}</p>` : ''}
    <label for="pasteInvite">${t('pasteInvite.label')}</label>
    <textarea id="pasteInvite" data-field="pasteInvite" rows="3" autocapitalize="off" autocomplete="off" spellcheck="false"
      placeholder="${esc(t('pasteInvite.placeholder'))}" ${busy ? 'disabled' : ''}>${esc(pasteInviteText)}</textarea>
    <div class="paste-actions">
      <button class="btn lime" data-action="open-pasted-invite" ${busy ? 'disabled' : ''}>${busy === 'invite'
        ? `<span class="spin">◌</span> ${t('pasteInvite.opening')}` : t('pasteInvite.submit')}</button>
      <button class="more-btn" data-action="toggle-paste-invite" aria-expanded="true">${t('pasteInvite.close')}</button>
    </div></div>`;
}

class PhotoTooSmallError extends Error {}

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
    if (proofPhotoTooSmall(img.width, img.height)) throw new PhotoTooSmallError();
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
  ctx.fillText(new Date().toLocaleString(dateLocaleTag()), 320, 384);
  ctx.fillText(t('proof.cardFooter'), 320, 424);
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

/** True only when this call actually landed the commit (not a no-op). */
async function commitVote(ch: Challenge, jurorKey: string, vote: boolean): Promise<boolean> {
  const juror = accountByKey(jurorKey);
  if (!juror) { toast(t('toast.notDemoJuror'), true); return false; }
  const existing = ch.votes[jurorKey];
  if (existing?.commitHash && !existing.pending) return false; // already committed — idempotent no-op
  // The contract refuses any commit after the commit deadline. Don't create
  // a local commitment for a vote that can no longer land.
  if (!commitIsOpen(chainNowMs(), ch.commitDeadline)) { toast(t('toast.commitClosed'), true); return false; }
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
    op: 'commit_vote', target: `challenge:${ch.id}:juror:${jurorKey}`,
    fingerprint: `commit=${commitHash}`,
    label: t('log.commitLabel', { name: juror.label, id: ch.id }),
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
  clearVoteSelection(pendingVotes, ch.id, jurorKey);
  save();
  markIdemSynced(res.idemKey);
  return true;
}

async function revealVote(ch: Challenge, jurorKey: string): Promise<void> {
  const juror = accountByKey(jurorKey);
  const rec = ch.votes[jurorKey];
  if (!juror || !rec || rec.vote === undefined || !rec.saltHex) {
    toast(t('toast.revealOtherDevice'), true);
    return;
  }
  const res = await runIdempotentTx({
    op: 'reveal_vote', target: `challenge:${ch.id}:juror:${jurorKey}`,
    fingerprint: `vote=${rec.vote ? 'pass' : 'fail'}`,
    label: t('log.revealLabel', { name: juror.label, id: ch.id, verdict: rec.vote ? 'PASS' : 'FAIL' }),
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
    if (ch.status < 3) ch.status = 3; // final verdict — settleable right away
  }
}

async function settle(ch: Challenge): Promise<void> {
  if (busy) return;
  // Contract settle() is permissionless — anyone may trigger the payout.
  // Sign with any funded account this device holds, so the friend's
  // device (no challenger account) can settle too (round-3 review P0-2).
  const me = fundedAccount();
  if (!me) { toast(t('toast.noSettleAccount'), true); return; }
  if (isTerminal(ch.status)) { toast(t('toast.alreadySettled')); return; }
  busy = 'settle';
  render();
  try {
    let res;
    for (let attempt = 0; ; attempt++) {
      try {
        res = await runIdempotentTx({
      op: 'settle', target: `challenge:${ch.id}`,
      fingerprint: `challenge=${ch.id}`,
      label: `settle(#${ch.id})`,
      checkOnChain: async () => {
        const raw = (await chain.getChallenge(me.publicKey, ch.id)) as Record<string, unknown>;
        return isTerminal(Number(raw.status)) ? { done: true } : { done: false };
      },
      send: (opts) => chain.settle(keypairOf(me), ch.id, opts),
      simulate: () => undefined,
      quietError: (e) => simErrorIs(e, 18, 'TooEarly'), // logged below as "waiting", not as a raw error
        });
        break;
      } catch (e) {
        // TooEarly (#18): browser clock reached the deadline a few seconds
        // before the ledger clock. Nothing was charged (simulation revert);
        // wait and retry instead of surfacing a raw error at 0:00.
        if (simErrorIs(e, 18, 'TooEarly') && attempt < 6) {
          logTx({ label: 'settle', status: 'pend', detail: t('log.settleWait') });
          toast(t('toast.waitingChainClock'));
          render();
          await sleep(5000);
          continue;
        }
        if (simErrorIs(e, 18, 'TooEarly')) logTx({ label: `settle(#${ch.id})`, status: 'err', detail: String(e) });
        throw e;
      }
    }
    if (ch.status === 6 && chainNowMs() > ch.deadline) {
      ch.status = 5; // ExpiredPaid — no proof, stake goes to beneficiary
      ch.outcome = 2;
    } else if (ch.status === 0) {
      ch.status = 7; // never accepted — refunded
    } else if (ch.status === 1) {
      ch.status = 4; // objection window over — default pass
      ch.outcome = 1;
    } else {
      if (ch.status === 2) {
        // Reveal deadline passed with votes unrevealed: revealed votes decide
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
    if (!synced) toast(t('toast.settledRereadFailed'), true);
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
      ? t('toast.neverAccepted')
      : ch.outcome === 1
        ? t('toast.passRefund', { stake: ch.stakeXlm })
        : t('toast.failPayout', { stake: ch.stakeXlm, name: displayLabel(ch.beneficiaryLabel) }));
  } catch (e) {
    logTx({ label: 'settle', status: 'err', detail: String(e) });
    toast(humanizeError(e, t('action.settle')), true);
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
    toast(t('toast.evidenceMissing'), true);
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
          label: t('log.sentinelCheck', { code: String(codeInText), hash: String(hashOk) }),
          status: 'sim', detail: t('log.sentinelLeaning', { verdict: vote ? 'PASS' : 'FAIL' }),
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
    toast(t('toast.allCommitted'));
  } catch (e) {
    logTx({ label: 'autopilot commit', status: 'err', detail: String(e) });
    toast(humanizeError(e, t('action.autoCommit')), true);
  } finally {
    busy = '';
    render();
  }
}

async function autoReveal(ch: Challenge): Promise<void> {
  if (busy) return;
  const committedCount = ch.jury.filter((k) => ch.votes[k]?.commitHash).length;
  if (!revealIsOpen(committedCount, ch.jury.length, chainNowMs(), ch.commitDeadline)) {
    toast(t('toast.revealLocked', { n: ch.jury.length - committedCount }), true);
    return;
  }
  busy = 'autoreveal';
  render();
  try {
    for (const key of ch.jury) {
      // A commit that never confirmed has nothing on chain to reveal.
      if (ch.votes[key]?.saltHex && !ch.votes[key]?.pending && !ch.votes[key]?.revealed) {
        await revealVote(ch, key);
        render();
        await sleep(250);
      }
    }
    if (ch.status === 3) toast(ch.outcome === 1
      ? t('toast.majorityPass')
      : t('toast.majorityFail'));
  } catch (e) {
    logTx({ label: 'autopilot reveal', status: 'err', detail: String(e) });
    toast(humanizeError(e, t('action.autoReveal')), true);
  } finally {
    busy = '';
    render();
  }
}


// ---------------------------------------------------------------------------
// 30-second replay — real historical testnet transactions, zero chain calls.
// Data hardcoded from deployments/testnet.json (challenge #1 pass 2-1 with
// code 8WXV, challenge #2 timeout payout). Judges who don't want to wait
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

const REPLAY_COUNT = 8;

/** Replay copy lives in the message catalogs (replay.N.*); hashes stay here. */
function replaySteps(): ReplayStep[] {
  const step = (n: number, icon: string, color: string, txs: { label: string; hash: string }[]): ReplayStep => ({
    icon, color, txs,
    kicker: t(`replay.${n}.kicker` as MessageKey),
    title: t(`replay.${n}.title` as MessageKey),
    body: t(`replay.${n}.body` as MessageKey),
    chips: t(`replay.${n}.chips` as MessageKey).split('|'),
  });
  const jurorTx = (fn: string, n: number, hash: string) =>
    ({ label: `${fn} · ${t('replay.juror', { n })}`, hash });
  return [
    step(1, '🔥', 'var(--lime)', [
      { label: 'create_challenge #1', hash: 'd67070c06c579bf91f8d7d634397415e61d398623c04786a60a6df30750e3abd' },
      { label: `accept_challenge #1 (${t('role.friendPlain').toLowerCase()})`, hash: '8f0fb6d22edc50055cd7ebb638cb74f4ac833d4407d6eb77276d436563b47f9b' },
    ]),
    step(2, '📸', 'var(--cyan)', [
      { label: 'submit_proof #1', hash: '15598b139ed725efbd2a54245de1c8ac177a31895b7b511c5b0f0a9ccc4755a7' },
    ]),
    step(3, '🙋', 'var(--pink)', [
      { label: 'object_to_proof #1', hash: '8a1091d6c3bbb6038a828f9a6cbf18e10240796aa9bf1ed21506c722e128b0b7' },
    ]),
    step(4, '🔒', 'var(--paper2)', [
      jurorTx('commit_vote', 1, '3e782396bb88e541caf161e5595052390b0a78743c0f13585b3d83fecc7a141f'),
      jurorTx('commit_vote', 2, '66c02ea55661afc1fd8700e7de2c04cb40a8083de2fd0179875562f647ed978f'),
      jurorTx('commit_vote', 3, 'ce92787d8f046fd7294f38f74a7dd793248fed46406ca6f7ffe0f85d7fd3d3d4'),
    ]),
    step(5, '🔓', '#d9d0ff', [
      jurorTx('reveal_vote', 1, '44ece2bd04eaf2d8a9a392d34316a9ebdca15447249768129850c755d172f9d7'),
      jurorTx('reveal_vote', 2, '1a162c34edc649b5c2e5a7374567a2a5f955b7f44397fb0ef72dd9e7898c8387'),
      jurorTx('reveal_vote', 3, '9f826418215e1ab8e7f6ff21dfc956064b63772107e97c9180cb500b4f1c32c9'),
    ]),
    step(6, '🏁', 'var(--lime)', [
      { label: 'settle #1', hash: '1a2fcac737c44a4f11d5c5104fa516643cf90242a49353620ae6cabb8883e483' },
    ]),
    step(7, '⏰', 'var(--paper2)', [
      { label: 'create_challenge #2', hash: '970973a522b707ed56463ddf28ee36fc68e5fef14c91935b4fb6ef580904fc22' },
    ]),
    step(8, '💸', '#ffb3a3', [
      { label: 'settle #2', hash: '6e14be5559ac0bc5f937e092454a8568a0a091ff345a8c15edc4e9890324b816' },
    ]),
  ];
}

const REPLAY_STEP_MS = 3750; // 8 steps ≈ 30 seconds
let replayStep = 0;
let replayPlaying = false;
let replayTimer: number | undefined;

/** The account the current role acts as (wallet chip in the header). */
function roleAccount(): Account | undefined {
  if (state.role === 'friend') return friendAccount() ?? challengerAccount();
  if (state.role === 'juror') return accountByKey(state.actingJuror) ?? jurorAccounts()[0];
  return challengerAccount() ?? friendAccount();
}

function walletChipHtml(): string {
  const acc = roleAccount();
  if (!acc) {
    return `<button class="wallet-chip off" data-action="hero-stake" ${busy ? 'disabled' : ''}>${t('nav.walletNotConnected')}</button>`;
  }
  const cached = balanceCache.get(acc.publicKey);
  if (deployed() && acc.funded && (!cached || Date.now() - cached.at > 20000)) {
    balanceCache.set(acc.publicKey, { amount: cached?.amount ?? null, at: Date.now() });
    void nativeBalance(acc.publicKey).then((amount) => {
      const prev = balanceCache.get(acc.publicKey)?.amount;
      balanceCache.set(acc.publicKey, { amount, at: Date.now() });
      if (amount !== prev) render();
    });
  }
  const bal = cached?.amount;
  const balText = bal === null || bal === undefined ? '…' : `${bal >= 1000 ? Math.round(bal).toLocaleString('en-US') : fmtNum(bal)} XLM`;
  return `<a class="wallet-chip" href="${explorerAccountUrl(acc.publicKey)}" target="_blank" rel="noopener"
    title="${esc(t('nav.walletTitle', { addr: acc.publicKey }))}">👛 ${esc(shortAddr(acc.publicKey))} · ${balText}</a>`;
}

/** 4-step flow: 1 stake, 2 friend accepts, 3 proof, 4 verdict/settle. */
function flowStep(ch: Challenge | undefined): number {
  if (!ch || ch.example) return 1;
  if (ch.status === 0) return 2;
  if (ch.status === 6) return 3;
  return 4;
}

/** Guide line follows the case, not just the role: the static juror text
 *  ("no case open yet") must not survive the court actually opening. */
function roleGuideKey(ch: Challenge | undefined): MessageKey {
  if (state.role === 'juror' && ch && !ch.example && (ch.status === 2 || ch.status === 3)) {
    return 'roleGuide.jurorCourt';
  }
  if (state.role === 'friend' && ch && !ch.example && ch.status === 1) return 'roleGuide.friendProof';
  return `roleGuide.${state.role}` as MessageKey;
}

/** Device clock vs chain clock. Transactions carry a 2-minute validity
 *  window stamped with the device clock, so a slow clock makes every one
 *  of them expire before it lands, and a fast clock shows deadlines as
 *  passed early. We cannot fix the clock; we can say so. */
let deviceClockSkewSecs = 0;
async function checkDeviceClock(): Promise<void> {
  const first = await latestLedgerClock();
  if (!first) return; // offline or network down: nothing to compare against
  let skew = clockSkewSecs(Date.now(), first.closedAtMs);
  if (clockCorrectionMsFor(skew) > 0) {
    // "Device is fast" is also what a stalled RPC looks like. Only believe
    // it if the chain has moved on by the time we look again.
    await sleep(7000);
    const second = await latestLedgerClock();
    if (!second || second.sequence <= first.sequence) return;
    skew = clockSkewSecs(Date.now(), second.closedAtMs);
  }
  const correction = clockCorrectionMsFor(skew);
  const changed = clockSkewProblem(skew) !== clockSkewProblem(deviceClockSkewSecs)
    || correction !== clockCorrectionMsFor(deviceClockSkewSecs);
  deviceClockSkewSecs = skew;
  setClockCorrectionMs(correction);
  if (changed) render();
}
function clockWarningHtml(): string {
  const problem = clockSkewProblem(deviceClockSkewSecs);
  if (!problem) return '';
  const min = Math.max(1, Math.round(Math.abs(deviceClockSkewSecs) / 60));
  return `<p class="clock-warn" role="alert">${t(problem === 'slow' ? 'clock.slow' : 'clock.fast', { min })}</p>`;
}

/** After a role switch, land where that role acts. The arena card can be
 *  several phone screens tall (proof, jury cards, money flow), so when the
 *  role's action control sits below the first screen of the arena, centre
 *  the control itself instead of the top of the card. */
function scrollToRoleAction(): void {
  const arena = document.getElementById('arena');
  const wanted = state.role === 'juror'
    ? ['.vote-row', '[data-action="reveal"]', '[data-action="auto-reveal"]', '#actingJuror']
    : state.role === 'friend' ? ['[data-action="accept"]', '[data-action="object"]'] : [];
  let action: HTMLElement | null = null;
  for (const sel of wanted) {
    action = arena?.querySelector<HTMLElement>(sel) ?? null;
    if (action) break;
  }
  if (arena && action &&
      action.getBoundingClientRect().bottom - arena.getBoundingClientRect().top > window.innerHeight * 0.7) {
    action.scrollIntoView({ behavior: 'smooth', block: 'center' });
    return;
  }
  (state.role === 'challenger' ? document.getElementById('create') : arena)
    ?.scrollIntoView({ behavior: 'smooth' });
}

function flowHtml(): string {
  const ch = activeChallenge();
  const now = flowStep(ch);
  const done = Boolean(ch && !ch.example && isTerminal(ch.status));
  const labels = [1, 2, 3, 4].map((n) => t(`flow.${n}` as MessageKey));
  return `${clockWarningHtml()}<div class="flow-bar" aria-label="${esc(t('flow.now', { n: now }))}">
    <div class="flow-steps">${labels.map((label, i) => `
      <span class="flow-step ${done || i + 1 < now ? 'done' : i + 1 === now ? 'now' : ''}">${done || i + 1 < now ? '✓' : '①②③④'[i]} ${label}</span>`).join('')}
    </div>
    <div class="flow-track"><div style="width:${done ? 100 : now * 25}%"></div></div>
    <p class="role-guide">${t(roleGuideKey(ch))}</p>
  </div>`;
}

function replayStageHtml(): string {
  const step = replaySteps()[replayStep];
  const last = replayStep === REPLAY_COUNT - 1;
  return `
  <div class="replay-stage" style="background:${step.color}">
    <div class="replay-icon">${step.icon}</div>
    <div class="replay-copy">
      <div class="replay-kicker">${esc(step.kicker)} · ${esc(t('replay.stepOf', { n: replayStep + 1, total: REPLAY_COUNT }))}</div>
      <div class="replay-title">${esc(step.title)}</div>
      <p>${esc(step.body)}</p>
      <div class="replay-chips">${step.chips.map((c) => `<span>${esc(c)}</span>`).join('')}</div>
      <div class="replay-txs">${step.txs.map((t) => `
        <a href="${explorerTxUrl(t.hash)}" target="_blank" rel="noopener" title="${esc(t.hash)}">
          ✓ ${esc(t.label)} · <span class="mono">${esc(t.hash.slice(0, 12))}…${esc(t.hash.slice(-6))}</span> ↗</a>`).join('')}
      </div>
    </div>
  </div>
  <div class="replay-progress"><div style="width:${((replayStep + 1) / REPLAY_COUNT) * 100}%"></div></div>
  <div class="replay-controls">
    <button class="btn small" data-action="replay-prev" ${replayStep === 0 ? 'disabled' : ''}>${t('replay.prev')}</button>
    <button class="btn small coral" data-action="replay-toggle">${replayPlaying ? t('replay.pause') : last ? t('replay.watchAgain') : t('replay.play')}</button>
    <button class="btn small" data-action="replay-next" ${last ? 'disabled' : ''}>${t('replay.next')}</button>
    <button class="btn small" data-action="replay-restart">${t('replay.restart')}</button>
    <span class="replay-dots">${Array.from({ length: REPLAY_COUNT }, (_, i) =>
      `<button class="replay-dot ${i === replayStep ? 'now' : i < replayStep ? 'done' : ''}" data-action="replay-goto" data-step="${i}" aria-label="${esc(t('replay.gotoStep', { n: i + 1 }))}"></button>`).join('')}</span>
    ${last ? `<button class="btn small lime" data-action="start-demo" ${busy ? 'disabled' : ''}>${t('tryLive')}</button>` : ''}
  </div>`;
}

function replayHtml(): string {
  // Merged "how it works": the 5 rules are chapters of the 30s replay.
  const chapterStep = [0, 0, 1, 2, 5];
  const chapters = [1, 2, 3, 4, 5].map((n, i) => {
    const active = replayStep >= chapterStep[i] && (i === 4 || replayStep < chapterStep[i + 1] || chapterStep[i + 1] === chapterStep[i]);
    return `<button class="chapter ${active ? 'now' : ''}" data-action="replay-goto" data-step="${chapterStep[i]}"
      title="${esc(t(`how.${n}.body` as MessageKey))}">${n}. ${t(`how.${n}.title` as MessageKey)}</button>`;
  }).join('');
  return `<section class="card replay ${replayOpen ? 'open' : ''}" id="replay">
    <span class="tag coral">${t('replay.tag')}</span>
    <h2>${t('howReplay.title')}</h2>
    <p class="sub">${t('howReplay.sub')}</p>
    <button class="btn only-phone replay-open-btn" data-action="replay-start">${t('hero.howReplayBtn')}</button>
    <div class="replay-body">
      <div class="chapters">${chapters}</div>
      <div id="replay-stage">${replayStageHtml()}</div>
      <ul class="rule-lines">
        <li>${t('howReplay.rule1')}</li><li>${t('howReplay.rule2')}</li><li>${t('howReplay.rule3')}</li>
      </ul>
      <button class="more-btn only-phone" data-action="replay-close">${t('common.showLess')}</button>
    </div>
  </section>`;
}

/** Patch only the replay stage — never clobber the live demo / form focus. */
function paintReplay(): void {
  const el = document.getElementById('replay-stage');
  if (el) el.innerHTML = replayStageHtml();
  document.querySelectorAll<HTMLElement>('.chapter').forEach((chip, i) => {
    const starts = [0, 0, 1, 2, 5];
    chip.classList.toggle('now', replayStep >= starts[i] && (i === 4 || replayStep < starts[i + 1] || starts[i + 1] === starts[i]));
  });
}

function stopReplay(): void {
  replayPlaying = false;
  window.clearInterval(replayTimer);
  replayTimer = undefined;
}

function setReplay(step: number, playing: boolean): void {
  // any use of the replay unfolds it (phones start with it folded)
  replayOpen = true;
  document.getElementById('replay')?.classList.add('open');
  replayStep = Math.max(0, Math.min(REPLAY_COUNT - 1, step));
  replayPlaying = playing;
  window.clearInterval(replayTimer);
  replayTimer = undefined;
  if (replayPlaying) {
    replayTimer = window.setInterval(() => {
      if (replayStep >= REPLAY_COUNT - 1) {
        stopReplay();
      } else {
        replayStep += 1;
        if (replayStep >= REPLAY_COUNT - 1) stopReplay();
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
  if (msLeft <= 0) return t('time.expired');
  const s = Math.floor(msLeft / 1000);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (d > 0) return t('time.daysLeft', { d, h });
  if (h > 0) return t('time.hoursLeft', { h, m });
  return t('time.minLeft', { clock: `${m}:${String(sec).padStart(2, '0')}` });
}

function fmtWindow(secs: number): string {
  if (secs >= 172800) return t('time.days', { n: Math.round(secs / 86400) });
  if (secs >= 86400) return t('time.hours', { n: Math.round(secs / 3600) });
  if (secs >= 3600) return t('time.hours', { n: Math.round(secs / 360) / 10 });
  if (secs >= 60) return t('time.minutes', { n: Math.round(secs / 60) });
  return t('time.seconds', { n: secs });
}

/** While a proof is being confirmed the proof clock stops at 0:00 instead of
 *  reading "expired": the chain has not said so (see proofDeadlineMissed). */
function proofClockLeft(msLeft: number): number {
  return busy === 'proof' ? Math.max(msLeft, 1) : msLeft;
}

/** The proof clock only exists between acceptance and proof. */
function deadlineHtml(ch: Challenge): string {
  if (isTerminal(ch.status)) return t('time.done');
  if (ch.status === 0) return ch.durationSecs
    ? t('time.startsWhenAcceptedFor', { window: fmtWindow(ch.durationSecs) })
    : t('time.startsWhenAccepted');
  if (ch.status !== 6) return t('time.proofIn');
  const left = proofClockLeft(ch.deadline - chainNowMs());
  return `<span class="countdown ${left <= 0 ? 'urgent' : ''}" data-countdown="${ch.deadline}" data-proof-clock>${fmtCountdown(left)}</span>`;
}

function jurorCardHtml(ch: Challenge, key: string): string {
  const acc = accountByKey(key);
  const seed = JUROR_SEEDS.find((s) => s.label === acc?.label);
  const rec = ch.votes[key];
  const kind = acc?.kind ?? 0;
  let cls = '';
  const missed = ch.status === 2 && (!rec?.commitHash || rec.pending) && !commitIsOpen(chainNowMs(), ch.commitDeadline);
  let stateText = t(missed ? 'juror.missedCommit' : 'juror.waitingCommit');
  let stamp = '';
  if (rec?.revealed) {
    cls = rec.vote ? 'revealed-pass' : 'revealed-fail';
    stateText = rec.vote ? t('juror.votedPass') : t('juror.votedFail');
    stamp = `<span class="stamp ${rec.vote ? 'pass' : 'fail'}">${rec.vote ? t('juror.stampPass') : t('juror.stampFail')}</span>`;
  } else if (missed) {
    cls = '';
  } else if (rec?.commitHash && rec.pending) {
    cls = 'committed';
    stateText = t('juror.commitUnconfirmed');
  } else if (rec?.commitHash) {
    cls = 'committed';
    stateText = t('juror.committedBlind');
  }
  const selected = state.actingJuror === key && state.role === 'juror' ? ' selected' : '';
  return `<div class="juror ${cls}${selected}">${stamp}
    <div class="avatar">${seed?.avatar ?? '🧑'}</div>
    <div class="name">${esc(acc?.label ?? shortAddr(key))}</div>
    <span class="kind ${kind === 1 ? 'ai' : 'human'}">${kind === 1 ? t('role.ai') : t('role.human')}</span>
    <div class="small muted" style="margin-top:6px">${t('juror.bondRep', { bond: acc?.stakeXlm ?? '—', rep: acc?.reputation ?? '—' })}</div>
    <div class="vote-state">${stateText}</div>
    ${rec?.commitHash ? `<div class="mono small muted" title="${esc(rec.commitHash)}">${esc(t('juror.commitHash', { hash: rec.commitHash.slice(0, 10) }))}</div>` : ''}
  </div>`;
}

const fmtNum = (n: number): string => (Math.round(n * 100) / 100).toString();

function moneyFlowHtml(ch: Challenge): string {
  // Mirror the contract's settle_decided math exactly: reward pool =
  // the loser's verification-fee deposit + 5% slashes (minority +
  // non-revealing jurors), split equally among majority jurors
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
  // Loser pays the jury: the loser's fee deposit funds the pool (the
  // winner's matching deposit refunds). Both sides posted feeXlm.
  const rewardPool = ch.feeXlm + slashTotal;
  const fmt = fmtNum;
  const perJuror = majorityKeys.length ? rewardPool / majorityKeys.length : 0;
  const breakdown = [
    t('money.breakdownLoser', { amount: fmt(ch.feeXlm) }),
    slashTotal ? t('money.breakdownSlash', { amount: fmt(slashTotal) }) : '',
  ].filter(Boolean).join(' + ');
  const feeNode = splitKnown && majorityKeys.length
    ? `<div class="node"><div class="who">${t('money.poolSplit', { breakdown, n: majorityKeys.length })}</div><div class="amt">${t('money.each', { amount: fmt(perJuror) })}</div></div>`
    : ch.jury.length
      ? `<div class="node"><div class="who">${t('money.poolUnknown')}</div><div class="amt">${t('money.paidOnChain')}</div></div>`
      : '';
  const kind = settlementKind({ status: ch.status, outcome: ch.outcome, juryCount: ch.jury.length, localRevealed: revealedCount });
  if (kind === 'expired') {
    return `<div class="verdict fail">${t('money.expiredTitle')}</div>
      <div class="flow">
        <div class="node"><div class="who">${t('money.escrow')}</div><div class="amt">${ch.stakeXlm} XLM</div></div>
        <div class="arrow">→</div>
        <div class="node" style="background:#ffb3a3"><div class="who">${t('money.paidTo', { name: esc(displayLabel(ch.beneficiaryLabel)) })}</div><div class="amt">+${ch.stakeXlm} XLM</div></div>
        <div class="node"><div class="who">${t('money.feeRefunded')}</div><div class="amt">+${fmt(ch.feeXlm)} XLM</div></div>
      </div>
      <p class="small muted">${t('money.expiredSub', { fee: fmt(ch.feeXlm) })}</p>`;
  }
  if (kind === 'declined') {
    return `<div class="verdict pass">${t('money.declinedTitle')}</div>
      <div class="flow"><div class="node" style="background:var(--lime)"><div class="who">${t('money.backToStakeFee', { name: esc(displayLabel(ch.challengerLabel)) })}</div><div class="amt">+${fmt(ch.stakeXlm + ch.feeXlm)} XLM</div></div></div>
      <p class="small muted">${watching(ch) ? t('money.declinedSubYou') : t('money.declinedSubFriend')}</p>`;
  }
  if (kind === 'default-pass') {
    return `<div class="verdict pass">${t('money.defaultPassTitle')}</div>
      <div class="flow"><div class="node" style="background:var(--lime)"><div class="who">${t('money.backToStakeFee', { name: esc(displayLabel(ch.challengerLabel)) })}</div><div class="amt">+${fmt(ch.stakeXlm + ch.feeXlm)} XLM</div></div></div>
      <p class="small muted">${watching(ch) ? t('money.defaultPassSubYou') : t('money.defaultPassSubFriend')}</p>`;
  }
  if (kind === 'pass-votes-unknown' && votesKnown) {
    return `<div class="verdict pass">${t('money.noVotesTitle')}</div>
      <div class="flow">
        <div class="node"><div class="who">${t('money.escrow')}</div><div class="amt">${ch.stakeXlm} XLM</div></div>
        <div class="arrow">→</div>
        <div class="node" style="background:var(--lime)"><div class="who">${slashTotal
          ? t('money.backToStakeFeeSlash', { name: esc(displayLabel(ch.challengerLabel)) })
          : t('money.backToStakeFeeNoSlash', { name: esc(displayLabel(ch.challengerLabel)) })}</div><div class="amt">+${fmt(ch.stakeXlm + ch.feeXlm + slashTotal)} XLM</div></div>
      </div>
      <p class="small muted">${t('money.noVotesSub')}</p>`;
  }
  if (kind === 'pass-votes-unknown') {
    return `<div class="verdict pass">${t('money.passTitle')}</div>
      <div class="flow">
        <div class="node"><div class="who">${t('money.escrow')}</div><div class="amt">${ch.stakeXlm} XLM</div></div>
        <div class="arrow">→</div>
        <div class="node" style="background:var(--lime)"><div class="who">${t('money.backToStakeFee', { name: esc(displayLabel(ch.challengerLabel)) })}</div><div class="amt">+${fmt(ch.stakeXlm + ch.feeXlm)} XLM</div></div>
        ${feeNode}
      </div>
      <p class="small muted">${t('money.passUnknownSub')}</p>`;
  }
  if (kind === 'pass') {
    return `<div class="verdict pass">${t('money.passTitle')}</div>
      <div class="flow">
        <div class="node"><div class="who">${t('money.escrow')}</div><div class="amt">${ch.stakeXlm} XLM</div></div>
        <div class="arrow">→</div>
        <div class="node" style="background:var(--lime)"><div class="who">${t('money.backTo', { name: esc(displayLabel(ch.challengerLabel)) })}</div><div class="amt">+${ch.stakeXlm} XLM</div></div>
        ${feeNode}
      </div>
      <p class="small muted">${t('money.passSub', {
        breakdown: splitKnown ? t('money.breakdownParen', { breakdown }) : '' })}</p>`;
  }
  return `<div class="verdict fail">${t('money.failTitle')}</div>
    <div class="flow">
      <div class="node"><div class="who">${t('money.escrow')}</div><div class="amt">${ch.stakeXlm} XLM</div></div>
      <div class="arrow">→</div>
      <div class="node" style="background:#ffb3a3"><div class="who">${t('money.paidTo', { name: esc(displayLabel(ch.beneficiaryLabel)) })}</div><div class="amt">+${ch.stakeXlm} XLM</div></div>
      ${feeNode}
    </div>
    <p class="small muted">${t('money.failSub', { name: esc(displayLabel(ch.beneficiaryLabel)),
      breakdown: splitKnown ? t('money.breakdownParen', { breakdown }) : '' })}</p>`;
}

function proofHtml(ch: Challenge): string {
  if (!ch.proofHash || /^0+$/.test(ch.proofHash)) return '';
  const photo = safePhoto(ch.proofPhoto);
  const link = isPhotoProof(ch) ? '' : ch.proofUri;
  const evidence = photo
    ? `<img src="${esc(photo)}" alt="${esc(t('proofBox.photoAlt'))}" style="max-width:100%;border:3px solid var(--ink);border-radius:12px;margin:8px 0" />`
    : link
      ? safeHttpUrl(link)
        ? `<p>${t('proofBox.openLink', { url: esc(safeHttpUrl(link)), link: esc(link) })}</p>`
        : `<p class="mono small" style="word-break:break-all">${t('proofBox.linkUnopenable', { link: esc(link) })}</p>`
      : `<p class="hint" style="color:#b00020;font-weight:700">${t('proofBox.photoMissing', {
          who: esc(accountByKey(ch.challenger) ? t('proofBox.theChallenger') : displayLabel(ch.challengerLabel)) })}</p>`;
  return `<div class="proof-box"><h3>${t('proofBox.title')}</h3>${evidence}
    ${ch.proofText ? `<p class="sub">“${esc(ch.proofText)}”</p>` : ''}
    <p class="mono small">sha256 ${esc(ch.proofHash.slice(0, 32))}…<br/>
    <span class="muted">${t('proofBox.anchored', { code: esc(ch.code) })}</span></p>
    ${ch.photoHashOk === true ? `<p class="hint">${t('proofBox.hashOk')}</p>` : ''}
    ${ch.photoHashOk === false ? `<p class="hint" style="color:#b00020;font-weight:700">${t('proofBox.hashBad')}</p>` : ''}
    </div>`;
}

function inviteHtml(ch: Challenge): string {
  const link = inviteLink(ch);
  if (ch.invited && accountByKey(ch.beneficiary)) return '';
  const pitch = ch.status === 0 ? t('invite.pitchNew') : t('invite.pitchUpdated');
  return `<div class="invite-box" style="margin-top:14px">
    <p class="hint">${pitch} ${canExportInviteSecret(accountByKey(ch.beneficiary), ch.beneficiary)
      ? t(ch.status === 0 ? 'invite.demoKeysShort' : 'invite.demoKeys') : t('invite.noKeys')}</p>
    <div style="display:flex;gap:10px;flex-wrap:wrap;align-items:center">
      <button class="btn small lime" data-action="copy-invite">${ch.status === 0 ? t('invite.copyNew') : t('invite.copyUpdated')}</button>
      <input readonly value="${esc(link)}" style="flex:1;min-width:220px;font-size:.72rem" onclick="this.select()" />
    </div></div>`;
}

function activeChallengeHtml(): string {
  const ch = activeChallenge();
  if (!ch) {
    // Once the demo is set up the right column (accounts + receipts) is
    // much taller than this card, so on wide screens the empty arena grows
    // to fill the column and carries a "what happens next" guide.
    const guide = state.accounts.length ? `<div class="arena-guide">
        <h3>${t('arena.guideTitle')}</h3>
        <ol class="guide-steps">${[1, 2, 3, 4].map((n) => `
          <li><span class="n">${'①②③④'[n - 1]}</span><span>${t(`arena.guide.${n}` as MessageKey)}</span></li>`).join('')}
        </ol>
        <button class="btn" data-action="replay-start" style="margin-top:16px">${t('hero.howReplayBtn')}</button>
      </div>` : '';
    return `<div class="card arena-empty" id="arena"><span class="tag">${t('arena.tag')}</span>
      <h2>${t('arena.noChallenge')}</h2>
      <p class="sub">${t('arena.noChallengeSub')}</p>
      <div class="empty">${state.role === 'friend' ? t('arena.emptyFriend')
        : state.role === 'juror' ? t('arena.emptyJuror') : t('arena.createToEnter')}</div>${guide}</div>`;
  }
  const now = chainNowMs();
  // a proof sent just before 0:00 may still be confirming: not expired until the chain answers
  const expired = now > ch.deadline && !(ch.status === 6 && busy === 'proof');
  const mine = Boolean(accountByKey(ch.challenger)); // this device can act as the challenger
  const watcher = watching(ch);
  const committed = ch.jury.filter((k) => ch.votes[k]?.commitHash && !ch.votes[k]?.pending).length;
  const revealed = ch.jury.filter((k) => ch.votes[k]?.revealed).length;
  const acting = state.actingJuror;
  const actingRec = acting ? ch.votes[acting] : undefined;
  const captionHasCode = form.proofCaption.toUpperCase().includes(ch.code.toUpperCase());

  let actionHtml = '';
  if (ch.example) {
    actionHtml = `<p class="hint">${t('arena.exampleHint')}</p>`;
  } else if (ch.status === 0) {
    const acceptExpired = Boolean(ch.acceptDeadline && now > ch.acceptDeadline);
    actionHtml = `
      <h3>${watcher ? t('accept.titleWatcher') : t('accept.titleWaiting')}</h3>
      <p class="sub">${watcher
        ? t('accept.subWatcher', { stake: ch.stakeXlm })
        : t('accept.subWaiting', { friend: esc(displayLabel(ch.beneficiaryLabel)) })}
      ${acceptExpired ? t('accept.windowClosed')
        : t(watcher ? 'accept.countdownYou' : 'accept.countdownThey', {
            deadline: ch.acceptDeadline ?? 0, left: fmtCountdown((ch.acceptDeadline ?? now) - now) })}</p>
      <div style="display:flex;gap:12px;flex-wrap:wrap">
        <button class="btn lime big" data-action="accept" ${busy || acceptExpired ? 'disabled' : ''}>${busy === 'accept' ? `<span class="spin">◌</span> ${t('accept.accepting')}` : watcher ? t('accept.acceptWatcher') : t('accept.acceptFriend')}</button>
        <button class="btn big" data-action="decline" ${busy ? 'disabled' : ''}>${watcher ? t('accept.declineWatcher') : t('accept.declineFriend')}</button>
        ${acceptExpired ? `<button class="btn coral big" data-action="settle" ${busy ? 'disabled' : ''}>${t('accept.settleRefund')}</button>` : ''}
      </div>
      <div class="hint" style="border:2px dashed var(--ink);border-radius:12px;padding:10px 12px;margin:10px 0">
        ${t('accept.terms', { stake: ch.stakeXlm, fee: ch.feeXlm,
          window: fmtWindow(ch.objectionWindowSecs ?? OBJECTION_WINDOW_SECS) })}
      </div>
      ${watcher ? '' : `<p class="hint">${accountByKey(ch.beneficiary)
        ? t('accept.sameDeviceHint') : t('accept.notDemoHint')}</p>`}
      <p class="hint">${t('accept.waitingNext')}</p>
      ${inviteHtml(ch)}`;
  } else if (ch.status === 6 && !expired && (!mine || (ch.invited && watcher))) {
    actionHtml = `
      <h3>${t('watch.title')}</h3>
      <p class="sub">${t('watch.sub', { code: esc(ch.code),
        challenger: esc(displayLabel(ch.challengerLabel)), stake: ch.stakeXlm })}</p>`;
  } else if (ch.status === 6 && !expired) {
    actionHtml = `
      <div class="code-box">
        <div class="label">${t('proof.codeLabel')}</div>
        <div class="code">${esc(ch.code)}</div>
        <div class="why">${t('proof.codeWhy')}</div>
      </div>
      <label for="proofPhoto">${t('proof.photoLabel')}</label>
      <input id="proofPhoto" type="file" accept="image/*" data-field="proofPhotoFile" />
      ${pendingPhoto ? `<img src="${pendingPhoto}" alt="${esc(t('proof.photoAlt'))}" style="max-width:100%;border:3px solid var(--ink);border-radius:12px;margin:8px 0" />` : ''}
      <div style="display:flex;gap:10px;flex-wrap:wrap;margin:8px 0">
        <button class="btn small" data-action="demo-photo">${t('proof.demoCardBtn')}</button>
      </div>
      <label for="proofCaption">${t('proof.captionLabel')}</label>
      <input id="proofCaption" data-field="proofCaption" type="text" placeholder="${esc(t('proof.captionPlaceholder', { code: ch.code }))}" value="${esc(form.proofCaption)}" />
      <p class="hint" id="caption-check">${form.proofCaption
        ? captionHasCode ? t('proof.captionOk') : t('proof.captionMissing', { code: esc(ch.code) })
        : t('proof.captionHint')}</p>
      <label for="proofUri">${t('proof.linkLabel')}</label>
      <input id="proofUri" data-field="proofUri" type="url" placeholder="${esc(t('proof.linkPlaceholder'))}" value="${esc(form.proofUri)}" />
      <div style="margin-top:16px;display:flex;gap:12px;flex-wrap:wrap">
        <button class="btn lime big" data-action="submit-proof" ${busy ? 'disabled' : ''}>${busy === 'proof' ? `<span class="spin">◌</span> ${t('proof.anchoring')}` : t('proof.submit')}</button>
      </div>`;
  } else if (ch.status === 6 && expired) {
    actionHtml = `<div class="verdict fail">${t('expired.title')}</div>
      <p class="sub">${watcher ? t('expired.subYou') : t('expired.subFriend')}</p>
      <button class="btn coral big" data-action="settle" ${busy ? 'disabled' : ''}>${busy === 'settle' ? `<span class="spin">◌</span> ${t('common.settling')}` : t('expired.settle')}</button>`;
  } else if (ch.status === 1) {
    const objExpired = Boolean(ch.objectionDeadline && now > ch.objectionDeadline);
    actionHtml = `
      ${proofHtml(ch)}
      <h3>${objExpired ? t('object.titlePassed') : watcher ? t('object.titleWatcher') : t('object.titleWaiting')}</h3>
      <p class="sub">${objExpired ? t('object.subPassed')
        : t(watcher ? 'object.subWatcher' : 'object.subWaiting', {
            deadline: ch.objectionDeadline ?? 0,
            left: fmtCountdown((ch.objectionDeadline ?? now) - now), fee: ch.feeXlm })}</p>
      <div style="display:flex;gap:12px;flex-wrap:wrap">
        ${objExpired
          ? `<button class="btn lime big" data-action="settle" ${busy ? 'disabled' : ''}>${busy === 'settle' ? `<span class="spin">◌</span> ${t('common.settling')}` : t('object.settleRefund')}</button>`
          : `<button class="btn coral big" data-action="object" ${busy ? 'disabled' : ''}>${busy === 'object' ? `<span class="spin">◌</span> ${t('object.objecting')}` : watcher ? t('object.objectWatcher') : t('object.objectFriend')}</button>`}
      </div>
      ${objExpired ? '' : `<p class="hint">${t('object.waitingNext')}</p>`}
      ${inviteHtml(ch)}`;
  } else if (ch.status === 2) {
    const jurySize = ch.jury.length;
    const allCommitted = jurySize > 0 && committed === jurySize;
    const revealOpen = revealIsOpen(committed, jurySize, now, ch.commitDeadline);
    const commitOpen = commitIsOpen(now, ch.commitDeadline);
    const voteExpired = Boolean(ch.revealDeadline && now > ch.revealDeadline);
    const phaseDeadline = revealOpen ? ch.revealDeadline : ch.commitDeadline;
    const votableHere = ch.jury.some((k) => accountByKey(k) && (!ch.votes[k]?.commitHash || ch.votes[k]?.pending));
    const revealableHere = ch.jury.some((k) => ch.votes[k]?.saltHex && !ch.votes[k]?.pending && !ch.votes[k]?.revealed);
    const majorityNeeded = Math.floor(jurySize / 2) + 1;
    // A friend who joined by the short link holds no demo juror keys.
    const jurorsHere = ch.jury.some((k) => accountByKey(k));
    // This identity's own uncommitted pick (null = not picked yet).
    const pendingVote = getVoteSelection(pendingVotes, ch.id, acting);
    actionHtml = `
      <h3>${t('jury.title')}</h3>
      <div class="jury-row">${ch.jury.map((k) => jurorCardHtml(ch, k)).join('')}</div>
      ${phaseDeadline ? `<p class="hint">${t(revealOpen ? 'jury.revealDeadline' : 'jury.commitDeadline', {
        urgent: voteExpired ? 'urgent' : '', deadline: phaseDeadline,
        left: fmtCountdown(phaseDeadline - now) })}</p>` : ''}
      ${voteExpired && revealed < jurySize ? `
        <div class="verdict fail">${t('jury.deadlinePassed')}</div>
        <p class="sub">${t('jury.deadlinePassedSub', { revealed, total: jurySize })}</p>
        <button class="btn coral big" data-action="settle" ${busy ? 'disabled' : ''}>${busy === 'settle' ? `<span class="spin">◌</span> ${t('common.settling')}` : t('jury.settleRevealed')}</button>`
      : !jurorsHere ? `<p class="sub">${t('jury.elsewhere')}</p>`
      : state.role === 'juror' ? `
        <label for="actingJuror">${t('jury.votingAs')}</label>
        <select id="actingJuror" data-field="actingJuror">
          ${ch.jury.map((k) => `<option value="${esc(k)}" ${k === acting ? 'selected' : ''}>${esc(labelFor(k))}${accountByKey(k)?.kind === 1 ? t('jury.aiSuffix') : ''}</option>`).join('')}
        </select>
        ${(!actingRec?.commitHash || actingRec.pending) && !commitOpen ? `
          <p class="sub" style="margin-top:12px">${t('jury.commitClosed', { name: esc(labelFor(acting)) })}</p>`
        : !actingRec?.commitHash ? `
          ${pickNextJurorFor === acting && pendingVote === null && busy !== 'commit'
            ? `<p class="hint" role="status" style="margin-top:12px">${t('jury.pickNext', { name: esc(labelFor(acting)) })}</p>` : ''}
          <div class="vote-row">
            <button class="vote-btn pass ${pendingVote === true ? 'picked' : ''}" data-action="pick-vote" data-vote="pass" aria-pressed="${pendingVote === true}" ${busy ? 'disabled' : ''}>${pendingVote === true ? `<span class="picked-mark">${t('jury.picked')}</span>` : ''}${t('jury.pickPass')}</button>
            <button class="vote-btn fail ${pendingVote === false ? 'picked' : ''}" data-action="pick-vote" data-vote="fail" aria-pressed="${pendingVote === false}" ${busy ? 'disabled' : ''}>${pendingVote === false ? `<span class="picked-mark">${t('jury.picked')}</span>` : ''}${t('jury.pickFail')}</button>
          </div>
          <button class="btn ink" data-action="commit" ${busy || pendingVote === null ? 'disabled' : ''}>${busy === 'commit' ? `<span class="spin">◌</span> ${t('jury.submitting')}` : pendingVote === null ? t('jury.pickFirst') : t('jury.commit')}</button>
          <p class="hint">${t('jury.commitHint')}</p>`
        : actingRec.pending ? `
          <p class="sub" style="margin-top:12px">${t('jury.commitPending', { name: esc(labelFor(acting)) })}</p>
          <button class="btn ink" data-action="commit" ${busy ? 'disabled' : ''}>${busy === 'commit' ? `<span class="spin">◌</span> ${t('jury.submitting')}` : t('jury.commitRetry')}</button>`
 : !actingRec.revealed && !actingRec.saltHex ? `
          <p class="sub" style="margin-top:12px">${t('jury.otherDeviceReveal', { name: esc(labelFor(acting)) })}</p>`
        : !actingRec.revealed ? `
          <p class="sub" style="margin-top:12px">${allCommitted
            ? t('jury.committedAllIn', { name: esc(labelFor(acting)) })
            : !commitOpen ? t('jury.committedDeadlineOpen', { name: esc(labelFor(acting)), n: jurySize - committed })
            : t('jury.committedWaiting', { name: esc(labelFor(acting)), n: jurySize - committed })}</p>
          <button class="btn lime" data-action="reveal" ${busy || !revealOpen ? 'disabled' : ''}>${revealOpen ? t('jury.revealMine') : t('jury.revealLockedBtn')}</button>`
        : `<p class="sub" style="margin-top:12px">${t('jury.revealedCount', { revealed, total: jurySize })}</p>`}
      ` : `
        <p class="sub">${t('jury.blindSub', { total: jurySize })}</p>
        <button class="btn" data-action="role-juror">${t('jury.switchView')}</button>`}
      ${voteExpired ? '' : `<div style="margin-top:18px;display:flex;gap:10px;flex-wrap:wrap">
        ${committed < jurySize && votableHere && commitOpen ? `<button class="btn small" data-action="auto-commit" ${busy ? 'disabled' : ''}>${t('jury.autoCommit')}</button>` : ''}
        ${revealableHere && revealOpen ? `<button class="btn small lime" data-action="auto-reveal" ${busy ? 'disabled' : ''}>${t('jury.autoReveal')}</button>` : ''}
      </div>
      ${!allCommitted && !votableHere ? `<p class="hint">${t('jury.remainingElsewhere', { n: jurySize - committed })}</p>` : ''}
      ${allCommitted && !revealableHere && revealed < jurySize ? `<p class="hint">${t('jury.hiddenElsewhere', { n: jurySize - revealed })}</p>` : ''}`}
      <p class="hint">${t('jury.progress', { committed, revealed, total: jurySize, needed: majorityNeeded })}</p>
      ${inviteHtml(ch)}`;
  } else if (ch.status === 3) {
    // The 3 jurors' verdict is final — no second round, settle right away.
    actionHtml = `
      <h3>${t('decided.title')}</h3>
      <div class="jury-row">${ch.jury.map((k) => jurorCardHtml(ch, k)).join('')}</div>
      <div class="verdict ${ch.outcome === 1 ? 'pass' : 'fail'}">${ch.outcome === 1 ? t('decided.majorityPass') : t('decided.majorityFail')}</div>
      <div style="display:flex;gap:12px;flex-wrap:wrap">
        <button class="btn ${ch.outcome === 1 ? 'lime' : 'coral'} big" data-action="settle" ${busy ? 'disabled' : ''}>${busy === 'settle' ? `<span class="spin">◌</span> ${t('common.settling')}` : t('decided.settle')}</button>
      </div>
      <p class="hint">${t('decided.hintFinal')}</p>`;
  } else if (isTerminal(ch.status)) {
    actionHtml = `
      ${ch.jury.length ? `<div class="jury-row">${ch.jury.map((k) => jurorCardHtml(ch, k)).join('')}</div>` : ''}
      ${moneyFlowHtml(ch)}
      <button class="btn lime" data-action="scroll-create">${t('terminal.newChallenge')}</button>`;
  }

  // An invited friend came here to decide: put the decision above the details.
  const actionFirst = watcher && (ch.status === 0 || ch.status === 1);
  return `<div class="card" id="arena">
    <span class="tag coral">${t('arena.tag')}</span>
    <div class="ch-head">
      <div>
        <div class="mono small muted">${esc(t('arena.challengeMeta', {
          id: ch.id, example: ch.example ? t('arena.exampleMeta') : '' }))}</div>
        <div class="ch-goal">${esc(displayGoal(ch))}</div>
      </div>
      <span class="status ${STATUS_CLASS[ch.status]}">${statusLabel(ch.status)}</span>
    </div>
    ${actionFirst ? actionHtml : ''}
    <div class="kv">
      <div class="cell"><div class="k">${t('arena.stake')}</div><div class="v">${ch.stakeXlm} XLM</div></div>
      <div class="cell"><div class="k">${t('arena.feeDeposit')}</div><div class="v">${ch.feeXlm} XLM</div></div>
      <div class="cell"><div class="k">${t('arena.deadline')}</div><div class="v">${deadlineHtml(ch)}</div></div>
      <div class="cell"><div class="k">${t('arena.friendWatching')}</div><div class="v" style="font-size:.95rem">${esc(displayLabel(ch.beneficiaryLabel))}</div></div>
      <div class="cell"><div class="k">${t('arena.challenger')}</div><div class="v mono">${esc(shortAddr(ch.challenger))}</div></div>
      <div class="cell"><div class="k">${t('arena.proofCode')}</div><div class="v mono">${esc(ch.code)}</div></div>
      ${ch.status === 2 && (ch.commitDeadline || ch.revealDeadline) ? `<div class="cell"><div class="k">${t(revealIsOpen(ch.jury.filter((k) => ch.votes[k]?.commitHash).length, ch.jury.length, now, ch.commitDeadline) ? 'arena.revealDeadline' : 'arena.commitDeadline')}</div><div class="v countdown ${ch.revealDeadline && now > ch.revealDeadline ? 'urgent' : ''}" data-countdown="${revealIsOpen(ch.jury.filter((k) => ch.votes[k]?.commitHash).length, ch.jury.length, now, ch.commitDeadline) ? ch.revealDeadline : ch.commitDeadline}">${fmtCountdown(((revealIsOpen(ch.jury.filter((k) => ch.votes[k]?.commitHash).length, ch.jury.length, now, ch.commitDeadline) ? ch.revealDeadline : ch.commitDeadline) ?? now) - now)}</div></div>` : ''}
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
  const presets = [1, 2, 3, 4, 5, 6].map((n) => t(`preset.${n}` as MessageKey));
  return `<div class="card" id="create">
    <span class="tag lime">${t('create.tag')}</span>
    <h2>${t('create.title')}</h2>
    <p class="sub only-wide">${t('create.sub')}</p>
    <p class="sub only-phone">${t('create.subShort')}
      <button class="linkish" data-action="toggle-create-more" aria-expanded="${showCreateMore}">${showCreateMore ? t('common.showLess') : t('common.details')}</button></p>
    ${showCreateMore ? `<p class="sub small only-phone">${t('create.sub')}</p>` : ''}
    <label for="goal">${t('create.goal')}</label>
    <input id="goal" data-field="goal" type="text" value="${esc(form.goal)}" maxlength="120" />
    <div class="preset-row">${presets.map((p) => `<button class="preset" data-action="preset" data-goal="${esc(p)}">${esc(p)}</button>`).join('')}</div>
    <div class="form-row">
      <div><label for="stake">${t('create.stake')}</label>
        <input id="stake" data-field="stake" type="number" min="1" step="1" value="${esc(form.stake)}" /></div>
      <div><label for="fee">${t('create.fee')}</label>
        <input id="fee" data-field="fee" type="number" min="${MIN_FEE_XLM}" step="0.5" value="${esc(form.fee)}" />
        <p class="hint">${t('create.feeHint', { min: MIN_FEE_XLM })}</p></div>
      <div><label for="duration">${t('create.duration')}</label>
        <select id="duration" data-field="durationMin">
          ${['2', '5', '10', '60', '1440', '10080']
            .map((v) => `<option value="${v}" ${form.durationMin === v ? 'selected' : ''}>${t(`create.duration.${v}` as MessageKey)}</option>`).join('')}
        </select></div>
    </div>
    <label for="beneficiary">${t('create.beneficiary')}</label>
    <input id="beneficiary" data-field="beneficiary" type="text" placeholder="${esc(t('create.beneficiaryPlaceholder'))}" value="${esc(form.beneficiary)}" />
    <p class="hint">${t('create.beneficiaryHint')}${state.counterparty && !challengerAccount() ? t('create.beneficiaryHintInvited') : ''}</p>
    <div style="margin-top:18px;display:flex;gap:12px;flex-wrap:wrap">
      <button class="btn coral big" data-action="create" ${busy || !ready ? 'disabled' : ''}>
        ${busy === 'create' ? `<span class="spin">◌</span> ${t('create.locking')}` : t('create.lockNext')}</button>
      <button class="btn" data-action="timeout-demo" ${busy || !ready ? 'disabled' : ''}>${t('create.timeoutDemo')}</button>
    </div>
    ${busy === 'create' ? `<p class="hint" role="status" style="margin-top:10px"><span class="spin">◌</span> ${t('create.waiting')}</p>` : ''}
    ${unresolvedCreateGoal() ? `<p class="hint" role="status" style="margin-top:10px"><span class="spin">◌</span> ${t('create.checkingPrev', { goal: esc(unresolvedCreateGoal()) })}</p>` : ''}
    ${ready ? '' : `<p class="hint" style="margin-top:10px">${busy === 'demo'
      ? `<span class="spin">◌</span> ${t('create.hintSetupRunning')}`
      : state.accounts.length ? t('create.hintFinishSetup') : t('create.hintStartDemo')}</p>`}
  </div>`;
}

function accountsCardHtml(): string {
  if (!state.accounts.length) {
    return `<div class="card"><span class="tag">${t('accounts.noWalletTag')}</span>
      <h2>${t('accounts.oneClick')}</h2>
      <p class="sub">${t('accounts.oneClickSub')}</p>
      <button class="btn lime big" data-action="start-demo" ${busy ? 'disabled' : ''}>${busy === 'demo' ? `<span class="spin">◌</span> ${esc(demoStep || t('tryLive.settingUp'))}` : t('accounts.startBtn')}</button>
      ${demoStep ? `<p class="hint" style="margin-top:10px"><span class="spin">◌</span> ${esc(demoStep)}</p>` : ''}
      ${demoError ? `<p class="hint" style="margin-top:10px;color:var(--coral);font-weight:700">⚠️ ${esc(demoError)}</p>
      <button class="btn coral" data-action="start-demo" ${busy ? 'disabled' : ''} style="margin-top:8px">${t('accounts.retryBtn')}</button>` : ''}
      <p class="hint" style="margin-top:12px">${t('accounts.keysHint')}</p>
    </div>`;
  }
  const rows = (showAllAccounts ? state.accounts : state.accounts.slice(0, 4)).map((a) => {
    const seed = JUROR_SEEDS.find((s) => s.label === a.label);
    return `<div class="entry acct-row">
      <span>${a.role === 'challenger' ? '🙋' : a.role === 'friend' ? '👀' : seed?.avatar ?? '🧑'} <b>${esc(displayLabel(a.label))}</b>
        <span class="kind ${a.kind === 1 ? 'ai' : 'human'}" style="font-family:var(--font-mono);font-size:.75rem;font-weight:700;border:2px solid var(--ink);border-radius:999px;padding:1px 7px;white-space:nowrap;display:inline-block;${a.kind === 1 ? 'background:var(--violet);color:#fff' : 'background:var(--cyan)'}">${a.role === 'challenger' ? t('role.challengerPlain') : a.role === 'friend' ? t('role.friendPlain') : a.kind === 1 ? t('role.aiAgent') : t('role.humanJuror')}</span></span>
      <span class="mono small"><a href="${explorerAccountUrl(a.publicKey)}" target="_blank" rel="noopener" title="${esc(a.publicKey)}">${shortAddr(a.publicKey)}</a>
      ${a.funded ? t('accounts.funded') : t('accounts.notFunded')}${a.role === 'juror' ? `${t('accounts.bondRep', { bond: a.stakeXlm, rep: a.reputation })}${a.registered ? t('accounts.inPool') : t('accounts.notRegistered')}` : ''}</span>
    </div>`;
  }).join('');
  const ready = demoReady();
  const poolLine = state.poolId ? t('accounts.poolLine', { pool: esc(state.poolId) }) : '';
  const setupLine = ready
    ? t('accounts.setupDone', { accounts: state.accounts.length, jurors: jurorAccounts().length })
    : t('accounts.setupProgress', {
        funded: state.accounts.filter((a) => a.funded).length, accounts: state.accounts.length,
        registered: jurorAccounts().filter((j) => j.registered).length, jurors: jurorAccounts().length });
  return `<div class="card"><span class="tag lime">${t('accounts.castTag')}</span>
    <h2>${t('accounts.castTitle')}</h2>
    <p class="sub small only-wide">${t('accounts.castSub')}
    ${poolLine}
    ${setupLine}</p>
    <p class="sub small only-phone">${setupLine.replace(/^<br\s*\/?>/, '')}
      <button class="linkish" data-action="toggle-cast-more" aria-expanded="${showCastMore}">${showCastMore ? t('common.showLess') : t('common.details')}</button></p>
    ${showCastMore ? `<p class="sub small only-phone">${t('accounts.castSub')}${poolLine}</p>` : ''}
    ${rows}
    ${state.accounts.length > 4 ? `<button class="more-btn" data-action="toggle-accounts">${showAllAccounts ? t('common.showLess') : t('accounts.showAll', { n: state.accounts.length })}</button>` : ''}
    ${demoError ? `<p class="hint" style="margin-top:12px;color:var(--coral);font-weight:700">⚠️ ${esc(demoError)}</p>` : ''}
    <div style="margin-top:14px;display:flex;gap:10px;flex-wrap:wrap">
      <button class="btn small ${demoError ? 'coral' : ''}" data-action="start-demo" ${busy ? 'disabled' : ''}>${busy === 'demo' ? `<span class="spin">◌</span> ${esc(demoStep || t('tryLive.working'))}` : ready ? t('accounts.goArena') : demoError ? t('accounts.retryBtn') : t('accounts.finishSetup')}</button>
      <button class="btn small" data-action="reset-demo" ${busy ? 'disabled' : ''}>${t('accounts.reset')}</button>
    </div>
    ${demoStep ? `<p class="hint" style="margin-top:10px"><span class="spin">◌</span> ${esc(demoStep)}</p>` : ''}
  </div>`;
}

function txLogHtml(): string {
  // Dedupe by hash at render too, so logs persisted before the logTx
  // dedupe (pending + ok rows for one tx) still show one row per tx.
  const seen = new Set<string>();
  const rows = state.txlog.filter((entry) => {
    if (!entry.hash) return true;
    if (seen.has(entry.hash)) return false;
    seen.add(entry.hash);
    return true;
  });
  const visibleRows = showAllTx ? rows : rows.slice(0, 5);
  const entries = rows.length
    ? visibleRows.map((entry) => `<div class="entry">
        <span class="${entry.status === 'ok' ? 'ok' : entry.status === 'err' ? 'err' : 'pend'}">${entry.status === 'ok' ? '✓' : entry.status === 'err' ? '✗' : entry.status === 'sim' ? '◇' : '…'}</span>
        <span>${esc(entry.label)}${entry.detail ? ` <span class="muted">— ${esc(entry.detail)}</span>` : ''}</span>
        ${entry.hash ? `<a href="${explorerTxUrl(entry.hash)}" target="_blank" rel="noopener">${esc(entry.hash.slice(0, 16))}… ↗</a>` : ''}
        <span class="muted">${new Date(entry.time).toLocaleTimeString(dateLocaleTag())}</span>
      </div>`).join('')
    : `<div class="empty">${t('txlog.empty')}</div>`;
  return `<div class="card"><span class="tag">${t('txlog.tag')}</span>
    <h2>${t('txlog.title')}</h2>
    <p class="sub small">${deployed() ? t('txlog.subLive') : t('txlog.subSim')}</p>
    <div class="txlog">${entries}</div>
    ${rows.length > 5 ? `<button class="more-btn" data-action="toggle-tx">${showAllTx ? t('common.showLess') : t('txlog.showMore')}</button>` : ''}</div>`;
}

function poolHtml(): string {
  const jurors = jurorAccounts();
  const allJurors = jurors.length ? jurors.map((a) => ({ label: a.label, kind: a.kind, stakeXlm: a.stakeXlm, reputation: a.reputation, registered: a.registered, publicKey: a.publicKey }))
    : JUROR_SEEDS.map((s) => ({ label: s.label, kind: s.kind, stakeXlm: s.stakeXlm, reputation: 0, registered: false, publicKey: '' }));
  const cards = (showAllPool ? allJurors : allJurors.slice(0, 4))
    .map((j) => {
      const seed = JUROR_SEEDS.find((s) => s.label === j.label);
      return `<div class="juror">
        <div class="avatar">${seed?.avatar ?? '🧑'}</div>
        <div class="name">${esc(j.label)}</div>
        <span class="kind ${j.kind === 1 ? 'ai' : 'human'}">${j.kind === 1 ? t('role.ai') : t('role.human')}</span>
        <p class="small blurb" style="margin:10px 0;line-height:1.45">${esc(blurbFor(j.label))}</p>
        <div class="mono small">${t('pool.bondRep', { bond: j.stakeXlm, rep: j.reputation }).split(' · ')
          .map((part) => `<span class="part">${part}</span>`).join('<span class="sep"> · </span>')}</div>
        <div class="small muted">${j.publicKey ? `<a href="${explorerAccountUrl(j.publicKey)}" target="_blank" rel="noopener">${shortAddr(j.publicKey)} ↗</a><span class="sep"> · </span><span class="state">${j.registered ? t('pool.inPool') : t('pool.notRegistered')}</span>` : t('pool.joinsOnStart')}</div>
      </div>`;
    }).join('');
  return `<h2 class="section-title" id="pool">${t('pool.title')}</h2>
    <p class="section-sub only-wide">${t('pool.sub')}</p>
    <p class="section-sub only-phone">${t('pool.subShort')}
      <button class="linkish" data-action="toggle-pool-more" aria-expanded="${showPoolMore}">${showPoolMore ? t('common.showLess') : t('common.details')}</button></p>
    ${showPoolMore ? `<p class="section-sub small only-phone">${t('pool.sub')}</p>` : ''}
    <div class="pool-grid">${cards}</div>
    ${allJurors.length > 4 ? `<button class="more-btn" data-action="toggle-pool">${showAllPool ? t('common.showLess') : t('pool.showAll', { n: allJurors.length })}</button>` : ''}`;
}

function challengesHtml(): string {
  const rows = (showAllBoard ? state.challenges : state.challenges.slice(0, 3)).map((ch) => `<tr class="clickable ${activeChallenge()?.id === ch.id ? 'active-row' : ''}" data-action="select-challenge" data-id="${ch.id}">
    <td class="mono c-id">#${ch.id}${ch.example ? `<br/><span class="muted">${t('board.example')}</span>` : ''}</td>
    <td class="c-goal"><b>${esc(displayGoal(ch))}</b><br/><span class="small muted">${t('board.paysOnFail', {
      challenger: esc(displayLabel(ch.challengerLabel)), beneficiary: esc(displayLabel(ch.beneficiaryLabel)) })}</span></td>
    <td class="c-stake"><b>${ch.stakeXlm} XLM</b><br/><span class="small muted">${t('board.fee', { fee: ch.feeXlm })}</span></td>
    <td class="c-status"><span class="status ${STATUS_CLASS[ch.status]}">${statusLabel(ch.status)}</span>
      ${ch.outcome ? `<br/><span class="small">${ch.outcome === 1 ? t('board.pass') : t('board.fail')}</span>` : ''}</td>
    <td class="c-clock">${isTerminal(ch.status) ? '' : deadlineHtml(ch)}<span class="c-none">${isTerminal(ch.status) ? '—' : ''}</span></td>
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

  return `<h2 class="section-title" id="challenges">${t('board.title')}</h2>
    <p class="section-sub">${t('board.sub')}</p>
    <div class="grid">
      <div class="table-wrap"><table>
        <thead><tr><th>${t('board.colId')}</th><th>${t('board.colGoal')}</th><th>${t('board.colStake')}</th><th>${t('board.colStatus')}</th><th>${t('board.colClock')}</th></tr></thead>
        <tbody>${rows}</tbody></table></div>
      <div>
        <div class="card" style="margin-bottom:18px"><h3>${t('board.challengers')}</h3>
          ${(showAllBoard ? board : board.slice(0, 3)).map((r, i) => `<div class="board-row">
            <span>${['🥇', '🥈', '🥉'][i] ?? '·'} <b>${esc(displayLabel(r.label))}</b></span>
            <span class="mono small">${t('board.record', { pass: r.pass, fail: r.fail, staked: r.staked })}</span></div>`).join('')}
        </div>
        <div class="card"><h3>${t('board.jurorsByRep')}</h3>
          ${jurorBoard.length
            ? (showAllBoard ? jurorBoard : jurorBoard.slice(0, 3)).map((j) => `<div class="board-row">
                <span>${j.kind === 1 ? '🤖' : '🧑'} <b>${esc(j.label)}</b></span>
                <span class="mono small">${t('board.jurorRecord', { rep: j.reputation, bond: j.stakeXlm })}</span></div>`).join('')
            : `<p class="small muted">${t('board.seatJury')}</p>`}
        </div>
      </div>
    </div>
    ${state.challenges.length > 3 || board.length > 3 || jurorBoard.length > 3
      ? `<button class="more-btn" data-action="toggle-board">${showAllBoard ? t('common.showLess') : t('board.showMore')}</button>` : ''}`;
}

function render(): void {
  const app = document.getElementById('app');
  if (!app) return;
  const langSwitch = `<div class="lang-switch" role="tablist" aria-label="${esc(t('nav.language'))}">
      ${(Object.entries(LOCALES) as [Locale, { label: string }][]).map(([code, locale]) =>
        `<button data-action="lang" data-lang="${code}" class="${getLocale() === code ? 'active' : ''}">${esc(locale.label)}</button>`).join('')}
    </div>`;

  const presetScroll = app.querySelector('.preset-row')?.scrollLeft ?? 0;
  app.innerHTML = `
  <header>
    <div class="logo">Proof <span class="or">or</span> <span class="pay">Pay</span></div>
    <span class="badge testnet">${t('nav.testnet')}</span>
    ${deployed()
      ? `<a class="badge live" href="${EXPLORER_CONTRACT_URL}" target="_blank" rel="noopener" title="${esc(t('nav.contractTitle', { id: CONTRACT_ID }))}">${t('nav.contractLive', { id: shortAddr(CONTRACT_ID) })}</a>`
      : `<span class="badge sim">${t('nav.localSim')}</span>`}
    <div class="spacer"></div>
    <div class="role-switch" role="tablist" aria-label="${esc(t('nav.viewAs'))}">
      <button data-action="role" data-role="challenger" class="${state.role === 'challenger' ? 'active' : ''}">${t('role.challenger')}</button>
      <button data-action="role" data-role="friend" class="${state.role === 'friend' ? 'active' : ''}">${t('role.friend')}</button>
      <button data-action="role" data-role="juror" class="${state.role === 'juror' ? 'active' : ''}">${t('role.juror')}</button>
    </div>
    ${walletChipHtml()}
    ${langSwitch}
  </header>

  <section class="hero">
    <h1>${t('hero.title')}</h1>
    <p class="lede">${t('hero.ledeShort')}</p>
    <div class="hero-cta">
      <button class="btn lime big" data-action="hero-stake" ${busy ? 'disabled' : ''}>${busy === 'demo'
        ? `<span class="spin">◌</span> ${esc(demoStep || t('tryLive.settingUp'))}`
        : demoReady() || state.accounts.length ? t('hero.stakeBtn') : t('hero.stakeSetupBtn')}</button>
      <button class="btn big" data-action="replay-start">${t('hero.howReplayBtn')}</button>
    </div>
    ${demoReady() ? '' : `<p class="hero-note">${t('hero.setupNote')}</p>`}
    ${pasteInviteHtml()}
  </section>

  <main id="play">
    ${flowHtml()}
    <div class="grid play">
      <div>${createCardHtml()}${activeChallengeHtml()}</div>
      <div>${accountsCardHtml()}${txLogHtml()}</div>
    </div>
    ${replayHtml()}
    ${poolHtml()}
    ${challengesHtml()}
  </main>

  <footer><div class="inner">
    ${t('footer.line1')}<br/>
    ${t('footer.line2', { contractUrl: EXPLORER_CONTRACT_URL, githubUrl: GITHUB_URL })}<br/>
    ${t('footer.line3')}
  </div></footer>`;
  const presetRow = app.querySelector<HTMLElement>('.preset-row');
  if (presetRow) {
    if (presetScroll) presetRow.scrollLeft = presetScroll;
    syncPresetEdges(presetRow);
  }
}

/** Phones: the preset row fades on whichever side still has presets to swipe to. */
function syncPresetEdges(row: HTMLElement): void {
  // "at the end" = the last preset is fully in view (the row snaps to presets,
  // so it never reaches its own scroll end)
  const last = row.lastElementChild;
  row.classList.toggle('scrolled', row.scrollLeft > 4);
  row.classList.toggle('at-end', !last || last.getBoundingClientRect().right <= row.getBoundingClientRect().right + 1);
}
// scroll events do not bubble, and render() replaces the row: listen in the capture phase
document.addEventListener('scroll', (ev) => {
  const el = ev.target;
  if (el instanceof HTMLElement && el.classList.contains('preset-row')) syncPresetEdges(el);
}, true);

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
      case 'hero-stake':
        stopReplay();
        if (demoReady()) document.getElementById('create')?.scrollIntoView({ behavior: 'smooth' });
        else { await startDemo(); document.getElementById('create')?.scrollIntoView({ behavior: 'smooth' }); }
        break;
      case 'toggle-pool': showAllPool = !showAllPool; render(); break;
      case 'toggle-pool-more': showPoolMore = !showPoolMore; render(); break;
      case 'toggle-board': showAllBoard = !showAllBoard; render(); break;
      case 'toggle-tx': showAllTx = !showAllTx; render(); break;
      case 'toggle-accounts': showAllAccounts = !showAllAccounts; render(); break;
      case 'replay-start':
        setReplay(0, true); // unfolds the card first, so the scroll lands on its full height
        document.getElementById('replay')?.scrollIntoView({ behavior: 'smooth' });
        break;
      case 'replay-close':
        stopReplay();
        replayOpen = false;
        render();
        document.getElementById('replay')?.scrollIntoView({ block: 'nearest' });
        break;
      case 'toggle-paste-invite':
        pasteInviteOpen = !pasteInviteOpen; inviteProblem = ''; render();
        if (pasteInviteOpen) document.getElementById('pasteInvite')?.focus();
        break;
      case 'open-pasted-invite': await openPastedInvite(); break;
      case 'toggle-create-more': showCreateMore = !showCreateMore; render(); break;
      case 'toggle-cast-more': showCastMore = !showCastMore; render(); break;
      case 'replay-toggle':
        if (replayStep >= REPLAY_COUNT - 1 && !replayPlaying) setReplay(0, true);
        else setReplay(replayStep, !replayPlaying);
        break;
      case 'replay-restart': setReplay(0, true); break;
      case 'replay-prev': setReplay(Math.max(0, replayStep - 1), replayPlaying); break;
      case 'replay-next': setReplay(Math.min(REPLAY_COUNT - 1, replayStep + 1), replayPlaying); break;
      case 'replay-goto': setReplay(Number(target.dataset.step ?? 0), replayPlaying); break;
      case 'reset-demo': resetDemo(); break;
      case 'role': {
        state.role = (target.dataset.role as Role) ?? 'challenger';
        invalidateBalances(); // chip now shows a different account: re-read it
        save(); render();
        // Land on the area that role acts in: challenger creates, friend
        // and juror decide in the arena (on mobile #play is a screen away
        // from the buttons they came for).
        scrollToRoleAction();
        break;
      }
      case 'role-juror':
        state.role = 'juror'; invalidateBalances(); save(); render();
        scrollToRoleAction();
        break;
      case 'lang': {
        const next = target.dataset.lang as Locale | undefined;
        if (next && next in LOCALES && next !== getLocale()) {
          // A still-default goal follows the language; typed text is kept.
          const wasDefaultGoal = Object.values(LOCALES).some((l) => l.messages['preset.1'] === form.goal);
          setLocale(next);
          if (wasDefaultGoal) form.goal = t('preset.1');
          render();
        }
        break;
      }
      case 'preset': form.goal = target.dataset.goal ?? form.goal; render(); break;
      case 'create': if (await createChallenge()) revealArena(); break;
      case 'timeout-demo': {
        const beneficiary = challengerAccount() ? (friendAccount()?.publicKey || form.beneficiary.trim()) : (state.counterparty || form.beneficiary.trim());
        const live = await createChallenge({
          goal: t('timeout.goal'), stake: 25, fee: 3, durationSecs: 15, beneficiary,
        });
        if (live) {
          const created = activeChallenge();
          if (created) await acceptChallenge(created);
          toast(t('timeout.acceptedToast'));
        }
        break;
      }
      case 'submit-proof': if (ch) await submitProof(ch); break;
      case 'accept': if (ch) await acceptChallenge(ch); break;
      case 'decline': if (ch) await declineChallenge(ch); break;
      case 'object': if (ch) await objectToProof(ch); break;
      case 'copy-invite': if (ch) await copyInvite(ch); break;
      case 'demo-photo': if (ch) { pendingPhoto = generateDemoPhoto(ch); pendingPhotoFor = ch.id; if (!form.proofCaption) form.proofCaption = t('proof.captionPlaceholder', { code: ch.code }); render(); toast(t('proof.demoCardToast')); } break;
      case 'pick-vote':
        if (ch && state.actingJuror) {
          setVoteSelection(pendingVotes, ch.id, state.actingJuror, target.dataset.vote === 'pass');
          if (pickNextJurorFor === state.actingJuror) pickNextJurorFor = '';
        }
        render();
        break;
      case 'commit': {
        const rec = ch && state.actingJuror ? ch.votes[state.actingJuror] : undefined;
        const vote = rec?.pending ? rec.vote : (ch ? getVoteSelection(pendingVotes, ch.id, state.actingJuror) : null);
        if (ch && state.actingJuror && vote !== null && vote !== undefined) {
          const committer = state.actingJuror;
          pickNextJurorFor = '';
          busy = 'commit'; render();
          try {
            const landed = await commitVote(ch, committer, vote);
            // Only a commit that actually landed advances to the next
            // juror. Prefer one who still has to pick (prompt for them);
            // a juror whose commit is merely unconfirmed needs a retry,
            // not a pick, so they get selected without the pick prompt.
            const nextPick = landed
              ? ch.jury.find((k) => k !== committer && !ch.votes[k]?.commitHash)
              : undefined;
            const nextPending = landed && !nextPick
              ? ch.jury.find((k) => k !== committer && ch.votes[k]?.pending)
              : undefined;
            if (nextPick) {
              state.actingJuror = nextPick;
              pickNextJurorFor = nextPick;
              toast(t('toast.committedNext', { name: labelFor(committer), next: labelFor(nextPick) }));
            } else if (landed) {
              if (nextPending) state.actingJuror = nextPending;
              toast(t('toast.committed', { name: labelFor(committer) }));
            }
            save();
          } catch (e) {
            logTx({ label: 'commit_vote', status: 'err', detail: String(e) });
            toast(humanizeError(e, t('action.commitVote')), true);
          }
          finally { busy = ''; render(); }
        }
        break;
      }
      case 'reveal':
        if (ch && state.actingJuror) {
          busy = 'reveal'; render();
          try { await revealVote(ch, state.actingJuror); toast(t('toast.revealed')); }
          catch (e) {
            logTx({ label: 'reveal_vote', status: 'err', detail: String(e) });
            toast(humanizeError(e, t('action.revealVote')), true);
          }
          finally { busy = ''; render(); }
        }
        break;
      case 'auto-commit': if (ch) await autoCommit(ch); break;
      case 'auto-reveal': if (ch) await autoReveal(ch); break;
      case 'settle': if (ch) await settle(ch); break;
      case 'select-challenge': {
        const id = Number(target.dataset.id);
        state.activeChallengeId = id;
        const sel = state.challenges.find((c) => c.id === id);
        if (sel && sel.jury.length && !sel.jury.includes(state.actingJuror)) state.actingJuror = sel.jury[0];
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
      toast(t('proof.photoReadyToast'));
    }).catch((e) => {
      el.value = ''; // let the same file be picked again after a refusal
      toast(e instanceof PhotoTooSmallError ? t('proof.photoTooSmall', { min: MIN_PROOF_PHOTO_PX }) : t('proof.photoReadError'), true);
    });
  }
});

document.addEventListener('input', (ev) => {
  const el = ev.target as HTMLInputElement | HTMLSelectElement;
  const field = el.dataset?.field;
  if (!field) return;
  if (field === 'actingJuror') {
    state.actingJuror = el.value; // picks are per-identity; switching keeps them
    invalidateBalances();
    save(); render();
    return;
  }
  if (field === 'pasteInvite') { pasteInviteText = el.value; return; } // carries keys: never saved with the form
  (form as Record<string, string>)[field] = el.value;
  if (field === 'proofCaption') {
    const ch = activeChallenge();
    const check = document.getElementById('caption-check');
    if (ch && check) {
      check.textContent = el.value.toUpperCase().includes(ch.code.toUpperCase())
        ? t('proof.captionCheckOk')
        : t('proof.captionCheckMissing', { code: ch.code });
    }
  }
});

// Countdown ticker — update clocks in place; re-render once when one expires.
let expiryRenderedFor = '';
window.setInterval(() => {
  const now = chainNowMs();
  document.querySelectorAll<HTMLElement>('[data-countdown]').forEach((el) => {
    const deadline = Number(el.dataset.countdown);
    if (el.textContent !== t('time.done') && el.textContent !== '—') {
      const left = el.dataset.proofClock !== undefined ? proofClockLeft(deadline - now) : deadline - now;
      el.textContent = fmtCountdown(left);
      el.classList.toggle('urgent', left <= 0);
    }
  });
  const ch = activeChallenge();
  if (!ch || ch.example) return;
  // Re-render once when a clock crosses zero so the right button appears:
  // proof deadline -> settle payout; commit deadline -> reveal opens;
  // reveal deadline -> settle with revealed
  // votes. A decided verdict needs no clock: it settles immediately.
  const crossings: [boolean, string, string][] = [
    [proofDeadlineMissed(ch.status, now, ch.deadline, busy === 'proof'), `${ch.id}:proof`, t('sync.proofDeadline')],
    [ch.status === 1 && Boolean(ch.objectionDeadline && now > ch.objectionDeadline), `${ch.id}:objection`, t('sync.objectionClosed')],
    [ch.status === 0 && Boolean(ch.acceptDeadline && now > ch.acceptDeadline), `${ch.id}:accept`, t('sync.acceptClosed')],
    [ch.status === 2 && Boolean(ch.commitDeadline && now > ch.commitDeadline), `${ch.id}:commit`, t('sync.commitDeadline')],
    [ch.status === 2 && Boolean(ch.revealDeadline && now > ch.revealDeadline), `${ch.id}:reveal`, t('sync.revealDeadline')],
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
      const view = (): string => JSON.stringify([ch.outcome, ch.jury, ch.deadline, ch.proofHash, ch.beneficiary,
        ch.jury.map((k) => [ch.votes[k]?.commitHash, ch.votes[k]?.pending, ch.votes[k]?.revealed])]);
      const before = view();
      const { status } = ch;
      await refreshFromChain(ch, true);
      if (ch.status !== status || before !== view()) changed = true;
      if (ch.status !== status) {
        if (ch.status === 0) continue; // nothing to announce
        if (ch.status === 1) toast(t('sync.proofIn', { id: ch.id }));
        else if (ch.status === 3) toast(t('sync.settleUnlocked'));
        else if (ch.status === 6) toast(t('sync.friendAccepted', { id: ch.id, code: ch.code }));
        else if (ch.status === 2) toast(t('sync.friendObjected', { id: ch.id }));
        else if (isTerminal(ch.status)) toast(t('sync.settled', { id: ch.id, status: statusLabel(ch.status) }));
      }
    }
    if (changed) { invalidateBalances(); render(); }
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
  scheduleCreateRecovery(); // the other tab may have left a create in flight
});

/** Refresh-during-create recovery: the idem record is persisted before the
 *  tx is sent, but the Challenge object only exists after it confirms.
 *  A reload in between used to hide a live on-chain challenge until the
 *  user retried the exact same create. On boot, scan unsynced create
 *  records, ask the chain, and materialize any challenge that landed.
 *
 *  The scan must REPEAT, not run once: refreshing mid-create reloads the
 *  page while the tx is still in flight, so a single boot-time scan races
 *  ledger close, finds nothing, and (before this fix) never looked again
 *  — the challenge stayed lost even though it landed seconds later.
 *  Retries run every 5s until every record is synced, provably expired
 *  (pending/unknown past the tx validity window: it can never land), or
 *  the retry budget runs out; a confirmed record scans until synced. */
let recoveringCreates = false;
async function recoverPendingCreates(): Promise<boolean> {
  if (!deployed() || recoveringCreates) return false;
  const pending = (state.idem ?? []).filter((r) =>
    r.op === 'create_challenge' && r.meta?.goal &&
    pendingCreateRecoveryState(r, Date.now(), TX_VALIDITY_MS + TX_GRACE_MS) !== 'done');
  if (!pending.length) return false;
  if (busy) return true; // a write is in flight; retry on the next tick
  recoveringCreates = true;
  let stillPending = false;
  try {
    for (const rec of pending) {
      const mePk = rec.target.replace('challenger:', '');
      if (!accountByKey(mePk)) continue;
      const recovery = pendingCreateRecoveryState(rec, Date.now(), TX_VALIDITY_MS + TX_GRACE_MS);
      try {
        const count = Number(await chain.challengeCount(mePk) as bigint);
        const baseline = Number(rec.meta?.baselineCount);
        // The recovered challenge was created right after the baseline
        // snapshot, so scan upward from there (capped) instead of down
        // from the newest id — and never stop at an unrelated local
        // challenge in the range, which used to mark the record synced
        // and abandon the real one below it.
        const from = Number.isFinite(baseline) ? baseline + 1 : Math.max(1, count - 19);
        const to = Math.min(count, from + 79);
        let found = false;
        for (let cid = from; cid <= to; cid++) {
          const local = state.challenges.find((c) => c.id === cid && !c.example);
          if (local) {
            if (local.goal === String(rec.meta?.goal) && local.beneficiary === String(rec.meta?.beneficiary)) {
              markIdemSynced(rec.key); found = true; break;
            }
            continue;
          }
          let raw: Record<string, unknown>;
          try { raw = (await chain.getChallenge(mePk, cid)) as Record<string, unknown>; } catch { continue; }
          if (String(raw.challenger) === mePk &&
              String(raw.pool_id) === String(rec.meta?.poolId) &&
              String(raw.goal) === String(rec.meta?.goal) &&
              String(raw.beneficiary) === String(rec.meta?.beneficiary) &&
              String(raw.stake) === String(rec.meta?.stakeStroops)) {
            const ch: Challenge = {
              id: cid, challenger: mePk, challengerLabel: 'You',
              beneficiary: String(rec.meta?.beneficiary), beneficiaryLabel: labelFor(String(rec.meta?.beneficiary)),
              goal: String(rec.meta?.goal),
              stakeXlm: Number(rec.meta?.stakeStroops) / 1e7, feeXlm: Number(rec.meta?.feeStroops ?? 0) / 1e7,
              deadline: 0, code: '', status: 0, proofHash: '', proofUri: '', jury: [],
              outcome: 0, votes: {}, createdAt: rec.createdAt, poolId: String(rec.meta?.poolId ?? ''),
              commitWindowSecs: COMMIT_WINDOW_SECS, revealWindowSecs: REVEAL_WINDOW_SECS, commitDeadline: null, revealDeadline: null,
              objectionWindowSecs: OBJECTION_WINDOW_SECS, objectionDeadline: null,
              acceptDeadline: null,
            };
            state.challenges.unshift(ch);
            state.activeChallengeId = cid;
            await refreshFromChain(ch);
            markIdemSynced(rec.key);
            invalidateBalances();
            save(); render();
            toast(t('create.recovered', { id: cid }));
            found = true;
            break;
          }
        }
        if (!found) {
          if (recovery === 'expired') {
            // Past the tx timeout and not on chain: it never landed.
            rec.status = 'failed'; rec.updatedAt = Date.now(); save();
            const lostGoal = String(rec.meta?.goal ?? '');
            logTx({ label: 'create_challenge', status: 'err', detail: t('create.notLanded', { goal: lostGoal }) });
            render();
            toast(t('create.notLanded', { goal: lostGoal }), true);
          } else {
            stillPending = true; // may still land — scan again next tick
          }
        }
      } catch {
        stillPending = true; // RPC hiccup: retry on the next tick
      }
    }
  } finally {
    recoveringCreates = false;
  }
  return stillPending;
}

let createRecoveryTimer: number | undefined;
let createRecoveryTicks = 0;
/** A create this browser sent but never saw confirmed (reload mid-create):
 *  shown in the form so the wait is not silent. */
function unresolvedCreateGoal(): string {
  if (busy === 'create') return '';
  const rec = (state.idem ?? []).find((r) =>
    r.op === 'create_challenge' && r.meta?.goal &&
    pendingCreateRecoveryState(r, Date.now(), TX_VALIDITY_MS + TX_GRACE_MS) !== 'done');
  return rec ? String(rec.meta?.goal ?? '') : '';
}
function scheduleCreateRecovery(): void {
  if (createRecoveryTimer !== undefined) return;
  const tick = async (): Promise<void> => {
    createRecoveryTimer = undefined;
    const stillPending = await recoverPendingCreates();
    // ~10 minutes of retries covers the 120s tx validity + grace with
    // room for slow RPC; confirmed records resolve on the first scan
    // that reaches the chain, so this cap only bounds a dead network.
    if (stillPending && ++createRecoveryTicks < 120) {
      createRecoveryTimer = window.setTimeout(() => { void tick(); }, 5000);
    }
  };
  createRecoveryTimer = window.setTimeout(() => { void tick(); }, 0);
}

// Restore beneficiary pre-fill for returning demo users.
if (!form.beneficiary) form.beneficiary = challengerAccount() ? (friendAccount()?.publicKey ?? '') : (state.counterparty ?? '');
render();
setClockFirstCheck(checkDeviceClock());
window.setInterval(() => { void checkDeviceClock(); }, 5 * 60 * 1000);
window.addEventListener('online', () => { void checkDeviceClock(); });
void importInvite().then(async (imported) => {
  if (imported) {
    render();
    // Friend landed via invite: jump straight to the challenge card
    // instead of leaving them at the top of the hero on mobile.
    document.getElementById('arena')?.scrollIntoView({ behavior: 'smooth' });
  }
  scheduleCreateRecovery();
  await syncChallengesFromChain(true);
  render();
});
