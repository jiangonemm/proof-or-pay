# Real-case kit

Status: **Case 1 re-created 2026-12-23 on the current contract** —
JIANG confirmed 100 XLM (testnet friendbot funds, no real money).
Challenge **#5** on contract
[`CBXZ7CSIBZD4DQMI5IXTJK7K33TNDPWWIKEJIJJTVZ4HF4WG77QMRIAU`](https://stellar.expert/explorer/testnet/contract/CBXZ7CSIBZD4DQMI5IXTJK7K33TNDPWWIKEJIJJTVZ4HF4WG77QMRIAU),
stake 100 testnet XLM + 10 XLM jury-fee deposit, proof code `V8NB`,
create tx
[`5e7efdd8…eb0c0`](https://stellar.expert/explorer/testnet/tx/5e7efdd83ed65eeb6e4813d4b7a689b4bcc367c9a2e094a1bd1c3269434eb0c0).
Beneficiary is Daisy (demo friend identity) via the private invite link
(carries the demo friend secret — never publish it; invite payload v3
embeds the contract id, so links minted for another contract are refused
as expired/invalid). Accept window 24h; proof duration runs from
Daisy's acceptance and is sized so prompt acceptance lands the proof
deadline at **2026-12-28 21:00 KST**; objection window 6h, vote window
24h — so the case is settleable on Dec 29 for the video, ahead of the
goal to submit before Dec 30. The single 3-juror verdict, if a jury is
convened, is final and immediately settleable (finality tradeoff: no
appeal round can overturn it — acceptable here because the watcher is a
trusted friend and the stake is testnet). Reproduce/guard:
`scripts/real-case-create.mjs` (refuses to run twice); record in
`deployments/testnet.json` under `realCase`.

Superseded note: the earlier attempt was challenge #15 on the previous
contract `CDF4YLMXYUKUR4KZFMYOW5DHTBDHNZQ5ULA2PZDHHXNTTIHLJ2QTXHTA`, now abandoned there; it does not count
and its invite link is expired.

## Case 1 — JIANG vs the deadline (the submission itself)

- Goal preset (in the demo UI): "Submit Proof or Pay to Stellar Hacks
  before Dec 30 — or pay my friend"
- Flow: JIANG creates the challenge naming Daisy as the friend →
  sends her the invite link → Daisy accepts within 24h → JIANG submits
  proof photo (DoraHacks submission screenshot with code `V8NB`) by the
  proof deadline (target 2026-12-28 21:00 KST, duration from accept) →
  Daisy does not object within 6h (default pass), or objects and the
  3-juror jury decides within the 24h vote window → settle on Dec 29
  for the video. If no proof: stake pays Daisy automatically.
- To execute, JIANG confirms: stake amount (XLM), fee deposit, and
  whether Daisy uses the demo invite identity or her own address.

## Case 2 — 20 real people, one promise each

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
| 1 | | | | | | | | | |
| 2 | | | | | | | | | |
| 3 | | | | | | | | | |
| 4 | | | | | | | | | |
| 5 | | | | | | | | | |
| 6 | | | | | | | | | |
| 7 | | | | | | | | | |
| 8 | | | | | | | | | |
| 9 | | | | | | | | | |
| 10 | | | | | | | | | |
| 11 | | | | | | | | | |
| 12 | | | | | | | | | |
| 13 | | | | | | | | | |
| 14 | | | | | | | | | |
| 15 | | | | | | | | | |
| 16 | | | | | | | | | |
| 17 | | | | | | | | | |
| 18 | | | | | | | | | |
| 19 | | | | | | | | | |
| 20 | | | | | | | | | |

Rules: real promises only, no fake proofs; record objections honestly;
screenshots only with the person's permission.
