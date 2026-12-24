# Real-case kit

Status: **Case 1 live — challenge #5, code `T29U`** on the current
contract (split
commit/reveal deadlines) — JIANG confirmed 100 XLM (testnet friendbot
funds, no real money). Contract
[`CDQOG6YJJ3KFPERCARTQU4MGEYFJXKXYLE55WPGIMTWVGS2X7S6ICBEG`](https://stellar.expert/explorer/testnet/contract/CDQOG6YJJ3KFPERCARTQU4MGEYFJXKXYLE55WPGIMTWVGS2X7S6ICBEG),
stake 100 testnet XLM + 10 XLM jury-fee deposit, create tx
[`c4d8c304…811814`](https://stellar.expert/explorer/testnet/tx/c4d8c30404bb9fc1a194c1410f24de0cfed2ec6b4acfb38c81172635f2611814);
full record in `deployments/testnet.json` under `realCase`. The invite
link is stored locally (gitignored `.invite-link.txt`) for private
handover to Daisy — never publish it.
Beneficiary is Daisy (demo friend identity) via the private invite link
(carries the demo friend secret — never publish it; invite payload v3
embeds the contract id, so links minted for another contract are refused
as expired/invalid). Accept window 24h; proof duration runs from
Daisy's acceptance on 2026-12-24 22:58 KST (accept tx `40bafaf3…e539`), so the proof deadline is **2026-12-29 02:11 KST** (2026-12-28T17:11:28Z); submit proof by Dec 28 evening to leave the full 6h objection window, then — if a
jury is convened — commit window 12h and reveal window 12h
(`commit_deadline = assignment + 12h`, `reveal_deadline =
commit_deadline + 12h`; reveal is locked until all 3 jurors commit or
the commit deadline passes, so blindness is enforced on-chain). Reveal
opens early once all three commit, so a prompt jury still settles on
Dec 29 for the video, ahead of the goal to submit before Dec 30;
undisputed, it settles right after the 6h objection window. The single
3-juror verdict, if a jury is convened, is final and immediately
settleable once all three have revealed (finality tradeoff: no appeal
round can overturn it — acceptable here because the watcher is a
trusted friend and the stake is testnet). Reproduce/guard:
`scripts/real-case-create.mjs` (refuses to run twice); record in
`deployments/testnet.json` under `realCase`.

Superseded note: the previous attempt was challenge #5 (code `V8NB`) on
the superseded contract `CBXZ7CSIBZD4DQMI5IXTJK7K33TNDPWWIKEJIJJTVZ4HF4WG77QMRIAU`, and before that challenge #15 on
`CDF4YLMXYUKUR4KZFMYOW5DHTBDHNZQ5ULA2PZDHHXNTTIHLJ2QTXHTA`; both are
abandoned, do not count, and their invite links are expired.

## Case 1 — JIANG vs the deadline (the submission itself)

- Goal preset (in the demo UI): "Submit Proof or Pay to Stellar Hacks
  before Dec 30 — or pay my friend"
- Flow: JIANG creates the challenge naming Daisy as the friend →
  sends her the invite link → Daisy accepts within 24h → JIANG submits
  proof photo (DoraHacks submission screenshot with the system-issued
  code) by the proof deadline (deadline 2026-12-29 02:11 KST; submit by Dec 28 evening) → Daisy does not object within 6h (default pass), or
  objects and the 3-juror jury commits within 12h and reveals within
  the following 12h (reveal opens as soon as all three have committed)
  → settle on Dec 29 for the video. If no proof: stake pays Daisy
  automatically.
- To execute, JIANG confirms: stake amount (XLM), fee deposit, and
  whether Daisy uses the demo invite identity or her own address.

## Case 2 — 6 real people, one promise each

Participants: JIANG, Daisy, Michael, Tom, Miki, Jerry. Jurors remain the simulated seed pool — no real-person jury pool yet.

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
| 1 | JIANG | not run yet | not run yet | not run yet | not run yet | not run yet | not run yet | not run yet | not run yet |
| 2 | Daisy | not run yet | not run yet | not run yet | not run yet | not run yet | not run yet | not run yet | not run yet |
| 3 | Michael | not run yet | not run yet | not run yet | not run yet | not run yet | not run yet | not run yet | not run yet |
| 4 | Tom | not run yet | not run yet | not run yet | not run yet | not run yet | not run yet | not run yet | not run yet |
| 5 | Miki | not run yet | not run yet | not run yet | not run yet | not run yet | not run yet | not run yet | not run yet |
| 6 | Jerry | not run yet | not run yet | not run yet | not run yet | not run yet | not run yet | not run yet | not run yet |

Rules: real promises only, no fake proofs; record objections honestly;
screenshots only with the person's permission.
