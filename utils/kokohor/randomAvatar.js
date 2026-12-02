/**
 * Random character-avatar generator — assigns every new signup a varied
 * default look. Kept in sync with the enum lists in models/kokohor/User.js.
 */
const STYLES = ["male", "female", "kid", "teen"];
const SKIN_TONES = ["#8D5524", "#C68642", "#E0AC69", "#F1C27D", "#FFDBAC"];
const BACKGROUNDS = ["#FFE08A", "#A8E6CF", "#FFB3BA", "#BAE1FF", "#D5C6E0", "#FFDAC1"];
const HAIRSTYLES = [
  "afro", "afroPuffs", "fade", "buzzCut", "braids", "cornrows", "locs",
  "curls", "wavy", "straight", "ponytail", "bun", "bob", "long", "mohawk",
];
const HAIR_COLORS = ["#2B2B2B", "#4A2E1F", "#7A4A28", "#B08968", "#000000", "#A0522D"];
const GLASSES = ["none", "none", "none", "round", "square", "sunglasses"]; // weighted toward none
const HEADWEAR = ["none", "none", "none", "cap", "beanie", "headband", "headwrap"];
const EXTRAS = ["none", "none", "none", "headphones", "earrings", "hairBow", "starClips", "freckles"];
const OUTFITS = ["tshirt", "hoodie", "schoolUniform", "sweater", "kaftan"];
const OUTFIT_COLORS = ["#4A90D9", "#E57373", "#81C784", "#FFB74D", "#9575CD", "#4DB6AC"];
const EXPRESSIONS = ["smile", "bigGrin", "calm", "wink"];

const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];

function randomAvatarConfig() {
  return {
    style: pick(STYLES),
    skinTone: pick(SKIN_TONES),
    backgroundColor: pick(BACKGROUNDS),
    hairstyle: pick(HAIRSTYLES),
    hairColor: pick(HAIR_COLORS),
    glasses: pick(GLASSES),
    headwear: pick(HEADWEAR),
    extra: pick(EXTRAS),
    outfit: pick(OUTFITS),
    outfitColor: pick(OUTFIT_COLORS),
    expression: pick(EXPRESSIONS),
  };
}

module.exports = { randomAvatarConfig };
