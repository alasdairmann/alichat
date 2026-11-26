# Meta's hourly call limit, and what AliChat spends it on

Every time AliChat talks to Instagram, it uses one "call". Sending a DM is a call. Showing "seen" is a call. Checking for comments is a call. Meta caps how many calls your app can make, and this page explains that cap and where the calls go, so the meter doesn't surprise you.

## The limit

**About 200 calls per hour, per user of your Meta app.**

**It isn't only the number of calls.** Meta's meter tracks three things for the hour: how many calls, how much time they took, and how much of Meta's computing they used. The bar shows whichever is fullest. On AliChat the **time** figure is the fullest one, at about 1.8 times the call count (26 Nov: 44% time vs 24% calls, then 25% vs 14%). Big lookups, like the missed-DM check that reads 10 threads with their latest messages, take longer than a simple send. So in practice **you have room for about 110 calls an hour**, not 200. The tables below count calls; divide the headroom by about 1.8 to match the meter.

"Users" means people who have logged into your Meta app. That's you, not your followers or contacts. If you're the only one (the normal setup), **your limit is about 200 calls an hour**, and getting more followers doesn't raise it.

- It's a rolling hour: calls older than an hour stop counting, so it never adds up across days.
- Each person running AliChat has their own Meta app, so each gets their own 200. Your friends' usage never touches yours.
- You can see it in two places: Meta's dashboard (your app → **Application rate limit**) and the **App** bar of the **Meta API** meter on AliChat's Home page (checked every 15 minutes).
- Meta's dashboard has a second bar, **Instagram rate limit**, under your account name. That's a separate limit on your account's activity, counted over **24 hours** instead of one. It's the **IG** bar on the Home meter, and it's usually near 0%.

**What happens if you hit 100%:** Instagram turns AliChat's calls away until the hour frees up. Replies to comments and DMs stall. Comment DMs and automation DMs wait in a queue and are retried automatically, but people get them late.

**What AliChat does about it:** once the meter passes **75%**, the background checks below skip their turn so the calls left go to people who are waiting on a reply.

## Where the calls go

There are two kinds of calls: background checks, which run on a timer whether anyone messages you or not, and replies, which only happen when people comment or DM.

### Background checks (on a timer)

These are safety nets. Instagram tells AliChat about new DMs and comments the moment they happen; these catch the rare ones Instagram forgets to pass along.

| Check | How often | Calls per run | Calls per hour, normally | Calls per hour, at most |
| --- | --- | --- | --- | --- |
| **Missed DMs**: looks for DMs Instagram didn't pass along | Every 15 min. Every minute while it's catching missed ones, back to 15 after a quiet pass. | 1 (up to 4 when lots of threads are active) | **4** | 60 (up to 240 when catching up after a long Instagram outage) |
| **Missed comments**: looks for keyword comments Instagram didn't pass along, on the posts your comment automations watch (the newest 100 at most) | Once an hour. Posts from the last 3 days: every run. Older posts: once a day each, a 24th of them per hour in rotation, so there's never a once-a-day spike. | 1 per post checked, +1 to list your newest posts if an automation listens on "any post" | **about 14** at ~100 posts a month (10 new hourly + 90 older ÷ 24) | about 15 (100 posts is the cap) |
| **Profile pictures**: refreshes names and pictures in your Inbox (Instagram's picture links expire after a few days) | Once an hour | Up to 20. Only people who messaged in the last 30 days and weren't refreshed in the last 3 days. | **0–20** | 20 |
| **Next Post finder**: only while a "Next Post or Reel" comment automation is waiting for you to post. The first comment on your new post finds it straight away; this is the backup. | Every 15 min | 1 | **0** (none waiting) or **4** (one waiting) | 4 |
| **Meter check**: asks Meta how much of the app's hourly limit is used, for the Home meter and the 75% rule | Every 15 min | 1 | **4** | 4 |
| **Login refresh**: keeps your Instagram connection from expiring | Once a week | 1 | 0 | 0 |

**Normal total: about 10–45 calls an hour.** The missed-comment check is the part that grows with how much you post, but it can't run away: it watches 100 posts at most, checks new ones hourly and older ones once a day, spread over the day. At about 100 posts a month that's roughly 14 calls an hour; the AliChat Automation page shows the live figure.

The "at most" column only happens while AliChat is catching up after Instagram dropped messages, and the 75% rule stops those checks before they can fill the limit.

### Replies (only when people comment or DM)

**Sending DMs doesn't use these allowances.** Meta's Instagram docs: "Calls to the Instagram Platform endpoints, excluding messaging, are counted against the calling app's call count." Messaging has its own limits instead, per Instagram account (developers.facebook.com/docs/instagram-platform/overview, Rate Limiting):

| Messaging limit (Meta's figures) | Allowance |
| --- | --- |
| Text, links, reactions, stickers (this covers seen and typing dots too) | 100 calls a **second** |
| Audio or video messages | 10 calls a second |
| Private replies (the DM answering a comment, on posts and reels) | **750 an hour** |
| Conversations API (the missed-DM check) | 2 calls a second |

AliChat sends nowhere near 100 a second, so for DMs the only limit you'll meet is **750 comment DMs an hour**. AliChat keeps to 700 (`HOURLY_BUDGET` in `src/comments.ts`); past that a comment waits in a queue and goes out in order, inside Instagram's 7-day window for replying to a comment.

What a contact can cost against the allowances on this page:

| What happens | Calls |
| --- | --- |
| Someone new DMs or comments for the first time | 1 to look up their name and picture (skipped while busy, see below) |
| A DM arrives with a photo, voice note, video or shared post | 1 per attachment (2 for a shared post) |
| An automation checks "follows you" | 1 |
| Someone comments a keyword and the automation also replies publicly | 1 for the public reply (skipped while busy) |
| You open the automation editor in the console | 2 (it lists your posts and stories) |

**Typical costs:** a keyword comment from a new person is about **1–2 calls** (profile lookup, public reply); the DMs are free here.

**While busy** (either allowance at 75%+, or Meta refused a call in the last 15 minutes) AliChat also skips the optional per-contact calls: first-contact profile lookups (the hourly refresh fills names and pictures in later) and public comment replies. DMs keep going. Once the hourly number passes 50%, AliChat checks it every 5 minutes instead of 15, so the 75% line trips and lifts in time.

## The budget, with one user (about 110 calls an hour in practice)

Worked in calls, at the ~1.8 time-to-calls ratio measured on 26 Nov (trust Home's meter over these figures):

| Slice | Calls per hour | What it covers |
| --- | --- | --- |
| Background checks (normal) | 10–45 | The table above (the Automation page shows yours live) |
| Free for per-contact calls, below the 75% line | about 40–75 | Profile lookups and public comment replies: roughly **25–50 new commenters an hour** at 1–2 calls each. The DMs themselves don't count (see above). |
| Reserved above 75% | about 30 | Background checks, first-contact profile lookups and public replies stand down here |

Past that, nothing is lost, just late or plainer: a DM Meta refuses waits and is sent again (automation DMs for up to about 4 hours inside the 24-hour window, comment DMs for up to 7 days); a contact whose profile lookup was skipped gets their name and picture from the hourly refresh.

**Follow-ups after a busy post.** A post that brings 100 comments today brings 100 "2 hours later" and "20 hours later" follow-ups at the same time tomorrow. AliChat sends at most **10 a minute** (oldest first), so one cron run can't run out of Cloudflare's 50 outside requests. That also spreads them over the hour instead of spending Meta's whole hour in one minute. "Ask for email" questions nobody answered go out the same way, 10 a minute.

**If your posts regularly bring more than ~50 keyword comments an hour,** that's the point to cut background calls further:
1. Turn off automations on old posts you no longer promote (each older post costs about 1 call a day; each post from the last 3 days about 1 an hour).
2. Turn off the profile picture refresh (saves up to 20; Inbox pictures go blank a few days after someone's last message).

## Numbers to check against

These are worked out from the code and are estimates: Meta doesn't publish the exact formula, and its "users" count can lag. Trust the meters over this page. If Meta's dashboard is high and the numbers above don't explain it, ask Claude to check AliChat's error log for something stuck retrying.

Where each timer lives, for whoever changes them: `src/sync.ts` (missed DMs), `src/comment_sync.ts` (missed comments), `src/profiles.ts` + `tick()` in `src/setter.ts` (profiles), `lockNextPost` in `src/comments.ts` via the cron in `src/index.ts` (Next Post), `src/metausage.ts` (the 75% rule and the Home meter), `src/usage_panel.ts` (the Automation page panel). Change a timer, update this page.
