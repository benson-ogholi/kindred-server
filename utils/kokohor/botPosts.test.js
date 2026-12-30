// Run with: node --test utils/kokohor/botPosts.test.js
const test = require("node:test");
const assert = require("node:assert");
const education = require("./botEducation");
const mix = require("./botMix");

test("every library lesson reads as prose and keeps its bot label and disclaimer", () => {
  for (const key of education.CATEGORY_KEYS) {
    for (const lesson of education.LIBRARY[key]) {
      const body = education.formatLesson(key, lesson);
      assert.doesNotMatch(body, /•|Takeaway:/);
      assert.ok(
        body.endsWith(`Kokohor Bot · ${education.CATEGORIES[key].disclaimer}`)
      );
    }
  }
});

test("points without punctuation do not run together", () => {
  const body = education.formatLesson("finance", {
    title: "T",
    points: ["One", "Two?", "Three"],
    takeaway: "Four",
  });
  assert.ok(body.startsWith("One.\n\nTwo? Three.\n\nFour.\n\n"));
});

test("news keeps its bot label, source and link", () => {
  const body = mix.formatNews({ link: "https://x.ng/a", source: "Punch" });
  assert.match(body, /https:\/\/x\.ng\/a/);
  assert.ok(body.endsWith("Kokohor Bot · Headline from Punch"));
});
