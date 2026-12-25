/** Pure UI/settlement helpers — unit-tested in frontend/test/logic.test.mjs. */

export const isTerminalStatus = (status: number): boolean =>
  status === 4 || status === 5 || status === 7;

export type SettlementKind =
  | 'pending' | 'expired' | 'declined' | 'default-pass'
  | 'pass' | 'pass-votes-unknown' | 'fail';

/**
 * Classify a settled challenge for display. Chain status/outcome are the
 * truth; locally-known revealed votes are NOT. A device that never saw the
 * votes (friend's phone, second browser) has zero local reveals even when
 * the jury voted FAIL and paid the beneficiary — that must never render as
 * "no votes revealed — refunded" (round-4 review A3).
 */
export function settlementKind(ch: {
  status: number; outcome: number; juryCount: number; localRevealed: number;
}): SettlementKind {
  if (ch.status === 5) return 'expired';
  if (ch.status === 7) return 'declined';
  if (ch.status !== 4) return 'pending';
  if (ch.outcome === 2) return 'fail';
  if (ch.outcome === 1 && ch.juryCount === 0) return 'default-pass';
  if (ch.outcome === 1 && ch.localRevealed === 0 && ch.juryCount > 0) return 'pass-votes-unknown';
  if (ch.outcome === 1) return 'pass';
  return 'pending';
}

/**
 * Uncommitted vote picks, keyed by challenge + juror identity. One shared
 * `pendingVote` lost the pick whenever the demo identity switcher changed
 * juror (and could leak one juror's pick to another); keying by identity
 * keeps each juror's own pass/fail choice until they commit it.
 */
export type VoteSelections = Map<string, boolean>;

const voteSelectionKey = (challengeId: number, jurorKey: string): string =>
  `${challengeId}:${jurorKey}`;

/** The juror's current pick for this challenge, or null if they haven't picked. */
export function getVoteSelection(
  selections: VoteSelections, challengeId: number, jurorKey: string,
): boolean | null {
  const key = voteSelectionKey(challengeId, jurorKey);
  return selections.has(key) ? (selections.get(key) as boolean) : null;
}

export function setVoteSelection(
  selections: VoteSelections, challengeId: number, jurorKey: string, vote: boolean,
): void {
  selections.set(voteSelectionKey(challengeId, jurorKey), vote);
}

export function clearVoteSelection(
  selections: VoteSelections, challengeId: number, jurorKey: string,
): void {
  selections.delete(voteSelectionKey(challengeId, jurorKey));
}

/**
 * An invite link may carry a secret only for the demo *friend* account that
 * is this challenge's beneficiary. Never export the challenger's or a
 * juror's secret just because a (possibly tampered) challenge names them as
 * beneficiary — that is how a modified invite could steal browser keys
 * (round-4 review A4). Other cases get a secret-free watch link.
 */
export function canExportInviteSecret(
  account: { role: string; publicKey: string } | undefined,
  beneficiary: string,
): boolean {
  return Boolean(account && account.role === 'friend' && account.publicKey === beneficiary);
}

/**
 * Invite links are bound to the contract they were minted for (payload v3
 * carries `contract`). A link from a previous deployment — including every
 * pre-v3 link, which has no contract field at all — names challenge ids
 * that mean something else (or nothing) on the current contract, so it
 * must be refused before any identity/challenge import happens.
 */
export function inviteMatchesContract(
  raw: Record<string, unknown>, currentContractId: string,
): boolean {
  if (raw.v === 4) return typeof raw.contractTag === 'string' && raw.contractTag === contractTag(currentContractId);
  return typeof raw.contract === 'string' && raw.contract === currentContractId;
}

/** Short invites name their contract by the last 8 characters of its id. */
const contractTag = (contractId: string): string => contractId.slice(-8);

/**
 * Short invite (v4), for asking the friend to accept: contract tag, challenge
 * id and the friend's demo secret only — everything else is read from chain.
 * Short enough that chat apps keep the whole link tappable. No juror keys and
 * no proof photo; once a proof exists the long v3 link carries those.
 */
export function shortInvitePayload(contractId: string, cid: number, secret: string): string {
  return `s-${contractTag(contractId)}-${cid}-${secret}`;
}

/**
 * Find and decode the invite in a location hash or in a whole pasted chat
 * message. Chat apps may cut the tappable part of a long link while still
 * delivering its full text, and may wrap that text over several lines, so
 * pieces split by whitespace are joined until they decode. Returns null
 * when no complete invite is found. The result is still untrusted: callers
 * must pass it through sanitizeInvite().
 */
export function decodeInviteText(text: string): Record<string, unknown> | null {
  for (const part of text.split('#invite=').slice(1)) {
    let b64 = '';
    for (const piece of part.trimStart().split(/\s+/)) {
      const run = piece.match(/^[A-Za-z0-9_-]*/)?.[0] ?? '';
      b64 += run;
      // A Stellar secret is always 56 characters, so a cut short link never matches.
      const short = b64.match(/^s-([A-Z2-7]{8})-(\d{1,10})-(S[A-Z2-7]{55})$/);
      if (short) return { v: 4, contractTag: short[1], cid: Number(short[2]), secret: short[3] };
      try {
        const bin = atob(b64.replace(/-/g, '+').replace(/_/g, '/'));
        const parsed: unknown = JSON.parse(
          new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
      } catch { /* incomplete so far — try with the next piece */ }
      if (run !== piece) break; // other text follows: the link ended here
    }
  }
  return null;
}

/** Invite payloads are untrusted input — bound every field before use. */
export function sanitizeInvite(raw: Record<string, unknown>, currentContractId: string): {
  cid: number; contract: string; label: string; poolId?: string; goal: string;
  challengerLabel: string; proofPhoto: string; proofText: string;
} | null {
  if (!inviteMatchesContract(raw, currentContractId)) return null;
  const cid = Number(raw.cid);
  if (!Number.isInteger(cid) || cid < 1 || cid > 1_000_000_000) return null;
  const poolId = typeof raw.poolId === 'string' && /^\d{1,20}$/.test(raw.poolId)
    ? raw.poolId : undefined;
  const photo = typeof raw.proofPhoto === 'string' ? raw.proofPhoto : '';
  const safePhoto = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(photo) && photo.length < 600_000
    ? photo : '';
  const text = (v: unknown, max: number): string =>
    typeof v === 'string' ? v.slice(0, max) : '';
  return {
    cid,
    contract: currentContractId,
    label: text(raw.label, 40) || 'Your friend',
    poolId,
    goal: text(raw.goal, 200),
    challengerLabel: text(raw.challengerLabel, 40) || 'Your friend',
    proofPhoto: safePhoto,
    proofText: text(raw.proofText, 500),
  };
}

/**
 * Idempotency records match on op + target + fingerprint. Two concurrent
 * creates with different goals/stakes from the same account are two logical
 * operations, not a retry of one (round-4 review A2).
 */
export function idemMatches(
  rec: { op: string; target: string; fingerprint: string; status: string; synced?: boolean },
  op: string, target: string, fingerprint: string,
): boolean {
  return rec.op === op && rec.target === target && rec.fingerprint === fingerprint &&
    (rec.status === 'pending' || rec.status === 'unknown' ||
      (rec.status === 'confirmed' && !rec.synced));
}

/**
 * Refresh-during-create recovery state for one idempotency record.
 * 'scan': keep asking the chain (the tx may not have landed yet when the
 * page reloads — a single boot-time scan races ledger close and loses the
 * challenge). 'expired': a pending/unknown attempt older than the tx
 * validity window can never land, so stop scanning and let it be marked
 * failed. A 'confirmed' record DID land, so it scans until synced no
 * matter how old it is. 'done': nothing to recover.
 */
export function pendingCreateRecoveryState(
  rec: { status: string; synced?: boolean; createdAt: number },
  now: number,
  validityMs: number,
): 'scan' | 'expired' | 'done' {
  if (rec.synced || rec.status === 'failed') return 'done';
  if (rec.status === 'confirmed') return 'scan';
  return now - rec.createdAt > validityMs ? 'expired' : 'scan';
}

/** Stellar sequence collisions are safe to retry with a fresh sequence. */
export function isBadSequenceError(e: unknown): boolean {
  return /tx_bad_seq|bad_seq|sequence.*(mismatch|too (low|high))|invalid sequence/i.test(String(e));
}

/**
 * The network refused the transaction because its fee bid was below what a
 * busy ledger demanded (testnet surge pricing). Nothing was queued, so it is
 * safe to re-send with a higher bid.
 */
export function isInsufficientFeeError(e: unknown): boolean {
  return /insufficient_?fee/i.test(String(e));
}

/**
 * Inclusion-fee bids in stroops, tried in order. A bid is a ceiling, not a
 * price: a quiet ledger still charges the 100-stroop base fee, so the first
 * bid costs nothing extra in normal times. The 100-stroop bid used before was
 * refused whenever testnet surged (observed minimum then: ~780,000 stroops).
 */
/** A proof photo must be big enough to show something: shorter side in pixels. */
export const MIN_PROOF_PHOTO_PX = 120;
export function proofPhotoTooSmall(width: number, height: number): boolean {
  return !(Math.min(width, height) >= MIN_PROOF_PHOTO_PX);
}

/** The contract refused the call because one of the challenge's deadlines has
 *  passed (Error::DeadlinePassed = 8). The SDK reports it as "Error(Contract, #8)". */
export function isDeadlinePassedError(e: unknown): boolean {
  return /DeadlinePassed|\(Contract, #8\)/.test(String(e));
}

export const INCLUSION_FEE_BIDS = [1_000_000, 5_000_000, 20_000_000] as const;

export function inclusionFeeBid(feeAttempt: number): string {
  const i = Math.max(0, Math.min(Math.floor(feeAttempt) || 0, INCLUSION_FEE_BIDS.length - 1));
  return String(INCLUSION_FEE_BIDS[i]);
}

/** Contract cap on the jury-fee deposit, in XLM (MAX_FEE in the contract). */
export const MAX_FEE_XLM = 10_000;

/**
 * create_challenge rejects (InvalidAmount #3) a jury-fee deposit above the
 * stake or above MAX_FEE_XLM. Checking it here lets the form say exactly
 * what to change instead of surfacing a raw contract error.
 */
export function feeCapError(stake: number, fee: number): 'aboveStake' | 'aboveMax' | null {
  if (fee > MAX_FEE_XLM) return 'aboveMax';
  if (fee > stake) return 'aboveStake';
  return null;
}

/**
 * Has an active challenge (status 6) missed its proof deadline, as far as the
 * page may say so? The page clock reaches the deadline while a proof sent just
 * before it can still be on its way to the ledger. While that send is in
 * flight the chain's answer decides: the page must not announce a payout and
 * then report the proof as submitted seconds later.
 */
export function proofDeadlineMissed(status: number, nowMs: number, deadlineMs: number, proofInFlight: boolean): boolean {
  return status === 6 && nowMs > deadlineMs && !proofInFlight;
}

/**
 * Split commit/reveal deadlines: reveal opens only when every juror has
 * committed or the commit deadline has passed — whichever first — so no
 * juror can see another's vote before locking in their own (the contract
 * enforces the same gate with TooEarly). A missing commit deadline
 * (unsynced challenge) keeps reveal locked until all commit.
 */
export function commitIsOpen(nowMs: number, commitDeadlineMs: number | null | undefined): boolean {
  return !commitDeadlineMs || nowMs <= commitDeadlineMs;
}

export function revealIsOpen(
  committed: number, jurySize: number, nowMs: number, commitDeadlineMs: number | null | undefined,
): boolean {
  if (jurySize > 0 && committed >= jurySize) return true;
  return Boolean(commitDeadlineMs && nowMs > commitDeadlineMs);
}

/** Seconds the device clock may differ from chain time before we warn. */
export const CLOCK_SKEW_WARN_SECS = 60;

/**
 * Device clock minus chain clock, in whole seconds (positive = device is
 * fast). `ledgerClosedAtMs` is the close time of the latest ledger, which
 * trails real time by a few seconds, so small values mean nothing.
 */
export function clockSkewSecs(deviceNowMs: number, ledgerClosedAtMs: number): number {
  return Math.round((deviceNowMs - ledgerClosedAtMs) / 1000);
}

/** null when the clock is close enough; else which way it is off. */
export function clockSkewProblem(skewSecs: number): 'fast' | 'slow' | null {
  if (!Number.isFinite(skewSecs)) return null;
  if (skewSecs > CLOCK_SKEW_WARN_SECS) return 'fast';
  if (skewSecs < -CLOCK_SKEW_WARN_SECS) return 'slow';
  return null;
}

/** Typical age of the latest closed ledger at the moment we read it. */
export const LEDGER_LAG_SECS = 5;
/** Below this the device clock is left alone: a 2-minute transaction
 *  window and the settle retry already absorb it. */
export const CLOCK_CORRECT_MIN_SECS = 30;

/**
 * How many ms to subtract from the device clock to get chain time. 0 for
 * a clock that is close enough, so normal devices behave exactly as before.
 */
export function clockCorrectionMsFor(skewSecs: number): number {
  if (!Number.isFinite(skewSecs)) return 0;
  const off = skewSecs - LEDGER_LAG_SECS;
  return Math.abs(off) > CLOCK_CORRECT_MIN_SECS ? off * 1000 : 0;
}
