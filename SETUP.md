# SETUP.md: from this folder to a live AliChat

**If you're a person:** you don't need this page. Run `npm run setup` and follow it. The README has the short version.

**If you're Claude (or another coding agent):** the user said "set this up". This page is your runbook. Assume they have never used a terminal: explain each step in a sentence of plain words before you do it, do everything you can yourself, and only hand them what needs their hands (signing in, clicking in Meta's dashboard, pasting a secret into `.env`). One thing at a time. Tick steps off in chat as they land.

## Rules

- **`npm run setup` does the work.** Don't run wrangler commands by hand, don't edit `wrangler.jsonc` or `src/brand.ts` (they are built from `templates/` and `alichat.config.json`), and don't re-implement its steps. If it stops, it says why and what to do; fix that and run it again. It always continues where it left off.
- **Secrets never go in chat.** The user pastes them into `.env` themselves. Never `cat .env`, never read `MY-SETUP.md` aloud (it holds their console password): tell the user to open it.
- **Cloudflare sign-in is the browser login, never an API token.** Setup signs in through the browser tab, so don't ask the user for a Cloudflare API token to deploy with. Never let `CLOUDFLARE_API_TOKEN` or `CLOUDFLARE_ACCOUNT_ID` go into `.env`: wrangler reads `.env` and would deploy with that token instead of the login, and every step then fails with "Authentication error [code: 10000]". The only Cloudflare token AliChat uses is the optional, read-only `CF_USAGE_TOKEN` (section 6).
- **Never use `--replace`** unless the user says the existing Worker is an old AliChat of theirs.
- You can't answer the script's questions as it runs, so pass the answers as flags (below). Run by an agent, it never asks: it pauses, prints what it needs, and exits.

## 0. Before you start

Check, and help with whatever is missing:

- `node -v` is 22 or newer. If not: nodejs.org, the LTS installer, then reopen the terminal.
- They have an **Instagram professional account** (Business or Creator). In the Instagram app: Settings → Account type and tools → Switch to professional account. Free.
- They have a **Facebook account** they can log in to (for Meta's developer site).
- A **Cloudflare account** is created during setup if they don't have one. Free to start.

## 1. Three answers

Ask, one at a time:

1. Their Instagram username.
2. Their name or business name. It's shown on the privacy page Meta requires.
3. A contact email. Also shown on that page, so one they're fine with being public.

Optional: their website, and one link their DMs should be able to send (a site, shop or community). Without one, setup uses their Instagram profile, and they can change it later in the console's Settings.

## 2. Run setup

```bash
npm run setup -- --handle=<username> --business="<name>" --email=<email>
```

Add `--website=<site>` and `--link=<https link>` if they gave them.

A browser tab opens for Cloudflare: tell them to sign in (or create a free account) and click **Allow**. Then setup creates the database and queue, builds the tables, makes their passwords, puts AliChat live, and writes `MY-SETUP.md`. Everything it makes on Cloudflare is called AliChat: the Worker `alichat`, the database `alichat`, the queue `alichat-send`, so their address is `https://alichat.<their-subdomain>.workers.dev`. Keep that name unless a Worker called `alichat` already exists. It pauses at "Waiting on the Meta app".

If it pauses earlier:

- **More than one Cloudflare account**: it lists them. Ask which, run again with `--account=<id>`.
- **No workers.dev address yet** (brand-new Cloudflare accounts): they pick a subdomain once at dash.cloudflare.com → Workers & Pages. Then run setup again.
- **A Worker with this name already exists**: ask whether it's an old AliChat of theirs. If not, run again with `--name=alichat-2`.
- **Anything about their plan**: Workers Paid, $5 a month, at dash.cloudflare.com → Workers & Pages → Plans.

## 3. The Meta app (the user clicks, you guide)

Tell the user to open `MY-SETUP.md` in this folder: it has the 10 steps with their own addresses already filled in, to copy and paste. Walk them through one step at a time and wait for "done" after each. Their address is the `url` in `alichat.config.json`, if you need to refer to it. Ask for a screenshot whenever a label doesn't match. Meta renames things often.

**Read this first: Meta changed the setup in late 2026.** New apps can't use "API setup with Instagram login" any more. AliChat uses **Unified login** (Facebook Login for Business with a *configuration*, system-user token that never expires, calls to `graph.facebook.com/v27.0/<ig id>`). And there's a documented "temporary limitation": if the Instagram account is linked to a Facebook Page that isn't shared with the app, **live DM webhooks never arrive**, even though the subscription and Meta's Test button look fine. The configuration in step 7 and ticking the Page at login (section 4) are the fix. Don't skip them, and don't invent other workarounds.

The steps, so you can answer questions (in every address, `<url>` is theirs):

1. developers.facebook.com/apps, logged in with the Facebook account that manages the Instagram account. Register as a developer if asked.
2. **Create app** → name it **AliChat** → use case **Manage messaging & content on Instagram** (older layouts: **Other** → **Business**).
3. Dashboard → **Customize** on that use case → **API setup with Unified login**. Not "with Facebook login".
4. Same left panel → **Permissions and features** → add **pages_show_list** (it must be added here before a configuration can offer it).
5. **Configure webhooks** (in API setup with Unified login): callback URL `<url>/meta`, verify token from `MY-SETUP.md`. Verify and save, then subscribe to `messages`, `messaging_postbacks`, `messaging_seen`, `messaging_referral`, `message_reactions`, `message_edit`, `comments`, `live_comments`.
6. **Facebook Login for Business → Settings**: Valid OAuth Redirect URIs `<url>/auth/callback`. Without it, login says "Invalid platform app" or a redirect error.
7. **Facebook Login for Business → Configurations → Create configuration**: login variation General; access token **System-user**, expiration **Never**; assets **Instagram accounts + Pages**; permissions `instagram_basic`, `instagram_manage_messages`, `instagram_manage_comments`, `pages_show_list`. Note the **Configuration ID**. If it doesn't offer Pages or pages_show_list, step 4 was missed.
8. **App settings → Basic**: note the **App ID** and **App secret** (these, not an "Instagram app ID" shown elsewhere). Fill in app domain (the address without `https://`), privacy `<url>/privacy`, terms `<url>/terms`, data deletion `<url>/data-deletion`, a category, an icon (`assets/icon.png`). Save.
9. **App roles → Roles**: add their Instagram account as an **Instagram tester**, then accept it in Instagram: Settings → Website permissions → Apps and websites → Tester invites.
10. **Publish** → Live. Meta may ask for a data use checkup or business details first. **App Review is not needed** for an account they own. Unpublished = the Test button works but real DMs don't arrive.

Then:

- Have the user paste the **App secret** into `.env`, after `META_APP_SECRET=`, and say done.
- Ask for the **App ID** and the **Configuration ID** (numbers, not secret) and run:

```bash
npm run setup -- --app-id=<App ID> --config-id=<Configuration ID>
```

It stores the secret, puts the final version live and pauses at "Connect your Instagram account".

## 4. Connect Instagram

Tell the user to, on a computer (the button isn't shown on phones):

1. Open `<url>/login` and click **Log in with Instagram**.
2. Log in with the Facebook account that manages it. When Meta asks what to share, tick **both the Instagram account and its Facebook Page**. The first sign-in connects the account; any other Instagram account is turned away.

If an error shows instead, it names the cause (the redirect URI from Meta step 6, the configuration from step 7, or the tester invite from step 9). They can always get in with the password from `MY-SETUP.md` on the same page, then click **Connect Instagram** at the top left.

Then let AliChat own its conversations. Instagram gives each conversation to one app at a time, and without this AliChat can't answer someone whose conversation another tool (Manychat, say) or Instagram's own inbox touched in the last 24 hours ("not the thread owner"). Tell the user, in Meta Business Suite (business.facebook.com, the business portfolio that owns the Instagram account):

1. **Settings → Integrations → Conversation routing** → click the Instagram account.
2. **Partner apps** tab → **Manage** next to their AliChat app → turn on **Take control of conversations** → **Save**.
3. **Routing** tab → **Set up** → pick their AliChat app as the default → **Continue**. Meta shows a warning that routing "may be incompatible with your current messaging setup": that's about other tools that expect to own conversations. If they still run Manychat or another DM tool on this account, skip this step until they've switched it off.

Then run:

```bash
npm run check
```

Every line should have a ✓ except "Nothing has ever arrived from Instagram", which is next.

## 5. Prove it

From a **second** Instagram account (a friend's or a spare; a message to yourself doesn't count):

1. **A DM.** Send the account a DM. It should be in the console's Inbox within seconds, and `npm run check` now shows Instagram's last delivery. It should arrive within seconds. If it only shows up a minute later, it came through the backup sync, not the webhook: the Page wasn't ticked at login (log in again at `<url>/login` and tick it), the app isn't Live (step 10), or the webhook fields aren't subscribed (step 5). Meta's webhook **Test** button passing proves only that AliChat can receive. It says nothing about live delivery.
2. **A comment automation.** In the console: Automation → New Automation → the template **Comment keyword → DM link** → pick a post, a test keyword and their link → **Publish**. Comment the keyword from the second account: the DM arrives within seconds.

Ask which they want: **just sending links** (done now) or **collecting emails too**. For emails, show them the **Ask for email** step in the flow builder. Only if they use Substack and Grok Bot, follow [docs/SUBSTACK.md](docs/SUBSTACK.md). Otherwise captured emails wait on the console's Substack page as a CSV.

Done = both worked. Show them where things are: the console address, `MY-SETUP.md`, `npm run check`, `npm run update`.

## 6. Offer the extras, one question each

Each one is a line in `.env`. The user pastes the value in themselves (never in chat), then you run `npm run setup` to store it in the Worker. `.env.example` has the same list with one-line notes.

| Key | What it turns on | Where the user gets it |
| --- | --- | --- |
| `ALERT_TOPIC` | Phone alerts when something keeps failing | They make it up: a long random word, then subscribe to it in the free ntfy app |
| `CF_USAGE_TOKEN` | The **Cloudflare plan usage** bar on Home | dash.cloudflare.com → My Profile → API Tokens → Create Token → **Custom token**. Permissions: Account · Account Analytics · Read, plus Account · Billing · Read (so it can tell Free from Paid). Account resources: their account. Copy the token once it's shown |
| `ANTHROPIC_API_KEY` | AI replies (beta) and describing photos people send | console.anthropic.com → add a payment method → API keys → Create key |
| `REVIEW_PASSWORD` | A second, read-only console login that only sees test conversations | They make it up |
| `MANYCHAT_API_KEY` | Only if they also run Manychat on this account | Manychat → Settings → API |
| `GROKBOT_WEBHOOK_URL`, `GROKBOT_KEY` | Captured emails sent to Substack | docs/SUBSTACK.md |

The Cloudflare token goes in as `CF_USAGE_TOKEN`, exactly that name. Named `CLOUDFLARE_API_TOKEN`, it breaks every deploy (see Rules).

- **Phone alerts** (recommended): install the free ntfy app, subscribe to a long random topic, put it in `.env` as `ALERT_TOPIC=`, run `npm run setup`.
- **Cloudflare usage bar** (recommended): shows how close they are to the free plan's limits before anything stops. Walk them through the token in the table above, then `npm run setup`. Without the Billing permission the bar assumes the Free plan.
- **Workers Paid** ($5 a month): once people message them daily. See docs/HOW-IT-WORKS.md, "What it costs to run".
- **AI replies (beta)**: docs/AI.md. When they say "help me write the AI script": interview them one short question at a time (what they sell, the price, what's inside, real member results, who buys), and ask them to paste 10 to 20 messages they really typed to people in their DMs. Build the voice from those messages, not from adjectives. Fill every `<<FILL: ...>>` in `src/prompt.ts` and `src/knowledge.ts`, keep the framework, objections and actions as written, then `npm run setup`. They add `ANTHROPIC_API_KEY=` to `.env` themselves.
- **Also running Manychat on this account?** Read CLAUDE.md, "Manychat", before moving any keyword over. Never the same keyword live in both; switch Manychat's off (don't delete it) the minute theirs goes live.
- **Past conversations**: `scripts/backfill.mjs` imports DM history (CLAUDE.md, Lab Notes). 90 days is plenty.
