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
 * The appeal deposit joins the jury reward pool only when the appellant is
 * the ultimate loser (pass → beneficiary loses; fail → challenger loses).
 * If the appellant won the appeal, their deposit refunds instead.
 */
export function appealFeeInRewardPool(ch: {
  round: number; outcome: number; appellant?: string;
  challenger: string; beneficiary: string;
}): boolean {
  if (ch.round < 2 || !ch.appellant) return false;
  const loser = ch.outcome === 1 ? ch.beneficiary : ch.outcome === 2 ? ch.challenger : '';
  return Boolean(loser) && ch.appellant === loser;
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

/** Invite payloads are untrusted input — bound every field before use. */
export function sanitizeInvite(raw: Record<string, unknown>): {
  cid: number; label: string; poolId?: string; goal: string;
  challengerLabel: string; proofPhoto: string; proofText: string;
} | null {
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
