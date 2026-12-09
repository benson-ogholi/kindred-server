/**
 * What automated posts are about.
 *
 *   ~25%  fun, entertainment and sports  (BOT_FUN_SHARE, default 0.25)
 *   ~10%  current Nigerian news          (BOT_NEWS_SHARE, default 0.10)
 *   rest  lessons (botEducation.js)
 *
 * News is never written by the AI: it is a real headline taken from the
 * public RSS feeds of Nigerian outlets, posted with a short excerpt, the
 * link and the outlet's name. If no feed answers, that slot becomes a
 * lesson instead, so a feed outage never produces invented "news".
 *
 * Fun posts are written by the AI under strict rules (no scores, results,
 * transfers or claims about real people, which it would get wrong), with a
 * hand-written library as the fallback.
 */

const share = (name, dflt) => {
  const raw = Number(process.env[name]);
  if (!Number.isFinite(raw)) return dflt;
  return Math.min(1, Math.max(0, raw));
};

const funShare = () => share("BOT_FUN_SHARE", 0.25);
const newsShare = () => share("BOT_NEWS_SHARE", 0.1);

/** "news" | "fun" | "lesson" for one automated post. */
function pickKind(rand = Math.random()) {
  const news = newsShare();
  const fun = funShare();
  if (rand < news) return "news";
  if (rand < news + fun) return "fun";
  return "lesson";
}

const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];

/* ─────────────────────────────── fun ─────────────────────────────── */

const FUN_THEMES = {
  entertainment: {
    label: "Entertainment",
    emoji: "🎬",
    hashtag: "#KokohorVibes",
    brief:
      "Nollywood, music, comedy, celebrations and pop culture in general terms",
  },
  sports: {
    label: "Sports",
    emoji: "⚽",
    hashtag: "#KokohorSports",
    brief:
      "football fan talk, the Super Eagles and Falcons, athletics, keeping fit, friendly rivalry",
  },
  fun: {
    label: "Fun",
    emoji: "😄",
    hashtag: "#KokohorFun",
    brief:
      "riddles, light jokes, would-you-rather questions, trivia with a well-known answer, family games",
  },
};
const FUN_KEYS = Object.keys(FUN_THEMES);

const PERSONA_FUN = {
  sports: ["sports", "sports", "fun"],
  music: ["entertainment", "entertainment", "fun"],
  food: ["fun", "entertainment"],
  culture: ["entertainment", "fun"],
};

const funThemeForPersona = (persona) => pick(PERSONA_FUN[persona] || FUN_KEYS);

const FUN_LIBRARY = {
  entertainment: [
    "Which Nollywood movie can you watch again and again without getting tired? Mine is still a classic from the 2000s 😂",
    "Wedding playlist debate: which song gets the aunties to the dance floor fastest? 💃🏾",
    "Old school vs new school: which Naija music era raised you best?",
    "Family movie night tonight — popcorn, chin chin or plantain chips? Vote below 🍿",
    "That one comedy skit your whole family still quotes at dinner — drop the line 😂",
    "If your family had its own reality show, what would it be called?",
    "Name a song that instantly takes you back to your childhood 🎶",
    "Which owambe outfit colour are we wearing this December? 👗",
  ],
  sports: [
    "Matchday rules in your house: who controls the remote? ⚽",
    "Five-a-side with the family this weekend — who is the best player, and who is the one that only defends? 😂",
    "Morning walk, jog or skipping rope: what keeps you moving this week? 🏃🏾",
    "Super Eagles jersey: are you a home kit or away kit person? 🦅",
    "Which sport did you play as a child that you still miss?",
    "Name the one player you would build a dream team around — any era, any sport 🏆",
    "Ludo, draughts or ayo: which one starts the biggest family argument? 🎲",
    "10-minute stretch challenge today — who is joining? 💪🏾",
  ],
  fun: [
    "Riddle: the more you take, the more you leave behind. What am I? 🤔 (Answer: footsteps)",
    "Would you rather: free jollof for a year, or free data for a year? 😂",
    "Describe your family in three emojis 👇🏾",
    "Riddle: what has keys but can't open locks? 🎹 (Answer: a piano)",
    "Quick one: what is the funniest thing a child in your family has said this year?",
    "Would you rather: never have NEPA take light again, or never sit in traffic again? 😅",
    "Trivia: how many states does Nigeria have? (Answer: 36, plus the FCT) 🇳🇬",
    "Finish the sentence: In our family, Sunday afternoon means…",
  ],
};

function buildFunPrompt(assignments) {
  const lines = assignments.map(
    (a, i) =>
      `${i + 1}. Theme: ${FUN_THEMES[a.theme].label} (${FUN_THEMES[a.theme].brief}). Voice: ${a.bot.voice}`
  );
  return `Write one short, light-hearted social media post for a Nigerian family app for each line below, in the given voice and theme.

${lines.join("\n")}

Rules:
- One post per line, same order, numbered 1 to ${assignments.length}.
- Under 220 characters each. Warm, playful, family-friendly; questions and riddles that invite replies are welcome.
- NO specific match scores, results, fixtures, transfers, awards, release dates or news, and no claims about real, named people. Keep it general and evergreen.
- No politics, gambling or betting, profanity, or religious criticism.
- If you give a riddle or trivia, put the answer in brackets at the end.
- At most one emoji per post and no hashtags.
- Do not mention being an AI, a bot, or this prompt.
- Output ONLY the numbered posts.`;
}

function formatFun(theme, text) {
  const t = FUN_THEMES[theme];
  return `${String(text).trim()}\n\n${t.hashtag}`;
}

/* ─────────────────────────────── news ─────────────────────────────── */

const DEFAULT_FEEDS = [
  { name: "Punch", url: "https://punchng.com/feed/" },
  { name: "Premium Times", url: "https://www.premiumtimesng.com/feed" },
  { name: "Channels TV", url: "https://www.channelstv.com/feed/" },
  { name: "Vanguard", url: "https://www.vanguardngr.com/feed/" },
];

/** BOT_NEWS_FEEDS="Name|https://feed,Name2|https://feed2" overrides the list. */
function feedList() {
  const raw = String(process.env.BOT_NEWS_FEEDS || "").trim();
  if (!raw) return DEFAULT_FEEDS;
  const out = raw
    .split(",")
    .map((s) => s.split("|").map((x) => x.trim()))
    .filter(([n, u]) => n && /^https?:\/\//.test(u || ""))
    .map(([name, url]) => ({ name, url }));
  return out.length ? out : DEFAULT_FEEDS;
}

const NEWS_MAX_AGE_MS = 36 * 60 * 60 * 1000; // "current": last 36 hours
const FEED_CACHE_MS = 30 * 60 * 1000;
// Kept off a family feed: graphic violence and similar.
const NEWS_SKIP_RE =
  /\b(rape[ds]?|raping|behead\w*|corpse|mutilat\w*|graphic|nude|sex\w*|porn\w*|lynch\w*)\b/i;

const decodeEntities = (s) =>
  String(s || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#039;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const tag = (xml, name) => {
  const m = xml.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`, "i"));
  return m ? m[1] : "";
};

function parseFeed(xml, source) {
  const items = [];
  const re = /<item[\s>][\s\S]*?<\/item>/gi;
  let m;
  while ((m = re.exec(xml)) !== null) {
    const block = m[0];
    const title = decodeEntities(tag(block, "title"));
    const link = decodeEntities(tag(block, "link"))
      .replace(/([?&])utm_[^&#]*/g, "$1")
      .replace(/[?&]+(#|$)/, "$1")
      .replace(/\?&+/, "?");
    const published = new Date(decodeEntities(tag(block, "pubDate")));
    const summary = decodeEntities(tag(block, "description"))
      .replace(/The post .* appeared first on .*$/i, "")
      .replace(/\[(…|\.\.\.)\]\s*$/, "")
      .trim();
    if (!title || !/^https?:\/\//.test(link)) continue;
    items.push({
      title,
      link,
      summary,
      source,
      publishedAt: Number.isNaN(published.getTime()) ? null : published,
    });
  }
  return items;
}

let feedCache = { at: 0, items: [] };

async function fetchFeed({ name, url }) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; KokohorNews/1.0)",
        Accept: "application/rss+xml, application/xml, text/xml",
      },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return parseFeed(await res.text(), name);
  } finally {
    clearTimeout(timer);
  }
}

/** Fresh Nigerian headlines, newest first. Cached for 30 minutes. */
async function nigerianHeadlines() {
  if (Date.now() - feedCache.at < FEED_CACHE_MS && feedCache.items.length) {
    return feedCache.items;
  }
  const settled = await Promise.allSettled(feedList().map(fetchFeed));
  const cutoff = Date.now() - NEWS_MAX_AGE_MS;
  const seen = new Set();
  const items = [];
  settled.forEach((r, i) => {
    if (r.status !== "fulfilled") {
      console.log(`[botMix] news feed ${feedList()[i].name} failed: ${r.reason?.message}`);
      return;
    }
    for (const it of r.value) {
      if (it.publishedAt && it.publishedAt.getTime() < cutoff) continue;
      if (NEWS_SKIP_RE.test(`${it.title} ${it.summary}`)) continue;
      const key = it.title.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      items.push(it);
    }
  });
  items.sort((a, b) => (b.publishedAt?.getTime() || 0) - (a.publishedAt?.getTime() || 0));
  if (items.length) feedCache = { at: Date.now(), items };
  return items;
}

const excerpt = (text, max = 220) => {
  const t = String(text || "").trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf(" "));
  return `${cut.slice(0, end > 80 ? end : max).trim()}…`;
};

function formatNews(item) {
  const parts = [];
  if (item.summary) parts.push(excerpt(item.summary));
  parts.push(`Read the full story: ${item.link}`);
  parts.push("#NigeriaNews");
  parts.push(`— Kokohor News · headline from ${item.source} · automated post.`);
  return parts.join("\n\n");
}

module.exports = {
  FUN_THEMES,
  FUN_LIBRARY,
  funShare,
  newsShare,
  pickKind,
  funThemeForPersona,
  buildFunPrompt,
  formatFun,
  nigerianHeadlines,
  formatNews,
  parseFeed,
};
