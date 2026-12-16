// Name similarity for screening. Similarity is a number from 0 to 1 that says how alike two names are.
// It is NOT a statement that two names belong to the same person or company: that is a decision for a reviewer.
import { COMMON_WORDS, isVariant } from "./normalize.js";

/** Jaro-Winkler similarity of two strings, 0..1. */
export function jaroWinkler(a, b) {
  if (a === b) return 1;
  const la = a.length, lb = b.length;
  if (!la || !lb) return 0;
  const win = Math.max(0, Math.floor(Math.max(la, lb) / 2) - 1);
  const ma = new Uint8Array(la), mb = new Uint8Array(lb);
  let m = 0;
  for (let i = 0; i < la; i++) {
    const lo = Math.max(0, i - win), hi = Math.min(lb - 1, i + win);
    for (let j = lo; j <= hi; j++) if (!mb[j] && a[i] === b[j]) { ma[i] = mb[j] = 1; m++; break; }
  }
  if (!m) return 0;
  let k = 0, tr = 0;
  for (let i = 0; i < la; i++) if (ma[i]) { while (!mb[k]) k++; if (a[i] !== b[k]) tr++; k++; }
  const j = (m / la + m / lb + (m - tr / 2) / m) / 3;
  let p = 0;
  while (p < 4 && p < la && p < lb && a[p] === b[p]) p++;
  return j + p * 0.1 * (1 - j);
}

/** Similarity of two single words, with the kind of match. */
export function tokenSim(a, b) {
  if (a === b) return { sim: 1, how: "exact" };
  if (isVariant(a, b)) return { sim: 0.97, how: "variant" };
  // a single letter is treated as an initial: "j" against "john"
  if ((a.length === 1 && b.startsWith(a)) || (b.length === 1 && a.startsWith(b))) return { sim: 0.85, how: "initial" };
  return { sim: jaroWinkler(a, b), how: "fuzzy" };
}

const weight = (t) => Math.min(t.length, 8) * (COMMON_WORDS.has(t) ? 0.3 : 1);

// A word less than this similar to every word of the other name counts as not found (0), not as a partial match:
// Jaro-Winkler gives unrelated short words 0.5-0.7, which made one shared word look like most of a match.
export const WORD_FLOOR = 0.8;

// how well every word of A is found in B, weighted by word length (common words weigh less)
function side(A, B, pairs, floor = true) {
  let s = 0, w = 0;
  for (const a of A) {
    let best = { sim: 0, how: "none" }, with_ = "";
    for (const b of B) {
      const t = tokenSim(a, b);
      if (t.sim > best.sim) { best = t; with_ = b; }
      if (best.sim === 1) break;
    }
    if (pairs) pairs.push({ query: a, listed: with_, sim: Math.round(best.sim * 1000) / 1000, how: best.how });
    const wt = weight(a);
    s += (floor && best.sim < WORD_FLOOR ? 0 : best.sim) * wt; w += wt;
  }
  return w ? s / w : 0;
}

/**
 * Compare a typed name with one listed name (both already tokenised).
 * Returns { score, kind, pairs, onlyQuery, onlyListed }. kind is "exact" (same words, same order),
 * "reordered" (same words, other order), "joined" (same letters, different spacing) or "fuzzy".
 * Word order never matters to the score, so "Ivanov Ivan" and "Ivan Ivanov" compare equal.
 * `balanced` weighs both names equally (use it for anything that is not an individual).
 */
export function compareNames(Q, N, explain = false, balanced = false) {
  if (!Q.length || !N.length) return { score: 0, kind: "none" };
  const q = Q.join(" "), n = N.join(" ");
  if (q === n) return { score: 1, kind: "exact", pairs: explain ? Q.map((t) => ({ query: t, listed: t, sim: 1, how: "exact" })) : undefined, onlyQuery: [], onlyListed: [] };
  if (Q.length === N.length && [...Q].sort().join(" ") === [...N].sort().join(" "))
    return { score: 1, kind: "reordered", pairs: explain ? Q.map((t) => ({ query: t, listed: t, sim: 1, how: "exact" })) : undefined, onlyQuery: [], onlyListed: [] };
  if (Q.join("") === N.join("") && Q.join("").length >= 6)
    return { score: 0.98, kind: "joined", pairs: explain ? [{ query: Q.join(" "), listed: N.join(" "), sim: 0.98, how: "spacing" }] : undefined, onlyQuery: [], onlyListed: [] };
  const pairs = explain ? [] : null;
  const a = side(Q, N, pairs), b = side(N, Q, null, balanced);
  // Every typed word should be found. For individuals, extra words in the listed name cost less (middle names,
  // patronymics). For companies, vessels and other records ("balanced"), an unmatched distinctive word on either
  // side counts fully: "Eastern Imports" is not "Eastern Pearl" (measured: platform/tools/false-positive-corpus.mjs).
  // When every typed word is found inside a longer listed company name ("Mahan Air" in "Mahan Air General Trading"),
  // it still alerts: related companies and subsidiaries must not be missed.
  let score = !balanced ? (2 * a + b) / 3 : a >= 0.95 ? 0.75 * a + 0.25 * b : (a + b) / 2;
  if (Q.length === 1 && N.length > 2) score *= 0.93;   // one typed word should not hit every long name
  if (N.length === 1 && Q.length > 1) score *= 0.9;    // a one-word listed name (often a vessel) should not hit full names
  const out = { score: Math.round(score * 1000) / 1000, kind: "fuzzy" };
  if (explain) {
    out.pairs = pairs;
    const used = new Set(pairs.filter((p) => p.sim >= 0.85).map((p) => p.listed));
    out.onlyQuery = pairs.filter((p) => p.sim < 0.85).map((p) => p.query);
    out.onlyListed = N.filter((t) => !used.has(t));
  }
  return out;
}
