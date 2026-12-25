extern crate std;
use super::*;
use soroban_sdk::testutils::{Address as _, Ledger};
use soroban_sdk::xdr::ToXdr;
use soroban_sdk::{token, Address, Bytes, BytesN, Env, String};

const XLM: i128 = 10_000_000;
const POOL: u64 = 42;
const COMMIT_WINDOW: u64 = 3600;
const REVEAL_WINDOW: u64 = 3600;

struct Setup {
    env: Env,
    client: ProofOrPayClient<'static>,
    token: token::Client<'static>,
    token_admin: token::StellarAssetClient<'static>,
    challenger: Address,
    beneficiary: Address,
    verifiers: std::vec::Vec<Address>,
}

fn setup(pool: usize) -> Setup {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let token_id = env.register_stellar_asset_contract_v2(admin.clone());
    let token_admin = token::StellarAssetClient::new(&env, &token_id.address());
    let token = token::Client::new(&env, &token_id.address());

    let contract_id = env.register(ProofOrPay, ());
    let client = ProofOrPayClient::new(&env, &contract_id);
    client.initialize(&admin, &token_id.address());

    let challenger = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    token_admin.mint(&challenger, &(1_000 * XLM));
    token_admin.mint(&beneficiary, &(100 * XLM));

    let mut s = Setup {
        env,
        client,
        token,
        token_admin,
        challenger,
        beneficiary,
        verifiers: std::vec::Vec::new(),
    };
    for i in 0..pool {
        let kind = if i == 0 { KIND_AI_AGENT } else { KIND_HUMAN };
        let v = register_fresh(&s, POOL, kind);
        s.verifiers.push(v);
    }
    s
}

/// Generate a funded address and bond it into `pool_id` with 50 XLM.
fn register_fresh(s: &Setup, pool_id: u64, kind: u32) -> Address {
    let v = Address::generate(&s.env);
    s.token_admin.mint(&v, &(1_000 * XLM));
    s.client.register_verifier(&v, &pool_id, &(50 * XLM), &kind);
    v
}

/// Commit hash with the production preimage:
/// sha256(vote_byte || salt || juror_address_xdr || challenge_id_be64).
fn commit_hash(env: &Env, juror: &Address, challenge_id: u64, vote: bool, salt: &[u8]) -> BytesN<32> {
    let mut hasher = Sha256::new();
    hasher.update([if vote { 1u8 } else { 0u8 }]);
    hasher.update(salt);
    for b in juror.clone().to_xdr(env).iter() {
        hasher.update([b]);
    }
    hasher.update(challenge_id.to_be_bytes());
    BytesN::from_array(env, &hasher.finalize().into())
}

fn create_and_prove(s: &Setup, duration: u64) -> u64 {
    create_and_prove_in_pool(s, POOL, duration, COMMIT_WINDOW)
}

fn create_and_prove_in_pool(s: &Setup, pool_id: u64, duration: u64, commit_window: u64) -> u64 {
    let id = s.client.create_challenge(
        &s.challenger,
        &s.beneficiary,
        &pool_id,
        &String::from_str(&s.env, "Post an AI video every day for 7 days"),
        &(20 * XLM),
        &(2 * XLM),
        &duration,
        &commit_window,
        &commit_window,
        &3600,
        &600,
    );
    let ch = s.client.get_challenge(&id);
    assert_eq!(ch.pool_id, pool_id);
    assert_eq!(ch.commit_window_secs, commit_window);
    assert_eq!(ch.reveal_window_secs, commit_window);
    assert_eq!(ch.status, STATUS_PENDING_ACCEPTANCE);
    s.client.accept_challenge(&s.beneficiary, &id);
    s.client.submit_proof(
        &s.challenger,
        &id,
        &BytesN::from_array(&s.env, &[7u8; 32]),
        &String::from_str(&s.env, "pop-photo://sha256/proof-day1"),
        &ch.code,
    );
    id
}

fn vote_all(s: &Setup, id: u64, votes: &[bool]) {
    let ch = s.client.get_challenge(&id);
    for (i, juror) in ch.jury.iter().enumerate() {
        let salt = [i as u8 + 1; 8];
        s.client
            .commit_vote(&juror, &id, &commit_hash(&s.env, &juror, id, votes[i], &salt));
    }
    for (i, juror) in ch.jury.iter().enumerate() {
        let salt = [i as u8 + 1; 8];
        s.client.reveal_vote(
            &juror,
            &id,
            &votes[i],
            &Bytes::from_slice(&s.env, &salt),
        );
    }
}


#[test]
fn full_loop_pass_returns_stake_and_pays_jury() {
    let s = setup(5);
    let before = s.token.balance(&s.challenger);
    let id = create_and_prove(&s, 3600);
    let jury = s.client.object_to_proof(&s.beneficiary, &id);
    assert_eq!(jury.len(), 3);
    assert!(!jury.contains(&s.challenger));
    assert!(!jury.contains(&s.beneficiary));

    vote_all(&s, id, &[true, true, false]);
    let ch = s.client.get_challenge(&id);
    assert_eq!(ch.status, STATUS_DECIDED);
    assert_eq!(ch.outcome, OUTCOME_PASS);

    // Decided is final and immediately settleable: no appeal, no
    // waiting window — settle in the same ledger time.
    assert_eq!(s.client.settle(&id), OUTCOME_PASS);

    // Stake and fee deposit back: the objecting beneficiary lost and
    // her deposit paid the jury.
    assert_eq!(s.token.balance(&s.challenger), before);
    // Majority jurors earned fee + slash share; minority was slashed.
    let minority = &ch.jury.get(2).unwrap();
    let v = s.client.get_verifier(&POOL, minority);
    assert_eq!(v.stake, 50 * XLM - 50 * XLM * 500 / 10_000);
    assert_eq!(v.reputation, -2);
    let majority = &ch.jury.get(0).unwrap();
    assert!(s.token.balance(majority) > 950 * XLM);
}

#[test]
fn fail_outcome_pays_beneficiary() {
    let s = setup(5);
    let ben_before = s.token.balance(&s.beneficiary);
    let id = create_and_prove(&s, 3600);
    s.client.object_to_proof(&s.beneficiary, &id);
    vote_all(&s, id, &[false, false, true]);
    // Immediately settleable once decided.
    assert_eq!(s.client.settle(&id), OUTCOME_FAIL);
    assert_eq!(s.token.balance(&s.beneficiary), ben_before + 20 * XLM);
}

#[test]
fn no_proof_by_deadline_auto_pays() {
    let s = setup(5);
    let ben_before = s.token.balance(&s.beneficiary);
    let chal_before = s.token.balance(&s.challenger);
    let id = s.client.create_challenge(
        &s.challenger,
        &s.beneficiary,
        &POOL,
        &String::from_str(&s.env, "Gym at 6am"),
        &(20 * XLM),
        &(2 * XLM),
        &3600,
        &COMMIT_WINDOW,
        &REVEAL_WINDOW,
        &3600,
        &600,
    );
    s.client.accept_challenge(&s.beneficiary, &id);
    assert!(s.client.try_settle(&id).is_err()); // too early
    s.env.ledger().with_mut(|l| l.timestamp += 3601);
    assert_eq!(s.client.settle(&id), OUTCOME_FAIL);
    assert_eq!(s.token.balance(&s.beneficiary), ben_before + 20 * XLM);
    // Fee refunded since no jury ever worked.
    assert_eq!(s.token.balance(&s.challenger), chal_before - 20 * XLM);
    assert_eq!(
        s.client.get_challenge(&id).status,
        STATUS_EXPIRED_PAID
    );
}

#[test]
fn wrong_code_rejected() {
    let s = setup(5);
    let id = s.client.create_challenge(
        &s.challenger,
        &s.beneficiary,
        &POOL,
        &String::from_str(&s.env, "Read 30 pages"),
        &(20 * XLM),
        &(2 * XLM),
        &3600,
        &COMMIT_WINDOW,
        &REVEAL_WINDOW,
        &3600,
        &600,
    );
    s.client.accept_challenge(&s.beneficiary, &id);
    let res = s.client.try_submit_proof(
        &s.challenger,
        &id,
        &BytesN::from_array(&s.env, &[1u8; 32]),
        &String::from_str(&s.env, "pop-photo://sha256/old-photo"),
        &String::from_str(&s.env, "XXXX"),
    );
    assert!(res.is_err());
}

#[test]
fn pool_too_small_blocks_jury() {
    // Below MIN_POOL the challenge cannot even be created, so no
    // funds lock and no objection can strand it later.
    let s = setup(4);
    let before = s.token.balance(&s.challenger);
    let res = s.client.try_create_challenge(
        &s.challenger,
        &s.beneficiary,
        &POOL,
        &String::from_str(&s.env, "goal"),
        &(20 * XLM),
        &(2 * XLM),
        &3600,
        &COMMIT_WINDOW,
        &REVEAL_WINDOW,
        &3600,
        &600,
    );
    assert!(res.is_err());
    assert_eq!(s.token.balance(&s.challenger), before);
}

#[test]
fn empty_pool_create_rejected() {
    // The reproduced audit hole: an empty pool used to accept
    // create/accept and only fail at objection time.
    let s = setup(0);
    let before = s.token.balance(&s.challenger);
    let res = s.client.try_create_challenge(
        &s.challenger,
        &s.beneficiary,
        &POOL,
        &String::from_str(&s.env, "goal"),
        &(20 * XLM),
        &(2 * XLM),
        &3600,
        &COMMIT_WINDOW,
        &REVEAL_WINDOW,
        &3600,
        &600,
    );
    assert!(res.is_err());
    assert_eq!(s.token.balance(&s.challenger), before);
}

#[test]
fn pool_with_both_parties_and_three_eligible_can_create() {
    // Exactly MIN_POOL members, both parties among them: the other
    // three are exactly a jury, so create/accept/object all work
    // and neither party is drawn.
    let s = setup(3);
    s.client
        .register_verifier(&s.challenger, &POOL, &(50 * XLM), &KIND_HUMAN);
    s.client
        .register_verifier(&s.beneficiary, &POOL, &(50 * XLM), &KIND_HUMAN);
    let id = create_and_prove(&s, 3600);
    let jury = s.client.object_to_proof(&s.beneficiary, &id);
    assert_eq!(jury.len(), JURY_SIZE);
    assert!(!jury.contains(&s.challenger));
    assert!(!jury.contains(&s.beneficiary));
}

#[test]
fn bad_reveal_rejected_and_non_juror_blocked() {
    let s = setup(5);
    let id = create_and_prove(&s, 3600);
    let jury = s.client.object_to_proof(&s.beneficiary, &id);
    let juror = jury.get(0).unwrap();
    for j in jury.iter() {
        s.client
            .commit_vote(&j, &id, &commit_hash(&s.env, &j, id, true, &[9u8; 8]));
    }
    // Revealing the opposite vote fails the hash check.
    assert!(s
        .client
        .try_reveal_vote(&juror, &id, &false, &Bytes::from_slice(&s.env, &[9u8; 8]))
        .is_err());
    // A pool member who was not drawn cannot vote.
    let outsider = s
        .verifiers
        .iter()
        .find(|v| !jury.contains(*v))
        .unwrap()
        .clone();
    assert!(s
        .client
        .try_commit_vote(&outsider, &id, &commit_hash(&s.env, &outsider, id, true, &[1u8; 8]))
        .is_err());
}

#[test]
fn verdict_is_final_and_immediately_settleable() {
    // Single 3-juror round, no appeal: once every juror has revealed,
    // the verdict is final and settle pays out right away, in the same
    // ledger time — no waiting window for the loser to reopen it.
    let s = setup(5);
    let ben_before = s.token.balance(&s.beneficiary);
    let chal_before = s.token.balance(&s.challenger);
    let id = create_and_prove(&s, 3600);
    s.client.object_to_proof(&s.beneficiary, &id);
    vote_all(&s, id, &[false, false, false]);
    let ch = s.client.get_challenge(&id);
    assert_eq!(ch.status, STATUS_DECIDED);
    assert_eq!(ch.outcome, OUTCOME_FAIL);

    // No time advance: settle succeeds immediately after the reveal.
    assert_eq!(s.client.settle(&id), OUTCOME_FAIL);
    assert_eq!(s.client.get_challenge(&id).status, STATUS_SETTLED);
    // Fail pays correctly: beneficiary gets the stake and her objection
    // deposit back; challenger loses stake + fee deposit to the jury.
    assert_eq!(s.token.balance(&s.beneficiary), ben_before + 20 * XLM);
    assert_eq!(s.token.balance(&s.challenger), chal_before - 22 * XLM);

    // Final means final: no re-settle, no new objection, no more votes.
    assert!(s.client.try_settle(&id).is_err());
    assert!(s.client.try_object_to_proof(&s.beneficiary, &id).is_err());
    let juror = ch.jury.get(0).unwrap();
    assert!(s
        .client
        .try_commit_vote(&juror, &id, &commit_hash(&s.env, &juror, id, true, &[1u8; 8]))
        .is_err());
}

#[test]
fn pool_isolation() {
    let s = setup(5); // pool 42
    const POOL_B: u64 = 43;
    const POOL_C: u64 = 44;
    let mut pool_b = std::vec::Vec::new();
    for _ in 0..5 {
        pool_b.push(register_fresh(&s, POOL_B, KIND_HUMAN));
    }
    for _ in 0..4 {
        register_fresh(&s, POOL_C, KIND_HUMAN);
    }
    assert_eq!(s.client.get_verifiers(&POOL).len(), 5);
    assert_eq!(s.client.get_verifiers(&POOL_B).len(), 5);
    // A verifier record does not leak across pools.
    assert!(s.client.try_get_verifier(&POOL_B, &s.verifiers[0]).is_err());
    assert!(s.client.try_get_verifier(&POOL, &pool_b[0]).is_err());

    // Pool C is below MIN_POOL even though other pools are full:
    // creating against it is rejected outright.
    let res_c = s.client.try_create_challenge(
        &s.challenger,
        &s.beneficiary,
        &POOL_C,
        &String::from_str(&s.env, "goal"),
        &(20 * XLM),
        &(2 * XLM),
        &3600,
        &COMMIT_WINDOW,
        &REVEAL_WINDOW,
        &3600,
        &600,
    );
    assert!(res_c.is_err());

    // Pool A challenge draws only pool A members.
    let id_a = create_and_prove(&s, 3600);
    let jury_a = s.client.object_to_proof(&s.beneficiary, &id_a);
    for juror in jury_a.iter() {
        assert!(s.verifiers.contains(&juror));
        assert!(!pool_b.contains(&juror));
    }

    // Pool B challenge draws only pool B members.
    let id_b = create_and_prove_in_pool(&s, POOL_B, 3600, COMMIT_WINDOW);
    let jury_b = s.client.object_to_proof(&s.beneficiary, &id_b);
    for juror in jury_b.iter() {
        assert!(pool_b.contains(&juror));
        assert!(!s.verifiers.contains(&juror));
    }
}

#[test]
fn non_reveal_deadline_settles() {
    let s = setup(5);
    let before = s.token.balance(&s.challenger);
    let id = create_and_prove_in_pool(&s, POOL, 3600, 100);
    let jury = s.client.object_to_proof(&s.beneficiary, &id);
    let (j0, j1, j2) = (
        jury.get(0).unwrap(),
        jury.get(1).unwrap(),
        jury.get(2).unwrap(),
    );
    // Only j0 reveals (pass); j1 commits but never reveals; j2 silent.
    // Commit and reveal windows are 100s each.
    s.client
        .commit_vote(&j0, &id, &commit_hash(&s.env, &j0, id, true, &[1u8; 8]));
    s.client
        .commit_vote(&j1, &id, &commit_hash(&s.env, &j1, id, false, &[2u8; 8]));
    // Blindness gate: j0 cannot reveal while j2 has not committed and
    // the commit deadline has not passed.
    assert!(s
        .client
        .try_reveal_vote(&j0, &id, &true, &Bytes::from_slice(&s.env, &[1u8; 8]))
        .is_err());
    assert!(s.client.try_settle(&id).is_err());
    // Commit deadline passes: commits close, reveal opens.
    s.env.ledger().with_mut(|l| l.timestamp += 101);
    assert!(s
        .client
        .try_commit_vote(&j2, &id, &commit_hash(&s.env, &j2, id, true, &[3u8; 8]))
        .is_err());
    s.client
        .reveal_vote(&j0, &id, &true, &Bytes::from_slice(&s.env, &[1u8; 8]));
    // Reveal window still open: settle is too early.
    assert!(s.client.try_settle(&id).is_err());
    // Reveal deadline passes: reveals close, partial reveal settles.
    s.env.ledger().with_mut(|l| l.timestamp += 100);
    assert!(s
        .client
        .try_reveal_vote(&j1, &id, &false, &Bytes::from_slice(&s.env, &[2u8; 8]))
        .is_err());

    // Revealed majority (1-0 pass) decides; challenger gets stake back.
    assert_eq!(s.client.settle(&id), OUTCOME_PASS);
    assert_eq!(s.client.get_challenge(&id).status, STATUS_SETTLED);
    assert_eq!(s.token.balance(&s.challenger), before);

    // Non-revealers slashed 5%, reputation -2, cases +1.
    for juror in [&j1, &j2] {
        let v = s.client.get_verifier(&POOL, juror);
        assert_eq!(v.stake, 50 * XLM - 50 * XLM * 500 / 10_000);
        assert_eq!(v.reputation, -2);
        assert_eq!(v.cases, 1);
    }
    // Sole majority juror: fee 2 + two slashes of 2.5 = 7 XLM reward.
    let v0 = s.client.get_verifier(&POOL, &j0);
    assert_eq!(v0.reputation, 1);
    assert_eq!(v0.correct, 1);
    assert_eq!(s.token.balance(&j0), 950 * XLM + 7 * XLM);
}

#[test]
fn deadline_tie_fails() {
    let s = setup(5);
    let ben_before = s.token.balance(&s.beneficiary);
    let id = create_and_prove_in_pool(&s, POOL, 3600, 100);
    let jury = s.client.object_to_proof(&s.beneficiary, &id);
    let (j0, j1) = (jury.get(0).unwrap(), jury.get(1).unwrap());
    s.client
        .commit_vote(&j0, &id, &commit_hash(&s.env, &j0, id, true, &[1u8; 8]));
    s.client
        .commit_vote(&j1, &id, &commit_hash(&s.env, &j1, id, false, &[2u8; 8]));
    // Third juror never votes. Reveal opens after the commit
    // deadline; 1-1 tie after the reveal deadline = fail.
    s.env.ledger().with_mut(|l| l.timestamp += 101);
    s.client
        .reveal_vote(&j0, &id, &true, &Bytes::from_slice(&s.env, &[1u8; 8]));
    s.client
        .reveal_vote(&j1, &id, &false, &Bytes::from_slice(&s.env, &[2u8; 8]));
    assert!(s.client.try_settle(&id).is_err());
    s.env.ledger().with_mut(|l| l.timestamp += 100);
    assert_eq!(s.client.settle(&id), OUTCOME_FAIL);
    assert_eq!(s.token.balance(&s.beneficiary), ben_before + 20 * XLM);
}

#[test]
fn no_votes_refunds_challenger() {
    let s = setup(5);
    let before = s.token.balance(&s.challenger);
    let ben_before = s.token.balance(&s.beneficiary);
    let id = create_and_prove_in_pool(&s, POOL, 3600, 100);
    let jury = s.client.object_to_proof(&s.beneficiary, &id);
    assert!(s.client.try_settle(&id).is_err()); // commit window open
    s.env.ledger().with_mut(|l| l.timestamp += 101);
    assert!(s.client.try_settle(&id).is_err()); // reveal window open
    s.env.ledger().with_mut(|l| l.timestamp += 100);

    // Nobody revealed: stake + fee refunded, whole jury slashed to the
    // challenger (3 x 2.5 XLM). Outcome PASS is refund semantics.
    assert_eq!(s.client.settle(&id), OUTCOME_PASS);
    assert_eq!(s.client.get_challenge(&id).status, STATUS_SETTLED);
    assert_eq!(
        s.token.balance(&s.challenger),
        before + 3 * (50 * XLM * 500 / 10_000)
    );
    assert_eq!(s.token.balance(&s.beneficiary), ben_before);
    for juror in jury.iter() {
        let v = s.client.get_verifier(&POOL, &juror);
        assert_eq!(v.stake, 50 * XLM - 50 * XLM * 500 / 10_000);
        assert_eq!(v.reputation, -2);
        assert_eq!(v.cases, 1);
    }
}

#[test]
fn decided_pass_settles_immediately_without_waiting() {
    // The pass direction of immediate final settlement: a unanimous
    // pass verdict settles in the same ledger time it was decided,
    // the challenger is made whole, and the objecting beneficiary's
    // deposit pays the jury.
    let s = setup(5);
    let chal_before = s.token.balance(&s.challenger);
    let ben_before = s.token.balance(&s.beneficiary);
    let id = create_and_prove(&s, 3600);
    let jury = s.client.object_to_proof(&s.beneficiary, &id);
    vote_all(&s, id, &[true, true, true]);
    let ch = s.client.get_challenge(&id);
    assert_eq!(ch.status, STATUS_DECIDED);
    assert_eq!(ch.outcome, OUTCOME_PASS);

    assert_eq!(s.client.settle(&id), OUTCOME_PASS);
    assert_eq!(s.client.get_challenge(&id).status, STATUS_SETTLED);
    assert_eq!(s.token.balance(&s.challenger), chal_before);
    assert_eq!(s.token.balance(&s.beneficiary), ben_before - 2 * XLM);
    // Majority jurors split the loser's 2 XLM deposit (no slashes on a
    // unanimous verdict); every juror ends above their post-bond
    // balance and nobody was slashed.
    for juror in jury.iter() {
        assert!(s.token.balance(&juror) > 950 * XLM);
        let v = s.client.get_verifier(&POOL, &juror);
        assert_eq!(v.stake, 50 * XLM);
        assert_eq!(v.reputation, 1);
        assert_eq!(v.correct, 1);
    }
    assert!(s.client.try_settle(&id).is_err());
}

#[test]
fn copied_commit_hash_rejected() {
    let s = setup(5);
    let id = create_and_prove(&s, 3600);
    let jury = s.client.object_to_proof(&s.beneficiary, &id);
    let a = jury.get(0).unwrap();
    let b = jury.get(1).unwrap();
    // A commits; B copies A's commitment bytes verbatim.
    let hash = commit_hash(&s.env, &a, id, true, &[9u8; 8]);
    s.client.commit_vote(&a, &id, &hash);
    s.client.commit_vote(&b, &id, &hash);
    let c = jury.get(2).unwrap();
    s.client
        .commit_vote(&c, &id, &commit_hash(&s.env, &c, id, true, &[3u8; 8]));
    // A can reveal; B cannot, even with A's vote and salt, because the
    // hash is bound to the revealing juror's address.
    s.client
        .reveal_vote(&a, &id, &true, &Bytes::from_slice(&s.env, &[9u8; 8]));
    assert!(s
        .client
        .try_reveal_vote(&b, &id, &true, &Bytes::from_slice(&s.env, &[9u8; 8]))
        .is_err());
}

#[test]
fn beneficiary_excluded_from_jury() {
    // Pool is exactly MIN_POOL and includes the beneficiary: the jury
    // must come from the other four.
    let s = setup(4);
    s.client
        .register_verifier(&s.beneficiary, &POOL, &(50 * XLM), &KIND_HUMAN);
    assert_eq!(s.client.get_verifiers(&POOL).len(), 5);
    let id = create_and_prove(&s, 3600);
    let jury = s.client.object_to_proof(&s.beneficiary, &id);
    assert_eq!(jury.len(), 3);
    assert!(!jury.contains(&s.beneficiary));
    assert!(!jury.contains(&s.challenger));
    for juror in jury.iter() {
        assert!(s.verifiers.contains(&juror));
    }
}

#[test]
fn invalid_parameters_rejected() {
    let s = setup(5);
    let goal = String::from_str(&s.env, "Read 30 pages");
    // Fee below the 1 XLM minimum.
    assert!(s
        .client
        .try_create_challenge(
            &s.challenger,
            &s.beneficiary,
            &POOL,
            &goal,
            &(20 * XLM),
            &(XLM - 1),
            &3600,
            &COMMIT_WINDOW,
            &REVEAL_WINDOW,
            &3600,
            &600,
        )
        .is_err());
    // Beneficiary == challenger.
    assert!(s
        .client
        .try_create_challenge(
            &s.challenger,
            &s.challenger,
            &POOL,
            &goal,
            &(20 * XLM),
            &(2 * XLM),
            &3600,
            &COMMIT_WINDOW,
            &REVEAL_WINDOW,
            &3600,
            &600,
        )
        .is_err());
    // Zero commit window.
    assert!(s
        .client
        .try_create_challenge(
            &s.challenger,
            &s.beneficiary,
            &POOL,
            &goal,
            &(20 * XLM),
            &(2 * XLM),
            &3600,
            &0,
            &REVEAL_WINDOW,
            &3600,
            &600,
        )
        .is_err());
    // Reveal window out of bounds (below 60s / over 7 days).
    for bad_reveal in [MIN_REVEAL_WINDOW_SECS - 1, MAX_REVEAL_WINDOW_SECS + 1] {
        assert!(s
            .client
            .try_create_challenge(
                &s.challenger,
                &s.beneficiary,
                &POOL,
                &goal,
                &(20 * XLM),
                &(2 * XLM),
                &3600,
                &COMMIT_WINDOW,
                &bad_reveal,
                &3600,
                &600,
            )
            .is_err());
    }
    // Bond below the 1 XLM minimum.
    let poor = Address::generate(&s.env);
    s.token_admin.mint(&poor, &(100 * XLM));
    assert!(s
        .client
        .try_register_verifier(&poor, &POOL, &(XLM - 1), &KIND_HUMAN)
        .is_err());
    // Unknown verifier kind.
    assert!(s
        .client
        .try_register_verifier(&poor, &POOL, &(50 * XLM), &2)
        .is_err());
    // Exactly at the minimums is accepted.
    s.client
        .register_verifier(&poor, &POOL, &XLM, &KIND_AI_AGENT);
    assert_eq!(s.client.get_verifier(&POOL, &poor).stake, XLM);
}


fn create_only(s: &Setup) -> u64 {
    s.client.create_challenge(
        &s.challenger,
        &s.beneficiary,
        &POOL,
        &String::from_str(&s.env, "Ship it by Friday"),
        &(20 * XLM),
        &(2 * XLM),
        &3600,
        &COMMIT_WINDOW,
        &REVEAL_WINDOW,
        &3600,
        &600,
    )
}

#[test]
fn decline_refunds_everything() {
    let s = setup(5);
    let before = s.token.balance(&s.challenger);
    let id = create_only(&s);
    // Only the named beneficiary may accept or decline.
    assert!(s.client.try_accept_challenge(&s.challenger, &id).is_err());
    assert!(s.client.try_decline_challenge(&s.challenger, &id).is_err());
    // Proof before acceptance is rejected.
    let ch = s.client.get_challenge(&id);
    assert!(s
        .client
        .try_submit_proof(
            &s.challenger,
            &id,
            &BytesN::from_array(&s.env, &[7u8; 32]),
            &String::from_str(&s.env, "pop-photo://sha256/proof"),
            &ch.code,
        )
        .is_err());
    s.client.decline_challenge(&s.beneficiary, &id);
    assert_eq!(s.client.get_challenge(&id).status, STATUS_DECLINED);
    assert_eq!(s.token.balance(&s.challenger), before);
}

#[test]
fn never_accepted_refunds_after_accept_deadline() {
    let s = setup(5);
    let before = s.token.balance(&s.challenger);
    let id = create_only(&s);
    assert!(s.client.try_settle(&id).is_err()); // accept window open
    s.env.ledger().with_mut(|l| l.timestamp += 3601);
    // Too late to accept now.
    assert!(s.client.try_accept_challenge(&s.beneficiary, &id).is_err());
    s.client.settle(&id);
    assert_eq!(s.client.get_challenge(&id).status, STATUS_DECLINED);
    assert_eq!(s.token.balance(&s.challenger), before);
}

#[test]
fn proof_passes_by_default_without_objection() {
    let s = setup(5);
    let before = s.token.balance(&s.challenger);
    let ben_before = s.token.balance(&s.beneficiary);
    let id = create_and_prove(&s, 3600);
    // Objection window still open: cannot settle yet, and only the
    // beneficiary may object.
    assert!(s.client.try_settle(&id).is_err());
    assert!(s.client.try_object_to_proof(&s.challenger, &id).is_err());
    s.env.ledger().with_mut(|l| l.timestamp += 601);
    // Window closed: objection no longer possible.
    assert!(s.client.try_object_to_proof(&s.beneficiary, &id).is_err());
    assert_eq!(s.client.settle(&id), OUTCOME_PASS);
    let ch = s.client.get_challenge(&id);
    assert_eq!(ch.status, STATUS_SETTLED);
    assert!(ch.jury.is_empty()); // no jury ever sat
    // Stake + fee deposit fully refunded; beneficiary untouched.
    assert_eq!(s.token.balance(&s.challenger), before);
    assert_eq!(s.token.balance(&s.beneficiary), ben_before);
}

#[test]
fn objection_loser_pays_jury_both_ways() {
    // Jury says FAIL: challenger's deposit pays jury, beneficiary's
    // objection deposit is refunded on top of the stake.
    let s = setup(5);
    let ben_before = s.token.balance(&s.beneficiary);
    let chal_before = s.token.balance(&s.challenger);
    let id = create_and_prove(&s, 3600);
    s.client.object_to_proof(&s.beneficiary, &id);
    assert_eq!(s.token.balance(&s.beneficiary), ben_before - 2 * XLM);
    vote_all(&s, id, &[false, false, false]);
    assert_eq!(s.client.settle(&id), OUTCOME_FAIL);
    assert_eq!(s.token.balance(&s.beneficiary), ben_before + 20 * XLM);
    assert_eq!(s.token.balance(&s.challenger), chal_before - 22 * XLM);
}

/// Attempt a create with the given caps-relevant parameters (all other
/// parameters at the usual valid values); true if it was accepted.
fn try_create_params(
    s: &Setup,
    stake: i128,
    fee: i128,
    duration_secs: u64,
    commit_window_secs: u64,
    accept_window_secs: u64,
    objection_window_secs: u64,
) -> bool {
    s.client
        .try_create_challenge(
            &s.challenger,
            &s.beneficiary,
            &POOL,
            &String::from_str(&s.env, "Caps check"),
            &stake,
            &fee,
            &duration_secs,
            &commit_window_secs,
            &commit_window_secs,
            &accept_window_secs,
            &objection_window_secs,
        )
        .is_ok()
}

#[test]
fn fee_above_stake_rejected() {
    // The objector's matching deposit must never exceed the stake at
    // risk, so a challenger cannot price the friend out of objecting.
    let s = setup(5);
    assert!(!try_create_params(&s, 20 * XLM, 21 * XLM, 3600, COMMIT_WINDOW, 3600, 600));
    // Fee exactly equal to the stake is allowed.
    assert!(try_create_params(&s, 20 * XLM, 20 * XLM, 3600, COMMIT_WINDOW, 3600, 600));
}

#[test]
fn fee_above_absolute_cap_rejected() {
    let s = setup(5);
    // Fund the challenger well past the cap so only the cap can reject.
    s.token_admin.mint(&s.challenger, &(3 * MAX_FEE));
    // Stake covers the fee, so only the absolute MAX_FEE cap bites.
    assert!(!try_create_params(
        &s,
        MAX_FEE + XLM,
        MAX_FEE + 1,
        3600,
        COMMIT_WINDOW,
        3600,
        600
    ));
    // Exactly at the cap (with stake to match) is allowed.
    assert!(try_create_params(&s, MAX_FEE, MAX_FEE, 3600, COMMIT_WINDOW, 3600, 600));
}

#[test]
fn objection_window_out_of_bounds_rejected() {
    let s = setup(5);
    // Too short: the beneficiary would have no real chance to object.
    assert!(!try_create_params(
        &s,
        20 * XLM,
        2 * XLM,
        3600,
        COMMIT_WINDOW,
        3600,
        MIN_OBJECTION_WINDOW_SECS - 1
    ));
    // Too long: settlement could be stalled past a week.
    assert!(!try_create_params(
        &s,
        20 * XLM,
        2 * XLM,
        3600,
        COMMIT_WINDOW,
        3600,
        MAX_OBJECTION_WINDOW_SECS + 1
    ));
    // Both bounds themselves are allowed (demo's 600s sits inside).
    assert!(try_create_params(
        &s,
        20 * XLM,
        2 * XLM,
        3600,
        COMMIT_WINDOW,
        3600,
        MIN_OBJECTION_WINDOW_SECS
    ));
    assert!(try_create_params(
        &s,
        20 * XLM,
        2 * XLM,
        3600,
        COMMIT_WINDOW,
        3600,
        MAX_OBJECTION_WINDOW_SECS
    ));
}

#[test]
fn duration_and_other_time_caps_rejected() {
    let s = setup(5);
    // Duration over 365 days.
    assert!(!try_create_params(
        &s,
        20 * XLM,
        2 * XLM,
        MAX_DURATION_SECS + 1,
        COMMIT_WINDOW,
        3600,
        600
    ));
    // Accept window over 30 days.
    assert!(!try_create_params(
        &s,
        20 * XLM,
        2 * XLM,
        3600,
        COMMIT_WINDOW,
        MAX_ACCEPT_WINDOW_SECS + 1,
        600
    ));
    // Commit window below 60s or over 7 days.
    assert!(!try_create_params(
        &s,
        20 * XLM,
        2 * XLM,
        3600,
        MIN_COMMIT_WINDOW_SECS - 1,
        3600,
        600
    ));
    assert!(!try_create_params(
        &s,
        20 * XLM,
        2 * XLM,
        3600,
        MAX_COMMIT_WINDOW_SECS + 1,
        3600,
        600
    ));
    // All upper bounds together are allowed.
    assert!(try_create_params(
        &s,
        20 * XLM,
        2 * XLM,
        MAX_DURATION_SECS,
        MAX_COMMIT_WINDOW_SECS,
        MAX_ACCEPT_WINDOW_SECS,
        600
    ));
}

#[test]
fn split_commit_reveal_deadlines() {
    // Commit window 100s, reveal window 100s (helper uses one value
    // for both). Early reveal is blocked until all commit or the
    // commit deadline passes; settle waits for the reveal deadline
    // unless everyone revealed.
    let s = setup(5);
    let id = create_and_prove_in_pool(&s, POOL, 3600, 100);
    let jury = s.client.object_to_proof(&s.beneficiary, &id);
    let ch = s.client.get_challenge(&id);
    assert_eq!(ch.reveal_deadline, ch.commit_deadline + 100);
    let (j0, j1, j2) = (
        jury.get(0).unwrap(),
        jury.get(1).unwrap(),
        jury.get(2).unwrap(),
    );
    s.client
        .commit_vote(&j0, &id, &commit_hash(&s.env, &j0, id, true, &[1u8; 8]));
    // Early reveal blocked: not everyone committed, deadline not hit.
    assert!(s
        .client
        .try_reveal_vote(&j0, &id, &true, &Bytes::from_slice(&s.env, &[1u8; 8]))
        .is_err());
    s.client
        .commit_vote(&j1, &id, &commit_hash(&s.env, &j1, id, true, &[2u8; 8]));
    s.client
        .commit_vote(&j2, &id, &commit_hash(&s.env, &j2, id, false, &[3u8; 8]));
    // All committed: reveal opens immediately, no waiting.
    s.client
        .reveal_vote(&j0, &id, &true, &Bytes::from_slice(&s.env, &[1u8; 8]));
    // Not all revealed and reveal deadline not reached: no settle.
    assert!(s.client.try_settle(&id).is_err());
    s.client
        .reveal_vote(&j1, &id, &true, &Bytes::from_slice(&s.env, &[2u8; 8]));
    s.client
        .reveal_vote(&j2, &id, &false, &Bytes::from_slice(&s.env, &[3u8; 8]));
    // Full reveal decides and settles immediately (2-1 pass).
    assert_eq!(s.client.settle(&id), OUTCOME_PASS);
}
