const User = require("../../models/kokohor/User");
const Family = require("../../models/kokohor/Family");
const UnifiedContent = require("../../models/kokohor/UnifiedContent");
const BotSettings = require("../../models/kokohor/BotSettings");
const Trend = require("../../models/kokohor/Trend");
const { chatCompletion } = require("./aiProvider");
const pacing = require("./botPacing");
const BotPostPacing = require("../../models/kokohor/BotPostPacing");
const { humanizeTypos } = require("./humanize");
const mix = require("./botMix");
const {
  fullRoster,
  isBotEmail,
  EXPECTED_BOT_COUNT,
  commentFallbacks,
  BOT_EMAIL_DOMAIN,
} = require("./botRoster");
const education = require("./botEducation");
const {
  analyzeItem,
  personaFits,
  reactionFor,
  commentMatchesTopic,
} = require("./botTopics");

/**
 * The bot engine: seeding the roster, generating posts, maintaining trends,
 * and purging everything after 30 days of being switched off.
 *
 * Design decisions worth knowing before changing anything here:
 *
 * 1. AI generation is OPTIONAL and provider-agnostic. Text comes from
 *    utils/kokohor/aiProvider.js, which routes to Grok (xAI) or OpenAI
 *    depending on the admin's `botProvider` setting. Every generation path
 *    has a hand-written fallback on the bot itself, so a missing key, a
 *    rate limit, a timeout or a refusal degrades to a real-looking post
 *    instead of an empty feed or a crash. Neither key being set is a
 *    normal, supported state.
 *
 * 2. Rate limiting lives in the provider module, per provider and per
 *    process, so switching providers does not hand out a fresh budget for
 *    one that was just throttled. One call per run generates ALL the posts
 *    for that run (a single batched completion) rather than one per post.
 *
 * 2b. The topic guardrails in botTopics.js apply to BOTH providers — the
 *    item's text is classified before any call, the persona must fit, and
 *    the completion is re-checked afterwards. Grok being wittier does not
 *    get it a pass on staying on-topic.
 *
 * 3. Bots live in one dedicated family so they satisfy UnifiedContent's
 *    required `family` field while posting with `visibility: "public"`.
 *    They are never added to a real user's family.
 *
 * 4. Everything a bot creates is marked — `isBot` on the user,
 *    `meta.generatedByBot` on the content, `createdByBot` on trends — so the
 *    purge can be exact rather than guessing from timestamps.
 */

const BOT_FAMILY_NAME = "Kokohor Public";
const BOT_FAMILY_TYPE = "Community";
const PURGE_AFTER_DAYS = 30;
const MAX_TRENDS = 12;
const TREND_STALE_HOURS = 72;

/**
 * AI generation goes through utils/kokohor/aiProvider.js, which routes to
 * either Grok (xAI) or OpenAI depending on the admin's `botProvider`
 * setting, handles per-provider rate limiting, and never throws. With
 * neither GROK_API_KEY nor OPENAI_API_KEY set, every call simply reports
 * failure and the engine runs on its hand-written fallbacks — a supported
 * state, not an error.
 */
async function aiText(settings, { system, user, temperature, maxTokens }) {
  const res = await chatCompletion({
    preferred: settings?.botProvider || "grok",
    system,
    user,
    temperature,
    maxTokens,
  });
  if (!res.ok && res.reason && res.reason !== "no_api_key") {
    await BotSettings.updateOne(
      { key: "global" },
      { $inc: { "stats.openaiFailures": 1 } }
    );
  }
  return res;
}

function pick(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

function shuffled(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/* ──────────────────────────────── seeding ─────────────────────────────── */

/**
 * The family that owns every bot. Created once, then reused.
 */
async function getBotFamily(ownerId) {
  let family = await Family.findOne({ familyName: BOT_FAMILY_NAME });
  if (family) return family;

  family = await Family.create({
    familyName: BOT_FAMILY_NAME,
    familyType: BOT_FAMILY_TYPE,
    description: "Public conversation on Kokohor.",
    owner: ownerId ? [ownerId] : [],
    members: ownerId ? [ownerId] : [],
    inviteCode: `BOTS-${Date.now().toString(36).toUpperCase()}`,
  });
  return family;
}

/**
 * Creates or updates all 27 bot accounts. Idempotent — matched on email, so
 * running it repeatedly refreshes profiles without duplicating accounts.
 */
async function seedBots() {
  const roster = fullRoster();
  // A password is required by the schema but these accounts can never sign
  // in: no login path accepts a bots.kokohor.app address, and the stored
  // value is a random string nobody holds.
  const bcrypt = require("bcryptjs");

  const ids = [];
  let created = 0;
  let updated = 0;

  for (const bot of roster) {
    const existing = await User.findOne({ email: bot.email });
    if (existing) {
      existing.firstName = bot.firstName;
      existing.lastName = bot.lastName;
      existing.bio = bot.bio;
      existing.isBot = true;
      existing.botPersona = bot.persona;
      existing.avatarConfig = { ...(existing.avatarConfig || {}), ...bot.avatar };
      await existing.save();
      ids.push(existing._id);
      updated += 1;
      continue;
    }

    const randomSecret = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const user = await User.create({
      firstName: bot.firstName,
      lastName: bot.lastName,
      email: bot.email,
      phone: bot.phone,
      dateOfBirth: bot.dateOfBirth,
      bio: bot.bio,
      password: await bcrypt.hash(randomSecret, 10),
      isBot: true,
      botPersona: bot.persona,
      avatarConfig: bot.avatar,
    });
    ids.push(user._id);
    created += 1;
  }

  const family = await getBotFamily(ids[0]);
  // Keep the roster as the family's membership so feed queries that join on
  // family membership behave normally for bot content.
  await Family.updateOne(
    { _id: family._id },
    { $addToSet: { members: { $each: ids } } }
  );

  // Family circles among the bots, so family surfaces aren't empty and
  // bots have somewhere of their own to share from.
  const idByEmail = new Map(roster.map((b, i) => [b.email, ids[i]]));
  const newFamilies = await seedBotFamilies(idByEmail);

  const settings = await BotSettings.getSettings();
  settings.seededAt = new Date();
  await settings.save();
  if (newFamilies.length) {
    console.log(`[botEngine] created bot families: ${newFamilies.join(", ")}`);
  }

  console.log(
    `[botEngine] seed complete — ${created} created, ${updated} updated (expected ${EXPECTED_BOT_COUNT})`
  );
  return { created, updated, total: ids.length, familyId: family._id };
}

/* ─────────────────────────────── generation ───────────────────────────── */

/**
 * Shared voice guidance for every generated piece of text.
 *
 * The default register of most models is flat international English, which
 * makes a Nigerian feed read like a press release. These lines push toward
 * how people actually type — without tipping into caricature, which is the
 * opposite failure and reads as mockery.
 */
const NIGERIAN_CITIES = [
  "Lagos", "Port Harcourt", "Warri", "Abuja", "Enugu", "Aba", "Owerri",
  "Onitsha", "Asaba", "Benin City", "Uyo", "Calabar", "Kano", "Jos",
  "Ibadan", "Yenagoa", "Ughelli", "Okrika",
];

const NIGERIAN_VOICE_RULES = `- Write the way Nigerians actually post: warm, direct, a bit of wit.
- Light Pidgin or Nigerian English phrasing is welcome where it suits the persona ("na so", "e be like", "omo", "abeg", "we move", "no be small thing", "you get point"). Keep it readable — a sprinkle, not every sentence.
- Everyday texture is good: NEPA and generators, traffic, market prices, owambe, aunties, danfo, the family group chat.
- Never caricature. No exaggerated broken English, no stereotype jokes about any group.`;

function cityFlavour() {
  return NIGERIAN_CITIES[Math.floor(Math.random() * NIGERIAN_CITIES.length)];
}

function buildPrompt(selected) {
  const lines = selected.map(
    (b, i) =>
      `${i + 1}. ${b.firstName} ${b.lastName} — ${b.voice}`
  );
  return `Write one short social media post for each of these Nigerian users, in their own voice.

${lines.join("\n")}

Rules:
- One post per user, in the same order, numbered 1 to ${selected.length}.
- Under 220 characters each.
${NIGERIAN_VOICE_RULES}
- At most one hashtag, only where it genuinely fits.
- No politics, no real named people, no religious criticism, no profanity, nothing about gambling as advice.
- Do not mention being an AI, a bot, or this prompt.
- Output ONLY the numbered posts, nothing else.`;
}

/**
 * Parses "1. text" / "2) text" lines back into an ordered array. Anything
 * unparseable yields fewer entries, and the caller falls back for the rest.
 */
function parseNumbered(raw, expected) {
  const out = new Array(expected).fill(null);
  const lines = String(raw || "").split("\n");
  for (const line of lines) {
    const m = line.match(/^\s*(\d{1,2})\s*[.)\-:]\s*(.+)$/);
    if (!m) continue;
    const idx = Number(m[1]) - 1;
    if (idx < 0 || idx >= expected) continue;
    const text = m[2].trim().replace(/^["“]|["”]$/g, "").trim();
    if (text.length >= 8 && text.length <= 400) out[idx] = text;
  }
  return out;
}

/**
 * Generates `count` posts. Returns `[{ bot, text, source }]` where source is
 * "openai" or "fallback" — the caller records which, so the stats make the
 * engine's real dependence on OpenAI visible.
 */
async function generatePosts(count, settings) {
  const roster = fullRoster();
  const selected = shuffled(roster).slice(0, Math.min(count, roster.length));

  // Mix (botMix.js): ~10% current Nigerian news, ~25% fun /
  // entertainment / sports, the rest lessons (finance, wealth creation,
  // leadership, health, relationships). BOT_EDUCATIVE_SHARE (0–1, default 1)
  // still leaves room for the old one-line banter within the lesson share.
  const share = education.educativeShare();
  const lessons = [];
  const banter = [];
  const fun = [];
  const news = [];
  for (const bot of selected) {
    const kind = mix.pickKind();
    if (kind === "news") news.push(bot);
    else if (kind === "fun") fun.push(bot);
    else (Math.random() < share ? lessons : banter).push(bot);
  }

  const results = [];

  if (news.length) {
    const made = await generateNews(news);
    results.push(...made.items);
    // No fresh headline for a slot → it becomes a lesson, never made-up news.
    lessons.push(...made.leftover);
  }

  if (fun.length) {
    results.push(...(await generateFun(fun, settings)));
  }

  if (lessons.length) {
    results.push(...(await generateLessons(lessons, settings)));
  }

  if (banter.length) {
    const banterResults = banter.map((bot) => ({
      bot,
      text: pick(bot.fallbacks),
      source: "fallback",
      educative: false,
    }));
    const res = await aiText(settings, {
      system:
        "You write short, authentic Nigerian social media posts. You follow formatting instructions exactly.",
      user: buildPrompt(banter),
      temperature: 0.95,
      maxTokens: 90 * banter.length + 100,
    });
    if (res.ok) {
      parseNumbered(res.text, banter.length).forEach((text, i) => {
        if (text) {
          banterResults[i].text = text;
          banterResults[i].source = res.provider;
        }
      });
    } else {
      console.log(
        `[botEngine] generation unavailable (${res.reason}) — using fallback posts`
      );
    }
    results.push(...banterResults);
  }

  return results;
}

/**
 * One real, recent Nigerian headline per bot, newest first, skipping any
 * already posted. Returns the bots that got none as `leftover`.
 */
async function generateNews(bots) {
  let headlines = [];
  try {
    headlines = await mix.nigerianHeadlines();
  } catch (err) {
    console.log(`[botEngine] news feeds unavailable: ${err.message}`);
  }
  const fresh = headlines.filter((h) => !wasRecentlyPosted(h.link));
  const items = [];
  const leftover = [];
  for (const bot of bots) {
    const h = fresh.shift();
    if (!h) {
      leftover.push(bot);
      continue;
    }
    items.push({
      bot,
      kind: "news",
      dedupeKey: h.link,
      title: `📰 ${h.title}`,
      text: mix.formatNews(h),
      category: "nigeria_news",
      categoryLabel: "Nigeria News",
      sourceName: h.source,
      sourceUrl: h.link,
      source: "rss",
      educative: false,
    });
  }
  return { items, leftover };
}

/** Light posts: entertainment, sports and fun, matched to the persona. */
async function generateFun(bots, settings) {
  const assignments = bots.map((bot) => ({
    bot,
    theme: mix.funThemeForPersona(bot.persona),
  }));
  const results = assignments.map((a) => ({
    bot: a.bot,
    kind: "fun",
    theme: a.theme,
    raw: null,
    source: "fallback",
  }));
  const res = await aiText(settings, {
    system:
      "You write short, warm, family-friendly Nigerian social media posts. You follow formatting instructions exactly.",
    user: mix.buildFunPrompt(assignments),
    temperature: 0.95,
    maxTokens: 90 * assignments.length + 100,
  });
  if (res.ok) {
    parseNumbered(res.text, assignments.length).forEach((text, i) => {
      if (text && !/#/.test(text)) {
        results[i].raw = text;
        results[i].source = res.provider;
      }
    });
  } else {
    console.log(`[botEngine] fun generation unavailable (${res.reason}) — using the fun library`);
  }
  return results.map((r) => {
    const text =
      r.raw && !wasRecentlyPosted(r.raw)
        ? r.raw
        : pick(mix.FUN_LIBRARY[r.theme].filter((t) => !wasRecentlyPosted(t))) ||
          pick(mix.FUN_LIBRARY[r.theme]);
    const theme = mix.FUN_THEMES[r.theme];
    return {
      bot: r.bot,
      kind: "fun",
      dedupeKey: text,
      text: mix.formatFun(r.theme, text),
      category: r.theme,
      categoryLabel: theme.label,
      source: text === r.raw ? r.source : "fallback",
      educative: false,
    };
  });
}

/**
 * Builds one structured lesson per bot. Each bot gets a category its persona
 * can credibly teach; the AI writes the lesson as JSON, and anything
 * missing, malformed or unsafe is replaced by a hand-written lesson from
 * the library — so a provider outage still produces a full, useful post.
 */
async function generateLessons(bots, settings) {
  const usedTitles = new Set();
  const isUsed = (category) => (title) =>
    usedTitles.has(title.toLowerCase()) ||
    wasRecentlyPosted(education.lessonTitle(category, { title }));

  const assignments = bots.map((bot) => ({
    bot,
    category: education.categoryForPersona(bot.persona),
  }));

  const res = await aiText(settings, {
    system:
      "You are an editor of short, accurate, practical educational posts for Nigerian families. You follow formatting instructions exactly and output valid JSON only.",
    user: education.buildEducativePrompt(assignments),
    temperature: 0.7,
    maxTokens: 220 * assignments.length + 150,
  });

  const parsed = res.ok
    ? education.parseLessons(res.text, assignments.length)
    : new Array(assignments.length).fill(null);
  if (!res.ok) {
    console.log(
      `[botEngine] lesson generation unavailable (${res.reason}) — using the lesson library`
    );
  } else {
    console.log(
      `[botEngine] ${res.provider} returned ${parsed.filter(Boolean).length}/${assignments.length} usable lessons`
    );
  }

  return assignments.map((a, i) => {
    let lesson = parsed[i];
    let source = res.ok ? res.provider : "fallback";
    if (!lesson || isUsed(a.category)(lesson.title)) {
      lesson = education.libraryLesson(a.category, isUsed(a.category));
      source = "fallback";
    }
    usedTitles.add(lesson.title.toLowerCase());
    return {
      bot: a.bot,
      text: education.formatLesson(a.category, lesson),
      title: education.lessonTitle(a.category, lesson),
      category: a.category,
      source,
      educative: true,
    };
  });
}

/* ──────────────────────────────── trends ──────────────────────────────── */

const HASHTAG_RE = /#([A-Za-z][A-Za-z0-9_]{1,40})/g;

function extractHashtags(text) {
  const found = [];
  let m;
  HASHTAG_RE.lastIndex = 0;
  while ((m = HASHTAG_RE.exec(String(text || ""))) !== null) {
    found.push(m[1]);
  }
  return found;
}

/**
 * Records every hashtag in a piece of text against the trends collection.
 * Safe to call for human posts too — that's what keeps the board honest.
 */
async function recordHashtags(text, { category = "general", byBot = false } = {}) {
  const tags = extractHashtags(text);
  if (!tags.length) return 0;

  // De-duplicate within one post so a tag repeated three times counts once.
  const unique = [...new Set(tags.map((t) => t.toLowerCase()))];
  for (const lower of unique) {
    const label = tags.find((t) => t.toLowerCase() === lower) || lower;
    await Trend.updateOne(
      { tag: lower },
      {
        $inc: { volume: 1 },
        $set: { lastMentionedAt: new Date(), isActive: true },
        $setOnInsert: {
          label,
          category,
          createdByBot: byBot,
          region: "Nigeria",
        },
      },
      { upsert: true }
    );
  }
  return unique.length;
}

/**
 * Recomputes ranks in one batch, retires stale tags, and caps the board.
 * Called after each generation run.
 */
async function refreshTrendRanks() {
  const cutoff = new Date(Date.now() - TREND_STALE_HOURS * 60 * 60 * 1000);

  // Anything not mentioned recently drops off the board but is kept, so its
  // volume is still there if the topic comes back.
  await Trend.updateMany(
    { lastMentionedAt: { $lt: cutoff }, isActive: true },
    { $set: { isActive: false, rank: 0 } }
  );

  const top = await Trend.find({ isActive: true })
    .sort({ volume: -1, lastMentionedAt: -1 })
    .limit(MAX_TRENDS)
    .select("_id");

  // Rank the top N, and clear ranks on everything else so no stale position
  // lingers on a trend that fell out of the list.
  const topIds = top.map((t) => t._id);
  await Trend.updateMany(
    { isActive: true, _id: { $nin: topIds } },
    { $set: { rank: 0 } }
  );
  for (let i = 0; i < topIds.length; i++) {
    await Trend.updateOne({ _id: topIds[i] }, { $set: { rank: i + 1 } });
  }
  return topIds.length;
}

/**
 * Creates `count` posts and returns what was made. Split out of the run loop
 * so a manual "run now" and a scheduled tick share one code path.
 */
async function createBotPosts(count, idByEmail, family, rosterByEmail, settings) {
  const generated = await generatePosts(count, settings);
  const made = [];

  for (const item of generated) {
    const authorId = idByEmail.get(item.bot.email);
    if (!authorId) continue;
    // Posts recycle their fallbacks the same way comments do.
    // A lesson is identified by its title; banter by its whole text.
    const dedupeKey = item.dedupeKey || (item.educative ? item.title : item.text);
    if (wasRecentlyPosted(dedupeKey)) continue;
    rememberPostedText(dedupeKey);

    const category = item.educative
      ? education.CATEGORIES[item.category]
      : null;

    await UnifiedContent.create({
      type: "news",
      family: family._id,
      author: authorId,
      visibility: "public",
      // Lessons are published exactly as written: deliberate typos belong
      // in casual banter, not in a post people may act on.
      title: item.title || undefined,
      // Only casual banter gets deliberate typos — never lessons, news
      // (quoted from a real outlet) or fun posts with riddle answers.
      body: item.educative || item.kind ? item.text : humanizeTypos(item.text),
      meta: {
        generatedByBot: true,
        automated: true,
        botPersona: item.bot.persona,
        generationSource: item.source,
        ...(item.educative
          ? {
              educative: true,
              category: item.category,
              categoryLabel: category.label,
              attribution: education.ATTRIBUTION,
              disclaimer: category.disclaimer,
            }
          : {}),
        ...(item.kind
          ? {
              postKind: item.kind,
              category: item.category,
              categoryLabel: item.categoryLabel,
              ...(item.kind === "news"
                ? {
                    sourceName: item.sourceName,
                    sourceUrl: item.sourceUrl,
                    attribution: `Headline from ${item.sourceName}`,
                  }
                : {}),
            }
          : {}),
      },
    });

    // Hashtags are read from the CLEAN text: humanizeTypos never touches a
    // hashtag, but recording from the original removes any doubt that a
    // slip could split or corrupt a trending tag.
    await recordHashtags(item.text, { category: item.bot.persona, byBot: true });
    made.push({ source: item.source, persona: item.bot.persona });
  }
  void rosterByEmail;
  return made;
}

/** Hand-written polls per persona, used when OpenAI is unavailable. */
const POLL_FALLBACKS = {
  food: [
    { q: "Which one is winning this weekend?", o: ["Jollof rice", "Fried rice", "Ofada and ayamase"] },
    { q: "Best swallow, be honest.", o: ["Pounded yam", "Amala", "Eba", "Semo"] },
  ],
  sports: [
    { q: "Super Eagles next match — how are we looking?", o: ["Comfortable win", "Narrow win", "Draw", "Don't ask"] },
    { q: "Who takes the league this season?", o: ["Arsenal", "City", "Liverpool", "Someone else"] },
  ],
  music: [
    { q: "What's carrying your playlist right now?", o: ["Afrobeats", "Amapiano", "Alté", "Gospel"] },
  ],
  nollywood: [
    { q: "What do you watch Nollywood for?", o: ["The drama", "The comedy", "The cinematography", "The aunties shouting"] },
  ],
  culture: [
    { q: "Should we be teaching our children our mother tongue first?", o: ["Yes, always", "Alongside English", "Whatever works"] },
  ],
  relationships: [
    { q: "How often should family call each other?", o: ["Every day", "Weekly", "When there's news", "Only owambe season"] },
  ],
  faith: [
    { q: "What keeps you steady during a hard week?", o: ["Prayer", "Family", "Rest", "All of the above"] },
  ],
  comedy: [
    { q: "Most Nigerian thing in this list?", o: ["\"I'm on my way\" (still at home)", "Generator at 2am", "Aunty asking when you'll marry"] },
  ],
  news: [
    { q: "What matters most to you this month?", o: ["Cost of living", "Power supply", "Security", "Jobs"] },
  ],
};

function pollFallback(persona) {
  const pool = POLL_FALLBACKS[persona] || POLL_FALLBACKS.news;
  return pick(pool);
}

/**
 * Creates one poll. Options are stored as `meta.options` with a `votes`
 * array each, matching the shape votePoll in the controller expects.
 */
async function createBotPoll(idByEmail, family, rosterByEmail, settings) {
  const roster = fullRoster();
  // Only personas with poll material; a news bot asking a food question
  // would read as wrong as an off-topic comment.
  const eligible = roster.filter((b) => POLL_FALLBACKS[b.persona]);
  if (!eligible.length) return null;

  const bot = pick(eligible);
  const authorId = idByEmail.get(bot.email);
  if (!authorId) return null;

  let question = null;
  let options = null;
  let source = "fallback";

  const res = await aiText(settings, {
    system:
      'You write short Nigerian social media polls. Reply ONLY with JSON: {"question": "...", "options": ["...", "..."]}',
    user: `Write one poll as ${bot.firstName}, ${bot.voice}.

Rules: question under 90 characters. Between 2 and 4 options, each under 30 characters. Everyday Nigerian subject matter on the theme of ${bot.persona}, the kind of thing argued about in ${cityFlavour()}. Natural Nigerian phrasing; light Pidgin is fine. No politics, no real named people, no gambling. JSON only.`,
    temperature: 0.9,
    maxTokens: 120,
  });

  if (res.ok) {
    try {
      // Tolerate a fenced code block around the JSON — both providers wrap
      // it sometimes, and a parse failure here just means we use a
      // known-good hand-written poll instead.
      const jsonText = res.text.replace(/```(?:json)?/g, "").trim();
      const parsed = JSON.parse(jsonText);
      const q = String(parsed.question || "").trim();
      const opts = Array.isArray(parsed.options)
        ? parsed.options.map((o) => String(o).trim()).filter(Boolean).slice(0, 4)
        : [];
      if (q.length >= 5 && q.length <= 140 && opts.length >= 2) {
        question = q;
        options = opts;
        source = res.provider;
      }
    } catch (err) {
      console.error(
        `[botEngine] ${res.provider} poll JSON unusable:`,
        err?.message || err
      );
    }
  }

  if (!question) {
    const fb = pollFallback(bot.persona);
    question = fb.q;
    options = fb.o;
  }

  await UnifiedContent.create({
    type: "poll",
    family: family._id,
    author: authorId,
    visibility: "public",
    title: question,
    body: question,
    meta: {
      generatedByBot: true,
      botPersona: bot.persona,
      generationSource: source,
      options: options.map((text) => ({ text, votes: [] })),
      status: "open",
    },
  });

  void rosterByEmail;
  return { source, persona: bot.persona };
}

/**
 * Everything bots have said recently, across the whole feed.
 *
 * The per-post check alone was not enough: it stopped a line repeating
 * inside one thread while the same line appeared on twenty different
 * posts, which is what actually reads as spam. This ring buffer is checked
 * feed-wide before anything is posted.
 *
 * In memory rather than a query, because it is consulted on every single
 * comment and the DB cost would be paid hundreds of times an hour. It is
 * seeded from the candidate pool on each use, so a restart recovers the
 * recent history rather than starting blind.
 */
/**
 * How many recent lines to remember. MUST stay well below the number of
 * distinct lines available (120 comment + 81 post fallbacks), or the pool
 * exhausts and bots fall silent — a memory of 300 against 120 lines blocked
 * every comment once each had been used once. At 80, a line can only
 * reappear after 80 others, which reads as natural rather than repetitive.
 */
const RECENT_TEXT_MEMORY = 80;
const recentlyPostedTexts = [];
const recentlyPostedSet = new Set();

function rememberPostedText(text) {
  const key = normalizeComment(text);
  if (!key || recentlyPostedSet.has(key)) return;
  recentlyPostedTexts.push(key);
  recentlyPostedSet.add(key);
  while (recentlyPostedTexts.length > RECENT_TEXT_MEMORY) {
    recentlyPostedSet.delete(recentlyPostedTexts.shift());
  }
}

function wasRecentlyPosted(text) {
  return recentlyPostedSet.has(normalizeComment(text));
}

/* ───────────────────────────── engagement ─────────────────────────────── */

const COMMENT_LOOKBACK_HOURS = 48;

/**
 * Per-item engagement: varied targets, never a uniform ceiling.
 *
 * Every item gets its own comment and reaction target from a long-tailed
 * distribution (see the buckets below), derived from a hash of its id so
 * the target is stable across ticks and restarts. Around a quarter of
 * posts get no bot engagement at all; most get a handful; a few build real
 * threads; the occasional one runs past 130. A feed where every post lands
 * on the same number is the tell that it is machine-made.
 *
 * Nothing arrives in a burst. Four limits space it out:
 *
 *   MAX_ACTIONS_PER_ITEM_PER_TICK      one action per item per tick
 *   MAX_BOT_COMMENTS_PER_ITEM_PER_HOUR jittered hourly pace per item
 *   MAX_COMMENTS_PER_BOT_PER_ITEM      no bot dominates a thread
 *   HARD_COMMENT_CEILING               backstop above every target
 *
 * REACTIONS: the app enforces one reaction per user — reacting again
 * replaces or removes the first (unifiedContentController.js). So the
 * effective maximum is the roster size (27), whatever the target says.
 * Letting a bot react twice would corrupt the counts the UI displays.
 */
const HARD_COMMENT_CEILING = 250;
const MAX_COMMENTS_PER_BOT_PER_ITEM = 4;
const MAX_BOT_REACTIONS_PER_ITEM = 100;
const MAX_BOT_RESHARES_PER_ITEM = 1;

/**
 * Per-tick limits. These are what stop a burst: however large an item's
 * target, only this many bot actions may land on it in a single scheduler
 * tick, so a thread builds over minutes and hours instead of appearing
 * fully formed.
 */
const MAX_ACTIONS_PER_ITEM_PER_TICK = 1;
const MAX_BOT_COMMENTS_PER_ITEM_PER_HOUR = 8;

/**
 * Every item gets its OWN engagement target rather than everything being
 * driven to the same ceiling — a feed where every post lands on exactly 100
 * comments reads as obviously machine-made.
 *
 * The distribution below is deliberately long-tailed, like real engagement:
 * most posts get little or nothing, a few get a lot, and the occasional one
 * runs away. Buckets are [weight, min, max].
 */
const COMMENT_TARGET_BUCKETS = [
  [26, 0, 0],      // quiet: no bot comments at all
  [30, 1, 15],     // a handful
  [22, 16, 50],    // a real thread
  [14, 51, 90],
  [6, 91, 130],
  [2, 131, 200],   // the rare runaway
];

const REACTION_TARGET_BUCKETS = [
  [14, 0, 0],
  [34, 1, 6],
  [28, 7, 14],
  [16, 15, 22],
  [8, 23, 27],     // capped by roster size: one reaction per bot
];

/**
 * Deterministic 32-bit hash of an id, so an item's target is STABLE across
 * ticks and process restarts. Deriving it randomly each tick would let a
 * post drift to any size over time, defeating the point of a target.
 */
function hashId(id) {
  const str = String(id || "");
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) / 4294967296; // 0..1
}

/** Second, independent hash so comment and reaction targets don't correlate. */
function hashId2(id) {
  return hashId(`${id}::r`);
}

function targetFromBuckets(buckets, roll, spread) {
  const total = buckets.reduce((sum, [w]) => sum + w, 0);
  let acc = roll * total;
  for (const [w, min, max] of buckets) {
    acc -= w;
    if (acc <= 0) {
      if (min === max) return min;
      return min + Math.floor(spread * (max - min + 1));
    }
  }
  return 0;
}

/** How many bot comments this specific item should end up with. */
function commentTargetFor(itemId) {
  return Math.min(
    targetFromBuckets(COMMENT_TARGET_BUCKETS, hashId(itemId), hashId(`${itemId}::c`)),
    HARD_COMMENT_CEILING
  );
}

/** How many bot reactions this specific item should end up with. */
function reactionTargetFor(itemId) {
  return targetFromBuckets(
    REACTION_TARGET_BUCKETS,
    hashId2(itemId),
    hashId(`${itemId}::rr`)
  );
}

const CANDIDATE_POOL = 40;

/**
 * Bots also engage with OLDER items, not just whatever is at the top of the
 * feed. Without this, every post froze after two days and threads never
 * grew — which is not how people actually use a feed.
 */
const OLDER_LOOKBACK_DAYS = 30;
const OLDER_POOL = 15;

/**
 * How strongly a human-authored item is favoured when choosing what to act
 * on. A person posting should see bots notice them; bot-to-bot chatter is
 * still possible, just less likely.
 */
const HUMAN_AUTHOR_BOOST = 3;

/**
 * Angles a reply can take, cycled as a thread grows so the hundredth
 * comment doesn't read like the first. Chosen by comment position rather
 * than at random, so a thread moves through them instead of repeating one.
 */
const COMMENT_ANGLES = [
  "react briefly to the main point",
  "add one specific detail or example of your own",
  "ask a short, genuine follow-up question",
  "agree, but add a small qualification",
  "share a one-line related experience",
  "pick out one specific thing in the item and respond to just that",
  "respond to what another commenter might be thinking",
  "offer a short, mild counterpoint",
];

/** Angles that would be wrong on a sad or serious item. */
const SERIOUS_SAFE_ANGLES = [
  "offer brief, sincere sympathy",
  "say something short and supportive",
  "share one line of quiet encouragement",
];

/** Normalised text, for spotting a near-duplicate comment. */
function normalizeComment(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^\w\s]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Every unit of bot activity. `runBotCycle` spends its action budget across
 * these, weighted so the feed looks like people using an app rather than a
 * post generator: far more reading-and-reacting than posting.
 */
const ACTION_WEIGHTS = [
  ["react", 32],
  ["comment", 24],
  ["post", 14],
  ["vote", 12],
  ["reshare", 8],
  ["poll", 6],
  ["news", 4],
  ["familyShare", 4],
];

function weightedAction(allowed = null) {
  const pool = allowed
    ? ACTION_WEIGHTS.filter(([a]) => allowed.includes(a))
    : ACTION_WEIGHTS;
  if (!pool.length) return null;
  const total = pool.reduce((sum, [, w]) => sum + w, 0);
  let roll = Math.random() * total;
  for (const [action, w] of pool) {
    roll -= w;
    if (roll <= 0) return action;
  }
  return pool[0][0];
}

/**
 * Recent public items a bot could act on, with their topic analysis already
 * attached so callers don't re-classify the same text repeatedly.
 */
async function engagementCandidates() {
  const since = new Date(Date.now() - COMMENT_LOOKBACK_HOURS * 60 * 60 * 1000);
  const older = new Date(Date.now() - OLDER_LOOKBACK_DAYS * 24 * 60 * 60 * 1000);
  const select =
    "_id type title body meta comments reactions author repostOf family createdAt";
  const base = { visibility: "public", isDeleted: { $ne: true } };

  // Recent items — the bulk of engagement, as on any real feed.
  const recent = await UnifiedContent.find({ ...base, createdAt: { $gte: since } })
    .sort({ createdAt: -1 })
    .limit(CANDIDATE_POOL)
    .select(select);

  // A sample of OLDER items so threads keep growing after the first two
  // days instead of every post freezing the moment it leaves the top of
  // the feed. Skipped randomly so the same handful isn't revisited every
  // tick.
  const olderCount = await UnifiedContent.countDocuments({
    ...base,
    createdAt: { $gte: older, $lt: since },
  });
  let olderItems = [];
  if (olderCount > 0) {
    const skip = Math.max(0, Math.floor(Math.random() * Math.max(1, olderCount - OLDER_POOL)));
    olderItems = await UnifiedContent.find({
      ...base,
      createdAt: { $gte: older, $lt: since },
    })
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(OLDER_POOL)
      .select(select);
  }

  const botIds = new Set(
    (await User.find({ isBot: true }).select("_id")).map((u) => String(u._id))
  );

  const mapped = [...recent, ...olderItems].map((item) => ({
    item,
    analysis: analyzeItem(item),
    // A real person's post is the one most worth responding to, so it is
    // weighted ahead of bot-authored content when picking a target.
    isHumanAuthored: !botIds.has(String(item.author)),
  }));

  // Weighted shuffle: human-authored items drift to the front, but bot
  // items are still reachable so the feed doesn't look one-sided.
  return mapped
    .map((c) => ({
      c,
      k: Math.random() * (c.isHumanAuthored ? HUMAN_AUTHOR_BOOST : 1),
    }))
    .sort((a, b) => b.k - a.k)
    .map((x) => x.c);
}


/**
 * Picks a bot whose persona credibly fits this item, excluding any already
 * ruled out (already commented, already reacted, or the item's own author).
 */
function pickFittingBot(botUsers, analysis, excludeIds, rosterByEmail) {
  const eligible = shuffled(botUsers).filter((u) => {
    if (excludeIds.has(String(u._id))) return false;
    const persona =
      rosterByEmail.get(u.email)?.persona || u.botPersona || "news";
    return personaFits(persona, analysis);
  });
  return eligible[0] || null;
}

/**
 * Generates a reply that actually answers the item in front of it.
 *
 * The item's real text, type and detected topic all go into the prompt, and
 * the result is then re-checked with commentMatchesTopic — so a completion
 * that wanders off topic is discarded rather than posted. The fallback is
 * the bot's persona line, which is only ever reached once personaFits has
 * already confirmed the persona suits this item.
 */
/**
 * Poll-aware comment material.
 *
 * A poll is not a post with a question on it — the options ARE the
 * content, and a comment that ignores them ("nice one", "true talk")
 * reads as a bot that didn't look. These helpers make both the prompt and
 * the fallback engage with the actual choices on the table.
 */
function pollOptions(item) {
  const raw = item?.meta?.options;
  if (!Array.isArray(raw)) return [];
  return raw
    .map((o) => ({
      text: typeof o === "string" ? o : o?.text,
      votes: Array.isArray(o?.votes) ? o.votes.length : 0,
    }))
    .filter((o) => o.text);
}

/** The options written out for the prompt, numbered and with vote counts. */
function describePoll(item) {
  const opts = pollOptions(item);
  const total = opts.reduce((sum, o) => sum + o.votes, 0);
  const lines = opts
    .map(
      (o, i) =>
        `  ${i + 1}. "${o.text}"${
          total > 0 ? ` — ${o.votes} vote${o.votes === 1 ? "" : "s"}` : ""
        }`
    )
    .join("\n");
  return { opts, total, lines };
}

/**
 * A fallback that still names a real option, so even with no AI the
 * comment shows it read the poll.
 */
const POLL_COMMENT_TEMPLATES = [
  (a) => `${a} for me, no argument.`,
  (a) => `Omo, ${a} every single time.`,
  (a, b) => `It's between ${a} and ${b} honestly.`,
  (a) => `Anybody wey no pick ${a} never try am properly.`,
  (a, b) => `${a}. And I no even think am twice. ${b ? `${b} dey try sha.` : ""}`.trim(),
  (a) => `I voted ${a}. Easy choice.`,
  (a, b) => `${b ? `People go say ${b}, but ${a} carry am.` : `${a} carry am.`}`,
  (a) => `${a} abeg. This one no need debate.`,
  (a, b) => `Hard one. ${a} by small margin over ${b}.`,
  (a) => `Na ${a}. I no dey argue with anybody today.`,
];

function pollCommentFallback(item) {
  const opts = pollOptions(item);
  if (!opts.length) return null;

  const shuffledOpts = shuffled(opts);
  const a = shuffledOpts[0].text;
  const b = shuffledOpts[1]?.text || "";
  const tpl = pick(POLL_COMMENT_TEMPLATES);
  // Two-option templates need a second choice; fall back to a one-option
  // template when the poll only has one usable option.
  if (tpl.length > 1 && !b) {
    return `${a} for me, no argument.`;
  }
  return tpl(a, b);
}

async function composeComment(
  botProfile,
  persona,
  item,
  analysis,
  settings,
  variety = {}
) {
  // Walk the fallback list by position rather than picking at random, so a
  // thread that runs on fallbacks cycles through the persona's lines
  // instead of repeating one. The duplicate check in actComment drops any
  // that still collide.
  const fbPool = commentFallbacks(persona);
  // A poll fallback names a real option, so even with no AI available the
  // comment demonstrably engaged with the choices.
  const fallback =
    (item.type === "poll" ? pollCommentFallback(item) : null) ||
    (typeof variety.position === "number"
      ? fbPool[variety.position % fbPool.length]
      : pick(fbPool));

  const isPoll = item.type === "poll";
  const poll = isPoll ? describePoll(item) : null;

  const subject = isPoll
    ? `a poll asking: "${item.title || item.body || ""}"

The options are:
${poll.lines}
${poll.total > 0 ? `\n(${poll.total} vote${poll.total === 1 ? "" : "s"} so far.)` : ""}`
    : `a ${item.type === "news" ? "news item" : "post"}: "${(
        item.title ? `${item.title}. ` : ""
      )}${(item.body || "").slice(0, 400)}"`;

  // Rotate the angle by position so a long thread reads as a conversation
  // rather than a hundred variations of "well said".
  const anglePool = analysis.serious ? SERIOUS_SAFE_ANGLES : COMMENT_ANGLES;
  const angle =
    anglePool[(variety.position ?? Math.floor(Math.random() * 99)) % anglePool.length];
  const recent = (variety.existingTexts || []).slice(-6);

  const res = await aiText(settings, {
    system:
      "You write very short Nigerian social media replies that respond directly to the post in front of you. Output only the reply text.",
    user: `Reply to ${subject}

The topic of this item is: ${analysis.topic}${
      analysis.serious
        ? " (this is a serious/sad item — be respectful and supportive)"
        : ""
    }.
Reply as ${botProfile ? `${botProfile.firstName}, ${botProfile.voice}` : "a Nigerian user"}.

This reply's angle: ${angle}.
${
  recent.length
    ? `People have already said the following — say something DIFFERENT, do not repeat or paraphrase these:\n${recent
        .map((t) => `- ${t}`)
        .join("\n")}`
    : ""
}

Rules:
- Respond to what this specific item actually says. Do not change the subject.
${
  isPoll
    ? `- This is a POLL. Read the question and EVERY option above before writing.
- Your reply must engage with the actual choices: pick one by name and say why, weigh two against each other, or react to how the votes are going. Name at least one option word-for-word.
- Do NOT write a generic reaction like "nice one" or "true talk" — that reads as not having looked at the poll.`
    : ""
}
- Under 120 characters. One sentence, maybe two.
${NIGERIAN_VOICE_RULES}
- Stay strictly on the topic above. No betting talk unless the item is about sports. No politics.
- No hashtags, no profanity, no real named people. Never mention being an AI.
- Output only the reply.`,
    temperature: 0.85,
    maxTokens: 70,
  });

  if (res.ok) {
    const raw = res.text.trim().replace(/^["\u201c]|["\u201d]$/g, "").trim();

    // The guard that makes the difference, and it applies to BOTH
    // providers: an off-topic completion is thrown away in favour of the
    // on-topic canned line.
    if (
      raw.length >= 3 &&
      raw.length <= 240 &&
      commentMatchesTopic(raw, analysis)
    ) {
      return { text: raw, source: res.provider };
    }
    if (raw) {
      console.log(
        `[botEngine] discarded off-topic ${res.provider} comment for topic "${analysis.topic}"`
      );
    }
  }

  return { text: fallback, source: "fallback" };
}

/** One comment on one fitting item. */
async function actComment(candidates, botUsers, rosterByEmail, settings, opts = {}) {
  const botIdSet = new Set(botUsers.map((u) => String(u._id)));
  const hourAgo = Date.now() - 60 * 60 * 1000;

  // A post must have existed for at least the minimum gap before bots may
  // comment on it at all. This is what stops a bot posting and commenting
  // in the same breath, and it applies to bot-authored posts too.
  //
  // `fastMode` is only ever set by the admin test runner / campaign tools,
  // and is surfaced in their UI — the floor is never silently skipped.
  const gapMs = opts.fastMode ? 0 : BotPostPacing.MIN_GAP_MS;

  const usable = candidates.filter(({ item, analysis }) => {
    if (!analysis.engageable) return false;
    if (gapMs && !BotPostPacing.postAgeOk(item.createdAt, { gapMs })) {
      return false;
    }
    const botComments = (item.comments || []).filter((c) =>
      botIdSet.has(String(c.author))
    );
    // This item's OWN target, not a shared ceiling — most posts stop well
    // short of the maximum, and some get nothing at all. An admin campaign
    // overrides it deliberately, but never the hard ceiling below.
    if (botComments.length >= HARD_COMMENT_CEILING) return false;
    if (!opts.ignoreItemTarget && botComments.length >= commentTargetFor(item._id)) {
      return false;
    }
    // Pace: however large the ceiling, only so many may land per hour, so
    // a post fills like a real thread instead of all at once.
    const recent = botComments.filter(
      (c) => c.createdAt && new Date(c.createdAt).getTime() > hourAgo
    );
    // Jittered hourly pace: a fixed number would make every busy thread
    // fill at an identical, visibly mechanical rate.
    if (opts.ignoreItemTarget) return true; // campaign pacing is the throttle
    const hourlyCap = Math.max(
      2,
      Math.round(MAX_BOT_COMMENTS_PER_ITEM_PER_HOUR * (0.5 + Math.random()))
    );
    return recent.length < hourlyCap;
  });
  if (!usable.length) return null;

  // Feed-wide view of what bots have already said. Built from the whole
  // candidate pool — which is already in memory — so it costs no extra
  // query, and catches a line repeating across different posts.
  const usedAcrossFeed = new Set();
  for (const { item } of candidates) {
    for (const c of item.comments || []) {
      if (botIdSet.has(String(c.author)) && c.text) {
        usedAcrossFeed.add(normalizeComment(c.text));
        rememberPostedText(c.text);
      }
    }
  }

  for (const { item, analysis } of shuffled(usable)) {
    const comments = item.comments || [];

    // Count per bot so no single account dominates a long thread.
    const perBot = new Map();
    for (const c of comments) {
      const id = String(c.author);
      perBot.set(id, (perBot.get(id) || 0) + 1);
    }

    const excluded = new Set([String(item.author)]);
    for (const [id, n] of perBot) {
      if (n >= MAX_COMMENTS_PER_BOT_PER_ITEM) excluded.add(id);
    }

    const botUser = pickFittingBot(botUsers, analysis, excluded, rosterByEmail);
    if (!botUser) continue;

    const profile = rosterByEmail.get(botUser.email);
    const persona = profile?.persona || botUser.botPersona || "news";

    // What's already been said, so the generator can avoid repeating it and
    // so a duplicate can be rejected outright.
    const existingTexts = comments.map((c) => c.text).filter(Boolean);
    const existingNormalized = new Set(existingTexts.map(normalizeComment));

    // Reserve this post BEFORE the AI call. composeComment can take
    // several seconds, and that gap is exactly where two concurrent ticks
    // would otherwise both decide this post was free and both write to it.
    // The claim is one atomic database update, so only one tick wins.
    const claimedAt = new Date();
    const claim = gapMs
      ? await BotPostPacing.tryClaim(item._id, { gapMs, now: claimedAt })
      : { claimed: true, previousAt: null };
    if (!claim.claimed) continue;

    // Tracks whether the claim was actually spent. Anything that bails out
    // after claiming has to give it back, or one skipped post would block
    // itself for the full gap over a duplicate line.
    let wrote = false;
    try {
      const { text, source } = await composeComment(
        profile,
        persona,
        item,
        analysis,
        settings,
        {
          position: comments.length,
          existingTexts: existingTexts.slice(-6),
        }
      );

      // Reject a repeat on this post AND a repeat anywhere else recently.
      // The second check is the one that matters: the same canned line
      // showing up on post after post is what reads as spam.
      const key = normalizeComment(text);
      if (
        existingNormalized.has(key) ||
        usedAcrossFeed.has(key) ||
        wasRecentlyPosted(text)
      ) {
        continue;
      }
      rememberPostedText(text);

      // Typos go on last — after the duplicate check above, so dedupe still
      // compares clean text and a slip can't let a near-duplicate through.
      await UnifiedContent.updateOne(
        { _id: item._id },
        {
          $push: {
            comments: {
              author: botUser._id,
              text: humanizeTypos(text),
              parent: null,
              mentions: [],
              createdAt: new Date(),
            },
          },
        }
      );
      wrote = true;
      return { kind: "comment", source, topic: analysis.topic, itemId: item._id };
    } finally {
      // Runs on the duplicate `continue`, on a thrown error, and not on
      // the success path — `wrote` is already true by then.
      if (!wrote && gapMs) {
        try {
          await BotPostPacing.release(item._id, claimedAt, claim.previousAt);
        } catch (err) {
          console.error("[botEngine] pacing release failed:", err?.message || err);
        }
      }
    }
  }
  return null;
}

/** One mood-matched reaction on one fitting item, never a duplicate. */
async function actReact(candidates, botUsers, rosterByEmail) {
  const botIdSet = new Set(botUsers.map((u) => String(u._id)));

  const usable = candidates.filter(({ item, analysis }) => {
    if (!analysis.engageable) return false;
    const botReactions = (item.reactions || []).filter((r) =>
      botIdSet.has(String(r.user))
    );
    // Per-item target, capped by the roster (one reaction per bot).
    const target = Math.min(reactionTargetFor(item._id), MAX_BOT_REACTIONS_PER_ITEM);
    return botReactions.length < target;
  });
  if (!usable.length) return null;

  for (const { item, analysis } of shuffled(usable)) {
    // One reaction per bot per item — reacting twice is the spam signal.
    const already = new Set((item.reactions || []).map((r) => String(r.user)));
    already.add(String(item.author));
    const botUser = pickFittingBot(botUsers, analysis, already, rosterByEmail);
    if (!botUser) continue;

    const type = reactionFor(analysis);
    await UnifiedContent.updateOne(
      { _id: item._id },
      { $push: { reactions: { user: botUser._id, type } } }
    );
    return { kind: "react", source: "local", topic: analysis.topic, type, itemId: item._id };
  }
  return null;
}

/** One vote on one open poll, never twice by the same bot. */
async function actVote(candidates, botUsers, rosterByEmail) {
  const polls = candidates.filter(
    ({ item, analysis }) =>
      item.type === "poll" &&
      analysis.engageable &&
      Array.isArray(item.meta?.options) &&
      item.meta.options.length > 0
  );
  if (!polls.length) return null;

  for (const { item, analysis } of shuffled(polls)) {
    const options = item.meta.options;
    const voted = new Set();
    for (const opt of options) {
      for (const v of opt.votes || []) voted.add(String(v));
    }
    const botUser = pickFittingBot(botUsers, analysis, voted, rosterByEmail);
    if (!botUser) continue;

    const idx = Math.floor(Math.random() * options.length);
    options[idx].votes = [...(options[idx].votes || []), botUser._id];

    // meta is a Mixed path, so the change has to be flagged explicitly or
    // Mongoose will not persist it — same as votePoll in the controller.
    const doc = await UnifiedContent.findById(item._id);
    if (!doc) continue;
    doc.meta.options = options;
    doc.markModified("meta");
    await doc.save();

    return { kind: "vote", source: "local", topic: analysis.topic, itemId: item._id };
  }
  return null;
}

/** One reshare, at most once per item across the whole roster. */
async function actReshare(candidates, botUsers, rosterByEmail, family) {
  const usable = candidates.filter(
    ({ item, analysis }) => analysis.engageable && !item.repostOf
  );
  if (!usable.length) return null;

  const botIds = botUsers.map((u) => u._id);

  for (const { item, analysis } of shuffled(usable)) {
    // Reshare spam is the most visible kind, so this is checked against the
    // database rather than the in-memory candidate list.
    const existing = await UnifiedContent.countDocuments({
      repostOf: item._id,
      author: { $in: botIds },
    });
    if (existing >= MAX_BOT_RESHARES_PER_ITEM) continue;

    const botUser = pickFittingBot(
      botUsers,
      analysis,
      new Set([String(item.author)]),
      rosterByEmail
    );
    if (!botUser) continue;

    await UnifiedContent.create({
      type: item.type === "poll" ? "news" : item.type,
      family: family._id,
      author: botUser._id,
      visibility: "public",
      body: item.body || item.title || "",
      repostOf: item._id,
      originalAuthor: item.author,
      originFamily: item.family || null,
      meta: {
        generatedByBot: true,
        botPersona:
          rosterByEmail.get(botUser.email)?.persona || botUser.botPersona || "news",
        generationSource: "reshare",
      },
    });
    return { kind: "reshare", source: "local", topic: analysis.topic, itemId: item._id };
  }
  return null;
}

/* ──────────────────────────── bot families ───────────────────────────── */

/**
 * Small Nigerian family circles among the bots themselves, so family
 * surfaces aren't empty and bots have somewhere to share from. Each is a
 * fixed membership drawn from the roster by handle, which keeps seeding
 * idempotent and keeps the groupings coherent (the food bots together, the
 * sports bots together) rather than random.
 */
const BOT_FAMILIES = [
  {
    name: "The Okafor Family",
    type: "Nuclear Family",
    description: "Lagos born and raised. Everybody is doing well, thank you.",
    handles: ["chidinma.okafor", "obinna.chukwu", "amaka.obi"],
  },
  {
    name: "Naija Football Room",
    type: "Community",
    description: "Super Eagles, the league, and the arguments in between.",
    handles: ["emeka.nwachukwu", "tega.mukoro", "aisha.mohammed", "kelechi.udo"],
  },
  {
    name: "The Seiyefa Compound",
    type: "Extended Family",
    description: "Yenagoa side of the family. Owambe planning happens here.",
    handles: ["ebiere.seiyefa", "yemi.ogundipe", "adunni.williams", "omajuwa.tsenuoghade"],
  },
  {
    name: "Kitchen Committee",
    type: "Community",
    description: "What we're cooking and who did it better.",
    handles: ["halima.yusuf", "chioma.anyanwu", "preye.ebiowei"],
  },
  {
    name: "Faith & Family Circle",
    type: "Religious Group",
    description: "Encouragement, prayer, and checking on each other.",
    handles: ["samuel.oyelaran", "fatima.abubakar", "peace.audu", "grace.etim"],
  },
];

/**
 * Creates the bot families and their memberships. Idempotent: matched on
 * family name, so a re-run refreshes membership instead of duplicating.
 */
async function seedBotFamilies(idByEmail) {
  const created = [];
  for (const spec of BOT_FAMILIES) {
    const memberIds = spec.handles
      .map((h) => idByEmail.get(`${h}@${BOT_EMAIL_DOMAIN}`))
      .filter(Boolean);
    if (memberIds.length < 2) continue;

    let family = await Family.findOne({ familyName: spec.name });
    if (!family) {
      family = await Family.create({
        familyName: spec.name,
        familyType: spec.type,
        description: spec.description,
        // First member is the owner, which is the role the app expects.
        owner: [memberIds[0]],
        members: memberIds,
        inviteCode: `BOTF-${Math.random().toString(36).slice(2, 8).toUpperCase()}`,
      });
      created.push(spec.name);
    } else {
      await Family.updateOne(
        { _id: family._id },
        { $addToSet: { members: { $each: memberIds } } }
      );
    }
  }
  return created;
}

/**
 * A bot shares an update into one of its own families. Respects membership:
 * the author is always picked from that family's own members, and the post
 * is family-visible rather than public, so family privacy rules are the
 * same ones a human post would follow.
 */
async function actFamilyShare(botUsers, rosterByEmail) {
  const names = BOT_FAMILIES.map((f) => f.name);
  const families = await Family.find({ familyName: { $in: names } }).select(
    "_id familyName members"
  );
  if (!families.length) return null;

  const byId = new Map(botUsers.map((u) => [String(u._id), u]));
  const family = pick(families);
  const memberBots = (family.members || [])
    .map((m) => byId.get(String(m)))
    .filter(Boolean);
  if (!memberBots.length) return null;

  const botUser = pick(memberBots);
  const profile = rosterByEmail.get(botUser.email);
  const persona = profile?.persona || botUser.botPersona || "news";
  const text = pick(profile?.fallbacks || ["Checking in on everybody today."]);

  await UnifiedContent.create({
    type: "family_post",
    family: family._id,
    author: botUser._id,
    // Family visibility, not public — a family share that leaked to the
    // public feed would break the membership rules it is meant to respect.
    visibility: "family",
    body: text,
    meta: {
      generatedByBot: true,
      botPersona: persona,
      generationSource: "family_share",
      contentType: "Family Update",
    },
  });

  return { kind: "familyShare", source: "local", family: family.familyName };
}

/**
 * Adds ONE bot comment to a SPECIFIC post — the unit of an admin comment
 * campaign.
 *
 * Goes through the same `actComment` path as everything else by handing it
 * a one-item candidate pool, so topic matching, persona fit, the per-bot
 * cap, feed-wide deduplication and the humanize pass all apply unchanged.
 * The only thing bypassed is the per-item engagement TARGET: an admin
 * asking for 80 comments on a post has overridden that judgement
 * deliberately.
 */
async function commentOnSpecificPost(contentId, ctx, opts = {}) {
  const item = await UnifiedContent.findById(contentId).select(
    "_id type title body meta comments reactions author repostOf family createdAt"
  );
  if (!item) return { error: "post not found" };

  const analysis = analyzeItem(item);
  if (!analysis.engageable) {
    return { skipped: true, reason: "topic not suitable for bot engagement" };
  }

  // Report the pacing reason precisely rather than letting it fall through
  // to the generic "no eligible bot" below — an admin watching a campaign
  // stall needs to know it is the 5-minute floor, not a broken roster.
  const gapMs = opts.fastMode ? 0 : BotPostPacing.MIN_GAP_MS;
  if (gapMs) {
    const waitMs = BotPostPacing.msUntilPostEligible(item.createdAt, { gapMs });
    if (waitMs > 0) {
      return {
        skipped: true,
        pacing: true,
        waitMs,
        reason: `post is too new — bots may comment in ${Math.ceil(waitMs / 1000)}s`,
      };
    }
  }

  // A one-item pool. actComment's own hourly and per-bot limits still
  // apply; the campaign's pacing is what keeps it under them.
  const pool = [{ item, analysis, isHumanAuthored: true }];
  const result = await actComment(
    pool,
    ctx.botUsers,
    ctx.rosterByEmail,
    ctx.settings,
    { ignoreItemTarget: true, fastMode: !!opts.fastMode }
  );
  if (result) return result;

  // Distinguish "the gap hasn't elapsed" from "nothing to say".
  if (gapMs) {
    const row = await BotPostPacing.findOne({ post: item._id }).select(
      "lastCommentAt"
    );
    const last = row?.lastCommentAt
      ? new Date(row.lastCommentAt).getTime()
      : 0;
    const waitMs = last ? Math.max(0, last + gapMs - Date.now()) : 0;
    if (waitMs > 0) {
      return {
        skipped: true,
        pacing: true,
        waitMs,
        reason: `last bot comment on this post was under 5 minutes ago — next in ${Math.ceil(
          waitMs / 1000
        )}s`,
      };
    }
  }
  return { skipped: true, reason: "no eligible bot or duplicate" };
}

/* ───────────────────── single action (shared code path) ───────────────── */

/**
 * Builds the context a single bot action needs: the bot family, the bot
 * accounts, the roster lookup and the current candidate pool.
 *
 * Shared by the scheduler and the admin test runner so both go through
 * exactly the same logic — topic matching, duplicate guards, reaction
 * limits and the humanize pass all apply identically in a test run.
 */
async function buildActionContext() {
  const settings = await BotSettings.getSettings();
  // Apply the admin's post-spacing choice; re-read every time so a change
  // takes effect on the next tick without a restart.
  const preset = BotSettings.POST_SPACING_PRESETS?.[settings.postSpacing];
  pacing.setPostSpacing(preset || null);
  const family = await Family.findOne({ familyName: BOT_FAMILY_NAME });
  if (!family) return { error: "bots not seeded yet" };

  const botUsers = await User.find({ isBot: true }).select(
    "_id email botPersona"
  );
  if (!botUsers.length) return { error: "no bot accounts" };

  const roster = fullRoster();
  return {
    settings,
    family,
    botUsers,
    rosterByEmail: new Map(roster.map((b) => [b.email, b])),
    idByEmail: new Map(botUsers.map((u) => [u.email, u._id])),
    candidates: await engagementCandidates(),
  };
}

/** Every action type the test runner can be asked for. */
const ACTION_TYPES = [
  "post",
  "news",
  "poll",
  "comment",
  "react",
  "vote",
  "reshare",
  "familyShare",
];

/**
 * Performs exactly ONE action and returns its result (or null when there
 * was nothing eligible to act on — a skip, not an error).
 */
async function performAction(action, ctx, opts = {}) {
  const { settings, family, botUsers, rosterByEmail, idByEmail } = ctx;
  const pool = ctx.candidates || [];

  // Global pacing floor. Enforced HERE rather than in each caller, so the
  // scheduler, the admin test runner and campaigns are all bound by it —
  // a 100-item test run paces itself exactly like normal activity.
  if (!opts.ignorePacing && !pacing.isDue(action)) {
    return {
      paced: true,
      kind: action,
      waitMs: pacing.msUntilDue(action),
    };
  }

  let result = null;
  if (action === "post" || action === "news") {
    const made = await createBotPosts(1, idByEmail, family, rosterByEmail, settings);
    result = made.length
      ? { kind: action, source: made[0].source, persona: made[0].persona }
      : null;
  } else if (action === "poll") {
    const made = await createBotPoll(idByEmail, family, rosterByEmail, settings);
    result = made ? { kind: "poll", source: made.source, persona: made.persona } : null;
  } else if (action === "comment") {
    // `fastMode` comes from the admin test runner only. `ignorePacing`
    // already means "this is a deliberate admin test", so it carries the
    // same intent through to the per-post floor.
    result = await actComment(pool, botUsers, rosterByEmail, settings, {
      fastMode: !!(opts.fastMode || opts.ignorePostGap),
    });
  } else if (action === "react") {
    result = await actReact(pool, botUsers, rosterByEmail);
  } else if (action === "vote") {
    result = await actVote(pool, botUsers, rosterByEmail);
  } else if (action === "reshare") {
    result = await actReshare(pool, botUsers, rosterByEmail, family);
  } else if (action === "familyShare") {
    result = await actFamilyShare(botUsers, rosterByEmail);
  }

  // Only a real action starts a cooldown. A skip must not throttle the
  // next attempt, or a quiet feed would slow itself down indefinitely.
  if (result) pacing.markPerformed(action);
  return result;
}

/* ────────────────────────────────── run ───────────────────────────────── */

/**
 * One generation tick. Returns a summary; never throws.
 */
async function runBotCycle({ force = false, actionBudget = null } = {}) {
  try {
    const settings = await BotSettings.getSettings();
    if (!settings.useBots && !force) {
      return { skipped: true, reason: "bots disabled" };
    }

    const family = await Family.findOne({ familyName: BOT_FAMILY_NAME });
    if (!family) return { skipped: true, reason: "bots not seeded yet" };

    const botUsers = await User.find({ isBot: true }).select(
      "_id email botPersona"
    );
    if (!botUsers.length) return { skipped: true, reason: "no bot accounts" };

    const roster = fullRoster();
    const rosterByEmail = new Map(roster.map((b) => [b.email, b]));
    const idByEmail = new Map(botUsers.map((u) => [u.email, u._id]));

    // How many units of activity this tick may perform. The cron passes a
    // budget derived from the frequency mode; a manual run does one of each
    // creative action so an admin pressing "Run now" sees something.
    const budget = Math.max(1, actionBudget ?? 3);

    const tally = {
      post: 0, news: 0, poll: 0, comment: 0, react: 0, vote: 0,
      reshare: 0, familyShare: 0,
    };
    let openaiCount = 0;
    let fallbackCount = 0;

    // Candidates are fetched once and reused: re-querying per action would
    // multiply the database load by the action budget, which at x100 is
    // exactly the spike this design exists to avoid.
    let candidates = await engagementCandidates();

    // Items already acted on during THIS tick. With a budget of several
    // actions, nothing stops them all landing on the same hot post unless
    // we exclude it — that is exactly the burst this guard prevents.
    const touchedThisTick = new Map();
    const untouched = () =>
      candidates.filter(
        ({ item }) =>
          (touchedThisTick.get(String(item._id)) || 0) <
          MAX_ACTIONS_PER_ITEM_PER_TICK
      );
    const markTouched = (id) => {
      const k = String(id);
      touchedThisTick.set(k, (touchedThisTick.get(k) || 0) + 1);
    };

    for (let i = 0; i < budget; i++) {
      // Only consider action types whose pacing floor has elapsed —
      // otherwise the tick burns its whole budget on paced-out attempts.
      const availableTypes = pacing.dueActions(ACTION_WEIGHTS.map(([a]) => a));
      if (!availableTypes.length) break;
      const action = weightedAction(availableTypes);
      if (!action) break;
      let result = null;

      if (action === "post" || action === "news") {
        const made = await createBotPosts(
          1,
          idByEmail,
          family,
          rosterByEmail,
          settings
        );
        if (made.length) {
          tally[action] += made.length;
          made.forEach((m) =>
            m.source === "fallback" ? fallbackCount++ : openaiCount++
          );
          result = { kind: action };
        }
      } else if (action === "poll") {
        const made = await createBotPoll(
          idByEmail,
          family,
          rosterByEmail,
          settings
        );
        if (made) {
          tally.poll += 1;
          made.source === "fallback" ? fallbackCount++ : openaiCount++;
          result = { kind: "poll" };
        }
      } else if (action === "comment") {
        result = await actComment(untouched(), botUsers, rosterByEmail, settings);
        if (result)
          result.source === "fallback" ? fallbackCount++ : openaiCount++;
      } else if (action === "react") {
        result = await actReact(untouched(), botUsers, rosterByEmail);
      } else if (action === "vote") {
        result = await actVote(untouched(), botUsers, rosterByEmail);
      } else if (action === "reshare") {
        result = await actReshare(untouched(), botUsers, rosterByEmail, family);
      } else if (action === "familyShare") {
        result = await actFamilyShare(botUsers, rosterByEmail);
      }

      if (result && tally[result.kind] !== undefined && !["post", "news", "poll"].includes(result.kind)) {
        tally[result.kind] += 1;
      }

      // Anything that changed the candidate pool's comment/reaction counts
      // means the cached copy is stale for the next iteration.
      if (result && result.itemId) markTouched(result.itemId);

      if (result && ["comment", "react", "vote", "reshare"].includes(result.kind)) {
        candidates = await engagementCandidates();
      }
    }

    const ranked = await refreshTrendRanks();

    const totalActions = Object.values(tally).reduce((a, b) => a + b, 0);
    const now = new Date();
    await BotSettings.updateOne(
      { key: "global" },
      {
        $set: {
          lastRunAt: now,
          lastActiveAt: totalActions > 0 ? now : settings.lastActiveAt,
        },
        $inc: {
          "stats.postsCreated": tally.post + tally.news + tally.poll,
          "stats.commentsCreated": tally.comment,
          "stats.reactionsCreated": tally.react,
          "stats.votesCast": tally.vote,
          "stats.resharesCreated": tally.reshare,
          "stats.openaiCalls": openaiCount,
          "stats.fallbacksUsed": fallbackCount,
        },
      }
    );

    console.log(
      `[botEngine] run complete — budget ${budget}, actions ${totalActions}: ` +
        Object.entries(tally)
          .filter(([, n]) => n > 0)
          .map(([k, n]) => `${n} ${k}`)
          .join(", ") +
        ` | ${ranked} trends ranked`
    );

    return { ...tally, totalActions, ranked, openai: openaiCount, fallback: fallbackCount };
  } catch (err) {
    console.error("[botEngine] run failed:", err);
    return { error: err?.message || "run failed" };
  }
}

/* ──────────────── delete bot accounts, keep their content ─────────────── */

/**
 * Freezes each bot's identity onto every item they authored, so the content
 * still shows the right name and avatar once the account is gone.
 *
 * Done as a separate, re-runnable step before any deletion: if the delete
 * fails halfway, the snapshots are harmless (a live account always takes
 * precedence over its snapshot — see the hydration hook on UnifiedContent).
 */
async function snapshotBotAuthorship() {
  const bots = await User.find({ isBot: true }).select(
    "_id firstName lastName profilePicture avatarConfig verificationStatus verificationBadgeVisible"
  );
  if (!bots.length) return { posts: 0, comments: 0 };

  let posts = 0;
  let comments = 0;

  for (const bot of bots) {
    const snap = {
      _id: bot._id,
      firstName: bot.firstName || "",
      lastName: bot.lastName || "",
      profilePicture: bot.profilePicture || null,
      // Lean copy: a Mongoose subdocument would carry its own machinery
      // into a Mixed field.
      avatarConfig: bot.avatarConfig
        ? JSON.parse(JSON.stringify(bot.avatarConfig))
        : null,
      isBot: true,
      verificationStatus: bot.verificationStatus || null,
      verificationBadgeVisible: Boolean(bot.verificationBadgeVisible),
      capturedAt: new Date(),
    };

    const postRes = await UnifiedContent.updateMany(
      { author: bot._id },
      { $set: { authorSnapshot: snap } }
    );
    posts += postRes.modifiedCount || 0;

    // Positional-all with arrayFilters: stamps every comment by this bot
    // across every document in one statement.
    const commentRes = await UnifiedContent.updateMany(
      { "comments.author": bot._id },
      { $set: { "comments.$[c].authorSnapshot": snap } },
      { arrayFilters: [{ "c.author": bot._id }] }
    );
    comments += commentRes.modifiedCount || 0;
  }

  return { posts, comments };
}

/**
 * Deletes the bot ACCOUNTS while deliberately keeping everything they made:
 * posts, news, polls, comments, reactions, votes, reshares and family items
 * all stay exactly where they are, still attributed.
 *
 * This is the opposite of `purgeBotsIfExpired`, which removes the content
 * too. Both are kept because they answer different questions: "stop the
 * bots but keep the feed" versus "remove every trace".
 */
async function deleteBotAccountsOnly() {
  try {
    const snapshot = await snapshotBotAuthorship();

    const bots = await User.find({ isBot: true }).select("_id");
    const botIds = bots.map((b) => b._id);
    if (!botIds.length) {
      return { skipped: true, reason: "no bot accounts to delete" };
    }

    // Bots are removed from family membership lists so no family carries a
    // reference to an account that no longer exists.
    await Family.updateMany(
      { members: { $in: botIds } },
      { $pull: { members: { $in: botIds }, owner: { $in: botIds } } }
    );

    // A bot-only family would be left ownerless and empty, so those go.
    const botFamilyNames = [BOT_FAMILY_NAME, ...BOT_FAMILIES.map((f) => f.name)];
    await Family.deleteMany({
      familyName: { $in: botFamilyNames },
      $or: [{ members: { $size: 0 } }, { members: { $exists: false } }],
    });

    const userRes = await User.deleteMany({ _id: { $in: botIds } });

    // Bots are off, but the content stays — so the 30-day content purge
    // clock is NOT started here. Turning the toggle off does that, and
    // doing it here would quietly delete the content we just preserved.
    await BotSettings.updateOne(
      { key: "global" },
      { $set: { useBots: false, seededAt: null } }
    );

    const summary = {
      accountsDeleted: userRes.deletedCount || 0,
      postsPreserved: snapshot.posts,
      commentDocsPreserved: snapshot.comments,
      contentDeleted: 0,
    };
    console.log("[botEngine] bot accounts deleted, content kept:", summary);
    return summary;
  } catch (err) {
    console.error("[botEngine] delete-accounts-only failed:", err);
    return { error: err?.message || "delete failed" };
  }
}

/* ────────────────────────────────── purge ─────────────────────────────── */

/**
 * Deletes every bot account and everything they created, once bots have been
 * switched off for PURGE_AFTER_DAYS. Idempotent and safe to run on a
 * schedule: it does nothing at all while bots are enabled or within the
 * window.
 */
async function purgeBotsIfExpired({ force = false } = {}) {
  try {
    const settings = await BotSettings.getSettings();

    if (!force) {
      if (settings.useBots) return { skipped: true, reason: "bots enabled" };
      if (!settings.botsDisabledAt) {
        return { skipped: true, reason: "no disabled timestamp" };
      }
      const elapsedDays =
        (Date.now() - new Date(settings.botsDisabledAt).getTime()) /
        (24 * 60 * 60 * 1000);
      if (elapsedDays < PURGE_AFTER_DAYS) {
        return {
          skipped: true,
          reason: `only ${elapsedDays.toFixed(1)} of ${PURGE_AFTER_DAYS} days elapsed`,
        };
      }
    }

    const bots = await User.find({ isBot: true }).select("_id");
    const botIds = bots.map((b) => b._id);

    // Posts authored by bots.
    const postRes = await UnifiedContent.deleteMany({
      $or: [{ author: { $in: botIds } }, { "meta.generatedByBot": true }],
    });

    // Comments and reactions bots left on OTHER people's posts: pulled out of
    // the surviving documents rather than deleting those documents.
    const commentRes = await UnifiedContent.updateMany(
      {
        $or: [
          { "comments.author": { $in: botIds } },
          { "reactions.user": { $in: botIds } },
        ],
      },
      {
        $pull: {
          comments: { author: { $in: botIds } },
          reactions: { user: { $in: botIds } },
        },
      }
    );

    const trendRes = await Trend.deleteMany({ createdByBot: true });

    // The bot family, then the accounts themselves.
    await Family.deleteOne({ familyName: BOT_FAMILY_NAME });
    const userRes = await User.deleteMany({ _id: { $in: botIds } });

    await BotSettings.updateOne(
      { key: "global" },
      {
        $set: {
          lastPurgeAt: new Date(),
          botsDisabledAt: null,
          seededAt: null,
        },
      }
    );

    const summary = {
      accountsDeleted: userRes.deletedCount || 0,
      postsDeleted: postRes.deletedCount || 0,
      documentsCleaned: commentRes.modifiedCount || 0,
      trendsDeleted: trendRes.deletedCount || 0,
    };
    console.log("[botEngine] purge complete:", summary);
    return summary;
  } catch (err) {
    console.error("[botEngine] purge failed:", err);
    return { error: err?.message || "purge failed" };
  }
}

module.exports = {
  BOT_FAMILY_NAME,
  PURGE_AFTER_DAYS,
  MAX_TRENDS,
  seedBots,
  generatePosts,
  createBotPosts,
  createBotPoll,
  runBotCycle,
  purgeBotsIfExpired,
  buildActionContext,
  performAction,
  commentOnSpecificPost,
  ACTION_TYPES,
  engagementCandidates,
  deleteBotAccountsOnly,
  snapshotBotAuthorship,
  seedBotFamilies,
  actFamilyShare,
  BOT_FAMILIES,
  recordHashtags,
  refreshTrendRanks,
  extractHashtags,
  isBotEmail,
};
