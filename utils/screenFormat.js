const SYNONYMS = [
  [/\binf(?:inity)?\s*vsn\b/g, "infinity vision"],
  [/\binfvsn\b/g, "infinity vision"],
  [/\bscreen\s*x\b/g, "screenx"],
  [/\bnormal\b/g, "2d"],
];
const DIMENSIONS = new Set(["2d", "3d"]);

function formatKey(format) {
  let text = String(format || "").toLowerCase();
  if (!text.trim()) return "";
  for (const [pattern, replacement] of SYNONYMS) text = text.replace(pattern, replacement);
  const tokens = new Set(
    text
      .split(/[^a-z0-9]+/)
      .filter(Boolean)
      .map((token) => (token === "3" ? "3d" : token))
  );
  if (![...tokens].some((token) => DIMENSIONS.has(token))) tokens.add("2d");
  return [...tokens].sort().join(" ");
}

function formatMatches(wanted, format) {
  if (!wanted || wanted.length === 0) return true;
  const key = formatKey(format);
  return wanted.some((item) => formatKey(item) === key);
}

module.exports = { formatKey, formatMatches };
