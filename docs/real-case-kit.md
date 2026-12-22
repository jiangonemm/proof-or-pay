# Real-case kit

Status: **Case 1 executed 2026-12-22** — JIANG confirmed 100 XLM
(testnet friendbot funds, no real money). Challenge **#15** created
on contract `CDF4YLMXYUKUR4KZFMYOW5DHTBDHNZQ5ULA2PZDHHXNTTIHLJ2QTXHTA`,
stake 100 XLM + 10 XLM jury-fee deposit, proof code `XMM6`,
create tx
[`890386f5…74db`](https://stellar.expert/explorer/testnet/tx/890386f577e72b50f31de0678020e067b2fa239947b25ef9c27edea2e33174db).
Challenger balance before/after: 9,795.84 → 9,655.46 XLM (110 locked
+ ~30 resource fee). Daisy accepts via the private invite link
(carries the demo friend secret — never publish it); accept window
48h (until 2026-12-25 00:26 KST), proof duration sized so prompt
acceptance lands the deadline at 2026-12-30 05:00 KST, objection
window 24h, vote window 24h, appeal window 1h. Reproduce/guard:
`scripts/real-case-create.mjs` (refuses to run twice); record in
`deployments/testnet.json` under `realCase`.

## Case 1 — JIANG vs the deadline (the submission itself)

- Goal preset (in the demo UI): "Submit Proof or Pay to Stellar Hacks
  before Dec 30 — or pay my friend"
- Flow: JIANG creates the challenge naming Daisy as the friend →
  sends her the invite link → Daisy accepts → JIANG submits proof
  photo (DoraHacks submission screenshot with the system code) before
  2026-12-30 05:00 KST → Daisy does not object (or objects and the
  jury decides) → settle. If no proof: stake pays Daisy automatically.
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
