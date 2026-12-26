# Real-case kit

Status: **Case 1 settled by default pass — challenge #5, code `3U6F`** (proof 2026-12-26 18:00 KST, no objection in 6h, settled 2026-12-27 00:06 KST, full 110 XLM refunded; proof tx `eee4aea5…c7cb0`, settle tx `25204662…a00b`) on the current
contract (split commit/reveal deadlines + empty/insufficient-pool
guard), recreated 2026-12-25 after the guard redeploy — JIANG
confirmed 100 XLM (testnet friendbot funds, no real money). Contract
[`CAEBZEHGBT6NRCJI6BJST5QLOGRNY3U47KGVUQEDNZ5F3M5SZWJBT3IH`](https://stellar.expert/explorer/testnet/contract/CAEBZEHGBT6NRCJI6BJST5QLOGRNY3U47KGVUQEDNZ5F3M5SZWJBT3IH),
stake 100 testnet XLM + 10 XLM jury-fee deposit, create tx
[`806f11b0…f845b7`](https://stellar.expert/explorer/testnet/tx/806f11b06f6fab9bd0f24308319aa3bcf9308c81ffb9d8aeaea3b68ce3f845b7);
full record in `deployments/testnet.json` under `realCase`. The invite
link is stored locally (gitignored `.invite-link.txt`) for private
handover to Daisy — never publish it.
Beneficiary is Daisy (demo friend identity) via the private invite link
(carries the demo friend secret — never publish it; invite payload v3
embeds the contract id, so links minted for another contract are refused
as expired/invalid). Daisy re-accepted on 2026-12-25 11:45 KST (accept tx
`dbad7b18…ec30`); proof duration runs from her acceptance, so the
proof deadline is **2026-12-29 02:16 KST** (2026-12-28T17:16:23Z); submit proof by Dec 28 evening KST to leave the full 6h
objection window, then — if a jury is convened — commit window 12h
and reveal window 12h (`commit_deadline = assignment + 12h`,
`reveal_deadline = commit_deadline + 12h`; reveal is locked until all
3 jurors commit or the commit deadline passes, so blindness is
enforced on-chain). Reveal opens early once all three commit, so a
prompt jury still settles on Dec 29 for the video, ahead of the goal
to submit before Dec 30; undisputed, it settles right after the 6h
objection window. The single 3-juror verdict, if a jury is convened,
is final and immediately settleable once all three have revealed
(finality tradeoff: no appeal round can overturn it — acceptable here
because the watcher is a trusted friend and the stake is testnet).
Reproduce/guard: `scripts/real-case-create.mjs` (refuses to run
twice); record in `deployments/testnet.json` under `realCase`.

Superseded note: the previous attempt was challenge #5 (code `T29U`)
on the superseded contract `CDQOG6YJJ3KFPERCARTQU4MGEYFJXKXYLE55WPGIMTWVGS2X7S6ICBEG` (Daisy had accepted it on
2026-12-24; abandoned when the empty-pool guard redeployed the
contract on 2026-12-25), before that challenge #5 (code `V8NB`) on
`CBXZ7CSIBZD4DQMI5IXTJK7K33TNDPWWIKEJIJJTVZ4HF4WG77QMRIAU`, and before
that challenge #15 on
`CDF4YLMXYUKUR4KZFMYOW5DHTBDHNZQ5ULA2PZDHHXNTTIHLJ2QTXHTA`; all are
abandoned, do not count, and their invite links are expired.

## Case 1 — JIANG vs the deadline (the submission itself)

- Goal preset (in the demo UI): "Submit Proof or Pay to Stellar Hacks
  before Dec 30 — or pay my friend"
- Flow: JIANG creates the challenge naming Daisy as the friend →
  sends her the invite link → Daisy accepts within 24h → JIANG submits
  proof photo (DoraHacks submission screenshot with the system-issued
  code) by the proof deadline (deadline 2026-12-29 02:16 KST; submit by Dec 28 evening KST) → Daisy does not object within 6h (default pass), or
  objects and the 3-juror jury commits within 12h and reveals within
  the following 12h (reveal opens as soon as all three have committed)
  → settle on Dec 29 for the video. If no proof: stake pays Daisy
  automatically.
- To execute, JIANG confirms: stake amount (XLM), fee deposit, and
  whether Daisy uses the demo invite identity or her own address.

## Case 2 — three distinct real-people paths (not repeats)

Decided 2026-12-24: three cases, one per outcome path, instead of
many repeats. Friends only stake/watch; none sits as a juror (the
jury is the simulated seed pool, labelled as such).

1. **Daisy watches JIANG** — Case 1 above (#5): proof in, Daisy does
   not object, objection window lapses → **default pass**.
2. **Michael watches JIANG** — JIANG creates a second small promise
   (duration 1440 minutes, not the 5-minute demo default), sends
   Michael the invite link; Michael accepts, JIANG submits proof,
   Michael confirms/screenshots → pass. *What ran instead (#9):*
   Michael staked on his own promise and was watched; no objection →
   **default pass**.
3. **Tom stakes, JIANG watches** — Tom creates his promise and sends
   the invite link back; JIANG accepts, Tom submits proof, JIANG
   **objects** → jury blind-votes (manual vote selection on camera)
   → settle. Tom is told in advance the objection is a deliberate
   demo of the jury path; testnet funds only.

Miki and Jerry are backups only if Michael or Tom drops out.
Recording: each friend gives one screenshot (no face, no screen
recording needed from them); JIANG records his own screen for the
create/proof/objection/jury segments. All three have run
on chain and are settled —
rows are filled only after a challenge actually happens on chain.

Invite message (Chinese, copy-paste):

> 我在做一个黑客马拉松项目 Proof or Pay：你押一点测试币在自己的
> 一个小承诺上（比如今天运动/早睡/发视频），朋友接受盯着你，
> 你交一张带验证码的照片证明，朋友不反对就自动退钱；做不到，
> 钱就归朋友。点链接就能玩，不用装钱包、不用注册，5分钟。
> 帮我跑一次真实案例可以吗？链接：<invite link>

Invite message (English):

> I'm building Proof or Pay for a hackathon: stake a little testnet
> XLM on one small promise, a friend accepts to watch you, you submit
> a proof photo with the code, and if your friend doesn't object you
> get it all back. Flake and your friend gets paid. One link, no
> wallet, no signup, 5 minutes. Run one real case for me? <link>

### Tracking table (fill as people run it)

| # | Person (nickname) | Promise | Stake (XLM) | Friend accepted? | Proof submitted? | Objected? | Outcome | Challenge ID | Notes |
|---|---|---|---|---|---|---|---|---|---|
| 1 | Daisy (watches JIANG) | Submit Proof or Pay to Stellar Hacks before Dec 30 | 100 | yes (2026-12-25 11:45 KST) | yes (2026-12-26 18:00 KST) | no | default pass, settled 2026-12-27 00:06 KST | 5 | code `3U6F`, recreated 2026-12-25 |
| 2 | Michael (stakes) | Work out today — gym photo proof | 100 | yes (2026-12-25 15:14 KST) | yes (2026-12-25 19:38 KST) | no | default pass, settled 2026-12-25 19:48 KST | 9 | code `SMEQ`; 10-minute objection window |
| 3 | Tom (stakes, JIANG watches) | No sugar today — fridge photo with the code | 100 | yes (2026-12-25 20:00 KST) | yes (2026-12-26 16:42 KST) | yes, planned (jury demo) | 2–1 PASS, settled 2026-12-26 16:47 KST | 12 | code `QRBT`; the photo shows a coffee cup and the handwritten code, not a fridge; simulated jury |
| — | Miki / Jerry | | | | | | | | backups only |

Rules: real promises only, no fake proofs; record objections honestly;
screenshots only with the person's permission.
