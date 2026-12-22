#![no_std]
//! Proof or Pay — a friend watches your commitment; a jury only sits
//! when someone objects.
//!
//! A challenger locks a commitment stake plus a jury-fee deposit (at
//! least [`MIN_FEE`]) naming a beneficiary — the friend who watches.
//! The challenge only takes effect when the beneficiary accepts it;
//! declining (or never accepting) refunds everything. The system
//! issues a code; the challenger submits proof (hash + URI) containing
//! that code before the deadline. Proof passes by default: if the
//! beneficiary does not object within the objection window, stake and
//! deposit return to the challenger and no jury ever sits. Only an
//! objection convenes a jury: the beneficiary posts a matching fee
//! deposit, and 3 verifiers (humans and AI agents in the same pool,
//! each bringing their own verification tech) are drawn at random,
//! weighted by bonded stake, always excluding both parties. The
//! losing side's fee deposit pays the jury; the winner's deposit is
//! refunded. Jurors vote blind via commit-reveal; the commit hash is
//! bound to the juror's address and the challenge id. A majority of
//! revealed votes decides (a tie fails — the challenger carries the
//! burden of proof). If the vote deadline passes with votes missing,
//! anyone can settle: the revealed majority still decides and
//! non-voters are slashed; if nobody revealed, all deposits and the
//! stake are refunded and the jury is slashed to the challenger. No
//! proof before the deadline means automatic payout to the
//! beneficiary. The losing side may appeal once to a 7-juror round;
//! the appellant's appeal-fee deposit likewise only pays the jury if
//! the appellant ultimately loses.
//!
//! Pools (`pool_id`) are fully isolated: verifiers bond into one pool
//! (at least [`MIN_BOND`]) and a challenge only draws from its own
//! pool, so unrelated visitors can never be drawn into — or stall —
//! someone else's challenge. The demo gives each visitor a private
//! pool for convenience; production is one public pool.
//!
//! Honest limitations (testnet MVP): jury randomness uses Soroban's
//! built-in PRNG whose seed is public; a mainnet deployment should use
//! a VRF/drand. Proof files live off-chain; only hashes are anchored.

use sha2::{Digest, Sha256};
use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, symbol_short, token, xdr::ToXdr,
    Address, Bytes, BytesN, Env, Map, String, Vec,
};

/// Created, waiting for the beneficiary to accept.
pub const STATUS_PENDING_ACCEPTANCE: u32 = 0;
/// Proof in; passes by default unless the beneficiary objects in time.
pub const STATUS_PROOF_SUBMITTED: u32 = 1;
/// Objection filed; jury drawn and voting.
pub const STATUS_JURY_ASSIGNED: u32 = 2;
pub const STATUS_DECIDED: u32 = 3;
pub const STATUS_SETTLED: u32 = 4;
/// Accepted but no proof by the deadline; stake paid to beneficiary.
pub const STATUS_EXPIRED_PAID: u32 = 5;
/// Beneficiary accepted; waiting for proof.
pub const STATUS_ACTIVE: u32 = 6;
/// Beneficiary declined (or never accepted); fully refunded.
pub const STATUS_DECLINED: u32 = 7;

pub const OUTCOME_UNDECIDED: u32 = 0;
pub const OUTCOME_PASS: u32 = 1;
pub const OUTCOME_FAIL: u32 = 2;

pub const KIND_HUMAN: u32 = 0;
pub const KIND_AI_AGENT: u32 = 1;

/// Minimum verifier pool before a jury can be drawn (round 1).
pub const MIN_POOL: u32 = 5;
pub const JURY_SIZE: u32 = 3;
pub const APPEAL_JURY_SIZE: u32 = 7;
/// Slash for jurors who vote against the final outcome or never reveal:
/// 5% of bonded stake, redistributed to majority jurors (or to the
/// challenger when nobody revealed).
pub const SLASH_BPS: i128 = 500;
/// Minimum verification fee: 1 XLM in stroops. Keeps juror rewards
/// meaningful and spam challenges costly.
pub const MIN_FEE: i128 = 10_000_000;
/// Minimum verifier bond per registration: 1 XLM in stroops.
pub const MIN_BOND: i128 = 10_000_000;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    NotInitialized = 1,
    AlreadyInitialized = 2,
    InvalidAmount = 3,
    ChallengeNotFound = 4,
    WrongStatus = 5,
    NotChallenger = 6,
    BadCode = 7,
    DeadlinePassed = 8,
    PoolTooSmall = 9,
    NotJuror = 10,
    AlreadyCommitted = 11,
    NoCommit = 12,
    BadReveal = 13,
    AlreadyRevealed = 14,
    AppealWindowClosed = 15,
    NotLosingParty = 16,
    AlreadyAppealed = 17,
    TooEarly = 18,
    VerifierNotFound = 19,
    InvalidKind = 20,
    InvalidParty = 21,
    NotBeneficiary = 22,
    ObjectionWindowClosed = 23,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Verifier {
    pub stake: i128,
    pub kind: u32,
    pub reputation: i64,
    pub cases: u32,
    pub correct: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Challenge {
    pub id: u64,
    pub challenger: Address,
    pub beneficiary: Address,
    /// Verifier pool this challenge draws its jury from.
    pub pool_id: u64,
    pub goal: String,
    pub stake: i128,
    /// Jury-fee deposit locked by the challenger at creation. Refunded
    /// unless the challenger ultimately loses a convened jury, in
    /// which case it pays the majority jurors.
    pub fee: i128,
    /// Matching jury-fee deposit posted by the beneficiary when they
    /// object; refunded unless the beneficiary ultimately loses.
    pub objection_fee: i128,
    /// Proof deadline; set when the beneficiary accepts
    /// (accept time + `duration_secs`), 0 before acceptance.
    pub deadline: u64,
    pub duration_secs: u64,
    pub accept_deadline: u64,
    pub objection_window_secs: u64,
    pub proof_at: u64,
    pub appeal_window_secs: u64,
    /// Seconds jurors have to commit + reveal once assigned.
    pub vote_window_secs: u64,
    /// Absolute vote deadline for the current round
    /// (assignment/appeal time + `vote_window_secs`); 0 before assignment.
    pub vote_deadline: u64,
    pub code: String,
    pub status: u32,
    pub proof_hash: BytesN<32>,
    pub proof_uri: String,
    pub jury: Vec<Address>,
    pub round: u32,
    pub outcome: u32,
    pub decided_at: u64,
    pub appeal_fee: i128,
    /// Who funded the appeal round (the round-1 loser). Needed to refund
    /// the appeal fee if the appeal jury never reveals a vote, since the
    /// round-1 outcome is cleared when the appeal starts.
    pub appellant: Option<Address>,
}

#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    Admin,
    Token,
    ChallengeCount,
    Challenge(u64),
    /// Verifier record, isolated per pool: (pool_id, address).
    Verifier(u64, Address),
    /// Member list of one pool.
    VerifierList(u64),
    Commits(u64),
    Reveals(u64),
}

fn token_client(env: &Env) -> token::Client<'_> {
    let token: Address = env.storage().instance().get(&DataKey::Token).unwrap();
    token::Client::new(env, &token)
}

fn load_challenge(env: &Env, id: u64) -> Result<Challenge, Error> {
    env.storage()
        .persistent()
        .get(&DataKey::Challenge(id))
        .ok_or(Error::ChallengeNotFound)
}

fn save_challenge(env: &Env, ch: &Challenge) {
    env.storage()
        .persistent()
        .set(&DataKey::Challenge(ch.id), ch);
    env.storage()
        .persistent()
        .extend_ttl(&DataKey::Challenge(ch.id), 100_000, 200_000);
}

fn load_verifier(env: &Env, pool_id: u64, addr: &Address) -> Option<Verifier> {
    env.storage()
        .persistent()
        .get(&DataKey::Verifier(pool_id, addr.clone()))
}

fn save_verifier(env: &Env, pool_id: u64, addr: &Address, v: &Verifier) {
    env.storage()
        .persistent()
        .set(&DataKey::Verifier(pool_id, addr.clone()), v);
    env.storage().persistent().extend_ttl(
        &DataKey::Verifier(pool_id, addr.clone()),
        100_000,
        200_000,
    );
}

fn verifier_list(env: &Env, pool_id: u64) -> Vec<Address> {
    env.storage()
        .persistent()
        .get(&DataKey::VerifierList(pool_id))
        .unwrap_or(Vec::new(env))
}

/// System-issued daily code, e.g. "K7Q2". Derived from the ledger PRNG;
/// the challenger must include it in their proof so old photos/videos
/// cannot be reused.
fn issue_code(env: &Env) -> String {
    const CHARS: &[u8] = b"ABCDEFGHJKMNPQRSTUVWXYZ23456789";
    let mut buf = [0u8; 4];
    for b in buf.iter_mut() {
        let idx = env.prng().gen_range::<u64>(0..CHARS.len() as u64) as usize;
        *b = CHARS[idx];
    }
    String::from_str(env, core::str::from_utf8(&buf).unwrap())
}

/// Stake-weighted sampling without replacement from one pool, excluding
/// both parties to the challenge. Fails if fewer than `size` eligible
/// candidates remain after the exclusions. NOTE: Soroban PRNG seed is
/// public — fine for a testnet demo, mainnet needs VRF/drand.
fn draw_jury(
    env: &Env,
    pool_id: u64,
    challenger: &Address,
    beneficiary: &Address,
    size: u32,
) -> Result<Vec<Address>, Error> {
    let list = verifier_list(env, pool_id);
    let mut candidates: Vec<(Address, i128)> = Vec::new(env);
    for addr in list.iter() {
        if addr == *challenger || addr == *beneficiary {
            continue;
        }
        if let Some(v) = load_verifier(env, pool_id, &addr) {
            if v.stake > 0 {
                candidates.push_back((addr, v.stake));
            }
        }
    }
    if (candidates.len() as u32) < size {
        return Err(Error::PoolTooSmall);
    }
    let mut jury: Vec<Address> = Vec::new(env);
    while (jury.len() as u32) < size {
        let mut total: i128 = 0;
        for (_, w) in candidates.iter() {
            total += w;
        }
        let mut pick = env.prng().gen_range::<u64>(0..total as u64) as i128;
        let mut chosen_idx = 0u32;
        for (i, (_, w)) in candidates.iter().enumerate() {
            if pick < w {
                chosen_idx = i as u32;
                break;
            }
            pick -= w;
            chosen_idx = i as u32;
        }
        let (addr, _) = candidates.get(chosen_idx).unwrap();
        jury.push_back(addr);
        candidates.remove(chosen_idx);
    }
    Ok(jury)
}

/// Blind-vote commitment hash, bound to the juror and the challenge so a
/// commitment copied from another juror (or another challenge) can never
/// be revealed:
///
/// sha256(vote_byte || salt || verifier_address_xdr || challenge_id_be64)
///
/// where vote_byte is 1 for pass / 0 for fail, verifier_address_xdr is
/// the ScVal XDR encoding of the juror's Address
/// (`Address::to_xdr`, matching JS `new Address(addr).toScVal().toXDR()`),
/// and challenge_id_be64 is the u64 challenge id in 8-byte big-endian.
fn vote_commit_hash(
    env: &Env,
    vote: bool,
    salt: &Bytes,
    verifier: &Address,
    challenge_id: u64,
) -> BytesN<32> {
    let mut hasher = Sha256::new();
    hasher.update([if vote { 1u8 } else { 0u8 }]);
    for b in salt.iter() {
        hasher.update([b]);
    }
    for b in verifier.clone().to_xdr(env).iter() {
        hasher.update([b]);
    }
    hasher.update(challenge_id.to_be_bytes());
    BytesN::from_array(env, &hasher.finalize().into())
}

/// Slash a juror 5% of bond, reputation -2, cases +1. Returns the
/// slashed amount (0 if the verifier record is somehow missing).
fn slash_juror(env: &Env, pool_id: u64, juror: &Address) -> i128 {
    match load_verifier(env, pool_id, juror) {
        Some(mut v) => {
            v.cases += 1;
            v.reputation -= 2;
            let slash = v.stake * SLASH_BPS / 10_000;
            v.stake -= slash;
            save_verifier(env, pool_id, juror, &v);
            slash
        }
        None => 0,
    }
}

/// Settle a challenge whose outcome is decided (`pass`), whether by a
/// full reveal or by the revealed majority after the vote deadline:
/// stake to the winner; verification fee + slashed bonds (+ appeal fee
/// in round 2) split among majority jurors; minority, non-committing
/// and committed-but-unrevealed jurors are slashed. Final: status
/// becomes SETTLED and no (further) appeal is possible.
fn settle_decided(env: &Env, ch: &mut Challenge, pass: bool) {
    let token = token_client(env);
    let contract = env.current_contract_address();

    ch.outcome = if pass { OUTCOME_PASS } else { OUTCOME_FAIL };
    let winner = if pass {
        ch.challenger.clone()
    } else {
        ch.beneficiary.clone()
    };
    token.transfer(&contract, &winner, &ch.stake);

    let reveals: Map<Address, bool> = env
        .storage()
        .persistent()
        .get(&DataKey::Reveals(ch.id))
        .unwrap_or(Map::new(env));

    let mut majority: Vec<Address> = Vec::new(env);
    let mut slash_total: i128 = 0;
    for juror in ch.jury.iter() {
        let with_majority = match reveals.get(juror.clone()) {
            Some(v) => v == pass,
            None => false,
        };
        if with_majority {
            if let Some(mut v) = load_verifier(env, ch.pool_id, &juror) {
                v.cases += 1;
                v.correct += 1;
                v.reputation += 1;
                save_verifier(env, ch.pool_id, &juror, &v);
            }
            majority.push_back(juror.clone());
        } else {
            slash_total += slash_juror(env, ch.pool_id, &juror);
        }
    }

    // Loser pays the jury: the ultimate loser's fee deposit(s) fund
    // the reward pool; the winner's deposits are refunded.
    let (loser_deposit, winner_refund, refund_to) = if pass {
        // Beneficiary objected and lost.
        let mut loser = ch.objection_fee;
        let mut refund = ch.fee;
        if ch.round == 2 {
            if ch.appellant.as_ref() == Some(&ch.beneficiary) {
                loser += ch.appeal_fee;
            } else {
                refund += ch.appeal_fee;
            }
        }
        (loser, refund, ch.challenger.clone())
    } else {
        let mut loser = ch.fee;
        let mut refund = ch.objection_fee;
        if ch.round == 2 {
            if ch.appellant.as_ref() == Some(&ch.challenger) {
                loser += ch.appeal_fee;
            } else {
                refund += ch.appeal_fee;
            }
        }
        (loser, refund, ch.beneficiary.clone())
    };
    if winner_refund > 0 {
        token.transfer(&contract, &refund_to, &winner_refund);
    }
    let reward_pool = loser_deposit + slash_total;
    if !majority.is_empty() && reward_pool > 0 {
        let share = reward_pool / majority.len() as i128;
        // Division remainder goes to the first majority juror so no
        // funds are left stranded in the contract.
        let remainder = reward_pool - share * majority.len() as i128;
        for (i, juror) in majority.iter().enumerate() {
            let amount = if i == 0 { share + remainder } else { share };
            if amount > 0 {
                token.transfer(&contract, &juror, &amount);
            }
        }
    }

    ch.status = STATUS_SETTLED;
    save_challenge(env, ch);
    env.events()
        .publish((symbol_short!("settled"), ch.id), ch.outcome);
}

/// Settle a challenge whose jury revealed no votes at all before the
/// vote deadline. Nobody judged the proof, so the challenger is made
/// whole: stake + fee refunded (in an appeal round the appeal fee goes
/// back to the appellant, i.e. the round-1 loser who funded it), and
/// the whole jury is slashed 5% with the proceeds paid to the
/// challenger as compensation — nothing stays stranded in the
/// contract. Outcome is recorded as PASS purely in the refund sense
/// (the challenger's money returns); it is not a judgment on the proof.
fn settle_no_votes(env: &Env, ch: &mut Challenge) {
    let token = token_client(env);
    let contract = env.current_contract_address();

    let mut slash_total: i128 = 0;
    for juror in ch.jury.iter() {
        slash_total += slash_juror(env, ch.pool_id, &juror);
    }

    let refund = ch.stake + ch.fee + slash_total;
    if refund > 0 {
        token.transfer(&contract, &ch.challenger, &refund);
    }
    if ch.objection_fee > 0 {
        token.transfer(&contract, &ch.beneficiary, &ch.objection_fee);
    }
    if ch.round == 2 && ch.appeal_fee > 0 {
        let appellant = ch
            .appellant
            .clone()
            .unwrap_or_else(|| ch.challenger.clone());
        token.transfer(&contract, &appellant, &ch.appeal_fee);
    }

    ch.outcome = OUTCOME_PASS; // refund semantics, see doc comment
    ch.status = STATUS_SETTLED;
    save_challenge(env, ch);
    env.events()
        .publish((symbol_short!("settled"), ch.id), ch.outcome);
}

#[contract]
pub struct ProofOrPay;

#[contractimpl]
impl ProofOrPay {
    pub fn initialize(env: Env, admin: Address, token: Address) -> Result<(), Error> {
        if env.storage().instance().has(&DataKey::Admin) {
            return Err(Error::AlreadyInitialized);
        }
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage().instance().set(&DataKey::Token, &token);
        env.storage()
            .instance()
            .set(&DataKey::ChallengeCount, &0u64);
        Ok(())
    }

    /// Join one verifier pool (`pool_id`) by bonding at least
    /// [`MIN_BOND`]. Humans and AI agents use the same door; `kind` is
    /// only a label (0 human, 1 AI agent). Calling again for the same
    /// pool tops up the bond; the same address may join several pools
    /// with independent bonds and reputations.
    pub fn register_verifier(
        env: Env,
        verifier: Address,
        pool_id: u64,
        stake_amount: i128,
        kind: u32,
    ) -> Result<(), Error> {
        verifier.require_auth();
        if kind > KIND_AI_AGENT {
            return Err(Error::InvalidKind);
        }
        if stake_amount < MIN_BOND {
            return Err(Error::InvalidAmount);
        }
        token_client(&env).transfer(
            &verifier,
            &env.current_contract_address(),
            &stake_amount,
        );
        match load_verifier(&env, pool_id, &verifier) {
            Some(mut v) => {
                v.stake += stake_amount;
                v.kind = kind;
                save_verifier(&env, pool_id, &verifier, &v);
            }
            None => {
                save_verifier(
                    &env,
                    pool_id,
                    &verifier,
                    &Verifier {
                        stake: stake_amount,
                        kind,
                        reputation: 0,
                        cases: 0,
                        correct: 0,
                    },
                );
                let mut list = verifier_list(&env, pool_id);
                list.push_back(verifier.clone());
                env.storage()
                    .persistent()
                    .set(&DataKey::VerifierList(pool_id), &list);
                env.storage().persistent().extend_ttl(
                    &DataKey::VerifierList(pool_id),
                    100_000,
                    200_000,
                );
            }
        }
        env.events()
            .publish((symbol_short!("verifier"), verifier), stake_amount);
        Ok(())
    }

    /// Create a commitment challenge against `pool_id`. Locks stake +
    /// jury-fee deposit (at least [`MIN_FEE`]) and issues the system
    /// code the proof must contain. The challenge is inert until the
    /// beneficiary accepts within `accept_window_secs`; the proof
    /// deadline is then accept time + `duration_secs`. After proof,
    /// the beneficiary has `objection_window_secs` to object before
    /// the proof passes by default. `vote_window_secs` is how long a
    /// convened jury has to commit and reveal.
    pub fn create_challenge(
        env: Env,
        challenger: Address,
        beneficiary: Address,
        pool_id: u64,
        goal: String,
        stake: i128,
        fee: i128,
        duration_secs: u64,
        appeal_window_secs: u64,
        vote_window_secs: u64,
        accept_window_secs: u64,
        objection_window_secs: u64,
    ) -> Result<u64, Error> {
        challenger.require_auth();
        if beneficiary == challenger {
            return Err(Error::InvalidParty);
        }
        if stake <= 0 || fee < MIN_FEE || duration_secs == 0 || vote_window_secs == 0 || accept_window_secs == 0 || objection_window_secs == 0 {
            return Err(Error::InvalidAmount);
        }
        token_client(&env).transfer(
            &challenger,
            &env.current_contract_address(),
            &(stake + fee),
        );
        let id: u64 = env
            .storage()
            .instance()
            .get(&DataKey::ChallengeCount)
            .unwrap_or(0)
            + 1;
        env.storage()
            .instance()
            .set(&DataKey::ChallengeCount, &id);
        let ch = Challenge {
            id,
            challenger: challenger.clone(),
            beneficiary,
            pool_id,
            goal,
            stake,
            fee,
            objection_fee: 0,
            deadline: 0,
            duration_secs,
            accept_deadline: env.ledger().timestamp() + accept_window_secs,
            objection_window_secs,
            proof_at: 0,
            appeal_window_secs,
            vote_window_secs,
            vote_deadline: 0,
            code: issue_code(&env),
            status: STATUS_PENDING_ACCEPTANCE,
            proof_hash: BytesN::from_array(&env, &[0u8; 32]),
            proof_uri: String::from_str(&env, ""),
            jury: Vec::new(&env),
            round: 1,
            outcome: OUTCOME_UNDECIDED,
            decided_at: 0,
            appeal_fee: 0,
            appellant: None,
        };
        save_challenge(&env, &ch);
        env.events()
            .publish((symbol_short!("created"), id), challenger);
        Ok(id)
    }


    /// The beneficiary accepts to watch this commitment. Only then
    /// does the challenge take effect and the proof clock start.
    pub fn accept_challenge(
        env: Env,
        beneficiary: Address,
        challenge_id: u64,
    ) -> Result<(), Error> {
        beneficiary.require_auth();
        let mut ch = load_challenge(&env, challenge_id)?;
        if ch.beneficiary != beneficiary {
            return Err(Error::NotBeneficiary);
        }
        if ch.status != STATUS_PENDING_ACCEPTANCE {
            return Err(Error::WrongStatus);
        }
        let now = env.ledger().timestamp();
        if now > ch.accept_deadline {
            return Err(Error::DeadlinePassed);
        }
        ch.status = STATUS_ACTIVE;
        ch.deadline = now + ch.duration_secs;
        save_challenge(&env, &ch);
        env.events()
            .publish((symbol_short!("accepted"), challenge_id), beneficiary);
        Ok(())
    }

    /// The beneficiary declines to watch: stake + fee deposit refund
    /// to the challenger in full, challenge never takes effect.
    pub fn decline_challenge(
        env: Env,
        beneficiary: Address,
        challenge_id: u64,
    ) -> Result<(), Error> {
        beneficiary.require_auth();
        let mut ch = load_challenge(&env, challenge_id)?;
        if ch.beneficiary != beneficiary {
            return Err(Error::NotBeneficiary);
        }
        if ch.status != STATUS_PENDING_ACCEPTANCE {
            return Err(Error::WrongStatus);
        }
        let token = token_client(&env);
        token.transfer(
            &env.current_contract_address(),
            &ch.challenger,
            &(ch.stake + ch.fee),
        );
        ch.status = STATUS_DECLINED;
        save_challenge(&env, &ch);
        env.events()
            .publish((symbol_short!("declined"), challenge_id), beneficiary);
        Ok(())
    }

    pub fn submit_proof(
        env: Env,
        challenger: Address,
        challenge_id: u64,
        proof_hash: BytesN<32>,
        proof_uri: String,
        code: String,
    ) -> Result<(), Error> {
        challenger.require_auth();
        let mut ch = load_challenge(&env, challenge_id)?;
        if ch.challenger != challenger {
            return Err(Error::NotChallenger);
        }
        if ch.status != STATUS_ACTIVE {
            return Err(Error::WrongStatus);
        }
        if env.ledger().timestamp() > ch.deadline {
            return Err(Error::DeadlinePassed);
        }
        if code != ch.code {
            return Err(Error::BadCode);
        }
        ch.proof_hash = proof_hash;
        ch.proof_uri = proof_uri;
        ch.proof_at = env.ledger().timestamp();
        ch.status = STATUS_PROOF_SUBMITTED;
        save_challenge(&env, &ch);
        env.events()
            .publish((symbol_short!("proof"), challenge_id), challenger);
        Ok(())
    }

    /// The beneficiary objects to the proof within the objection
    /// window — the only way a jury convenes. Posts a jury-fee
    /// deposit matching the challenger's (`fee`); the ultimate
    /// loser's deposit pays the jury, the winner's is refunded.
    /// Draws 3 jurors from the pool excluding both parties and starts
    /// the vote clock. The draw happens before the deposit is taken,
    /// so a too-small pool never charges the objector.
    pub fn object_to_proof(
        env: Env,
        beneficiary: Address,
        challenge_id: u64,
    ) -> Result<Vec<Address>, Error> {
        beneficiary.require_auth();
        let mut ch = load_challenge(&env, challenge_id)?;
        if ch.beneficiary != beneficiary {
            return Err(Error::NotBeneficiary);
        }
        if ch.status != STATUS_PROOF_SUBMITTED {
            return Err(Error::WrongStatus);
        }
        if env.ledger().timestamp() > ch.proof_at + ch.objection_window_secs {
            return Err(Error::ObjectionWindowClosed);
        }
        if verifier_list(&env, ch.pool_id).len() < MIN_POOL {
            return Err(Error::PoolTooSmall);
        }
        let jury = draw_jury(
            &env,
            ch.pool_id,
            &ch.challenger,
            &ch.beneficiary,
            JURY_SIZE,
        )?;
        token_client(&env).transfer(
            &beneficiary,
            &env.current_contract_address(),
            &ch.fee,
        );
        ch.objection_fee = ch.fee;
        ch.jury = jury.clone();
        ch.status = STATUS_JURY_ASSIGNED;
        ch.vote_deadline = env.ledger().timestamp() + ch.vote_window_secs;
        save_challenge(&env, &ch);
        env.events()
            .publish((symbol_short!("objected"), challenge_id), jury.clone());
        Ok(jury)
    }

    /// Blind vote, phase 1: commit
    /// sha256(vote_byte || salt || verifier_xdr || challenge_id_be64)
    /// (see `vote_commit_hash`). Must land by the vote deadline.
    pub fn commit_vote(
        env: Env,
        verifier: Address,
        challenge_id: u64,
        commit_hash: BytesN<32>,
    ) -> Result<(), Error> {
        verifier.require_auth();
        let ch = load_challenge(&env, challenge_id)?;
        if ch.status != STATUS_JURY_ASSIGNED {
            return Err(Error::WrongStatus);
        }
        if env.ledger().timestamp() > ch.vote_deadline {
            return Err(Error::DeadlinePassed);
        }
        if !ch.jury.contains(&verifier) {
            return Err(Error::NotJuror);
        }
        let mut commits: Map<Address, BytesN<32>> = env
            .storage()
            .persistent()
            .get(&DataKey::Commits(challenge_id))
            .unwrap_or(Map::new(&env));
        if commits.contains_key(verifier.clone()) {
            return Err(Error::AlreadyCommitted);
        }
        commits.set(verifier, commit_hash);
        env.storage()
            .persistent()
            .set(&DataKey::Commits(challenge_id), &commits);
        Ok(())
    }

    /// Blind vote, phase 2: reveal, by the vote deadline. The hash is
    /// recomputed bound to this juror and challenge, so a commitment
    /// copied from someone else cannot be revealed. When every juror
    /// has revealed, the outcome is decided (majority) and the appeal
    /// window opens; otherwise `settle` after the vote deadline decides
    /// by the revealed majority.
    pub fn reveal_vote(
        env: Env,
        verifier: Address,
        challenge_id: u64,
        vote: bool,
        salt: Bytes,
    ) -> Result<(), Error> {
        verifier.require_auth();
        let mut ch = load_challenge(&env, challenge_id)?;
        if ch.status != STATUS_JURY_ASSIGNED {
            return Err(Error::WrongStatus);
        }
        if env.ledger().timestamp() > ch.vote_deadline {
            return Err(Error::DeadlinePassed);
        }
        if !ch.jury.contains(&verifier) {
            return Err(Error::NotJuror);
        }
        let commits: Map<Address, BytesN<32>> = env
            .storage()
            .persistent()
            .get(&DataKey::Commits(challenge_id))
            .unwrap_or(Map::new(&env));
        let committed = commits
            .get(verifier.clone())
            .ok_or(Error::NoCommit)?;
        if vote_commit_hash(&env, vote, &salt, &verifier, challenge_id) != committed {
            return Err(Error::BadReveal);
        }
        let mut reveals: Map<Address, bool> = env
            .storage()
            .persistent()
            .get(&DataKey::Reveals(challenge_id))
            .unwrap_or(Map::new(&env));
        if reveals.contains_key(verifier.clone()) {
            return Err(Error::AlreadyRevealed);
        }
        reveals.set(verifier, vote);
        env.storage()
            .persistent()
            .set(&DataKey::Reveals(challenge_id), &reveals);

        if reveals.len() == ch.jury.len() {
            let mut approvals = 0u32;
            for (_, v) in reveals.iter() {
                if v {
                    approvals += 1;
                }
            }
            ch.outcome = if approvals * 2 > ch.jury.len() {
                OUTCOME_PASS
            } else {
                OUTCOME_FAIL
            };
            ch.status = STATUS_DECIDED;
            ch.decided_at = env.ledger().timestamp();
            save_challenge(&env, &ch);
            env.events().publish(
                (symbol_short!("decided"), challenge_id),
                ch.outcome,
            );
        }
        Ok(())
    }

    /// The losing side may appeal once, funding a fresh 7-juror round
    /// drawn from the same pool (both parties excluded). The appeal fee
    /// pays the larger jury for its work at settlement, and the vote
    /// clock restarts.
    pub fn appeal(
        env: Env,
        appellant: Address,
        challenge_id: u64,
        appeal_fee: i128,
    ) -> Result<Vec<Address>, Error> {
        appellant.require_auth();
        let mut ch = load_challenge(&env, challenge_id)?;
        if ch.status != STATUS_DECIDED {
            return Err(Error::WrongStatus);
        }
        if ch.round >= 2 {
            return Err(Error::AlreadyAppealed);
        }
        if env.ledger().timestamp() > ch.decided_at + ch.appeal_window_secs {
            return Err(Error::AppealWindowClosed);
        }
        let loser = if ch.outcome == OUTCOME_PASS {
            &ch.beneficiary
        } else {
            &ch.challenger
        };
        if appellant != *loser {
            return Err(Error::NotLosingParty);
        }
        if appeal_fee <= 0 {
            return Err(Error::InvalidAmount);
        }
        // Draw before taking the fee: needs 7 eligible candidates in
        // the pool after excluding both parties.
        let jury = draw_jury(
            &env,
            ch.pool_id,
            &ch.challenger,
            &ch.beneficiary,
            APPEAL_JURY_SIZE,
        )?;
        token_client(&env).transfer(
            &appellant,
            &env.current_contract_address(),
            &appeal_fee,
        );
        ch.jury = jury.clone();
        ch.round = 2;
        ch.appeal_fee = appeal_fee;
        ch.appellant = Some(appellant);
        ch.outcome = OUTCOME_UNDECIDED;
        ch.status = STATUS_JURY_ASSIGNED;
        ch.vote_deadline = env.ledger().timestamp() + ch.vote_window_secs;
        save_challenge(&env, &ch);
        // Fresh vote boxes for the appeal round.
        env.storage()
            .persistent()
            .remove(&DataKey::Commits(challenge_id));
        env.storage()
            .persistent()
            .remove(&DataKey::Reveals(challenge_id));
        env.events()
            .publish((symbol_short!("appeal"), challenge_id), jury.clone());
        Ok(jury)
    }

    /// Final settlement. Anyone may call it once its conditions hold:
    /// - Never accepted by the accept deadline: full refund.
    /// - Proof in and objection window over with no objection: proof
    ///   passes by default, stake + fee deposit refunded, no jury.
    /// - Accepted but no proof by the deadline: stake pays the
    ///   beneficiary, fee deposit refunded. Automatic, no chasing.
    /// - Jury assigned and vote deadline passed with some votes still
    ///   missing: the revealed majority decides (tie = fail);
    ///   majority jurors split fee + slashes (+ appeal fee in round
    ///   2); minority / non-committing / unrevealed jurors are slashed
    ///   5%, reputation -2. If nobody revealed, the challenger is
    ///   refunded stake + fee (+ appeal fee back to the appellant)
    ///   and the whole jury's slash goes to the challenger.
    /// - Decided by full reveal and appeal window over (or appeal
    ///   round decided): same payout as the revealed-majority path.
    pub fn settle(env: Env, challenge_id: u64) -> Result<u32, Error> {
        let mut ch = load_challenge(&env, challenge_id)?;
        let now = env.ledger().timestamp();

        if ch.status == STATUS_PENDING_ACCEPTANCE {
            if now <= ch.accept_deadline {
                return Err(Error::TooEarly);
            }
            let token = token_client(&env);
            token.transfer(
                &env.current_contract_address(),
                &ch.challenger,
                &(ch.stake + ch.fee),
            );
            ch.status = STATUS_DECLINED;
            save_challenge(&env, &ch);
            env.events()
                .publish((symbol_short!("declined"), challenge_id), ch.stake);
            return Ok(ch.outcome);
        }

        if ch.status == STATUS_PROOF_SUBMITTED {
            if now <= ch.proof_at + ch.objection_window_secs {
                return Err(Error::TooEarly);
            }
            // No objection: proof passes by default.
            let token = token_client(&env);
            token.transfer(
                &env.current_contract_address(),
                &ch.challenger,
                &(ch.stake + ch.fee),
            );
            ch.outcome = OUTCOME_PASS;
            ch.status = STATUS_SETTLED;
            save_challenge(&env, &ch);
            env.events()
                .publish((symbol_short!("default"), challenge_id), ch.outcome);
            return Ok(ch.outcome);
        }

        if ch.status == STATUS_ACTIVE {
            if now <= ch.deadline {
                return Err(Error::TooEarly);
            }
            let token = token_client(&env);
            let contract = env.current_contract_address();
            token.transfer(&contract, &ch.beneficiary, &ch.stake);
            if ch.fee > 0 {
                token.transfer(&contract, &ch.challenger, &ch.fee);
            }
            ch.status = STATUS_EXPIRED_PAID;
            ch.outcome = OUTCOME_FAIL;
            save_challenge(&env, &ch);
            env.events()
                .publish((symbol_short!("expired"), challenge_id), ch.stake);
            return Ok(ch.outcome);
        }

        if ch.status == STATUS_JURY_ASSIGNED {
            if now <= ch.vote_deadline {
                return Err(Error::TooEarly);
            }
            let reveals: Map<Address, bool> = env
                .storage()
                .persistent()
                .get(&DataKey::Reveals(challenge_id))
                .unwrap_or(Map::new(&env));
            if reveals.is_empty() {
                settle_no_votes(&env, &mut ch);
            } else {
                let mut approvals = 0u32;
                for (_, v) in reveals.iter() {
                    if v {
                        approvals += 1;
                    }
                }
                // Majority of revealed votes; a tie fails (the
                // challenger carries the burden of proof).
                let pass = approvals * 2 > reveals.len();
                settle_decided(&env, &mut ch, pass);
            }
            return Ok(ch.outcome);
        }

        if ch.status != STATUS_DECIDED {
            return Err(Error::WrongStatus);
        }
        if ch.round == 1 && now <= ch.decided_at + ch.appeal_window_secs {
            return Err(Error::TooEarly);
        }
        let pass = ch.outcome == OUTCOME_PASS;
        settle_decided(&env, &mut ch, pass);
        Ok(ch.outcome)
    }

    // ---- Views ----

    pub fn get_challenge(env: Env, challenge_id: u64) -> Result<Challenge, Error> {
        load_challenge(&env, challenge_id)
    }

    pub fn challenge_count(env: Env) -> u64 {
        env.storage()
            .instance()
            .get(&DataKey::ChallengeCount)
            .unwrap_or(0)
    }

    pub fn get_verifiers(env: Env, pool_id: u64) -> Vec<Address> {
        verifier_list(&env, pool_id)
    }

    pub fn get_verifier(
        env: Env,
        pool_id: u64,
        addr: Address,
    ) -> Result<Verifier, Error> {
        load_verifier(&env, pool_id, &addr).ok_or(Error::VerifierNotFound)
    }
}

#[cfg(test)]
mod test;
