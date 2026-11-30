# Troubleshooting

**Start here, every time:**

```bash
npm run check
```

It looks at your live AliChat and lists what works and what doesn't, with the fix next to each problem. Most of this page is the longer version of what it tells you.

Running `npm run setup` again is always safe. It never deletes anything and continues from wherever it stopped.

## During setup

| What you see | What to do |
| --- | --- |
| `npm: command not found` or `node: command not found` | Node.js isn't installed. Get it from nodejs.org (the "LTS" button), close and reopen your terminal, try again. |
| "AliChat needs Node 22 or newer" | Install the current version from nodejs.org over the old one. |
| The browser tab for Cloudflare never opened | Run `npm run setup` again. If it still doesn't open, copy the link the terminal prints into your browser. |
| "Cloudflare wants your email address verified" | Click the link in the email Cloudflare sent when you signed up, then run setup again. |
| "doesn't have a workers.dev address yet" | Every Cloudflare account picks one name, once. Open dash.cloudflare.com → Workers & Pages, choose a subdomain, then run setup again. |
| "already has a Worker called alichat" | Something with that name is already on your Cloudflare account. Setup stops instead of replacing it and prints the two ways forward. |
| Something about your plan, or queues | Open dash.cloudflare.com → Workers & Pages → Plans and switch to Workers Paid ($5 a month), then run setup again. |
| "Authentication error [code: 10000]" | `.env` has a line `CLOUDFLARE_API_TOKEN=` (or `CLOUDFLARE_ACCOUNT_ID=`). Delete it and run setup again: setup signs in through your browser and needs no token. If it was for the usage bar on Home, put it back as `CF_USAGE_TOKEN=`. |
| The **Cloudflare plan usage** bar on Home shows setup steps, not numbers | It needs `CF_USAGE_TOKEN` in `.env`. Hover the bar, or see the README's "Optional keys" table, for how to make it. Says "Free" but you're on Paid? Add the Account · Billing · Read permission to the token. |
| Anything else | The full details are in `.wrangler/setup.log`. It can contain your Cloudflare account id and email, so read it before sharing it. |

## The Meta app

These are the steps in `MY-SETUP.md`. The step number is where to look.

| Problem | Usual cause |
| --- | --- |
| Meta says the callback URL or verify token couldn't be validated | A stray space, or the wrong value pasted. Copy both again from step 5. Run `npm run check`: if "Answers Instagram's webhook check" has a ✓, your side is fine. |
| "Invalid platform app" or a redirect URI error when you log in | Step 6: the redirect URI goes in **Facebook Login for Business → Settings → Valid OAuth Redirect URIs**, exactly, ending in `/auth/callback`. Also check you picked **API setup with Unified login** (step 3): new apps can't use the old Instagram login. |
| Meta's screen has no "API setup with Instagram login" | Correct, Meta removed it for new apps. Pick **API setup with Unified login**. |
| The configuration doesn't offer **Pages** or **pages_show_list** | Step 4 first: add `pages_show_list` under the use case's **Permissions and features**. Then create the configuration under **Facebook Login for Business → Configurations** (step 7), not inside the Instagram page. |
| An error about your developer role, or not being a tester | Step 9: add your Instagram account as an Instagram tester, **and** accept the invite inside Instagram. Both halves are needed. |
| Meta won't let you switch to Live | It lists what's missing, usually the privacy policy URL, the app icon or the category from step 8. |
| Meta talks about App Review | You can skip it. For an Instagram account you own, standard access is enough. |

## Messages aren't arriving

`npm run check` says "Nothing has ever arrived from Instagram", or your Inbox stays empty.

1. **Did you tick your Facebook Page when you logged in?** This is the big one. If your Instagram is linked to a Facebook Page and the Page isn't shared with the app, Meta never sends live DM webhooks, even though the webhook verifies and Meta's **Test** button works. Messages then only show up through the backup sync (it still runs your automations on them, a few minutes late), and comment-to-DM feels broken. Fix: open `<your address>/login`, log in again and tick **both** the Instagram account **and its Page**. You need the step 7 configuration (with Pages and `pages_show_list`) for the Page to be offered.
2. **Is the Meta app Live?** Step 10. While it's unpublished, the Test button works but real messages don't come through.
3. **Was the webhook saved, with the fields subscribed?** Step 5. The fields are separate switches under the callback URL.
4. **Is Instagram connected?** Logging in with Instagram the first time is what tells Instagram to send this account's messages to your AliChat. If in doubt, open `<your address>/auth/start` and approve again. It's harmless.
5. **Test from a different account.** A message you send to yourself doesn't count.

## An automation isn't firing

- **Is it LIVE?** A draft does nothing until you click Publish. OFF means it was switched off.
- **Is the keyword a whole word in the comment?** `GUIDE` matches "guide please" but not "guides". Add the plural as a second keyword, separated by a comma.
- **Is it on the right post?** An automation for one post ignores comments on every other post.
- **Did this person already get it?** Each person gets an automation once. To test over and over, use the editor's **Test** button: it gives a 3-digit code to DM from another account.
- **Did the same keyword match another automation?** One for a specific post wins over one for every post.
- **Does Home show "Delivery problems"?** It lists the reason Instagram gave.

## A DM wasn't delivered

- **"The requested user cannot be found"**: that account was deleted or blocked you. Nothing to fix.
- **Sent too late**: more than 24 hours since their last message. Instagram's rule, and AliChat doesn't try.
- **"Application request limit reached" / "DM held (Meta limit)"**: Meta caps how many calls your app makes per hour (about 200 × its daily users, not counting DMs themselves) and how fast it can message (100 a second, 750 comment DMs an hour). AliChat keeps the reply and sends it again after 2, 4, 8… minutes (up to about 4 hours, inside the 24-hour window), and its background checks pause until there's room. The **Meta API** meter on Home shows how much of the hour is used. Comment DMs are retried the same way for up to 7 days.
- **"DM held (busy minute)"**: that minute's run used up Cloudflare's 50 outside requests (Workers Free) before this DM went out, so Meta never saw it. It goes out a minute later. Follow-ups and email-question timeouts already go at most 10 a minute, so these should be rare.
- **"not the thread owner"**: another DM tool on the same Instagram account owns that conversation (Instagram gives each conversation to one app, for 24 hours after that app's last message). Don't run the same keyword in two tools. After you switch another tool off, its conversations free up within a day. AliChat asks Instagram for the conversation and, if that's refused, tries again a minute after the other tool's hold runs out. To let it take conversations over straight away: Meta Business Suite → Settings → Integrations → Conversation routing → your Instagram account → Partner apps → your AliChat app → Manage → turn on **Take control of conversations**. Then on the **Routing** tab, click **Set up** and pick your AliChat app as the default (Instagram only allows the takeover once there's a default; skip this while Manychat or another DM tool still runs on the account, since it can clash with it). After that, AliChat takes conversations over by itself when a send is refused, and Settings → **Take over chats** takes over every conversation another tool messaged in the last 24 hours.
- **Buttons don't show**: buttons and quick replies only appear in the Instagram phone app, not on desktop.
- **Lots waiting to send**: Instagram allows about 750 comment DMs an hour. AliChat queues the rest and sends them as the hour rolls on.

## The console

- **Forgot the password?** It's in `MY-SETUP.md`, and in `.env` as `ADMIN_PASSWORD`. To change it: edit that line in `.env`, then run `npm run setup`.
- **No "Log in with Instagram" button?** Phones only get the password form, because the Instagram app takes over its approval screen. Use the password, or a computer.
- **A "busy" page that reloads itself**: something failed for a moment. If it stays, see "Everything stopped" below.
- **"Log in with Instagram" refuses you**: it only lets in the Instagram account this AliChat was set up for. Wrong username in setup? Fix `instagram_handle` in `alichat.config.json` and run `npm run setup`.

## Everything stopped at once

On Cloudflare's free plan the database can only be read and written so much per day (about 800 new commenters' worth; see [LIMITS.md](LIMITS.md)). A very busy day or a big import uses it up, and then the console, your automations and incoming messages all pause until midnight UTC. Nothing is lost: missed comments and messages are picked up afterwards. The lasting fix is Workers Paid ($5 a month): dash.cloudflare.com → Workers & Pages → Plans.

If a banner says **Background checks paused**, the usage guard stopped AliChat's background checks before the daily allowance ran out (see [LIMITS.md](LIMITS.md)). Find what's reading so much with `npx wrangler d1 insights alichat --sort-by reads --time-period 1d`, fix or wait it out, then press **Turn back on**.

## Watching it live

```bash
npx wrangler tail
```

Shows what your AliChat is doing right now, as it happens. Send yourself a test DM and watch it arrive. Press Ctrl+C to stop.

## Starting over, or removing AliChat

To redo your answers: delete `alichat.config.json` and run `npm run setup`.

To remove AliChat from Cloudflare completely (this deletes your conversations and automations for good), run these in order. Replace `alichat` if you chose another name:

```bash
npx wrangler queues consumer remove alichat-send alichat
```

```bash
npx wrangler delete --name alichat
```

```bash
npx wrangler queues delete alichat-send
```

```bash
npx wrangler d1 delete alichat
```

Then delete your app on developers.facebook.com, and remove it in Instagram under Settings → Website permissions → Apps and websites.

## Asking for help

Open an issue on GitHub with what `npm run check` prints and what you expected to happen. **Never post your `.env` or `MY-SETUP.md`**: they hold your passwords.
