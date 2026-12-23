import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  appealFeeInRewardPool, canExportInviteSecret, idemMatches,
  isBadSequenceError, pendingCreateRecoveryState, sanitizeInvite, settlementKind,
} from '../src/logic.ts';

test('A3: settled FAIL with no local votes is fail, never refunded', () => {
  assert.equal(settlementKind({ status: 4, outcome: 2, juryCount: 3, localRevealed: 0 }), 'fail');
  assert.equal(settlementKind({ status: 4, outcome: 1, juryCount: 3, localRevealed: 0 }), 'pass-votes-unknown');
  assert.equal(settlementKind({ status: 4, outcome: 1, juryCount: 0, localRevealed: 0 }), 'default-pass');
  assert.equal(settlementKind({ status: 5, outcome: 2, juryCount: 0, localRevealed: 0 }), 'expired');
});

test('A4: only the beneficiary friend secret may be exported', () => {
  assert.equal(canExportInviteSecret({ role: 'friend', publicKey: 'G1' }, 'G1'), true);
  assert.equal(canExportInviteSecret({ role: 'challenger', publicKey: 'G1' }, 'G1'), false);
  assert.equal(canExportInviteSecret({ role: 'juror', publicKey: 'G1' }, 'G1'), false);
  assert.equal(canExportInviteSecret({ role: 'friend', publicKey: 'G2' }, 'G1'), false);
  assert.equal(canExportInviteSecret(undefined, 'G1'), false);
});

test('invite payload is bounded and photo is image-only', () => {
  assert.equal(sanitizeInvite({ cid: -1 }), null);
  assert.equal(sanitizeInvite({ cid: 1.5 }), null);
  const ok = sanitizeInvite({ cid: 15, poolId: '42', goal: 'x'.repeat(500), proofPhoto: 'javascript:alert(1)', proofText: 'y'.repeat(900) });
  assert.equal(ok.goal.length, 200);
  assert.equal(ok.proofPhoto, '');
  assert.equal(ok.proofText.length, 500);
  assert.equal(sanitizeInvite({ cid: 1, poolId: 'evil' }).poolId, undefined);
});

test('A2: concurrent creates with different params are not one idempotent op', () => {
  const rec = { op: 'create_challenge', target: 'challenger:G1', fingerprint: 'goal=a', status: 'pending' };
  assert.equal(idemMatches(rec, 'create_challenge', 'challenger:G1', 'goal=a'), true);
  assert.equal(idemMatches(rec, 'create_challenge', 'challenger:G1', 'goal=b'), false);
  assert.equal(isBadSequenceError(new Error('tx_bad_seq')), true);
  assert.equal(isBadSequenceError(new Error('contract #18')), false);
});

test('appeal fee joins pool only when appellant ultimately loses', () => {
  const base = { round: 2, challenger: 'GC', beneficiary: 'GB' };
  assert.equal(appealFeeInRewardPool({ ...base, outcome: 1, appellant: 'GB' }), true);
  assert.equal(appealFeeInRewardPool({ ...base, outcome: 1, appellant: 'GC' }), false);
  assert.equal(appealFeeInRewardPool({ ...base, outcome: 2, appellant: 'GC' }), true);
  assert.equal(appealFeeInRewardPool({ ...base, outcome: 2, appellant: 'GB' }), false);
  assert.equal(appealFeeInRewardPool({ ...base, round: 1, outcome: 2, appellant: 'GC' }), false);
});

test('refresh-during-create recovery keeps scanning until landed or expired', () => {
  const validity = 180_000;
  const now = 1_000_000;
  // Reloaded while the tx is still in flight: must keep scanning, not give up.
  assert.equal(pendingCreateRecoveryState({ status: 'pending', createdAt: now - 5_000 }, now, validity), 'scan');
  assert.equal(pendingCreateRecoveryState({ status: 'unknown', createdAt: now - 60_000 }, now, validity), 'scan');
  // Past tx validity and never landed: stop, mark failed.
  assert.equal(pendingCreateRecoveryState({ status: 'pending', createdAt: now - validity - 1 }, now, validity), 'expired');
  // Confirmed = it landed; scan until synced however old.
  assert.equal(pendingCreateRecoveryState({ status: 'confirmed', createdAt: now - 86_400_000 }, now, validity), 'scan');
  assert.equal(pendingCreateRecoveryState({ status: 'confirmed', synced: true, createdAt: now }, now, validity), 'done');
  assert.equal(pendingCreateRecoveryState({ status: 'failed', createdAt: now }, now, validity), 'done');
});
