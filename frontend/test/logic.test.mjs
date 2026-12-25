import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  canExportInviteSecret, clearVoteSelection, decodeInviteText, shortInvitePayload, clockCorrectionMsFor, clockSkewProblem, clockSkewSecs, feeCapError, getVoteSelection, idemMatches,
  INCLUSION_FEE_BIDS, inclusionFeeBid, inviteMatchesContract, isBadSequenceError, isInsufficientFeeError, pendingCreateRecoveryState,
  isDeadlinePassedError, MIN_PROOF_PHOTO_PX, proofDeadlineMissed, proofPhotoTooSmall, revealIsOpen, commitIsOpen,
  sanitizeInvite, setVoteSelection, settlementKind,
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
  const contract = 'CCURRENT';
  assert.equal(sanitizeInvite({ cid: -1, contract }, contract), null);
  assert.equal(sanitizeInvite({ cid: 1.5, contract }, contract), null);
  const ok = sanitizeInvite({ cid: 15, contract, poolId: '42', goal: 'x'.repeat(500), proofPhoto: 'javascript:alert(1)', proofText: 'y'.repeat(900) }, contract);
  assert.equal(ok.contract, contract);
  assert.equal(ok.goal.length, 200);
  assert.equal(ok.proofPhoto, '');
  assert.equal(ok.proofText.length, 500);
  assert.equal(sanitizeInvite({ cid: 1, contract, poolId: 'evil' }, contract).poolId, undefined);
});

test('invite links are bound to the current contract (v3)', () => {
  const contract = 'CCURRENT';
  // Minted for this contract: accepted.
  assert.equal(inviteMatchesContract({ v: 3, contract }, contract), true);
  assert.notEqual(sanitizeInvite({ v: 3, cid: 15, contract }, contract), null);
  // Pre-v3 link: no contract field at all — expired, never imported.
  assert.equal(inviteMatchesContract({ v: 2, cid: 15 }, contract), false);
  assert.equal(sanitizeInvite({ v: 2, cid: 15 }, contract), null);
  // Minted for a previous deployment: expired, never imported.
  assert.equal(inviteMatchesContract({ v: 3, cid: 15, contract: 'COLDCONTRACT' }, contract), false);
  assert.equal(sanitizeInvite({ v: 3, cid: 15, contract: 'COLDCONTRACT' }, contract), null);
  // Non-string contract values are not a match either.
  assert.equal(inviteMatchesContract({ cid: 15, contract: 42 }, contract), false);
  assert.equal(sanitizeInvite({ cid: 15, contract: null }, contract), null);
});

test('A2: concurrent creates with different params are not one idempotent op', () => {
  const rec = { op: 'create_challenge', target: 'challenger:G1', fingerprint: 'goal=a', status: 'pending' };
  assert.equal(idemMatches(rec, 'create_challenge', 'challenger:G1', 'goal=a'), true);
  assert.equal(idemMatches(rec, 'create_challenge', 'challenger:G1', 'goal=b'), false);
  assert.equal(isBadSequenceError(new Error('tx_bad_seq')), true);
  assert.equal(isBadSequenceError(new Error('contract #18')), false);
});

test('vote picks persist per juror identity across identity switches', () => {
  const picks = new Map();
  // Nobody picked yet: commit must stay disabled with the pick-first hint.
  assert.equal(getVoteSelection(picks, 15, 'GMAYA'), null);
  // Maya picks pass, then the identity switcher moves to Kenji, who picks fail.
  setVoteSelection(picks, 15, 'GMAYA', true);
  assert.equal(getVoteSelection(picks, 15, 'GKENJI'), null); // no leak from Maya
  setVoteSelection(picks, 15, 'GKENJI', false);
  // Switching back and forth keeps each juror's own pick.
  assert.equal(getVoteSelection(picks, 15, 'GMAYA'), true);
  assert.equal(getVoteSelection(picks, 15, 'GKENJI'), false);
  // Changing your mind overwrites only your own pick.
  setVoteSelection(picks, 15, 'GMAYA', false);
  assert.equal(getVoteSelection(picks, 15, 'GMAYA'), false);
  assert.equal(getVoteSelection(picks, 15, 'GKENJI'), false);
  setVoteSelection(picks, 15, 'GKENJI', true);
  assert.equal(getVoteSelection(picks, 15, 'GMAYA'), false);
  assert.equal(getVoteSelection(picks, 15, 'GKENJI'), true);
  // Picks are scoped to the challenge too.
  assert.equal(getVoteSelection(picks, 16, 'GMAYA'), null);
  // Committing clears only that juror's pick.
  clearVoteSelection(picks, 15, 'GMAYA');
  assert.equal(getVoteSelection(picks, 15, 'GMAYA'), null);
  assert.equal(getVoteSelection(picks, 15, 'GKENJI'), true);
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

test('fee caps: a jury-fee deposit above the stake or above 10,000 XLM is caught before sending', () => {
  assert.equal(feeCapError(5, 6), 'aboveStake'); // default fee 6 with a small stake
  assert.equal(feeCapError(1, 1.5), 'aboveStake');
  assert.equal(feeCapError(5, 5), null); // equal is allowed by the contract
  assert.equal(feeCapError(100, 6), null);
  assert.equal(feeCapError(20000, 10001), 'aboveMax');
  assert.equal(feeCapError(20000, 10000), null);
});

test('clock skew: only a device clock more than a minute off chain time is flagged', () => {
  const chain = 1_800_000_000_000;
  assert.equal(clockSkewProblem(clockSkewSecs(chain + 6_000, chain)), null); // normal ledger lag
  assert.equal(clockSkewProblem(clockSkewSecs(chain - 30_000, chain)), null);
  assert.equal(clockSkewProblem(clockSkewSecs(chain - 240_000, chain)), 'slow'); // transactions expire before they land
  assert.equal(clockSkewProblem(clockSkewSecs(chain + 240_000, chain)), 'fast'); // deadlines look passed early
  assert.equal(clockSkewProblem(NaN), null);
});

test('clock correction: off for a normal device, the full offset for a clock that is clearly wrong', () => {
  assert.equal(clockCorrectionMsFor(7), 0); // ordinary ledger lag
  assert.equal(clockCorrectionMsFor(-20), 0);
  assert.equal(clockCorrectionMsFor(30), 0);
  // 4 min slow: latest ledger closed 5 s ago, device reads 240 s behind real time
  assert.equal(clockCorrectionMsFor(-235), -240_000);
  // 4 min fast
  assert.equal(clockCorrectionMsFor(245), 240_000);
  assert.equal(clockCorrectionMsFor(NaN), 0);
});

test('busy network: a refused fee bid is recognised and the next bid is higher', () => {
  const refused = 'InvokeError: sendTransaction rejected register_verifier: {"fee_charged":"782418","result":"tx_insufficient_fee","ext":"v0"}';
  assert.equal(isInsufficientFeeError(refused), true);
  assert.equal(isInsufficientFeeError(new Error('txInsufficientFee')), true);
  // an account that is short of XLM is a different problem and must not be retried as a fee bid
  assert.equal(isInsufficientFeeError('tx_insufficient_balance'), false);
  assert.equal(isInsufficientFeeError('op_underfunded'), false);
  assert.equal(isBadSequenceError(refused), false);
  // the first bid already clears the surge that refused the old 100-stroop bid
  assert.ok(Number(inclusionFeeBid(0)) > 782418);
  assert.ok(Number(inclusionFeeBid(1)) > Number(inclusionFeeBid(0)));
  assert.ok(Number(inclusionFeeBid(2)) > Number(inclusionFeeBid(1)));
  // bids stop at the last step and never exceed 2 XLM per transaction
  assert.equal(inclusionFeeBid(99), String(INCLUSION_FEE_BIDS[INCLUSION_FEE_BIDS.length - 1]));
  assert.ok(Number(inclusionFeeBid(99)) <= 20_000_000);
  assert.equal(inclusionFeeBid(-3), inclusionFeeBid(0));
  assert.equal(inclusionFeeBid(Number.NaN), inclusionFeeBid(0));
});

test('proof deadline: a proof still on its way is not called missed when the page clock reaches zero', () => {
  const deadline = 1_800_000_000_000;
  // before the deadline nothing is missed
  assert.equal(proofDeadlineMissed(6, deadline - 1_000, deadline, false), false);
  // past the deadline with nothing sent: missed, the stake pays out
  assert.equal(proofDeadlineMissed(6, deadline + 1_000, deadline, false), true);
  // past the deadline on the page clock, proof sent a moment earlier and not
  // confirmed yet: the chain decides, the page says nothing until it answers
  assert.equal(proofDeadlineMissed(6, deadline + 1_000, deadline, true), false);
  assert.equal(proofDeadlineMissed(6, deadline + 60_000, deadline, true), false);
  // any other status has no proof deadline to miss
  for (const status of [0, 1, 2, 3, 4, 5, 7]) {
    assert.equal(proofDeadlineMissed(status, deadline + 1_000, deadline, false), false);
  }
});

test('deadline error: the contract\'s DeadlinePassed (#8) is recognised, so the page does not say "safe to retry"', () => {
  // what the SDK reports when the ledger refuses a late proof, vote or accept
  assert.equal(isDeadlinePassedError('InvokeError: submit_proof was not submitted: Error: HostError: Error(Contract, #8)'), true);
  assert.equal(isDeadlinePassedError(new Error('HostError: Error(Contract, #8)\nEvent log...')), true);
  assert.equal(isDeadlinePassedError('DeadlinePassed'), true);
  // other contract errors are not deadlines (#18 TooEarly, #80 would be a different code)
  assert.equal(isDeadlinePassedError('HostError: Error(Contract, #18)'), false);
  assert.equal(isDeadlinePassedError('HostError: Error(Contract, #80)'), false);
  assert.equal(isDeadlinePassedError('tx_insufficient_fee'), false);
});

test('proof photo: an image too small to show anything is refused before it is anchored', () => {
  assert.equal(proofPhotoTooSmall(1, 1), true);
  assert.equal(proofPhotoTooSmall(4000, 60), true); // a sliver
  assert.equal(proofPhotoTooSmall(MIN_PROOF_PHOTO_PX, MIN_PROOF_PHOTO_PX), false);
  assert.equal(proofPhotoTooSmall(640, 480), false); // the demo proof card
  assert.equal(proofPhotoTooSmall(3024, 4032), false); // a phone photo
  assert.equal(proofPhotoTooSmall(NaN, 480), true);
});

test('split deadlines: reveal opens only when all commit or the commit deadline passes', () => {
  const deadline = 1_800_000_000_000;
  assert.equal(revealIsOpen(1, 3, deadline - 1_000, deadline), false);
  assert.equal(revealIsOpen(2, 3, deadline, deadline), false);
  assert.equal(revealIsOpen(3, 3, deadline - 1_000, deadline), true);
  assert.equal(revealIsOpen(1, 3, deadline + 1, deadline), true);
  assert.equal(revealIsOpen(1, 3, deadline + 1, null), false);
  assert.equal(revealIsOpen(0, 0, deadline + 1, deadline), true);
});

test('commit closes after commit deadline (no late vote button)', () => {
  const d = 1_000_000;
  assert.equal(commitIsOpen(d - 1, d), true);
  assert.equal(commitIsOpen(d, d), true);
  assert.equal(commitIsOpen(d + 1, d), false);
  assert.equal(commitIsOpen(d + 1, null), true);
});

test('pasted invite: found in a whole chat message, wrapped or not; cut links are refused', () => {
  const payload = { v: 3, contract: 'C1', cid: 8, goal: '매일 운동 早睡 🏃', proofPhoto: `data:image/jpeg;base64,${'Ab9+/'.repeat(6000)}` };
  const b64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const link = `https://example.test/proof-or-pay/#invite=${b64}`;
  assert.deepEqual(decodeInviteText(`#invite=${b64}`), payload);
  assert.deepEqual(decodeInviteText(`帮我看着：\n${link}\n谢谢 thanks`), payload);
  assert.deepEqual(decodeInviteText(`${link}。谢谢`), payload);
  assert.deepEqual(decodeInviteText(`https://example.test/#invite=${b64.replace(/(.{40})/g, '$1\n')}`), payload);
  // a cut copy followed by the full one
  assert.deepEqual(decodeInviteText(`${link.slice(0, 900)} ${link}`), payload);
  assert.equal(sanitizeInvite(decodeInviteText(link), 'C1').cid, 8);
  assert.equal(sanitizeInvite(decodeInviteText(link), 'C2'), null);
  for (const bad of ['', 'hello', 'https://example.test/', '#invite=', '#invite=%%%', link.slice(0, 1000), link.slice(0, -10),
    `#invite=${Buffer.from('[1]').toString('base64url')}`, `#invite=${Buffer.from('null').toString('base64url')}`]) {
    assert.equal(decodeInviteText(bad), null);
  }
});

test('short invite: round-trips from a chat message, bound to its contract, cut links refused', () => {
  const contract = 'CAEBZEHGBT6NRCJI6BJST5QLOGRNY3U47KGVUQEDNZ5F3M5SZWJBT3IH';
  const secret = `S${'ABCDEFG234567'.repeat(5).slice(0, 55)}`;
  const link = `https://jiangonemm.github.io/proof-or-pay/#invite=${shortInvitePayload(contract, 123456, secret)}`;
  assert.ok(link.length < 140, `short link is ${link.length} characters`);
  const want = { v: 4, contractTag: 'ZWJBT3IH', cid: 123456, secret };
  for (const text of [link, `帮我看着 ${link} 谢谢`, `${link}。`, link.replace(/(.{60})/, '$1\n')]) {
    assert.deepEqual(decodeInviteText(text), want);
  }
  assert.equal(sanitizeInvite(want, contract).cid, 123456);
  assert.equal(sanitizeInvite(want, `${contract.slice(0, -1)}A`), null);
  assert.equal(inviteMatchesContract({ v: 4, cid: 1 }, contract), false);
  assert.equal(inviteMatchesContract({ v: 3, contractTag: 'ZWJBT3IH' }, contract), false);
  for (const bad of [link.slice(0, -1), link.slice(0, -30), `${link}A`, link.replace('-123456-', '-x-')]) {
    assert.equal(decodeInviteText(bad), null);
  }
});
