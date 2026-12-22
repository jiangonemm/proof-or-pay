import './style.css';
import { Keypair } from '@stellar/stellar-sdk';
import { CONTRACT_ID, isContractDeployed } from './config';
import {
  chain,
  commitHashHex,
  explorerAccountUrl,
  explorerTxUrl,
  fundWithFriendbot,
  hexToBytes,
  bytesToHex,
  sha256Hex,
  sleep,
  stroopsToXlm,
  xlmToStroops,
} from './stellar';

/* =========================================================================
   Proof or Pay — commitment stakes + random jury verification on Stellar.
   Demo accounts are generated in the browser (testnet only). When no
   contract is deployed yet (CONTRACT_ID placeholder in config.ts) the app
   runs a clearly-labelled local simulation of the exact same flow.
   ========================================================================= */

type Role = 'challenger' | 'juror';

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
  status: number; // 0 Open 1 ProofSubmitted 2 JuryAssigned 3 Decided 4 Settled 5 ExpiredPaid
  proofHash: string;
  proofUri: string;
  jury: string[]; // public keys
  round: number;
  outcome: number; // 0 undecided 1 pass 2 fail
  votes: Record<string, VoteRecord>;
  example?: boolean;
  createdAt: number;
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
}

const LS_KEY = 'proof-or-pay-v1';
const STATUS_LABEL = ['Open', 'Proof submitted', 'Jury assigned', 'Decided', 'Settled', 'Expired — paid out'];
const STATUS_CLASS = ['open', 'proof', 'jury', 'decided', 'settled', 'expired'];

const JUROR_SEEDS: { label: string; kind: 0 | 1; stakeXlm: number; avatar: string; blurb: string }[] = [
  { label: 'Maya', kind: 0, stakeXlm: 20, avatar: '🧑🏽‍💻', blurb: 'Marathoner. Checks timestamps twice.' },
  { label: 'Kenji', kind: 0, stakeXlm: 20, avatar: '🧑🏻‍🎨', blurb: 'Video editor. Spots recycled footage.' },
  { label: 'Priya', kind: 0, stakeXlm: 20, avatar: '👩🏾‍🔬', blurb: 'Data scientist. Trusts hashes, not vibes.' },
  { label: 'Diego', kind: 0, stakeXlm: 20, avatar: '🧔🏽', blurb: 'Gym coach. Counts every rep.' },
  { label: 'SENTINEL-7', kind: 1, stakeXlm: 50, avatar: '🤖', blurb: 'AI agent. Verifies code, hash & deadline. Bonded heavier — it never sleeps.' },
  { label: 'Lena', kind: 0, stakeXlm: 20, avatar: '👩🏼‍🏫', blurb: 'Language teacher. Daily streaks are sacred.' },
  { label: 'Omar', kind: 0, stakeXlm: 20, avatar: '🧑🏾‍🚀', blurb: 'Indie hacker. Ships or pays.' },
  { label: 'Yuki', kind: 0, stakeXlm: 20, avatar: '👩🏻‍🍳', blurb: 'Chef. Proof must be fresh, like fish.' },
];

function exampleChallenges(): Challenge[] {
  const now = Date.now();
  return [
    {
      id: 9001, challenger: 'example-a', challengerLabel: 'Aiko (example)', beneficiary: 'example-b',
      beneficiaryLabel: 'City food bank', goal: 'Post 7 AI videos in 7 days — day 7 proof',
      stakeXlm: 200, feeXlm: 9, deadline: now - 86400000, code: 'POP-7K2Q', status: 4,
      proofHash: 'a1b2…example', proofUri: 'https://example.com/aiko-day7', jury: [], round: 1, outcome: 1,
      votes: {}, example: true, createdAt: now - 2 * 86400000,
    },
    {
      id: 9002, challenger: 'example-c', challengerLabel: 'Marco (example)', beneficiary: 'example-d',
      beneficiaryLabel: 'Marco’s rival gym', goal: '5:30 AM run, 5 days straight. No snooze.',
      stakeXlm: 150, feeXlm: 9, deadline: now - 3600000, code: 'POP-9X4M', status: 5,
      proofHash: '', proofUri: '', jury: [], round: 1, outcome: 2,
      votes: {}, example: true, createdAt: now - 86400000,
    },
  ];
}

function freshState(): State {
  return {
    accounts: [], challenges: exampleChallenges(), txlog: [], nextLocalId: 1,
    activeChallengeId: null, role: 'challenger', actingJuror: '',
  };
}

function loadState(): State {
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (raw) return { ...freshState(), ...(JSON.parse(raw) as State) };
  } catch { /* corrupted storage -> start fresh */ }
  return freshState();
}

let state: State = loadState();
let busy = '';
let demoStep = '';
let pendingVote: boolean | null = null;
let toastTimer: number | undefined;

const form = {
  goal: 'Post an AI video every day for 7 days',
  stake: '100',
  fee: '6',
  durationMin: '5',
  beneficiary: '',
  proofUri: '',
  proofCaption: '',
};

function save(): void {
  localStorage.setItem(LS_KEY, JSON.stringify(state));
}

const esc = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
const shortAddr = (a: string): string => (a.length > 14 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);
const challengerAccount = (): Account | undefined => state.accounts.find((a) => a.role === 'challenger');
const jurorAccounts = (): Account[] => state.accounts.filter((a) => a.role === 'juror');
const accountByKey = (pk: string): Account | undefined => state.accounts.find((a) => a.publicKey === pk);
const labelFor = (pk: string): string => accountByKey(pk)?.label ?? shortAddr(pk);
const activeChallenge = (): Challenge | undefined =>
  state.challenges.find((c) => c.id === state.activeChallengeId) ??
  state.challenges.find((c) => !c.example);
const deployed = (): boolean => isContractDeployed();

function logTx(entry: Omit<TxEntry, 'time'>): void {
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

/** Run a chain write (or its local-simulation mirror) and log the result. */
async function runTx<T>(
  label: string,
  onChain: () => Promise<{ hash: string; returnValue: unknown }>,
  simulate: () => T,
): Promise<{ hash?: string; value: T | unknown }> {
  if (!deployed()) {
    const value = simulate();
    logTx({ label, status: 'sim', detail: 'local simulation (contract not deployed yet)' });
    return { value };
  }
  const { hash, returnValue } = await onChain();
  logTx({ label, hash, status: 'ok' });
  return { hash, value: returnValue };
}

/** Pull a challenge back from chain and merge it into local state. */
async function refreshFromChain(ch: Challenge): Promise<void> {
  if (!deployed()) return;
  const source = challengerAccount()?.publicKey;
  if (!source) return;
  try {
    const raw = (await chain.getChallenge(source, ch.id)) as Record<string, unknown>;
    if (!raw || typeof raw !== 'object') return;
    const num = (v: unknown, fallback: number): number =>
      v === undefined || v === null ? fallback : Number(v as bigint);
    ch.goal = String(raw.goal ?? ch.goal);
    ch.stakeXlm = Number(stroopsToXlm((raw.stake as bigint) ?? xlmToStroops(ch.stakeXlm)));
    ch.feeXlm = Number(stroopsToXlm((raw.fee as bigint) ?? xlmToStroops(ch.feeXlm)));
    if (raw.deadline) ch.deadline = num(raw.deadline, ch.deadline / 1000) * 1000;
    if (raw.code) ch.code = String(raw.code);
    ch.status = num(raw.status, ch.status);
    ch.outcome = num(raw.outcome, ch.outcome);
    ch.round = num(raw.round, ch.round);
    if (raw.proof_uri) ch.proofUri = String(raw.proof_uri);
    if (raw.proof_hash instanceof Uint8Array) ch.proofHash = bytesToHex(raw.proof_hash);
    if (Array.isArray(raw.jury) && raw.jury.length) ch.jury = raw.jury.map(String);
    if (raw.beneficiary) ch.beneficiary = String(raw.beneficiary);
    save();
  } catch (e) {
    logTx({ label: `get_challenge(#${ch.id})`, status: 'err', detail: String(e) });
  }
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

async function startDemo(): Promise<void> {
  if (busy) return;
  busy = 'demo';
  try {
    if (!state.accounts.length) {
      demoStep = 'Generating demo accounts in your browser…';
      render();
      const mk = (label: string, role: Role, kind: 0 | 1, stakeXlm: number): Account => {
        const kp = Keypair.random();
        return {
          id: label, label, role, kind, publicKey: kp.publicKey(), secret: kp.secret(),
          stakeXlm, reputation: 100, funded: false, registered: false,
        };
      };
      state.accounts = [
        mk('You', 'challenger', 0, 0),
        ...JUROR_SEEDS.map((s) => mk(s.label, 'juror', s.kind, s.stakeXlm)),
      ];
      form.beneficiary = jurorAccounts()[3].publicKey; // Diego, as demo beneficiary
      save();
      logTx({ label: 'Generated 1 challenger + 8 juror demo accounts (browser-local)', status: 'sim' });
    }

    for (const acc of state.accounts) {
      if (acc.funded) continue;
      demoStep = `Friendbot funding ${acc.label}…`;
      render();
      const ok = await fundWithFriendbot(acc.publicKey);
      acc.funded = true; // already-funded accounts also return an error from Friendbot
      save();
      logTx({
        label: `Friendbot → ${acc.label} (${shortAddr(acc.publicKey)})`,
        status: ok ? 'ok' : 'sim',
        detail: ok ? '10,000 testnet XLM' : 'faucet response noted — account may already be funded',
      });
      await sleep(350);
    }

    for (const juror of jurorAccounts()) {
      if (juror.registered) continue;
      demoStep = `Registering juror ${juror.label} (bond ${juror.stakeXlm} XLM)…`;
      render();
      await runTx(
        `register_verifier(${juror.label}, ${juror.stakeXlm} XLM, ${juror.kind === 1 ? 'AI' : 'human'})`,
        () => chain.registerVerifier(keypairOf(juror), xlmToStroops(juror.stakeXlm), juror.kind),
        () => undefined,
      );
      juror.registered = true;
      save();
      render();
    }

    demoStep = '';
    toast(deployed()
      ? 'Demo ready — jurors registered on testnet. Create your challenge!'
      : 'Demo ready (local simulation). Create your challenge!');
    document.getElementById('play')?.scrollIntoView({ behavior: 'smooth' });
  } catch (e) {
    demoStep = '';
    logTx({ label: 'Start demo', status: 'err', detail: String(e) });
    toast(`Demo setup hit a snag: ${String(e).slice(0, 160)}`, true);
  } finally {
    busy = '';
    render();
  }
}

function resetDemo(): void {
  localStorage.removeItem(LS_KEY);
  state = freshState();
  pendingVote = null;
  render();
  toast('Demo reset. Fresh accounts will be generated next time.');
}

async function createChallenge(opts?: { goal: string; stake: number; fee: number; durationSecs: number }): Promise<void> {
  const me = challengerAccount();
  if (!me) { toast('Hit “Start demo” first — it creates your accounts.', true); return; }
  const goal = (opts?.goal ?? form.goal).trim();
  const stake = opts?.stake ?? Number(form.stake);
  const fee = opts?.fee ?? Number(form.fee);
  const durationSecs = opts?.durationSecs ?? Number(form.durationMin) * 60;
  const beneficiary = form.beneficiary || jurorAccounts()[3]?.publicKey || me.publicKey;
  if (!goal || !(stake > 0) || !(fee >= 0) || !(durationSecs > 0)) {
    toast('Goal, stake, fee and duration all need sensible values.', true);
    return;
  }
  busy = 'create';
  render();
  try {
    const appealWindowSecs = 120;
    const { value } = await runTx(
      `create_challenge(“${goal.slice(0, 42)}”, stake ${stake} XLM)`,
      () => chain.createChallenge(keypairOf(me), beneficiary, goal, xlmToStroops(stake), xlmToStroops(fee), durationSecs, appealWindowSecs),
      () => state.nextLocalId,
    );
    const id = deployed() ? Number(value as bigint) : state.nextLocalId++;
    const ch: Challenge = {
      id, challenger: me.publicKey, challengerLabel: 'You', beneficiary,
      beneficiaryLabel: labelFor(beneficiary), goal, stakeXlm: stake, feeXlm: fee,
      deadline: Date.now() + durationSecs * 1000,
      code: `POP-${randomCode()}`,
      status: 0, proofHash: '', proofUri: '', jury: [], round: 1, outcome: 0,
      votes: {}, createdAt: Date.now(),
    };
    state.challenges.unshift(ch);
    state.activeChallengeId = id;
    save();
    await refreshFromChain(ch); // on-chain: pick up the system-issued code
    toast(`Challenge #${id} live. Your proof code is ${ch.code} — show it in your proof!`);
  } catch (e) {
    logTx({ label: 'create_challenge', status: 'err', detail: String(e) });
    toast(String(e).slice(0, 200), true);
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
  const me = challengerAccount();
  if (!me) return;
  const uri = form.proofUri.trim();
  if (!uri) { toast('Paste a proof link first (video, post, photo…).', true); return; }
  busy = 'proof';
  render();
  try {
    const proofHash = await sha256Hex(uri);
    await runTx(
      `submit_proof(#${ch.id}, sha256=${proofHash.slice(0, 12)}…)`,
      () => chain.submitProof(keypairOf(me), ch.id, proofHash, uri, ch.code),
      () => undefined,
    );
    ch.proofUri = uri;
    ch.proofHash = proofHash;
    ch.status = 1;
    save();
    await refreshFromChain(ch);
    toast('Proof anchored. Hash is on record — now summon the jury.');
  } catch (e) {
    logTx({ label: 'submit_proof', status: 'err', detail: String(e) });
    toast(String(e).slice(0, 200), true);
  } finally {
    busy = '';
    render();
  }
}

async function assignJury(ch: Challenge): Promise<void> {
  const me = challengerAccount();
  if (!me) return;
  busy = 'jury';
  render();
  try {
    const { value } = await runTx(
      `assign_jury(#${ch.id}) — random draw from the pool`,
      () => chain.assignJury(keypairOf(me), ch.id),
      () => shuffle(jurorAccounts().map((j) => j.publicKey)).slice(0, 3),
    );
    ch.jury = Array.isArray(value) && value.length ? (value as string[]).map(String) : ch.jury;
    ch.status = 2;
    if (!ch.jury.includes(state.actingJuror)) state.actingJuror = ch.jury[0] ?? '';
    save();
    await refreshFromChain(ch);
    const names = ch.jury.map(labelFor).join(', ');
    toast(`Jury drawn: ${names}. Switch to Juror view to vote.`);
  } catch (e) {
    logTx({ label: 'assign_jury', status: 'err', detail: String(e) });
    toast(String(e).slice(0, 200), true);
  } finally {
    busy = '';
    render();
  }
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
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const commitHash = await commitHashHex(vote, salt);
  await runTx(
    `commit_vote(${juror.label}, #${ch.id}) — blind, hash only`,
    () => chain.commitVote(keypairOf(juror), ch.id, commitHash),
    () => undefined,
  );
  ch.votes[jurorKey] = { commitHash, saltHex: bytesToHex(salt), vote, revealed: false };
  save();
}

async function revealVote(ch: Challenge, jurorKey: string): Promise<void> {
  const juror = accountByKey(jurorKey);
  const rec = ch.votes[jurorKey];
  if (!juror || !rec || rec.vote === undefined || !rec.saltHex) {
    toast('No local commit record for that juror (salt lives in this browser).', true);
    return;
  }
  await runTx(
    `reveal_vote(${juror.label}, #${ch.id}) → ${rec.vote ? 'PASS' : 'FAIL'}`,
    () => chain.revealVote(keypairOf(juror), ch.id, rec.vote as boolean, hexToBytes(rec.saltHex as string)),
    () => undefined,
  );
  rec.revealed = true;
  maybeDecide(ch);
  save();
  await refreshFromChain(ch);
}

function maybeDecide(ch: Challenge): void {
  const revealed = ch.jury.map((k) => ch.votes[k]).filter((v) => v?.revealed);
  if (ch.jury.length === 3 && revealed.length === 3) {
    const passes = revealed.filter((v) => v?.vote).length;
    ch.outcome = passes >= 2 ? 1 : 2;
    if (ch.status < 3) ch.status = 3;
  }
}

async function settle(ch: Challenge): Promise<void> {
  const me = challengerAccount();
  if (!me) return;
  busy = 'settle';
  render();
  try {
    await runTx(
      `settle(#${ch.id})`,
      () => chain.settle(keypairOf(me), ch.id),
      () => undefined,
    );
    if (ch.status === 0 && Date.now() > ch.deadline) {
      ch.status = 5; // ExpiredPaid — no proof, stake goes to beneficiary
      ch.outcome = 2;
    } else {
      ch.status = 4;
    }
    // Reputation: jurors who sided with the majority gain, others lose.
    if (ch.jury.length) {
      for (const key of ch.jury) {
        const acc = accountByKey(key);
        const rec = ch.votes[key];
        if (acc && rec?.revealed) {
          const agreed = (rec.vote && ch.outcome === 1) || (!rec.vote && ch.outcome === 2);
          acc.reputation = Math.max(0, acc.reputation + (agreed ? 2 : -3));
        }
      }
    }
    save();
    await refreshFromChain(ch);
    if (!deployed()) { /* keep local verdict */ }
    toast(ch.outcome === 1
      ? `PASS. ${ch.stakeXlm} XLM stake returns to the challenger.`
      : `FAIL. ${ch.stakeXlm} XLM goes to ${ch.beneficiaryLabel}. Proof or pay.`);
  } catch (e) {
    logTx({ label: 'settle', status: 'err', detail: String(e) });
    toast(String(e).slice(0, 200), true);
  } finally {
    busy = '';
    render();
  }
}

async function appeal(ch: Challenge): Promise<void> {
  const me = challengerAccount();
  if (!me) return;
  busy = 'appeal';
  render();
  try {
    await runTx(
      `appeal(#${ch.id}, bond ${ch.feeXlm} XLM) — fresh jury, round ${ch.round + 1}`,
      () => chain.appeal(keypairOf(me), ch.id, xlmToStroops(ch.feeXlm)),
      () => undefined,
    );
    ch.round += 1;
    ch.votes = {};
    ch.outcome = 0;
    ch.jury = shuffle(jurorAccounts().map((j) => j.publicKey)).slice(0, 3);
    ch.status = 2;
    state.actingJuror = ch.jury[0] ?? '';
    save();
    await refreshFromChain(ch);
    toast(`Appeal accepted. Round ${ch.round} — a new jury is drawn.`);
  } catch (e) {
    logTx({ label: 'appeal', status: 'err', detail: String(e) });
    toast(String(e).slice(0, 200), true);
  } finally {
    busy = '';
    render();
  }
}

/** Demo autopilot: remaining jurors commit. The AI juror actually checks things. */
async function autoCommit(ch: Challenge): Promise<void> {
  busy = 'autocommit';
  render();
  try {
    for (const key of ch.jury) {
      if (ch.votes[key]?.commitHash) continue;
      const juror = accountByKey(key);
      let vote: boolean;
      if (juror?.kind === 1) {
        const hashOk = ch.proofUri ? (await sha256Hex(ch.proofUri)) === ch.proofHash : false;
        vote = Boolean(ch.proofUri && hashOk);
        logTx({
          label: `SENTINEL-7 checks: proof present=${Boolean(ch.proofUri)}, hash matches=${hashOk}, code=${ch.code}`,
          status: 'sim', detail: `verdict leaning ${vote ? 'PASS' : 'FAIL'} (still blind until reveal)`,
        });
      } else {
        vote = Math.random() < 0.72; // demo humans are mostly kind
      }
      await commitVote(ch, key, vote);
      render();
      await sleep(250);
    }
    toast('All jurors committed — blind. Time to reveal.');
  } catch (e) {
    toast(String(e).slice(0, 200), true);
  } finally {
    busy = '';
    render();
  }
}

async function autoReveal(ch: Challenge): Promise<void> {
  busy = 'autoreveal';
  render();
  try {
    for (const key of ch.jury) {
      if (ch.votes[key]?.commitHash && !ch.votes[key]?.revealed) {
        await revealVote(ch, key);
        render();
        await sleep(250);
      }
    }
    if (ch.status === 3) toast(ch.outcome === 1 ? 'Majority: PASS ✅ Settle to release the stake.' : 'Majority: FAIL ❌ Settle to pay the beneficiary.');
  } catch (e) {
    toast(String(e).slice(0, 200), true);
  } finally {
    busy = '';
    render();
  }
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

function stepperHtml(ch: Challenge | undefined): string {
  const steps = ['Stake it', 'Show proof', 'Draw jury', 'Blind vote', 'Reveal', 'Settle'];
  let current = 0;
  if (ch) {
    if (ch.status >= 4) current = 6;
    else if (ch.status === 3) current = 5;
    else if (ch.status === 2) {
      const committed = ch.jury.filter((k) => ch.votes[k]?.commitHash).length;
      const revealed = ch.jury.filter((k) => ch.votes[k]?.revealed).length;
      current = revealed > 0 ? 4 : committed === 3 ? 4 : 3;
    } else if (ch.status === 1) current = 2;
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

function moneyFlowHtml(ch: Challenge): string {
  const perJuror = ch.jury.length ? (ch.feeXlm / 3).toFixed(2) : '0';
  if (ch.outcome === 1) {
    return `<div class="verdict pass">✅ Proof accepted</div>
      <div class="flow">
        <div class="node"><div class="who">Contract escrow</div><div class="amt">${ch.stakeXlm} XLM</div></div>
        <div class="arrow">→</div>
        <div class="node" style="background:var(--lime)"><div class="who">Back to ${esc(ch.challengerLabel)}</div><div class="amt">+${ch.stakeXlm} XLM</div></div>
        <div class="node"><div class="who">Verification fee split ×3 jurors</div><div class="amt">${perJuror} each</div></div>
      </div>
      <p class="small muted">Goal proven, stake returned. The ${ch.feeXlm} XLM fee pays the jury for judging — humans and the AI agent alike.</p>`;
  }
  return `<div class="verdict fail">❌ Proof or pay — pay</div>
    <div class="flow">
      <div class="node"><div class="who">Contract escrow</div><div class="amt">${ch.stakeXlm} XLM</div></div>
      <div class="arrow">→</div>
      <div class="node" style="background:#ffb3a3"><div class="who">Paid to ${esc(ch.beneficiaryLabel)}</div><div class="amt">+${ch.stakeXlm} XLM</div></div>
      <div class="node"><div class="who">Verification fee split ×3 jurors</div><div class="amt">${perJuror} each</div></div>
    </div>
    <p class="small muted">${ch.status === 5 ? 'No proof before the deadline — the stake pays out automatically.' : 'The jury was not convinced.'} That sting is the whole point: next time, show up.</p>`;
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
  const committed = ch.jury.filter((k) => ch.votes[k]?.commitHash).length;
  const revealed = ch.jury.filter((k) => ch.votes[k]?.revealed).length;
  const acting = state.actingJuror;
  const actingRec = acting ? ch.votes[acting] : undefined;
  const captionHasCode = form.proofCaption.toUpperCase().includes(ch.code.toUpperCase());

  let actionHtml = '';
  if (ch.example) {
    actionHtml = `<p class="hint">Example record — start the demo and create your own to play the full flow.</p>`;
  } else if (ch.status === 0 && !expired) {
    actionHtml = `
      <div class="code-box">
        <div class="label">Your daily proof code · 今日验证码</div>
        <div class="code">${esc(ch.code)}</div>
        <div class="why">Show this code <b>inside</b> your proof — hold it up in the video, put it in the caption,
        write it on the whiteboard. It proves the proof is fresh, not recycled.</div>
      </div>
      <label for="proofUri">Proof link (video / post / photo URL)</label>
      <input id="proofUri" data-field="proofUri" type="url" placeholder="https://… your day-7 video, gym selfie, commit, anything" value="${esc(form.proofUri)}" />
      <label for="proofCaption">Proof caption / text (optional — we check the code is in it)</label>
      <input id="proofCaption" data-field="proofCaption" type="text" placeholder="Day 7 done! ${esc(ch.code)}" value="${esc(form.proofCaption)}" />
      <p class="hint" id="caption-check">${form.proofCaption
        ? captionHasCode ? '✅ Code found in caption. The AI juror will love this.' : `⚠️ Code ${esc(ch.code)} not in the caption yet.`
        : 'The sha256 hash of your proof link gets anchored on-chain, so it can’t be swapped later.'}</p>
      <div style="margin-top:16px;display:flex;gap:12px;flex-wrap:wrap">
        <button class="btn lime big" data-action="submit-proof" ${busy ? 'disabled' : ''}>${busy === 'proof' ? '<span class="spin">◌</span> Anchoring…' : '📸 Submit proof'}</button>
      </div>`;
  } else if (ch.status === 0 && expired) {
    actionHtml = `<div class="verdict fail">⏰ Deadline missed</div>
      <p class="sub">No proof arrived. Anyone can now settle — the stake pays the beneficiary. That’s the deal you signed.</p>
      <button class="btn coral big" data-action="settle" ${busy ? 'disabled' : ''}>${busy === 'settle' ? '<span class="spin">◌</span> Settling…' : '💸 Settle — pay out'}</button>`;
  } else if (ch.status === 1) {
    actionHtml = `
      <h3>Proof is in 📸</h3>
      <p class="sub"><a href="${esc(ch.proofUri)}" target="_blank" rel="noopener">${esc(ch.proofUri)}</a><br/>
      <span class="mono small">sha256 ${esc(ch.proofHash.slice(0, 24))}…</span></p>
      <p class="sub">Next: a random jury of 3 is drawn from the bonded pool — humans and AI agents in the same pool, same rules.</p>
      <button class="btn violet big" data-action="assign-jury" ${busy ? 'disabled' : ''}>${busy === 'jury' ? '<span class="spin">◌</span> Drawing…' : '🎲 Draw the jury'}</button>`;
  } else if (ch.status === 2) {
    const allCommitted = committed === 3;
    actionHtml = `
      <h3>The jury · round ${ch.round}</h3>
      <div class="jury-row">${ch.jury.map((k) => jurorCardHtml(ch, k)).join('')}</div>
      ${state.role === 'juror' ? `
        <label for="actingJuror">You are voting as (demo identity)</label>
        <select id="actingJuror" data-field="actingJuror">
          ${ch.jury.map((k) => `<option value="${esc(k)}" ${k === acting ? 'selected' : ''}>${esc(labelFor(k))}${accountByKey(k)?.kind === 1 ? ' 🤖 (AI agent)' : ''}</option>`).join('')}
        </select>
        ${!actingRec?.commitHash ? `
          <div class="vote-row">
            <button class="vote-btn pass ${pendingVote === true ? 'picked' : ''}" data-action="pick-vote" data-vote="pass">✅ Pass<small>Proof is real. Stake goes back.</small></button>
            <button class="vote-btn fail ${pendingVote === false ? 'picked' : ''}" data-action="pick-vote" data-vote="fail">❌ Fail<small>Not convinced. Beneficiary gets paid.</small></button>
          </div>
          <button class="btn ink" data-action="commit" ${busy || pendingVote === null ? 'disabled' : ''}>🔒 Commit vote (blind)</button>
          <p class="hint">Only sha256(vote ‖ salt) goes on-chain. Nobody — not even the other jurors — can see or copy your vote until reveal.</p>`
        : !actingRec.revealed ? `
          <p class="sub" style="margin-top:12px">🔒 ${esc(labelFor(acting))} has committed. ${allCommitted ? 'All 3 in — reveal time!' : `Waiting for ${3 - committed} more commit(s) before reveal.`}</p>
          <button class="btn lime" data-action="reveal" ${busy || !allCommitted ? 'disabled' : ''}>🔓 Reveal my vote</button>`
        : `<p class="sub" style="margin-top:12px">Vote revealed. ${revealed}/3 revealed.</p>`}
      ` : `
        <p class="sub">Jurors are voting blind — commit first, reveal after all 3 are in. Flip to <b>Juror view</b> (top right) to vote as any drawn juror.</p>
        <button class="btn" data-action="role-juror">⚖️ Switch to Juror view</button>`}
      <div style="margin-top:18px;display:flex;gap:10px;flex-wrap:wrap">
        ${committed < 3 ? `<button class="btn small" data-action="auto-commit" ${busy ? 'disabled' : ''}>🤖 Demo autopilot: commit remaining jurors</button>` : ''}
        ${allCommitted && revealed < 3 ? `<button class="btn small lime" data-action="auto-reveal" ${busy ? 'disabled' : ''}>🔓 Reveal all (demo)</button>` : ''}
      </div>
      <p class="hint">Committed ${committed}/3 · Revealed ${revealed}/3 · 2 of 3 decides.</p>`;
  } else if (ch.status === 3) {
    actionHtml = `
      <h3>The jury has spoken · round ${ch.round}</h3>
      <div class="jury-row">${ch.jury.map((k) => jurorCardHtml(ch, k)).join('')}</div>
      <div class="verdict ${ch.outcome === 1 ? 'pass' : 'fail'}">${ch.outcome === 1 ? '✅ Majority: Pass' : '❌ Majority: Fail'}</div>
      <div style="display:flex;gap:12px;flex-wrap:wrap">
        <button class="btn ${ch.outcome === 1 ? 'lime' : 'coral'} big" data-action="settle" ${busy ? 'disabled' : ''}>${busy === 'settle' ? '<span class="spin">◌</span> Settling…' : '🏁 Settle'}</button>
        <button class="btn" data-action="appeal" ${busy ? 'disabled' : ''}>📣 Appeal (${ch.feeXlm} XLM bond, fresh jury)</button>
      </div>
      <p class="hint">Think the jury got it wrong? Appeal posts a bond and draws a brand-new jury for round ${ch.round + 1}.</p>`;
  } else if (ch.status >= 4) {
    actionHtml = `
      ${ch.jury.length ? `<div class="jury-row">${ch.jury.map((k) => jurorCardHtml(ch, k)).join('')}</div>` : ''}
      ${moneyFlowHtml(ch)}
      <button class="btn lime" data-action="scroll-create">🔁 New challenge</button>`;
  }

  return `<div class="card" id="arena">
    <span class="tag coral">The arena</span>
    <div class="ch-head">
      <div>
        <div class="mono small muted">CHALLENGE #${ch.id}${ch.example ? ' · EXAMPLE' : ''} · ROUND ${ch.round}</div>
        <div class="ch-goal">${esc(ch.goal)}</div>
      </div>
      <span class="status ${STATUS_CLASS[ch.status]}">${STATUS_LABEL[ch.status]}</span>
    </div>
    ${stepperHtml(ch)}
    <div class="kv">
      <div class="cell"><div class="k">Commitment stake</div><div class="v">${ch.stakeXlm} XLM</div></div>
      <div class="cell"><div class="k">Verification fee</div><div class="v">${ch.feeXlm} XLM</div></div>
      <div class="cell"><div class="k">Deadline</div><div class="v countdown ${expired ? 'urgent' : ''}" data-countdown="${ch.deadline}">${ch.status >= 4 ? 'done' : fmtCountdown(ch.deadline - now)}</div></div>
      <div class="cell"><div class="k">If it fails, pays</div><div class="v" style="font-size:.95rem">${esc(ch.beneficiaryLabel)}</div></div>
      <div class="cell"><div class="k">Challenger</div><div class="v mono">${esc(shortAddr(ch.challenger))}</div></div>
      <div class="cell"><div class="k">Proof code</div><div class="v mono">${esc(ch.code)}</div></div>
    </div>
    ${ch.proofUri && ch.status >= 2 ? `<p class="small" style="margin-bottom:8px">📸 Proof: <a href="${esc(ch.proofUri)}" target="_blank" rel="noopener">${esc(ch.proofUri)}</a>
      <span class="mono muted">· sha256 ${esc(ch.proofHash.slice(0, 16))}…</span></p>` : ''}
    ${actionHtml}
  </div>`;
}

function createCardHtml(): string {
  const ready = Boolean(challengerAccount());
  const presets = [
    'Post an AI video every day for 7 days',
    'Gym 5× this week — photo proof each time',
    'Ship my side project before Sunday',
    'No sugar for 14 days',
    '连发7天AI视频，断更赔付',
  ];
  return `<div class="card" id="create">
    <span class="tag lime">Step 1 · Stake it</span>
    <h2>Make a promise.<br/>Back it with XLM.</h2>
    <p class="sub">Lock a <b>commitment stake</b> in the contract. Prove the goal to a random jury and it all comes back.
    Flake, and your chosen beneficiary gets paid. Willpower, with receipts.</p>
    <label for="goal">Your goal</label>
    <input id="goal" data-field="goal" type="text" value="${esc(form.goal)}" maxlength="120" />
    <div class="preset-row">${presets.map((p) => `<button class="preset" data-action="preset" data-goal="${esc(p)}">${esc(p)}</button>`).join('')}</div>
    <div class="form-row">
      <div><label for="stake">Stake (XLM)</label>
        <input id="stake" data-field="stake" type="number" min="1" step="1" value="${esc(form.stake)}" /></div>
      <div><label for="fee">Verification fee (XLM)</label>
        <input id="fee" data-field="fee" type="number" min="0" step="0.5" value="${esc(form.fee)}" />
        <p class="hint">Split by the 3 jurors.</p></div>
      <div><label for="duration">Duration</label>
        <select id="duration" data-field="durationMin">
          ${[['2', '2 minutes (demo)'], ['5', '5 minutes (demo)'], ['10', '10 minutes'], ['60', '1 hour'], ['1440', '1 day'], ['10080', '7 days']]
            .map(([v, l]) => `<option value="${v}" ${form.durationMin === v ? 'selected' : ''}>${l}</option>`).join('')}
        </select></div>
    </div>
    <label for="beneficiary">Beneficiary if you fail (address)</label>
    <input id="beneficiary" data-field="beneficiary" type="text" placeholder="Start the demo to pre-fill a demo beneficiary" value="${esc(form.beneficiary)}" />
    <p class="hint">Pick someone you’d hate to pay — a rival, a charity, your most smug friend. Spite is a feature.</p>
    <div style="margin-top:18px;display:flex;gap:12px;flex-wrap:wrap">
      <button class="btn coral big" data-action="create" ${busy || !ready ? 'disabled' : ''}>
        ${busy === 'create' ? '<span class="spin">◌</span> Locking stake…' : '🔥 Lock my stake'}</button>
      <button class="btn" data-action="timeout-demo" ${busy || !ready ? 'disabled' : ''}>⏰ Timeout payout demo (15s)</button>
    </div>
    ${ready ? '' : '<p class="hint" style="margin-top:10px">👆 Hit <b>Start demo</b> first — it generates accounts and funds them from Friendbot. No wallet needed.</p>'}
  </div>`;
}

function accountsCardHtml(): string {
  if (!state.accounts.length) {
    return `<div class="card"><span class="tag">No wallet? No problem</span>
      <h2>One-click demo</h2>
      <p class="sub">We generate <b>1 challenger + 5 jurors</b> (4 humans, 1 AI agent) right in your browser,
      fund them from Friendbot, and register the jurors into the bonded pool. Judges: this is the whole setup.</p>
      <button class="btn lime big" data-action="start-demo" ${busy ? 'disabled' : ''}>▶ Start demo</button>
      <p class="hint" style="margin-top:12px">Testnet demo accounts generated in your browser. Keys live in localStorage — never use them for real funds.</p>
    </div>`;
  }
  const rows = state.accounts.map((a) => {
    const seed = JUROR_SEEDS.find((s) => s.label === a.label);
    return `<div class="entry" style="display:flex;justify-content:space-between;gap:8px;padding:8px 0;border-bottom:2px dashed #0a0a0f22">
      <span>${a.role === 'challenger' ? '🙋' : seed?.avatar ?? '🧑'} <b>${esc(a.label)}</b>
        <span class="kind ${a.kind === 1 ? 'ai' : 'human'}" style="font-family:var(--font-mono);font-size:.62rem;font-weight:700;border:2px solid var(--ink);border-radius:999px;padding:1px 7px;${a.kind === 1 ? 'background:var(--violet);color:#fff' : 'background:var(--cyan)'}">${a.role === 'challenger' ? 'CHALLENGER' : a.kind === 1 ? 'AI AGENT' : 'HUMAN JUROR'}</span></span>
      <span class="mono small"><a href="${explorerAccountUrl(a.publicKey)}" target="_blank" rel="noopener" title="${esc(a.publicKey)}">${shortAddr(a.publicKey)}</a>
      ${a.role === 'juror' ? `· bond ${a.stakeXlm} · rep ${a.reputation} ${a.registered ? '· ✓ in pool' : ''}` : ''}</span>
    </div>`;
  }).join('');
  return `<div class="card"><span class="tag lime">Demo accounts</span>
    <h2>Your cast</h2>
    <p class="sub small">Testnet demo accounts generated in your browser (localStorage). Role switch up top flips Challenger ⇄ Juror view.</p>
    ${rows}
    <div style="margin-top:14px;display:flex;gap:10px;flex-wrap:wrap">
      <button class="btn small" data-action="start-demo" ${busy ? 'disabled' : ''}>${busy === 'demo' ? `<span class="spin">◌</span> ${esc(demoStep || 'Working…')}` : state.accounts.every((a) => a.funded && (a.role !== 'juror' || a.registered)) ? '▶ Go to the arena' : '↻ Finish setup / top up'}</button>
      <button class="btn small" data-action="reset-demo" ${busy ? 'disabled' : ''}>🗑 Reset demo</button>
    </div>
    ${demoStep ? `<p class="hint" style="margin-top:10px"><span class="spin">◌</span> ${esc(demoStep)}</p>` : ''}
  </div>`;
}

function txLogHtml(): string {
  const entries = state.txlog.length
    ? state.txlog.map((t) => `<div class="entry">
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
    : JUROR_SEEDS.map((s) => ({ label: s.label, kind: s.kind, stakeXlm: s.stakeXlm, reputation: 100, registered: false, publicKey: '' })))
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
    <p class="section-sub">Humans and AI agents, <b>same pool, same bond, same blind vote</b>. Jurors stake a bond and earn the
    verification fee; siding against the majority costs reputation. The AI agent bonds heavier — it can judge at 3 AM, so it should have more skin in the game.
    Jury selection is a random on-chain draw of 3; 2 of 3 decides.</p>
    <div class="pool-grid">${cards}</div>`;
}

function challengesHtml(): string {
  const rows = state.challenges.map((ch) => `<tr class="clickable ${activeChallenge()?.id === ch.id ? 'active-row' : ''}" data-action="select-challenge" data-id="${ch.id}">
    <td class="mono">#${ch.id}${ch.example ? '<br/><span class="muted">example</span>' : ''}</td>
    <td><b>${esc(ch.goal)}</b><br/><span class="small muted">${esc(ch.challengerLabel)} → pays ${esc(ch.beneficiaryLabel)} on fail</span></td>
    <td><b>${ch.stakeXlm} XLM</b><br/><span class="small muted">fee ${ch.feeXlm}</span></td>
    <td><span class="status ${STATUS_CLASS[ch.status]}">${STATUS_LABEL[ch.status]}</span>
      ${ch.outcome ? `<br/><span class="small">${ch.outcome === 1 ? '✅ pass' : '❌ fail'}</span>` : ''}</td>
    <td class="countdown" data-countdown="${ch.deadline}">${ch.status >= 4 ? '—' : fmtCountdown(ch.deadline - Date.now())}</td>
  </tr>`).join('');

  // Leaderboard: challengers by record, jurors by reputation.
  const byChallenger = new Map<string, { label: string; pass: number; fail: number; staked: number }>();
  for (const ch of state.challenges) {
    const rec = byChallenger.get(ch.challengerLabel) ?? { label: ch.challengerLabel, pass: 0, fail: 0, staked: 0 };
    rec.staked += ch.stakeXlm;
    if (ch.status >= 4) { if (ch.outcome === 1) rec.pass++; else rec.fail++; }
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
    ['1', 'Stake it 🔥', 'Lock a commitment stake in the Soroban contract and name a beneficiary. Choose someone you really don’t want to pay.'],
    ['2', 'Prove it 📸', 'The contract issues a fresh proof code. Show it inside your video / photo / post, submit the link — its sha256 hash is anchored on-chain.'],
    ['3', 'Face the jury 🎲', '3 jurors are drawn at random from the bonded pool. Humans and AI agents sit side by side, bonded and reputation-scored.'],
    ['4', 'Blind vote 🔒', 'Commit–reveal: jurors first post sha256(vote ‖ salt), then reveal. No copying, no herding, no last-second flips.'],
    ['5', 'Settle 🏁', '2 of 3 pass → stake back to you, fee split by jurors. Fail or no-show → beneficiary gets paid. Disagree? Appeal for a fresh jury.'],
  ];
  return `<h2 class="section-title" id="how">How it works</h2>
    <p class="section-sub">Self-discipline is hard. Self-discipline with money on the line and a jury watching is… also hard, but it works.
    自律靠意志，意志靠押金。</p>
    <div class="how-grid">${steps.map(([n, t, p]) => `<div class="how"><div class="num">${n}</div><h3>${t}</h3><p>${p}</p></div>`).join('')}</div>`;
}

function render(): void {
  const app = document.getElementById('app');
  if (!app) return;
  const tickerItems = ['Proof or pay', 'Commitment stakes on Stellar', 'Humans + AI agents, one jury pool',
    'Commit–reveal blind voting', '2 of 3 decides', 'No proof? Beneficiary gets paid', '说到做到，做不到赔付'];
  const ticker = [...tickerItems, ...tickerItems].map((t) => `<span>${esc(t)}</span><span class="dot">✦</span>`).join('');

  app.innerHTML = `
  <header>
    <div class="logo">Proof <span class="or">or</span> <span class="pay">Pay</span></div>
    <span class="badge testnet">Stellar testnet</span>
    ${deployed()
      ? `<span class="badge live" title="${esc(CONTRACT_ID)}">● Contract live ${shortAddr(CONTRACT_ID)}</span>`
      : '<span class="badge sim">◇ Local simulation — contract not deployed yet</span>'}
    <div class="spacer"></div>
    <div class="role-switch" role="tablist" aria-label="View as">
      <button data-action="role" data-role="challenger" class="${state.role === 'challenger' ? 'active' : ''}">🙋 Challenger</button>
      <button data-action="role" data-role="juror" class="${state.role === 'juror' ? 'active' : ''}">⚖️ Juror</button>
    </div>
    <button class="btn lime small" data-action="start-demo" ${busy ? 'disabled' : ''}>${busy === 'demo' ? '<span class="spin">◌</span> Setting up…' : '▶ Start demo'}</button>
  </header>

  <section class="hero">
    <div class="sticker s1">2 of 3<br/>decides ⚖️</div>
    <div class="sticker s2">Humans + AI<br/>one jury pool 🤖</div>
    <span class="kicker">✦ Commitment stakes · Soroban smart contract ✦</span>
    <h1>Put XLM where<br/>your <span class="hl-lime">mouth</span> is.<br/><span class="hl-coral">Proof — or pay.</span></h1>
    <p class="lede">Stake testnet XLM on a goal — <b>7 days of videos, 5 gym sessions, ship the thing</b>.
    Post proof with the day’s secret code, face a <b>random jury of bonded humans and AI agents</b> voting blind,
    and get your stake back. Flake, and your beneficiary gets paid instead. No excuses, just receipts.</p>
    <div class="hero-cta">
      <button class="btn coral big" data-action="start-demo" ${busy ? 'disabled' : ''}>${state.accounts.length ? '▶ Demo is ready — play' : '▶ Start demo (no wallet)'}</button>
      <a class="btn big" href="#how">How it works</a>
      <p class="hero-note">One click generates demo accounts in your browser, funds them via Friendbot and seats the jury. ~30 seconds to your first verdict.</p>
    </div>
  </section>
  <div class="ticker"><div class="track">${ticker}</div></div>

  <main id="play">
    ${deployed()
      ? `<div class="banner live">🟢 <b>Live on Stellar testnet.</b> Contract <span class="mono">${esc(shortAddr(CONTRACT_ID))}</span> — every action below is a real Soroban transaction. Demo accounts are generated in your browser and funded by Friendbot.</div>`
      : `<div class="banner">🟣 <b>Local simulation mode.</b> The contract isn’t deployed yet (<span class="mono">CONTRACT_ID</span> in <span class="mono">src/config.ts</span> is still a placeholder),
        so the full flow runs locally with demo data — no fake transaction hashes. Paste the deployed contract id into config and this exact UI goes live on testnet.</div>`}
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
    <a href="https://stellar.expert/explorer/testnet" target="_blank" rel="noopener">stellar.expert ↗</a><br/>
    说到做到，做不到就赔付。Proof, or pay.
  </div></footer>
  <div id="toast" class="toast" role="status"></div>`;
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
        if (state.accounts.length && state.accounts.every((a) => a.funded && (a.role !== 'juror' || a.registered))) {
          document.getElementById('play')?.scrollIntoView({ behavior: 'smooth' });
        } else await startDemo();
        break;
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
      case 'timeout-demo':
        await createChallenge({ goal: 'Timeout demo: post nothing, pay the beneficiary', stake: 25, fee: 3, durationSecs: 15 });
        toast('15-second challenge live. Submit nothing — watch it expire, then settle.');
        break;
      case 'submit-proof': if (ch) await submitProof(ch); break;
      case 'assign-jury': if (ch) await assignJury(ch); break;
      case 'pick-vote': pendingVote = target.dataset.vote === 'pass'; render(); break;
      case 'commit':
        if (ch && state.actingJuror && pendingVote !== null) {
          busy = 'commit'; render();
          try {
            await commitVote(ch, state.actingJuror, pendingVote);
            toast(`🔒 ${labelFor(state.actingJuror)} committed — vote stays blind until reveal.`);
            pendingVote = null;
            const next = ch.jury.find((k) => !ch.votes[k]?.commitHash);
            if (next) state.actingJuror = next;
            save();
          } catch (e) { toast(String(e).slice(0, 200), true); }
          finally { busy = ''; render(); }
        }
        break;
      case 'reveal':
        if (ch && state.actingJuror) {
          busy = 'reveal'; render();
          try { await revealVote(ch, state.actingJuror); toast('🔓 Vote revealed.'); }
          catch (e) { toast(String(e).slice(0, 200), true); }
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
        save(); render();
        document.getElementById('arena')?.scrollIntoView({ behavior: 'smooth' });
        break;
      }
      case 'scroll-create': document.getElementById('create')?.scrollIntoView({ behavior: 'smooth' }); break;
    }
  })();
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
        ? '✅ Code found in caption. The AI juror will love this.'
        : `⚠️ Code ${ch.code} not in the caption yet.`;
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
  if (ch && ch.status === 0 && now > ch.deadline && expiryRenderedFor !== `${ch.id}`) {
    expiryRenderedFor = `${ch.id}`;
    render();
    toast('⏰ Deadline missed — settle to pay the beneficiary.', true);
  }
}, 1000);

// Restore beneficiary pre-fill for returning demo users.
if (!form.beneficiary && jurorAccounts().length) form.beneficiary = jurorAccounts()[3].publicKey;
render();
