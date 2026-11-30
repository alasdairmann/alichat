import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeD1 } from "./d1shim";

import { setSetting } from "../src/db";
import type { Env } from "../src/setter";
import { captureEmail, pushToGrokbot } from "../src/substack";
import { videoLabel, videoNames } from "../src/videos";

const TEMPLATE = "Comment PORTFOLIO and I'll send it to you\n\nNot financial advice\n#investing #stocks";
const cap = (line: string) => `Here's how my portfolio did\n${TEMPLATE.replace("\n\nNot", `\n\n${line}\nNot`)}`;

describe("videoLabel", () => {
  it("picks the line only this caption has, wherever it sits", () => {
    const others = [cap("Why I sold Tesla"), cap("My biggest loser this year"), cap("The ETF I'd buy today")];
    expect(videoLabel(cap("I bought more Nvidia"), others)).toBe("I bought more Nvidia");
  });
  it("a template line whose number changed isn't unique: the title line still names the video", () => {
    const ad = (n: string, title: string) => `Comment “portfolio” to see my full portfolio up +${n}% this year\n\nHey I'm Alasdair\n\n${title}\n\n#investing`;
    const others = [ad("70", "ChatGPT turns 4! 253."), ad("70", "Wall Street vs Leopold. 248."), ad("70", "\"beginner's luck\". 254.")];
    expect(videoLabel(ad("200", "Leopold's biggest mistake. 255."), others)).toBe("Leopold's biggest mistake. 255.");
  });
  it("falls back to the first real line when nothing is unique, or there's too little to compare", () => {
    expect(videoLabel(cap("x"), [cap("x"), cap("x"), cap("x")])).toBe("Here's how my portfolio did");
    expect(videoLabel("#tags only\nHello there", [])).toBe("#tags only");
    expect(videoLabel("#a #b\n\nHello there", [])).toBe("Hello there");
    expect(videoLabel("", ["a", "b", "c"])).toBe("");
  });
});

const T = 1_800_000_000_000;
let calls: string[] = [];
let media: { id: string; caption?: string; permalink?: string }[] = [];
let hook: any[] = [];
beforeEach(() => {
  calls = [];
  hook = [];
  media = [
    { id: "v1", caption: cap("I bought more Nvidia"), permalink: "https://ig/p/1" },
    { id: "v2", caption: cap("Why I sold Tesla"), permalink: "https://ig/p/2" },
    { id: "v3", caption: cap("My biggest loser this year"), permalink: "https://ig/p/3" },
    { id: "v4", caption: cap("The ETF I'd buy today"), permalink: "https://ig/p/4" },
  ];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(url);
      if (url.startsWith("https://grok.test")) {
        hook.push(JSON.parse(String(init?.body)));
        return Response.json({ success: true });
      }
      if (url.includes("/me/media")) return Response.json({ data: media });
      if (url.includes("/old1?")) return Response.json({ id: "old1", caption: "An old one\n" + TEMPLATE, permalink: "https://ig/p/old" });
      return Response.json({ error: { message: "nope" } }, { status: 400 });
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

const metaCalls = () => calls.filter((u) => !u.startsWith("https://grok.test"));

describe("videoNames", () => {
  it("looks a video up once, then answers from what it saved", async () => {
    const d = makeD1();
    await setSetting(d, "ig_token", "tok");
    const a = await videoNames(d, ["v1", "v2"], T);
    expect(a.get("v1")).toEqual({ label: "I bought more Nvidia", permalink: "https://ig/p/1" });
    expect(metaCalls()).toHaveLength(1);
    const b = await videoNames(d, ["v3", "v1"], T + 1000); // v3 came in the same 50
    expect(b.get("v3")?.label).toBe("My biggest loser this year");
    expect(metaCalls()).toHaveLength(1);
  });
  it("asks for an older video on its own, and doesn't ask again for one Instagram has nothing on until tomorrow", async () => {
    const d = makeD1();
    await setSetting(d, "ig_token", "tok");
    const a = await videoNames(d, ["old1", "gone"], T);
    expect(a.get("old1")?.label).toBe("An old one");
    expect(a.has("gone")).toBe(false);
    const n = metaCalls().length;
    await videoNames(d, ["gone"], T + 60_000);
    expect(metaCalls()).toHaveLength(n);
  });
  it("makes no Meta call while the allowance runs high", async () => {
    const d = makeD1();
    await setSetting(d, "ig_token", "tok");
    await setSetting(d, "meta_usage", JSON.stringify({ app: { pct: 90, at: T }, ig: null, limited: null }));
    expect((await videoNames(d, ["v1"], T)).size).toBe(0);
    expect(metaCalls()).toHaveLength(0);
  });
});

describe("Grokbot's batch names the videos", () => {
  it("sends emails as before, plus a count per video and no emails in it", async () => {
    const d = makeD1();
    await setSetting(d, "ig_token", "tok");
    const env = { DB: d, GROKBOT_WEBHOOK_URL: "https://grok.test/hook", GROKBOT_KEY: "k", INBOUND_SECRET: "s" } as unknown as Env;
    const comment = (lead: string, mediaId: string) =>
      d.prepare(`INSERT INTO comments (comment_id, subscriber_id, media_id, text, status, created_at) VALUES (?1, ?2, ?3, 'portfolio', 'sent', ?4)`).bind(`c-${lead}`, lead, mediaId, T).run();
    await comment("L1", "v1");
    await comment("L2", "v1");
    await comment("L3", "v2");
    await captureEmail(d, "L1", "a@x.com", "ig-portfolio", null, T);
    await captureEmail(d, "L2", "b@x.com", "ig-portfolio", null, T);
    await captureEmail(d, "L3", "c@x.com", "ig-portfolio", null, T);
    await captureEmail(d, "L4", "d@x.com", "ig-portfolio", null, T); // DM keyword, no comment
    await pushToGrokbot(env, "https://dm.test", T);
    expect(hook).toHaveLength(1);
    expect(hook[0].emails).toEqual(["a@x.com", "b@x.com", "c@x.com", "d@x.com"]);
    expect(hook[0].videos).toEqual([
      { video: "I bought more Nvidia", link: "https://ig/p/1", emails: 2 },
      { video: "Why I sold Tesla", link: "https://ig/p/2", emails: 1 },
      { video: "no video (came in by DM)", link: null, emails: 1 },
    ]);
  });
});
