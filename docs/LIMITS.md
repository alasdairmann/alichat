# How much AliChat can handle

Two things set the ceiling: **Cloudflare's plan** (where AliChat runs) and **Instagram's own limits** (what Meta lets any app send). This page gives both, with rough numbers for a typical comment-to-DM funnel.

## The short version

| | Workers Free ($0) | Workers Paid ($5 a month) |
| --- | --- | --- |
| New commenters a day, every day | **about 500** | tens of thousands |
| New commenters on one busy day | **about 800** | tens of thousands |
| Comment DMs an hour | **700** (Instagram's cap, either plan) | 700 |
| DMs inside conversations | no practical limit | no practical limit |

These are estimates, not guarantees. They assume about half the people who comment reply and go through a short flow (for example: comment → DM → "yes" → email question → email → confirmation), and the other half never reply. Longer flows, the AI replies or voice notes use more.

## Cloudflare: the daily limits

On Workers Free, Cloudflare resets these at **midnight UTC** every day:

| Allowance | Free plan, per day | What one new commenter uses (roughly) |
| --- | --- | --- |
| Worker requests | 100,000 | 4 (never replies) to 14 (goes through the flow) |
| Database rows written | 100,000 | 40 to 160, about 110 on average |
| Database rows read | 5,000,000 | small per person; the console and the every-minute checks are most of it |

AliChat also uses some of each with nobody messaging: about 2,000 requests, 5,000 writes and a few hundred thousand reads a day for its every-minute checks.

**Rows written run out first.** At about 110 a person plus 5,000 of background, a single day tops out around **800–850 new commenters**. Reads matter over weeks: the console's numbers cover your last 7 or 30 days, so a steady 500 a day settles at about 3 million reads a day, and a steady 1,000 a day would pass 5 million.

**What happens if you go over:** Cloudflare refuses database queries until midnight UTC. For the rest of that day AliChat can't save new comments or messages, so automations don't fire and the console shows errors. Nothing already saved is lost, and the missed-comment and missed-DM checks catch up on some of it afterwards, but not reliably. Don't plan on going over.

**Watch it:** the **Cloudflare plan usage** bar on Home shows the fullest allowance for today. Hover it for all of them.

**The usage guard watches it for you** (needs `CF_USAGE_TOKEN`; alerts need `ALERT_TOPIC`). Every 10 minutes it checks how much of each daily allowance the last 3 hours used. Each 3 hours gets an eighth of the day (625k of the 5M reads):

- **Using it at the pace of half the allowance a day, or 70% already used:** your phone gets an alert naming the heaviest database queries of the last hour.
- **The last 3 hours used more than their eighth, or 90% used (Workers Free only):** AliChat pauses its background checks (replies to another tool's cards, the missed-DM and missed-comment checks, profile pictures) and alerts you. DMs, comment replies and automations keep going. A banner on every console page says why, with a **Turn back on** button; after that it won't pause again until the allowance resets.
- **30 minutes after every deploy**, it compares each query's reads with the day before and alerts you if the new version reads much more.

The limit is shared by every database on your Cloudflare account, so another app there counts too; the guard watches the total.

**The fix is Workers Paid**, $5 a month: dash.cloudflare.com → Workers & Pages → Plans. It includes 10 million requests, 50 million rows written and 25 billion rows read a month, which is far beyond what one Instagram account sends.

## Instagram: the hourly limits

Meta's documented limits for an Instagram professional account (developers.facebook.com/docs/instagram-platform/overview, Rate Limiting):

| What | Limit | What AliChat does |
| --- | --- | --- |
| **Comment DMs** (the private reply to a comment) | 750 an hour | Sends up to 700 an hour. The rest wait in a queue and go out in order over the next hours, within Instagram's 7-day window for answering a comment. |
| DMs in a conversation (text, links, buttons, reactions, seen, typing dots) | 100 a second | Nothing needed: no account gets near it. |
| Voice or video messages | 10 a second | Nothing needed. |
| Everything else (profile lookups, public comment replies, checks for missed comments and DMs) | Meta's hourly app limit (about 200 calls an hour per person logged into your Meta app) and a 24-hour Instagram limit | Pauses its background checks, first-contact profile lookups and public comment replies when either is 75% used. DMs never pause. The **Meta API** meter on Home shows both. |

So the hourly ceiling you can actually hit is **700 comment DMs an hour**. A post that brings 2,000 keyword comments in an hour still gets every DM out, just spread over about three hours.

The full breakdown of what uses Meta's calls: [META-API-BUDGET.md](META-API-BUDGET.md).

## The 24-hour rule

Not a capacity limit, but it decides what gets lost on a very busy day: an automated message can only go to someone within **24 hours of their last message**. A comment DM can go out up to 7 days after the comment, but follow-ups and replies inside a conversation can't wait longer than a day. If Cloudflare's daily limit stops AliChat for the rest of a day, anyone who messaged in that time and doesn't write again within 24 hours can't be answered automatically. You can always reply by hand from the Instagram app.

## How these numbers were worked out

- Per-person costs come from the live database's per-query statistics on Cloudflare, and from the code.
- Reads were measured by filling a copy of the database with 90 days of made-up contacts at 500 a day and counting the rows each recurring check visits (the sqlite3 tool's `.scanstats`). Before the indexes in `migrations/z_scale_indexes.sql` that copy needed about 375 million reads a day. With them it needs about 3 million.
- Instagram's figures are Meta's published ones (November 2026). Meta changes them from time to time; the meters on Home show what's actually happening.
