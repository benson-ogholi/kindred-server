/**
 * Educative content for the automated accounts.
 *
 * The automated ("bot") accounts used to post one-line banter. They now post
 * short lessons in five categories — finance, wealth creation, leadership,
 * health and relationships — in one fixed, readable shape:
 *
 *   title:  <emoji> <Title>
 *   body:
 *   opening sentence
 *
 *   two or three more sentences, as a paragraph
 *
 *   one action to try
 *
 *   #Hashtag
 *   Kokohor Bot · <disclaimer>
 *
 * Two rules that matter:
 *
 * 1. Every lesson is general education. Nothing here names a product, a
 *    return, a dose or a diagnosis, and the AI prompt forbids the same. The
 *    footer says so on the post itself.
 *
 * 2. The footer is the attribution. A reader can always tell the post came
 *    from a Kokohor bot and not from a private person
 *    giving personal advice. `meta` carries the same facts for the client.
 */

const ATTRIBUTION = "Kokohor Bot";

const CATEGORIES = {
  finance: {
    label: "Finance",
    emoji: "💰",
    hashtag: "#MoneyMatters",
    disclaimer: "General education, not personal financial advice.",
    brief:
      "personal finance basics: budgeting, saving, emergency funds, debt, avoiding scams, tracking spending, family money conversations",
  },
  wealth: {
    label: "Wealth Creation",
    emoji: "📈",
    hashtag: "#WealthBuilding",
    disclaimer: "General education, not investment advice.",
    brief:
      "long-term wealth building: skills and income growth, small business discipline, diversification, compounding, asset ownership, cooperative saving, generational planning",
  },
  leadership: {
    label: "Leadership",
    emoji: "🧭",
    hashtag: "#Leadership",
    disclaimer: "General education.",
    brief:
      "practical leadership at home, at work and in the community: listening, delegation, accountability, decision making, mentoring, handling conflict",
  },
  health: {
    label: "Health",
    emoji: "🩺",
    hashtag: "#HealthyLiving",
    disclaimer:
      "General education, not medical advice — see a qualified health worker about your own situation.",
    brief:
      "everyday preventive health: sleep, hydration, movement, blood pressure checks, balanced local meals, stress, routine screening, safe medicine use",
  },
  relationships: {
    label: "Relationships",
    emoji: "🤝",
    hashtag: "#FamilyFirst",
    disclaimer: "General education.",
    brief:
      "healthy family and personal relationships: communication, respect, resolving disagreements, parenting, caring for elders, keeping extended family close",
  },
};

const CATEGORY_KEYS = Object.keys(CATEGORIES);

/**
 * Which categories each persona may author. A food account teaching health
 * or a relationships account teaching family life reads naturally; anyone
 * may fall back to the full list.
 */
const PERSONA_CATEGORIES = {
  news: ["finance", "wealth", "leadership"],
  hottakes: ["finance", "wealth", "leadership"],
  sports: ["health", "leadership"],
  food: ["health", "finance"],
  music: ["wealth", "relationships"],
  nollywood: ["relationships", "wealth"],
  comedy: ["relationships", "finance"],
  culture: ["leadership", "relationships"],
  relationships: ["relationships", "health"],
  faith: ["relationships", "leadership", "health"],
};

/** Hand-written lessons, used whenever AI text is unavailable or unusable. */
const LIBRARY = {
  finance: [
    {
      title: "Give every naira a job",
      points: [
        "Write down what comes in before the month starts, not after it ends.",
        "Split it into needs, savings and wants — savings is a bill you pay yourself.",
        "Review it weekly; a budget you look at once is only a wish.",
      ],
      takeaway: "Write next month's budget tonight, on paper or in your notes.",
    },
    {
      title: "Build an emergency fund first",
      points: [
        "Aim for three months of basic expenses, built slowly.",
        "Keep it somewhere safe and easy to reach, separate from spending money.",
        "It exists for emergencies only: health, job loss, urgent repairs.",
      ],
      takeaway: "Start with any small fixed amount this week and automate it.",
    },
    {
      title: "Track spending for 30 days",
      points: [
        "Most people guess their spending and guess low.",
        "Record every expense, including airtime, data and transport.",
        "At month end, the leaks show themselves — small daily costs add up.",
      ],
      takeaway: "Pick one category to cut by a tenth next month.",
    },
    {
      title: "Good debt, bad debt",
      points: [
        "Borrowing for something that earns or grows can make sense.",
        "Borrowing for consumption makes yesterday's enjoyment tomorrow's burden.",
        "Know the full cost — interest, fees and penalties — before you sign.",
      ],
      takeaway: "List every debt you owe with its interest rate; clear the costliest first.",
    },
    {
      title: "How to spot a money scam",
      points: [
        "Guaranteed high returns with no risk do not exist.",
        "Pressure to act now, or to recruit others, is a warning sign.",
        "If you cannot explain how the money is made, do not put yours in.",
      ],
      takeaway: "Verify any scheme with the regulator and a trusted adviser before paying anything.",
    },
    {
      title: "Talk about money at home",
      points: [
        "Families that discuss money plan better and quarrel less.",
        "Agree on shared goals: school fees, rent, a family project.",
        "Children learn money habits by watching — let them see planning.",
      ],
      takeaway: "Hold a 20-minute family money meeting this month.",
    },
    {
      title: "Beat rising prices with a plan",
      points: [
        "Buy staples in bulk with neighbours or family when it truly saves.",
        "Compare prices across two markets before big purchases.",
        "Protect your savings from idleness — money that sits loses value.",
      ],
      takeaway: "Compare prices on your three biggest monthly purchases.",
    },
    {
      title: "Separate business money from personal money",
      points: [
        "One account for the business, one for the home.",
        "Pay yourself a fixed amount instead of dipping in daily.",
        "Records make it possible to know if you are truly in profit.",
      ],
      takeaway: "Open a separate account or wallet for your business this week.",
    },
    {
      title: "Plan for the bills you know are coming",
      points: [
        "Rent, school fees and festive spending are not surprises.",
        "Divide each yearly bill by twelve and save that amount monthly.",
        "A sinking fund turns a crisis into a routine payment.",
      ],
      takeaway: "List your yearly bills and their due months today.",
    },
    {
      title: "Keep your financial records",
      points: [
        "Keep receipts, agreements and account details in one safe place.",
        "Tell one trusted person where those records are.",
        "Good records protect your family if you are not there to explain.",
      ],
      takeaway: "Store copies of your key documents somewhere your family can reach.",
    },
  ],
  wealth: [
    {
      title: "Your income is your first asset",
      points: [
        "A new skill can raise your income faster than most investments.",
        "Choose skills people already pay for, then practise in public.",
        "Reinvest part of every raise instead of spending all of it.",
      ],
      takeaway: "Choose one skill to improve over the next 90 days.",
    },
    {
      title: "Let compounding do the heavy lifting",
      points: [
        "Small amounts saved regularly beat large amounts saved rarely.",
        "Time matters more than timing — start early, stay consistent.",
        "Withdrawing early breaks the chain; leave growth to grow.",
      ],
      takeaway: "Set one recurring contribution, however small, and do not touch it.",
    },
    {
      title: "Do not keep all your eggs in one basket",
      points: [
        "Spread your money across different kinds of assets.",
        "One income stream is fragile; build a second slowly.",
        "Diversifying lowers the damage when one thing fails.",
      ],
      takeaway: "Write down where your money sits and how concentrated it is.",
    },
    {
      title: "Own things that pay you",
      points: [
        "Assets put money in your pocket; liabilities take it out.",
        "Land, a business, tools and skills can all be assets if managed well.",
        "Buy status last, after your assets can pay for it.",
      ],
      takeaway: "Before your next big purchase, ask: will this earn or cost me monthly?",
    },
    {
      title: "Save together, wisely",
      points: [
        "Cooperatives and esusu/ajo work when the rules are written down.",
        "Know every member, the order of collection and what happens on default.",
        "Use your turn for something productive, not just consumption.",
      ],
      takeaway: "If you are in a contribution group, ask for the rules in writing.",
    },
    {
      title: "Start small, start now",
      points: [
        "A small business tested cheaply teaches more than a big plan.",
        "Sell to ten real customers before you spend on branding.",
        "Record every sale and cost from day one.",
      ],
      takeaway: "Find the smallest version of your idea you can test this month.",
    },
    {
      title: "Think in generations",
      points: [
        "Wealth that is not explained is usually lost by the next generation.",
        "Teach children how money is made, kept and shared.",
        "Document what the family owns and who is responsible for it.",
      ],
      takeaway: "Start a simple written record of family assets and documents.",
    },
    {
      title: "Protect what you build",
      points: [
        "Insurance and proper documents guard against one bad day.",
        "Register what can be registered: land, business, agreements.",
        "A will prevents quarrels; it is care, not bad luck.",
      ],
      takeaway: "Check which of your assets has no document, and fix one.",
    },
    {
      title: "Understand before you invest",
      points: [
        "Know what you are buying, how it makes money and how you exit.",
        "Higher possible returns always carry higher risk.",
        "Only invest money you will not need urgently.",
      ],
      takeaway: "Write a one-paragraph explanation of any investment before you commit.",
    },
    {
      title: "Lifestyle creep is the silent thief",
      points: [
        "When income rises, expenses rise quietly to meet it.",
        "Decide in advance how each raise will be split.",
        "Wealth is what you keep, not what you earn.",
      ],
      takeaway: "Commit half of your next increase to savings before it arrives.",
    },
  ],
  leadership: [
    {
      title: "Listen before you lead",
      points: [
        "People support what they helped to shape.",
        "Ask questions first; give your view last.",
        "Repeat back what you heard before you decide.",
      ],
      takeaway: "In your next meeting, speak last.",
    },
    {
      title: "Delegate the task, not the blame",
      points: [
        "Explain the outcome you want, not every step.",
        "Give authority along with responsibility.",
        "When it goes wrong, the leader answers first.",
      ],
      takeaway: "Hand over one task this week with a clear outcome and deadline.",
    },
    {
      title: "Lead by example",
      points: [
        "People copy what you do far more than what you say.",
        "Keep the standards you set for others.",
        "Admit mistakes quickly — it gives others permission to be honest.",
      ],
      takeaway: "Name one standard you expect from others and check if you meet it.",
    },
    {
      title: "Make decisions people can follow",
      points: [
        "State the decision, the reason and who is responsible.",
        "A slow decision is often a decision to let things drift.",
        "Review outcomes later without hunting for someone to blame.",
      ],
      takeaway: "Write down one pending decision and settle it by Friday.",
    },
    {
      title: "Raise other leaders",
      points: [
        "A leader's real work is making others capable.",
        "Share what you know; knowledge hoarded dies with you.",
        "Let younger people try, fail safely and try again.",
      ],
      takeaway: "Pick one person to mentor and schedule your first conversation.",
    },
    {
      title: "Handle conflict early",
      points: [
        "Small disagreements grow when they are ignored.",
        "Speak to the person privately before speaking about them.",
        "Attack the problem, never the person.",
      ],
      takeaway: "Have the one honest conversation you have been postponing.",
    },
    {
      title: "Give feedback that helps",
      points: [
        "Be specific: what happened, what effect it had, what to change.",
        "Praise in public, correct in private.",
        "Ask for feedback on yourself too.",
      ],
      takeaway: "Give one person specific, sincere praise today.",
    },
    {
      title: "Leadership in the family",
      points: [
        "Family leadership is service, not title.",
        "Keep everyone informed; secrecy breeds suspicion.",
        "Record family decisions so the next generation knows why.",
      ],
      takeaway: "Share one family update with everyone this week.",
    },
    {
      title: "Protect your integrity",
      points: [
        "Trust takes years to build and one shortcut to lose.",
        "Keep promises, especially the small ones.",
        "Be the same person in private and in public.",
      ],
      takeaway: "Finish one promise you made and have not yet kept.",
    },
    {
      title: "Plan, then prioritise",
      points: [
        "Not everything urgent is important.",
        "Choose the three things that matter most each week.",
        "Saying no to good things makes room for the right ones.",
      ],
      takeaway: "Write your three priorities for the week before Monday.",
    },
  ],
  health: [
    {
      title: "Know your blood pressure",
      points: [
        "High blood pressure often has no symptoms at all.",
        "A check takes minutes at a clinic or pharmacy.",
        "Less salt, more movement and less stress all help.",
      ],
      takeaway: "Get your blood pressure checked this month and write the number down.",
    },
    {
      title: "Sleep is not laziness",
      points: [
        "Most adults need around seven to nine hours a night.",
        "Poor sleep affects mood, memory and the heart.",
        "Keep a regular bedtime and put the phone away before it.",
      ],
      takeaway: "Set a fixed bedtime for the next seven days.",
    },
    {
      title: "Drink water through the day",
      points: [
        "Thirst, headaches and tiredness can be signs of dehydration.",
        "Heat and physical work increase how much you need.",
        "Choose water over sugary drinks most of the time.",
      ],
      takeaway: "Keep a bottle of clean water within reach all day.",
    },
    {
      title: "Move your body daily",
      points: [
        "Thirty minutes of brisk walking most days makes a real difference.",
        "Take stairs, walk short distances, stretch between long sittings.",
        "Start gently and build up — consistency beats intensity.",
      ],
      takeaway: "Take a 20-minute walk today.",
    },
    {
      title: "Balance the plate",
      points: [
        "Add vegetables and fruit to every main meal.",
        "Include beans, fish, eggs or lean meat for protein.",
        "Watch portions of swallow, rice and fried foods.",
      ],
      takeaway: "Add one extra serving of vegetables to dinner tonight.",
    },
    {
      title: "Routine checks save lives",
      points: [
        "Many conditions are easier to manage when found early.",
        "Ask a health worker which screenings suit your age.",
        "Know your family health history and share it with them.",
      ],
      takeaway: "Book one routine check-up you have been postponing.",
    },
    {
      title: "Use medicines safely",
      points: [
        "Take medicines as directed by a qualified health worker.",
        "Do not share prescriptions or stop a course early on your own.",
        "Buy from registered pharmacies and check expiry dates.",
      ],
      takeaway: "Check your medicine cabinet and safely dispose of expired items.",
    },
    {
      title: "Mind your mind",
      points: [
        "Stress shows up in the body: headaches, poor sleep, tension.",
        "Talking to someone you trust is strength, not weakness.",
        "Rest, prayer or quiet time, and movement all help.",
      ],
      takeaway: "Check in honestly with one person today — and let them check on you.",
    },
    {
      title: "Wash hands, prevent illness",
      points: [
        "Handwashing with soap prevents many common infections.",
        "Wash before eating and after the toilet or market.",
        "Teach children early; habits last.",
      ],
      takeaway: "Put soap by every tap at home.",
    },
    {
      title: "Care for elders' health",
      points: [
        "Help older relatives keep their appointments and medicines in order.",
        "Watch for changes in memory, balance or appetite.",
        "Regular visits and calls protect their wellbeing.",
      ],
      takeaway: "Call an elder in your family today and ask how they are, truly.",
    },
  ],
  relationships: [
    {
      title: "Listen to understand",
      points: [
        "Most quarrels are two people waiting to talk.",
        "Put the phone down and give your full attention.",
        "Ask, \"Did I understand you correctly?\" before you answer.",
      ],
      takeaway: "In your next conversation, listen without interrupting once.",
    },
    {
      title: "Settle disagreements without wounding",
      points: [
        "Discuss the issue, not the person's character.",
        "Avoid \"you always\" and \"you never\".",
        "Take a break if tempers rise, then return to it.",
      ],
      takeaway: "Replace one accusation with \"I feel… when…\" this week.",
    },
    {
      title: "Keep the extended family close",
      points: [
        "Distance grows silently when nobody calls.",
        "Small regular contact matters more than big rare visits.",
        "Share news, photos and milestones with everyone.",
      ],
      takeaway: "Call one relative you have not spoken to in months.",
    },
    {
      title: "Say thank you often",
      points: [
        "Appreciation is the cheapest gift and the most forgotten.",
        "Be specific about what you are grateful for.",
        "Children who hear thanks learn to give it.",
      ],
      takeaway: "Thank one family member for something specific today.",
    },
    {
      title: "Raise children with presence",
      points: [
        "Children spell love T-I-M-E.",
        "Correct with calm; discipline is teaching, not anger.",
        "Tell them the family's stories so they know who they are.",
      ],
      takeaway: "Spend 20 undistracted minutes with a child today.",
    },
    {
      title: "Honour your elders",
      points: [
        "Elders carry history that no book holds.",
        "Ask about their childhood and record the answers.",
        "Include them in decisions that affect them.",
      ],
      takeaway: "Ask an elder one story and write it down in your family history.",
    },
    {
      title: "Trust is built in small things",
      points: [
        "Do what you said you would do.",
        "Be honest even when it is uncomfortable.",
        "Apologise fully, without \"but\".",
      ],
      takeaway: "Keep one small promise today.",
    },
    {
      title: "Respect boundaries",
      points: [
        "Love does not mean access to everything.",
        "Ask before giving advice nobody requested.",
        "\"No\" from a relative is not an insult.",
      ],
      takeaway: "Ask \"Do you want advice or just a listening ear?\" next time.",
    },
    {
      title: "Forgive and repair",
      points: [
        "Grudges cost the person carrying them the most.",
        "Forgiveness does not mean pretending nothing happened.",
        "Someone has to make the first call — let it be you.",
      ],
      takeaway: "Reach out to one person you have been avoiding.",
    },
    {
      title: "Make time for the people who matter",
      points: [
        "Relationships fade from neglect more than from conflict.",
        "Put family time on the calendar like any appointment.",
        "Shared meals are one of the simplest bonds.",
      ],
      takeaway: "Plan one shared meal with family this week.",
    },
  ],
};

function pick(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

/** The share of automated posts that are lessons (0–1). Default: all. */
function educativeShare() {
  const raw = Number(process.env.BOT_EDUCATIVE_SHARE);
  if (!Number.isFinite(raw)) return 1;
  return Math.min(1, Math.max(0, raw));
}

function categoryForPersona(persona) {
  return pick(PERSONA_CATEGORIES[persona] || CATEGORY_KEYS);
}

function clean(value, max) {
  return String(value || "")
    .replace(/\s+/g, " ")
    .replace(/^[\s•\-*\d.)]+/, "")
    .trim()
    .slice(0, max);
}

/** Checks and tidies one lesson; returns null if it is not usable. */
function normalizeLesson(raw) {
  if (!raw || typeof raw !== "object") return null;
  const title = clean(raw.title, 80).replace(/[.:]+$/, "");
  const points = (Array.isArray(raw.points) ? raw.points : [])
    .map((p) => clean(p, 170))
    .filter((p) => p.length >= 12)
    .slice(0, 4);
  const takeaway = clean(raw.takeaway, 170).replace(/^takeaway\s*:\s*/i, "");
  if (title.length < 6 || points.length < 3 || takeaway.length < 10) return null;
  return { title, points, takeaway };
}

/**
 * Things a general-education post must never contain: promised returns,
 * named gambling/crypto pushes, doses, cure claims, or a give-away that the
 * text came from a model.
 */
const UNSAFE_RE =
  /(guarantee[ds]?\s+(returns?|profit)|double your money|\b\d{2,}\s?% (returns?|profit|monthly|weekly)|\bbet(ting)?\b|\bforex signals?\b|\bcrypto\b|\bbitcoin\b|\b\d+\s?(mg|ml)\b|\bcures?\b|miracle|as an ai|language model|\bbot\b)/i;

function isSafeLesson(lesson) {
  const text = [lesson.title, ...lesson.points, lesson.takeaway].join(" ");
  return !UNSAFE_RE.test(text);
}

/** The card title: "<emoji> <Title>". Also the de-duplication key. */
function lessonTitle(categoryKey, lesson) {
  return `${CATEGORIES[categoryKey].emoji} ${lesson.title}`;
}

/** Points are joined into prose, so each one needs its own full stop. */
const asSentence = (text) => (/[.!?…]["”')]*$/.test(text) ? text : `${text}.`);

/** The post body. The title is stored separately and rendered above it. */
function formatLesson(categoryKey, lesson) {
  const cat = CATEGORIES[categoryKey];
  const [opening, ...rest] = lesson.points.map(asSentence);
  return [
    opening,
    "",
    rest.join(" "),
    "",
    asSentence(lesson.takeaway),
    "",
    cat.hashtag,
    `${ATTRIBUTION} · ${cat.disclaimer}`,
  ].join("\n");
}

/** A library lesson for the category, skipping titles the caller rejects. */
function libraryLesson(categoryKey, isUsed = () => false) {
  const pool = LIBRARY[categoryKey] || LIBRARY.finance;
  const fresh = pool.filter((l) => !isUsed(l.title));
  return pick(fresh.length ? fresh : pool);
}

function buildEducativePrompt(assignments) {
  const lines = assignments.map(
    (a, i) =>
      `${i + 1}. category "${a.category}" — ${CATEGORIES[a.category].brief}`
  );
  return `Write ${assignments.length} short educational lessons for a Nigerian family and community app. One lesson per line item below, in the same order.

${lines.join("\n")}

Each lesson must:
- teach ONE practical idea an ordinary adult can act on this week;
- have a clear title (max 60 characters, no emoji, no hashtag);
- have exactly 3 points, each one plain sentence (max 140 characters), concrete and true; they are shown as one flowing paragraph, so make them read naturally one after another, not like a list;
- end with a takeaway: one specific action (max 140 characters), phrased as a friendly suggestion;
- use plain, warm Nigerian English and everyday local context (naira, market, school fees, extended family) where natural — no slang-heavy Pidgin, no caricature;
- be general education only: no named products, companies, schemes, people or politicians; no promised returns or percentages; no crypto, betting or forex; no medicine names, doses, diagnoses or cure claims; no religious or political argument;
- not repeat another lesson in this batch;
- never mention AI, bots or this prompt.

Return ONLY a JSON array of ${assignments.length} objects, in order, shaped exactly like:
[{"title":"...","points":["...","...","..."],"takeaway":"..."}]`;
}

/** Pulls the JSON array out of a completion, tolerating code fences. */
function parseLessons(raw, expected) {
  const out = new Array(expected).fill(null);
  const text = String(raw || "");
  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  if (start === -1 || end <= start) return out;
  let arr;
  try {
    arr = JSON.parse(text.slice(start, end + 1));
  } catch {
    return out;
  }
  if (!Array.isArray(arr)) return out;
  for (let i = 0; i < expected && i < arr.length; i++) {
    const lesson = normalizeLesson(arr[i]);
    if (lesson && isSafeLesson(lesson)) out[i] = lesson;
  }
  return out;
}

module.exports = {
  ATTRIBUTION,
  CATEGORIES,
  CATEGORY_KEYS,
  LIBRARY,
  educativeShare,
  categoryForPersona,
  formatLesson,
  lessonTitle,
  libraryLesson,
  buildEducativePrompt,
  parseLessons,
  normalizeLesson,
  isSafeLesson,
};
