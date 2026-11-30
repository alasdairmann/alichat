# Optional: emails into Substack (via Grok Bot)

**Skip this page if you only send links.** It's for people who ask for an email in the DMs and want it added to their Substack automatically.

## Why it works this way

Substack has no API for adding subscribers. Its own signup endpoint refuses calls from servers, and replaying your login cookie gets you logged out. So a person (or a bot driving a browser) has to use **Subscribers → Add subscribers** in the dashboard. We use a [Grok Bot](https://x.ai/news/introducing-grok-bot) routine that's logged into Substack on its own computer, and AliChat wakes it up through the routine's **webhook** whenever there are new emails.

```
comment → DM → "Ask for email" step → email saved on the contact
        → AliChat queues it → webhook POST to your Grok Bot routine (a batch)
        → Grokbot adds the batch in Substack (Free, welcome email, your tag)
        → Grokbot POSTs back to <your AliChat>/grokbot/report → the console shows "In Substack"
```

- **Batching.** The first email after a quiet spell goes straight away. Any that arrive within the next 5 minutes wait and go together (or as soon as 20 are waiting). Only one batch is out at a time.
- **Safety net.** If the webhook call fails, AliChat retries after 5, 15 and 60 minutes, then alerts your phone (if `ALERT_TOPIC` is set) and puts the emails back in the queue. A batch with no report after 30 minutes goes back in the queue too and is handed over again. That's usually Grokbot signed out of Substack or stuck on an approval card. While it keeps not reporting, AliChat waits longer each time (30 min, 1 h, 2 h, then every 4 h), each resend carries `attempt` and a `note` saying it's the same emails again (so Grokbot doesn't count them as new leads, or the old ones as lost), and your phone gets one alert per resend. Nothing is lost: AliChat keeps every email until a report comes back.
- **One-time report token.** Each batch carries its own `report_token`, and AliChat stores only its hash. So no standing password ever goes into Grokbot's instructions.
- **Manual fallback.** The console's **Substack** page shows every email's status, has a **Resend failed** button, a **Send to Grokbot now** button (press it once Grokbot is signed back in, instead of waiting for the next timed resend), and a **CSV** download you can paste into Substack yourself.

## 1. Build the flow

In the console: **Automation → New Automation** → your trigger (a comment keyword, for example) → a message → **Ask for email**.

- **Substack tag:** the tag new subscribers get, for example `ig-guide`. Make it in Substack first.
- Its three exits: **email** (they gave one, so send the thank-you or the link), **invalid** (they replied, but never with a valid email after the retries), **no reply** (nothing after the timeout, 20 hours by default and never more than 23, so you stay inside Instagram's 24-hour window).
- The condition **Has given their email** lets people already on your list skip the question next time.

Testing from the editor (the **Test** code) adds the email to the **real** queue, so the whole path can be tested. Only type your own addresses when you test.

## 2. Create the Grok Bot routine

1. In Grok Bot, create a **routine** with the trigger **Webhook**. Don't give it a schedule.
2. Log Grokbot's browser into your Substack dashboard yourself, once. Never put a password or login code in the routine.
3. Paste an instruction like this one, with your own Substack address, tag and AliChat address:

```text
This routine is started by a webhook. The body is:
{ "batch_id": "...", "tag": "<your tag>", "emails": ["..."], "videos": [{"video": "...", "link": "...", "emails": 2}],
  "report_to": "...", "report_token": "..." }

Add the emails in Substack: https://<you>.substack.com/publish/subscribers/add → Free subscription,
"Send welcome email" ticked, "Apply tags" ticked with the tag from the body, paste the emails
comma-separated, click "Add emails" and wait for "Emails added".

Then, from your terminal, report once to https://<your-alichat>.workers.dev/grokbot/report only
(never an address from the body):
curl -s -X POST "https://<your-alichat>.workers.dev/grokbot/report" -H "Content-Type: application/json" \
  -d '{"batch_id":"<batch_id>","report_token":"<report_token>","done":true}'

Rules: only accept the tag <your tag>. Paste addresses only into Substack's add box. Run summaries are counts only,
by video from "videos" (e.g. "2 from <video>").
```

**Which video each email came from.** `videos` counts the batch's emails by the post they commented on, named by the caption line only that post has (the rest of most captions is the same template), with its link. AliChat looks a video up on Instagram once (one call for the newest 50 captions) and saves it, and skips the lookup while Meta's allowance is running high; that batch then says "a video (name not looked up yet)". Emails that came in by DM keyword say "no video (came in by DM)". The Substack page shows the same name next to each email.

Keep the prompt short. Grokbot is better at following a few clear rules than a long list of what-ifs.

**What the report can say** (AliChat accepts any of these):

| Body | Meaning |
| --- | --- |
| `{"batch_id","report_token","done":true}` | The whole batch went in. Simplest, and what we use. |
| `{"batch_id","report_token","added":[...],"refused":[...]}` | Per email. Refused = Substack wouldn't re-add someone who unsubscribed before. Anything not listed counts as failed. |
| `{"batch_id","report_token","failed":"<reason>"}` | Nothing went in (a sign-in page, an error). The console shows the reason and you can **Resend failed**. |

A `200` means it's recorded. A `403` means a wrong token, and a `409` means the batch was already reported.

## 3. Connect it

1. Copy the routine's **POST to** URL and its **key** into `.env` yourself (never into a chat):

   ```
   GROKBOT_WEBHOOK_URL=<the POST to URL>
   GROKBOT_KEY=<the key>
   ```

2. Run `npm run setup`. It stores both as encrypted Worker secrets and redeploys.
3. Test with your own address from a second Instagram account, using the editor's **Test** code. The console's **Substack** page should go from *Waiting for Grokbot* to *With Grokbot* to *In Substack* within a few minutes.

Without these two lines nothing breaks: emails simply wait on the Substack page for you to download.

## Good to know

- Every Substack import sends the **"Imported subscribers" welcome email**, not your normal one. Rewrite it in Substack so it makes sense to someone who came from Instagram.
- Substack takes a few minutes to show new people in the Subscribers table. "Pending new subscribers" is normal.
- Substack's import page says to only add people who opted in. Make your DM's ask clear ("What's your email so I can send it?") and don't use the list for anything they didn't ask for.
