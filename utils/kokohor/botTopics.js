/**
 * Topic classification and tone matching for bot engagement.
 *
 * The problem this solves: a bot with a SportyBet persona commenting on a
 * politics post, or a prayer bot replying to a football joke, reads as
 * obviously automated and is the fastest way to make the feed feel fake. So
 * before a bot comments on or reacts to anything, the item's actual text is
 * classified, and only bots whose persona fits that topic are allowed near
 * it.
 *
 * This runs BEFORE any OpenAI call and independently of it, which matters:
 * when OpenAI is unavailable the fallback line still has to be on-topic, and
 * a classifier that only existed inside the prompt would give us nothing.
 */

/**
 * Keyword signals per topic. Deliberately plain substring matching on a
 * lowercased string — a model call per item would cost far more than it is
 * worth for something whose job is only to veto obvious mismatches.
 *
 * Order matters only in that every topic is scored and the best wins;
 * `serious` is tracked separately because it governs TONE, not subject.
 */
const TOPIC_SIGNALS = {
  politics: [
    "government", "senate", "governor", "president", "election", "minister",
    "policy", "budget", "parliament", "bill", "reform", "assembly", "inec",
    "campaign", "ballot", "tax", "subsidy", "naira", "economy", "inflation",
    "fuel price", "corruption", "lawmaker", "court", "ruling", "protest",
  ],
  sports: [
    "football", "soccer", "match", "goal", "striker", "keeper", "penalty",
    "super eagles", "premier league", "champions league", "arsenal",
    "chelsea", "liverpool", "man u", "united", "city", "madrid", "barca",
    "afcon", "nff", "coach", "squad", "fixture", "kick off", "kickoff",
    "half time", "offside", "var", "transfer", "d'tigers", "d'tigress",
    "falcons", "athletics", "basketball", "bet", "odds", "slip", "sportybet",
  ],
  music: [
    "afrobeats", "song", "album", "single", "ep", "track", "beat", "producer",
    "studio", "verse", "chorus", "playlist", "concert", "tour", "amapiano",
    "alte", "alté", "dj", "mix", "vocals", "lyrics", "streaming", "chart",
  ],
  nollywood: [
    "nollywood", "movie", "film", "cinema", "series", "episode", "season",
    "actor", "actress", "director", "screenplay", "plot", "cast", "trailer",
    "netflix", "showmax", "premiere",
  ],
  food: [
    "jollof", "egusi", "suya", "garri", "amala", "eba", "fufu", "pounded yam",
    "soup", "stew", "pepper", "rice", "beans", "plantain", "dodo", "moi moi",
    "akara", "pap", "tuwo", "miyan", "masa", "kuka", "ofe", "oha", "afang",
    "banga", "cook", "recipe", "kitchen", "eat", "hungry", "food", "chop",
    "restaurant", "small chops", "puff puff", "zobo", "kunu",
  ],
  culture: [
    "igbo", "yoruba", "hausa", "ijaw", "izon", "itsekiri", "urhobo", "isoko",
    "efik", "ibibio", "tiv", "delta", "bayelsa", "warri", "niger delta",
    "creek", "riverine", "masquerade", "new yam", "ofala", "ekpe", "ohworu",
    "proverb", "heritage", "tradition", "ancestor",
    "language", "dialect", "naming", "oriki", "aso-oke", "aso ebi", "village",
    "hometown", "custom", "elders", "lineage", "history", "masquerade",
  ],
  faith: [
    "god", "lord", "jesus", "allah", "amen", "prayer", "pray", "blessing",
    "grace", "faith", "church", "mosque", "worship", "psalm", "sabr",
    "gratitude", "thankful", "testimony", "mercy", "bless",
  ],
  relationships: [
    "marriage", "wedding", "husband", "wife", "boyfriend", "girlfriend",
    "dating", "relationship", "love", "partner", "proposal", "engaged",
    "in-law", "family", "sibling", "parents", "mother", "father", "children",
    "divorce", "breakup", "crush",
  ],
  comedy: [
    "😂", "🤣", "lol", "lmao", "joke", "funny", "laughing", "wahala",
    "omo", "na so", "abeg", "e be like", "we move", "scatter", "cruise",
  ],
  news: [
    "report", "announced", "confirmed", "according to", "breaking",
    "statement", "update", "today", "yesterday", "sources say", "official",
  ],
};

/**
 * Words that make an item SERIOUS regardless of its topic. A joking reaction
 * on any of these is the worst failure mode available to us, so the match is
 * intentionally broad and the consequence is conservative: supportive
 * reactions only, and comedy/banter personas are kept away entirely.
 */
const SERIOUS_SIGNALS = [
  "died", "death", "dead", "passed away", "funeral", "burial", "rip",
  "accident", "crash", "killed", "victim", "injured", "hospital",
  "sick", "illness", "surgery", "cancer", "grief", "mourning", "condolence",
  "attack", "violence", "kidnap", "flood", "fire", "disaster", "collapse",
  "lost my", "lost her", "lost his", "tragedy", "emergency", "missing",
  "sympathy", "bereaved", "memorial", "tribute",
];

/** Topics no bot should engage with at all. */
const NO_ENGAGE_TOPICS = ["politics"];

/**
 * Which personas may engage with which topic. A persona not listed for a
 * topic is simply not eligible — that is the whole mismatch guard.
 */
const PERSONA_TOPIC_FIT = {
  news: ["news", "culture"],
  politics: [], // nobody — see NO_ENGAGE_TOPICS
  sports: ["sports", "comedy"],
  music: ["music", "comedy", "nollywood"],
  nollywood: ["nollywood", "music", "comedy"],
  food: ["food", "comedy", "culture"],
  culture: ["culture", "faith", "news"],
  faith: ["faith", "relationships"],
  relationships: ["relationships", "comedy", "faith"],
  comedy: ["comedy", "relationships", "food", "sports"],
  general: ["news", "comedy", "culture", "relationships"],
};

/**
 * Reaction sets by tone. Every value is one of UnifiedContent's
 * REACTION_TYPES: like, haha, love, support, sad, wow.
 */
const REACTIONS_BY_TOPIC = {
  serious: ["support", "sad", "like"],
  news: ["like", "wow", "support"],
  politics: ["like"],
  sports: ["like", "wow", "haha", "love"],
  music: ["love", "like", "wow"],
  nollywood: ["love", "haha", "like", "wow"],
  food: ["love", "like", "haha"],
  culture: ["love", "like", "support"],
  faith: ["love", "support", "like"],
  relationships: ["love", "haha", "like", "support"],
  comedy: ["haha", "love", "like"],
  general: ["like", "love"],
};

/**
 * Tribal / regional weighting for culture and heritage content.
 *
 * Nigerian social feeds — and the training data behind most models —
 * over-represent Yoruba and Lagos perspectives. Left alone, a prompt asking
 * for "Nigerian culture" returns Yoruba material most of the time. These
 * weights tilt selection toward Ijaw, Itsekiri, Urhobo and Igbo voices so
 * South-South and South-East perspectives actually appear, while still
 * leaving room for the rest of the country.
 *
 * Weights are relative, not percentages.
 */
const TRIBE_WEIGHTS = {
  Igbo: 26,
  Ijaw: 22,
  Urhobo: 20,
  Itsekiri: 16,
  Efik: 6,
  "Middle Belt": 4,
  Hausa: 4,
  Yoruba: 2,
};

/** Culture cues per tribe, fed to the generator so prompts aren't generic. */
const TRIBE_CONTEXT = {
  Ijaw: "Ijaw heritage from Bayelsa/Rivers — the creeks, fishing life, Izon language, masquerade and boat regattas",
  Itsekiri: "Itsekiri heritage from Warri — the Olu's palace traditions, Itsekiri language, riverine trade history",
  Urhobo: "Urhobo heritage from Delta — Urhobo language, Ughievwen and Agbarho communities, Ohworu festival, banga and starch",
  Igbo: "Igbo heritage from the South-East — Igbo language and proverbs, new yam festival, Ofala, kola nut tradition, umunna",
  Efik: "Efik heritage from Calabar — Ekpe society, Efik language, the Calabar carnival",
  "Middle Belt": "Middle Belt heritage from Plateau/Benue — Tiv and Berom traditions, local languages",
  Hausa: "Northern heritage — Hausa language, Durbar, Kano traditions",
  Yoruba: "Yoruba heritage from the South-West — Yoruba language, oriki, aso-oke",
};

/**
 * Picks a tribe for culture content using the weights above. Used when a
 * bot's own tribe doesn't determine the angle (trend topics, open culture
 * prompts) so the feed doesn't default to the same perspective every time.
 */
function weightedTribe() {
  const entries = Object.entries(TRIBE_WEIGHTS);
  const total = entries.reduce((sum, [, w]) => sum + w, 0);
  let roll = Math.random() * total;
  for (const [tribe, w] of entries) {
    roll -= w;
    if (roll <= 0) return tribe;
  }
  return "Igbo";
}

function tribeContext(tribe) {
  return TRIBE_CONTEXT[tribe] || TRIBE_CONTEXT.Igbo;
}

function textOf(item) {
  if (!item) return "";
  const parts = [item.title, item.body];
  // A poll's options carry most of its meaning, so they count as content.
  const options = item?.meta?.options;
  if (Array.isArray(options)) {
    parts.push(options.map((o) => (typeof o === "string" ? o : o?.text)).join(" "));
  }
  if (item?.meta?.contentType) parts.push(item.meta.contentType);
  if (item?.meta?.botPersona) parts.push(item.meta.botPersona);
  return parts.filter(Boolean).join(" ").toLowerCase();
}

/** True when the item is about something nobody should be flippant about. */
function isSerious(item) {
  const text = textOf(item);
  // Whole-word matching: substring matching had "firewood" triggering on
  // "fire" and flagging a jollof recipe as a bereavement.
  return SERIOUS_SIGNALS.some((w) => {
    const escaped = w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`\\b${escaped}\\b`).test(text);
  });
}

/**
 * Best-guess topic for an item, read from its own text. Returns "general"
 * when nothing scores — which is a real answer, not a failure: a generic
 * item gets generic treatment rather than a confident wrong label.
 */
function classifyTopic(item) {
  const text = textOf(item);
  if (!text.trim()) return "general";

  let best = "general";
  let bestScore = 0;
  for (const [topic, words] of Object.entries(TOPIC_SIGNALS)) {
    let score = 0;
    for (const w of words) {
      if (text.includes(w)) score += w.includes(" ") ? 2 : 1; // phrases count double
    }
    if (score > bestScore) {
      bestScore = score;
      best = topic;
    }
  }
  // One stray keyword is noise, not a topic.
  return bestScore >= 2 ? best : "general";
}

/** Full read of an item: topic, seriousness, and whether bots may engage. */
function analyzeItem(item) {
  const topic = classifyTopic(item);
  const serious = isSerious(item);
  return {
    topic,
    serious,
    engageable: !NO_ENGAGE_TOPICS.includes(topic),
  };
}

/** Can this persona credibly speak on this item? */
const SUPPORTIVE_PERSONAS = ["faith", "relationships", "culture", "news"];

function personaFits(persona, analysis) {
  if (!analysis.engageable) return false;

  // A serious item is handled by tone, not subject. Condolences come from
  // the supportive personas whatever the text happened to classify as —
  // topic-based fit would have locked faith out of a bereavement post.
  if (analysis.serious) return SUPPORTIVE_PERSONAS.includes(persona);

  const allowed = PERSONA_TOPIC_FIT[analysis.topic] || PERSONA_TOPIC_FIT.general;
  // hottakes is allowed anywhere its topic list allows comedy — it is the
  // same register — but never on serious items (caught above).
  if (persona === "hottakes") {
    return allowed.includes("comedy") || analysis.topic === "general";
  }
  return allowed.includes(persona);
}

/** A reaction that matches the item's mood, not just a random one. */
function reactionFor(analysis) {
  const pool = analysis.serious
    ? REACTIONS_BY_TOPIC.serious
    : REACTIONS_BY_TOPIC[analysis.topic] || REACTIONS_BY_TOPIC.general;
  return pool[Math.floor(Math.random() * pool.length)];
}

/**
 * Last line of defence on a generated comment: rejects anything that drifted
 * into another topic's vocabulary, so a bad completion falls back to an
 * on-topic canned line instead of shipping a non-sequitur.
 */
function commentMatchesTopic(comment, analysis) {
  const text = String(comment || "").toLowerCase();
  if (!text.trim()) return false;

  // Never allow betting or political talk to leak onto an unrelated item.
  const bettingWords = ["bet", "odds", "slip", "sportybet", "gamble", "stake"];
  if (
    analysis.topic !== "sports" &&
    bettingWords.some((w) => new RegExp(`\\b${w}`).test(text))
  ) {
    return false;
  }
  const politicalWords = ["government", "senate", "election", "president", "politician"];
  if (
    analysis.topic !== "politics" &&
    analysis.topic !== "news" &&
    politicalWords.some((w) => text.includes(w))
  ) {
    return false;
  }
  // On a serious item, reject anything that reads as a joke.
  if (analysis.serious && /😂|🤣|lol|lmao|haha/.test(text)) return false;

  return true;
}

module.exports = {
  TOPIC_SIGNALS,
  TRIBE_WEIGHTS,
  TRIBE_CONTEXT,
  weightedTribe,
  tribeContext,
  SERIOUS_SIGNALS,
  NO_ENGAGE_TOPICS,
  PERSONA_TOPIC_FIT,
  REACTIONS_BY_TOPIC,
  textOf,
  isSerious,
  classifyTopic,
  analyzeItem,
  personaFits,
  reactionFor,
  commentMatchesTopic,
};
