extern crate std;
use super::*;
use soroban_sdk::testutils::{Address as _, Ledger};
use soroban_sdk::{token, Address, Bytes, BytesN, Env, String};

const XLM: i128 = 10_000_000;

struct Setup {
    env: Env,
    client: ProofOrPayClient<'static>,
    token: token::Client<'static>,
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

    let mut verifiers = std::vec::Vec::new();
    for i in 0..pool {
        let v = Address::generate(&env);
        token_admin.mint(&v, &(1_000 * XLM));
        let kind = if i == 0 { KIND_AI_AGENT } else { KIND_HUMAN };
        client.register_verifier(&v, &(50 * XLM), &kind);
        verifiers.push(v);
    }
    Setup {
        env,
        client,
        token,
        challenger,
        beneficiary,
        verifiers,
    }
}

fn commit_hash(env: &Env, vote: bool, salt: &[u8]) -> BytesN<32> {
    let mut hasher = Sha256::new();
    hasher.update([if vote { 1u8 } else { 0u8 }]);
    hasher.update(salt);
    BytesN::from_array(env, &hasher.finalize().into())
}

fn create_and_prove(s: &Setup, duration: u64) -> u64 {
    let id = s.client.create_challenge(
        &s.challenger,
        &s.beneficiary,
        &String::from_str(&s.env, "Post an AI video every day for 7 days"),
        &(20 * XLM),
        &(2 * XLM),
        &duration,
        &60,
    );
    let ch = s.client.get_challenge(&id);
    s.client.submit_proof(
        &s.challenger,
        &id,
        &BytesN::from_array(&s.env, &[7u8; 32]),
        &String::from_str(&s.env, "https://example.com/proof-day1"),
        &ch.code,
    );
    id
}

fn vote_all(s: &Setup, id: u64, votes: &[bool]) {
    let ch = s.client.get_challenge(&id);
    for (i, juror) in ch.jury.iter().enumerate() {
        let salt = [i as u8 + 1; 8];
        s.client
            .commit_vote(&juror, &id, &commit_hash(&s.env, votes[i], &salt));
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
    let jury = s.client.assign_jury(&id);
    assert_eq!(jury.len(), 3);
    assert!(!jury.contains(&s.challenger));

    vote_all(&s, id, &[true, true, false]);
    let ch = s.client.get_challenge(&id);
    assert_eq!(ch.status, STATUS_DECIDED);
    assert_eq!(ch.outcome, OUTCOME_PASS);

    // Appeal window must pass before settlement.
    assert!(s.client.try_settle(&id).is_err());
    s.env.ledger().with_mut(|l| l.timestamp += 61);
    assert_eq!(s.client.settle(&id), OUTCOME_PASS);

    // Stake back; only the 2 XLM verification fee is spent.
    assert_eq!(s.token.balance(&s.challenger), before - 2 * XLM);
    // Majority jurors earned fee + slash share; minority was slashed.
    let minority = &ch.jury.get(2).unwrap();
    let v = s.client.get_verifier(minority);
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
    s.client.assign_jury(&id);
    vote_all(&s, id, &[false, false, true]);
    s.env.ledger().with_mut(|l| l.timestamp += 61);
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
        &String::from_str(&s.env, "Gym at 6am"),
        &(20 * XLM),
        &(2 * XLM),
        &3600,
        &60,
    );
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
        &String::from_str(&s.env, "Read 30 pages"),
        &(20 * XLM),
        &(2 * XLM),
        &3600,
        &60,
    );
    let res = s.client.try_submit_proof(
        &s.challenger,
        &id,
        &BytesN::from_array(&s.env, &[1u8; 32]),
        &String::from_str(&s.env, "https://example.com/old-photo"),
        &String::from_str(&s.env, "XXXX"),
    );
    assert!(res.is_err());
}

#[test]
fn pool_too_small_blocks_jury() {
    let s = setup(4);
    let id = create_and_prove(&s, 3600);
    assert!(s.client.try_assign_jury(&id).is_err());
}

#[test]
fn bad_reveal_rejected_and_non_juror_blocked() {
    let s = setup(5);
    let id = create_and_prove(&s, 3600);
    let jury = s.client.assign_jury(&id);
    let juror = jury.get(0).unwrap();
    s.client
        .commit_vote(&juror, &id, &commit_hash(&s.env, true, &[9u8; 8]));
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
        .try_commit_vote(&outsider, &id, &commit_hash(&s.env, true, &[1u8; 8]))
        .is_err());
}

#[test]
fn appeal_to_seven_jurors_can_flip_outcome() {
    let s = setup(9);
    let id = create_and_prove(&s, 3600);
    s.client.assign_jury(&id);
    vote_all(&s, id, &[false, false, false]);
    assert_eq!(s.client.get_challenge(&id).outcome, OUTCOME_FAIL);

    // Challenger (losing side) appeals with a fee for the bigger jury.
    let jury = s.client.appeal(&s.challenger, &id, &(3 * XLM));
    assert_eq!(jury.len(), 7);
    vote_all(&s, id, &[true, true, true, true, false, false, false]);
    assert_eq!(s.client.get_challenge(&id).outcome, OUTCOME_PASS);
    // Appeal round settles immediately, no second appeal.
    assert_eq!(s.client.settle(&id), OUTCOME_PASS);
    assert!(s.client.try_appeal(&s.beneficiary, &id, &XLM).is_err());
}
