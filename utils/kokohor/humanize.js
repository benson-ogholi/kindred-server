/**
 * Small, human-looking imperfections in bot text.
 *
 * Perfectly spelled posts, every single time, are one of the clearest tells
 * that a feed is generated. Roughly one post or comment in twenty gets a
 * single realistic slip — the kind a person makes typing quickly on a
 * phone, not random character noise.
 *
 * Rules that keep this from becoming damage:
 *  - At most ONE slip per piece of text. Two typos in one short post reads
 *    as broken rather than casual.
 *  - Hashtags, @mentions, URLs and numbers are never touched: a corrupted
 *    hashtag would pollute the trends board, and a mangled URL is just a
 *    dead link.
 *  - Words shorter than four characters are left alone — a typo in "the"
 *    or "no" looks like corruption, not haste.
 *  - Very short texts are skipped entirely; there is nowhere for a slip to
 *    hide in six words.
 */

/** Default share of outputs that get a slip. */
const DEFAULT_TYPO_RATE = 0.05;

const MIN_LENGTH_FOR_TYPO = 40;
const MIN_WORD_LENGTH = 4;

/** Physically adjacent keys on a QWERTY phone keyboard. */
const ADJACENT = {
  a: "qsz", b: "vgn", c: "xdv", d: "sfe", e: "wrd", f: "dgr", g: "fht",
  h: "gjy", i: "uok", j: "hku", k: "jli", l: "ko", m: "n", n: "bm",
  o: "ipl", p: "o", q: "wa", r: "etf", s: "adw", t: "ryg", u: "yij",
  v: "cb", w: "qes", x: "zc", y: "tuh", z: "xa",
};

/** A word that must never be altered. */
function isProtected(word) {
  return (
    word.startsWith("#") ||
    word.startsWith("@") ||
    /https?:\/\//i.test(word) ||
    /\d/.test(word) ||
    word.length < MIN_WORD_LENGTH
  );
}

function randInt(n) {
  return Math.floor(Math.random() * n);
}

/* ── the individual slips ─────────────────────────────────────────────── */

/** "talking" → "taking" */
function dropLetter(word) {
  const i = 1 + randInt(word.length - 2);
  return word.slice(0, i) + word.slice(i + 1);
}

/** "the" → "teh" */
function transpose(word) {
  const i = 1 + randInt(word.length - 2);
  return word.slice(0, i) + word[i + 1] + word[i] + word.slice(i + 2);
}

/** "running" → "runnning" */
function doubleLetter(word) {
  const i = 1 + randInt(word.length - 2);
  return word.slice(0, i) + word[i] + word.slice(i);
}

/** A neighbouring key hit instead: "food" → "fppd" */
function adjacentKey(word) {
  const idxs = [];
  for (let i = 1; i < word.length; i++) {
    if (ADJACENT[word[i].toLowerCase()]) idxs.push(i);
  }
  if (!idxs.length) return word;
  const i = idxs[randInt(idxs.length)];
  const options = ADJACENT[word[i].toLowerCase()];
  const repl = options[randInt(options.length)];
  return (
    word.slice(0, i) +
    (word[i] === word[i].toUpperCase() ? repl.toUpperCase() : repl) +
    word.slice(i + 1)
  );
}

/** "don't" → "dont" — by far the most common real-world slip. */
function dropApostrophe(word) {
  return word.replace(/['']/g, "");
}

const WORD_SLIPS = [
  { fn: dropLetter, weight: 26 },
  { fn: transpose, weight: 24 },
  { fn: adjacentKey, weight: 22 },
  { fn: doubleLetter, weight: 16 },
  { fn: dropApostrophe, weight: 12 },
];

function pickSlip(pool = WORD_SLIPS) {
  const total = pool.reduce((s, x) => s + x.weight, 0);
  let roll = Math.random() * total;
  for (const x of pool) {
    roll -= x.weight;
    if (roll <= 0) return x.fn;
  }
  return dropLetter;
}

/**
 * Returns the text with at most one realistic slip, applied to `rate` of
 * calls. Always returns a usable string — if no eligible word is found the
 * original comes back untouched.
 */
function humanizeTypos(text, rate = DEFAULT_TYPO_RATE) {
  const original = String(text || "");
  if (!original || original.length < MIN_LENGTH_FOR_TYPO) return original;
  if (Math.random() >= rate) return original;

  // Split on whitespace but keep the separators so spacing is preserved.
  const parts = original.split(/(\s+)/);
  const eligible = [];
  parts.forEach((p, i) => {
    // Compare against the bare word so trailing punctuation doesn't
    // disqualify an otherwise fine word.
    const bare = p.replace(/^[^\w''#@]+|[^\w''#@]+$/g, "");
    if (bare && !isProtected(bare)) eligible.push(i);
  });
  if (!eligible.length) return original;

  // Try eligible words in random order until one actually changes. Without
  // this, a slip that is a no-op for the chosen word (dropApostrophe on a
  // word with no apostrophe) silently consumed the budget and pushed the
  // real rate below the target — measured 4.2% against a requested 5%.
  const order = eligible.slice();
  for (let i = order.length - 1; i > 0; i--) {
    const j = randInt(i + 1);
    [order[i], order[j]] = [order[j], order[i]];
  }

  for (const idx of order) {
    const token = parts[idx];
    const lead = token.match(/^[^\w''#@]*/)[0];
    const trail = token.match(/[^\w''#@]*$/)[0];
    const core = token.slice(lead.length, token.length - trail.length);
    if (core.length < MIN_WORD_LENGTH) continue;

    // Only offer the apostrophe slip to words that have one.
    const slips = core.includes("'") || core.includes("\u2019")
      ? WORD_SLIPS
      : WORD_SLIPS.filter((x) => x.fn !== dropApostrophe);

    const slipped = pickSlip(slips)(core);
    if (slipped === core) continue;

    parts[idx] = lead + slipped + trail;
    return parts.join("");
  }

  return original;
}

module.exports = {
  humanizeTypos,
  DEFAULT_TYPO_RATE,
  // exported for tests
  isProtected,
};
