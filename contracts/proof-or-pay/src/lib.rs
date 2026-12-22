#![no_std]
//! Proof or Pay — commitment stakes verified by a randomly drawn jury.
//!
//! A challenger locks a commitment stake plus a fixed verification fee.
//! The system issues a daily code; the challenger submits proof (hash +
//! URI) containing that code before the deadline. A jury of 3 verifiers
//! (humans and AI agents in the same pool, each bringing their own
//! verification tech) is drawn at random, weighted by bonded stake.
//! Jurors vote blind via commit-reveal; a 2/3 majority decides whether
//! the stake returns to the challenger or pays out to the beneficiary.
//! No proof before the deadline means automatic payout — nobody has to
//! chase anyone. The losing side may appeal once to a 7-juror round.
//!
//! Honest limitations (testnet MVP): jury randomness uses Soroban's
//! built-in PRNG whose seed is public; a mainnet deployment should use
//! a VRF/drand. Proof files live off-chain; only hashes are anchored.

use sha2::{Digest, Sha256};
use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, symbol_short, token, Address, Bytes,
    BytesN, Env, Map, String, Vec,
};

pub const STATUS_OPEN: u32 = 0;
pub const STATUS_PROOF_SUBMITTED: u32 = 1;
pub const STATUS_JURY_ASSIGNED: u32 = 2;
pub const STATUS_DECIDED: u32 = 3;
pub const STATUS_SETTLED: u32 = 4;
pub const STATUS_EXPIRED_PAID: u32 = 5;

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
/// 5% of bonded stake, redistributed to majority jurors.
pub const SLASH_BPS: i128 = 500;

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
    pub goal: String,
    pub stake: i128,
    pub fee: i128,
    pub deadline: u64,
    pub appeal_window_secs: u64,
    pub code: String,
    pub status: u32,
    pub proof_hash: BytesN<32>,
    pub proof_uri: String,
    pub jury: Vec<Address>,
    pub round: u32,
    pub outcome: u32,
    pub decided_at: u64,
    pub appeal_fee: i128,
}

#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    Admin,
    Token,
    ChallengeCount,
    Challenge(u64),
    Verifier(Address),
    VerifierList,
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

fn load_verifier(env: &Env, addr: &Address) -> Option<Verifier> {
    env.storage()
        .persistent()
        .get(&DataKey::Verifier(addr.clone()))
}

fn save_verifier(env: &Env, addr: &Address, v: &Verifier) {
    env.storage()
        .persistent()
        .set(&DataKey::Verifier(addr.clone()), v);
    env.storage()
        .persistent()
        .extend_ttl(&DataKey::Verifier(addr.clone()), 100_000, 200_000);
}

fn verifier_list(env: &Env) -> Vec<Address> {
    env.storage()
        .persistent()
        .get(&DataKey::VerifierList)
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

/// Stake-weighted sampling without replacement. NOTE: Soroban PRNG seed
/// is public — fine for a testnet demo, mainnet needs VRF/drand.
fn draw_jury(
    env: &Env,
    exclude: &Address,
    size: u32,
) -> Result<Vec<Address>, Error> {
    let list = verifier_list(env);
    let mut candidates: Vec<(Address, i128)> = Vec::new(env);
    for addr in list.iter() {
        if addr == *exclude {
            continue;
        }
        if let Some(v) = load_verifier(env, &addr) {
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

    /// Join the verifier pool by bonding stake. Humans and AI agents use
    /// the same door; `kind` is only a label (0 human, 1 AI agent).
    /// Calling again tops up the bond.
    pub fn register_verifier(
        env: Env,
        verifier: Address,
        stake_amount: i128,
        kind: u32,
    ) -> Result<(), Error> {
        verifier.require_auth();
        if stake_amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        token_client(&env).transfer(
            &verifier,
            &env.current_contract_address(),
            &stake_amount,
        );
        match load_verifier(&env, &verifier) {
            Some(mut v) => {
                v.stake += stake_amount;
                v.kind = kind;
                save_verifier(&env, &verifier, &v);
            }
            None => {
                save_verifier(
                    &env,
                    &verifier,
                    &Verifier {
                        stake: stake_amount,
                        kind,
                        reputation: 0,
                        cases: 0,
                        correct: 0,
                    },
                );
                let mut list = verifier_list(&env);
                list.push_back(verifier.clone());
                env.storage()
                    .persistent()
                    .set(&DataKey::VerifierList, &list);
            }
        }
        env.events()
            .publish((symbol_short!("verifier"), verifier), stake_amount);
        Ok(())
    }

    /// Create a commitment challenge. Locks stake + fixed verification
    /// fee and issues the system code the proof must contain.
    pub fn create_challenge(
        env: Env,
        challenger: Address,
        beneficiary: Address,
        goal: String,
        stake: i128,
        fee: i128,
        duration_secs: u64,
        appeal_window_secs: u64,
    ) -> Result<u64, Error> {
        challenger.require_auth();
        if stake <= 0 || fee < 0 || duration_secs == 0 {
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
            goal,
            stake,
            fee,
            deadline: env.ledger().timestamp() + duration_secs,
            appeal_window_secs,
            code: issue_code(&env),
            status: STATUS_OPEN,
            proof_hash: BytesN::from_array(&env, &[0u8; 32]),
            proof_uri: String::from_str(&env, ""),
            jury: Vec::new(&env),
            round: 1,
            outcome: OUTCOME_UNDECIDED,
            decided_at: 0,
            appeal_fee: 0,
        };
        save_challenge(&env, &ch);
        env.events()
            .publish((symbol_short!("created"), id), challenger);
        Ok(id)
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
        if ch.status != STATUS_OPEN {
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
        ch.status = STATUS_PROOF_SUBMITTED;
        save_challenge(&env, &ch);
        env.events()
            .publish((symbol_short!("proof"), challenge_id), challenger);
        Ok(())
    }

    /// Draw the jury. Anyone may call this once proof is in.
    pub fn assign_jury(env: Env, challenge_id: u64) -> Result<Vec<Address>, Error> {
        let mut ch = load_challenge(&env, challenge_id)?;
        if ch.status != STATUS_PROOF_SUBMITTED {
            return Err(Error::WrongStatus);
        }
        if verifier_list(&env).len() < MIN_POOL {
            return Err(Error::PoolTooSmall);
        }
        let jury = draw_jury(&env, &ch.challenger, JURY_SIZE)?;
        ch.jury = jury.clone();
        ch.status = STATUS_JURY_ASSIGNED;
        save_challenge(&env, &ch);
        env.events()
            .publish((symbol_short!("jury"), challenge_id), jury.clone());
        Ok(jury)
    }

    /// Blind vote, phase 1: commit sha256(vote_byte || salt).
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

    /// Blind vote, phase 2: reveal. When every juror has revealed, the
    /// outcome is decided (majority) and the appeal window opens.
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
        let mut hasher = Sha256::new();
        hasher.update([if vote { 1u8 } else { 0u8 }]);
        for b in salt.iter() {
            hasher.update([b]);
        }
        let digest = hasher.finalize();
        if BytesN::from_array(&env, &digest.into()) != committed {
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

    /// The losing side may appeal once, funding a fresh 7-juror round.
    /// The appeal fee pays the larger jury for its work at settlement.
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
        token_client(&env).transfer(
            &appellant,
            &env.current_contract_address(),
            &appeal_fee,
        );
        let jury = draw_jury(&env, &ch.challenger, APPEAL_JURY_SIZE)?;
        ch.jury = jury.clone();
        ch.round = 2;
        ch.appeal_fee = appeal_fee;
        ch.outcome = OUTCOME_UNDECIDED;
        ch.status = STATUS_JURY_ASSIGNED;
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

    /// Final settlement.
    /// - No proof by the deadline: stake pays the beneficiary, fee is
    ///   refunded to the challenger. Automatic, no chasing.
    /// - Decided and appeal window over (or appeal round decided):
    ///   stake goes to challenger (pass) or beneficiary (fail);
    ///   verification fee is split among majority jurors; minority and
    ///   non-revealing jurors are slashed 5% of bond, redistributed to
    ///   the majority; reputation updates.
    pub fn settle(env: Env, challenge_id: u64) -> Result<u32, Error> {
        let mut ch = load_challenge(&env, challenge_id)?;
        let now = env.ledger().timestamp();
        let token = token_client(&env);
        let contract = env.current_contract_address();

        if ch.status == STATUS_OPEN {
            if now <= ch.deadline {
                return Err(Error::TooEarly);
            }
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

        if ch.status != STATUS_DECIDED {
            return Err(Error::WrongStatus);
        }
        if ch.round == 1 && now <= ch.decided_at + ch.appeal_window_secs {
            return Err(Error::TooEarly);
        }

        let pass = ch.outcome == OUTCOME_PASS;
        let winner = if pass {
            ch.challenger.clone()
        } else {
            ch.beneficiary.clone()
        };
        token.transfer(&contract, &winner, &ch.stake);

        let reveals: Map<Address, bool> = env
            .storage()
            .persistent()
            .get(&DataKey::Reveals(challenge_id))
            .unwrap_or(Map::new(&env));

        // Majority jurors share the verification fee, slashed bonds,
        // and (in an appeal round) the appeal fee.
        let mut majority: Vec<Address> = Vec::new(&env);
        let mut slash_total: i128 = 0;
        for juror in ch.jury.iter() {
            let voted = reveals.get(juror.clone());
            let with_majority = match voted {
                Some(v) => v == pass,
                None => false,
            };
            if let Some(mut v) = load_verifier(&env, &juror) {
                v.cases += 1;
                if with_majority {
                    v.correct += 1;
                    v.reputation += 1;
                    majority.push_back(juror.clone());
                } else {
                    v.reputation -= 2;
                    let slash = v.stake * SLASH_BPS / 10_000;
                    v.stake -= slash;
                    slash_total += slash;
                }
                save_verifier(&env, &juror, &v);
            }
        }

        let mut reward_pool = ch.fee + slash_total;
        if ch.round == 2 {
            reward_pool += ch.appeal_fee;
        }
        if !majority.is_empty() && reward_pool > 0 {
            let share = reward_pool / majority.len() as i128;
            for juror in majority.iter() {
                if share > 0 {
                    token.transfer(&contract, &juror, &share);
                }
            }
        }

        ch.status = STATUS_SETTLED;
        save_challenge(&env, &ch);
        env.events()
            .publish((symbol_short!("settled"), challenge_id), ch.outcome);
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

    pub fn get_verifiers(env: Env) -> Vec<Address> {
        verifier_list(&env)
    }

    pub fn get_verifier(env: Env, addr: Address) -> Result<Verifier, Error> {
        load_verifier(&env, &addr).ok_or(Error::VerifierNotFound)
    }
}

#[cfg(test)]
mod test;
