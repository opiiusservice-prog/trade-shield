// The screening engine. Pure functions: it takes a dataset and a party and returns explained potential matches.
// It never decides that a party IS a listed party. Every result is a lead for a person to review.
import { fold, tokenize, toCountryCode, normId, IDENTIFIER_LABELS, FREE_MAIL, countryName, COMMON_WORDS, isVariant } from "./normalize.js";
import { compareNames } from "./matcher.js";

export const ENGINE_VERSION = "2.1.0";   // 2.1.0: unrelated words count as not found; balanced company scoring; typo-tolerant lookup

/** Thresholds (0..1). They can be changed in Settings by an administrator.
 *  review: a name at or above this similarity becomes a potential match that needs review.
 *  strong: at or above this the potential match is labelled "strong similarity" (still only similarity).
 *  nearMiss: closest names below `review` are shown for information only, no review case is opened. */
export const DEFAULT_THRESHOLDS = Object.freeze({ review: 0.88, strong: 0.95, nearMiss: 0.8 });

export const PARTY_TYPES = { entity: "Company or organisation", person: "Individual", vessel: "Vessel", aircraft: "Aircraft", "": "Not classified" };

// variant groups get their own index key so "Mohammed" finds "Muhammad" even though the first letters differ
const VKEY = new Map();
function variantKey(t) {
  if (VKEY.has(t)) return VKEY.get(t);
  for (const k of VKEY.keys()) if (isVariant(t, k)) { VKEY.set(t, VKEY.get(k)); return VKEY.get(k); }
  return null;
}
// Each word is found by its first two letters AND by its 1st+3rd letters, so a swap of the 2nd and 3rd letters
// ("Presia" for "Persia") still reaches the listed name. The first letter must be right.
const keysOf = (t) => {
  const out = [t.slice(0, 2)];
  if (t.length >= 4) out.push(t[0] + t[2]);
  const v = variantKey(t);
  if (v) out.push(v);
  return out;
};
const VARIANT_SEEDS = ["muhammad", "ahmad", "husayn", "hasan", "yusuf", "abdullah", "abdul", "omar", "osama", "said", "khalid", "mahmoud",
  "aleksandr", "sergey", "yuri", "dmitry", "andrey", "alexey", "nikolay", "mikhail", "vladimir", "evgeny", "igor", "olga", "tatyana",
  "natalya", "yelena", "pyotr", "grigory", "viktor", "valery", "zhang", "li", "wang", "chen", "kim", "park", "choi", "ali"];
VARIANT_SEEDS.forEach((s, i) => VKEY.set(s, "~" + i));

/** Build the search index once per dataset. */
export function buildIndex(dataset) {
  const records = dataset.records;
  const names = [];                 // flat list: { r: record index, label, alias: bool, toks, dropped }
  const byKey = new Map();          // token key -> name indexes
  const ids = new Map();            // "type:value" -> record indexes
  const phoneTail = new Map();      // last 8 digits -> record indexes
  const addKey = (k, i) => { const a = byKey.get(k); if (a) { if (a[a.length - 1] !== i) a.push(i); } else byKey.set(k, [i]); };
  const addId = (map, k, r) => { const a = map.get(k); if (a) { if (!a.includes(r)) a.push(r); } else map.set(k, [r]); };
  records.forEach((rec, r) => {
    const labels = [rec.n, ...(rec.a || [])];
    const seen = new Set();
    labels.forEach((label, li) => {
      const f = fold(label);
      if (!f || seen.has(f)) return;
      seen.add(f);
      const { tokens, dropped } = tokenize(label);
      const i = names.length;
      names.push({ r, label, alias: li > 0, toks: tokens, dropped, folded: f });
      for (const t of tokens) for (const k of keysOf(t)) addKey(k, i);
    });
    for (const [type, value] of rec.ids || []) {
      const v = normId(type, value);
      if (!v) continue;
      if (type === "phone") addId(phoneTail, v.slice(-8), r);
      else addId(ids, type + ":" + v, r);
      if (type === "email") { const d = v.split("@")[1]; if (d && !FREE_MAIL.has(d)) addId(ids, "web:" + d, r); }
    }
  });
  return { dataset, records, names, byKey, ids, phoneTail, version: dataset.version, total: records.length };
}

/** Clean a party as typed by a user into the shape the engine compares. */
export function normaliseParty(p) {
  const ids = [];
  for (const [type, raw] of p.identifiers || []) {
    const v = normId(type, raw);
    if (v) ids.push({ type, value: v, raw: String(raw) });
  }
  return {
    name: String(p.name || "").trim(),
    type: PARTY_TYPES[p.type] !== undefined ? p.type || "" : "",
    country: toCountryCode(p.country),
    dob: String(p.dob || "").trim(),
    ids,
  };
}

function candidateNames(index, toks) {
  const distinct = toks.filter((t) => t.length >= 3 && !COMMON_WORDS.has(t));
  const use = distinct.length ? distinct : toks;
  const cand = new Set();
  for (const t of use) for (const k of keysOf(t)) for (const i of index.byKey.get(k) || []) cand.add(i);
  return cand;
}

function lookupIdentifiers(index, ids) {
  const out = [];                   // { r, id }
  for (const id of ids) {
    if (id.type === "phone") {
      for (const r of index.phoneTail.get(id.value.slice(-8)) || []) {
        // the shorter number must be the tail of the longer one (country code or a leading 0 may differ)
        const ok = (index.records[r].ids || []).some(([t, raw]) => {
          if (t !== "phone") return false;
          const L = normId("phone", raw); if (!L) return false;
          const [s, l] = L.length < id.value.length ? [L, id.value] : [id.value, L];
          return l.endsWith(s.replace(/^0+/, ""));
        });
        if (ok) out.push({ r, id });
      }
    } else {
      for (const r of index.ids.get(id.type + ":" + id.value) || []) out.push({ r, id });
    }
  }
  return out;
}

const years = (list) => new Set((list || []).map((d) => (/(\d{4})/.exec(String(d)) || [])[1]).filter(Boolean));

/** Compare the extra fields of a party and a listed record. Missing information is reported as unknown, never guessed. */
export function compareFields(party, rec) {
  const matching = [], conflicting = [], unknown = [];
  const recCountries = rec.c || [];
  if (party.country && recCountries.length) {
    if (recCountries.includes(party.country)) matching.push({ field: "country", text: `Country ${countryName(party.country) || party.country} appears on the listed record.` });
    else conflicting.push({ field: "country", text: `You entered ${countryName(party.country) || party.country}; the listed record shows ${recCountries.map((c) => countryName(c) || c).join(", ")}.` });
  } else unknown.push({ field: "country", text: party.country ? "The listed record gives no country." : "No country was entered for this party." });
  if (party.type && rec.t) {
    if (party.type === rec.t) matching.push({ field: "type", text: `Both are ${PARTY_TYPES[rec.t].toLowerCase()} records.` });
    else conflicting.push({ field: "type", text: `You classified this party as ${PARTY_TYPES[party.type].toLowerCase()}; the listed record is ${(PARTY_TYPES[rec.t] || rec.t).toLowerCase()}.` });
  } else unknown.push({ field: "type", text: "Party type not classified." });
  if (party.dob && rec.t === "person") {
    const a = years([party.dob]), b = years(rec.dob);
    if (!b.size) unknown.push({ field: "dob", text: "The listed record gives no date of birth." });
    else if ([...a].some((y) => b.has(y))) matching.push({ field: "dob", text: `Year of birth ${[...a][0]} appears on the listed record.` });
    else conflicting.push({ field: "dob", text: `You entered ${party.dob}; the listed record shows ${[...b].join(", ")}.` });
  }
  const recIds = new Map();
  for (const [t, raw] of rec.ids || []) { const v = normId(t, raw); if (v) (recIds.get(t) || recIds.set(t, []).get(t)).push(v); }
  for (const id of party.ids) {
    const theirs = recIds.get(id.type);
    const label = IDENTIFIER_LABELS[id.type] || id.type;
    if (!theirs) continue;
    const same = id.type === "phone" ? theirs.some((v) => v.slice(-8) === id.value.slice(-8)) : theirs.includes(id.value);
    if (same) matching.push({ field: id.type, text: `Same ${label} (${id.raw}) appears on the listed record.` });
    else if (id.type === "imo" || id.type === "mmsi") conflicting.push({ field: id.type, text: `Different ${label}: you entered ${id.value}; the listed record has ${theirs.join(", ")}.` });
    else unknown.push({ field: id.type, text: `The listed record has a different ${label} on file (${theirs.length}).` });
  }
  return { matching, conflicting, unknown };
}

/**
 * Screen one party. Input: { name, type, country, dob, identifiers: [[type, value], ...] }.
 * Output: { engineVersion, datasetVersion, screenedAt, thresholds, input, potentialMatches, nearMisses }.
 */
export function screen(index, partyIn, opts = {}) {
  const th = { ...DEFAULT_THRESHOLDS, ...(opts.thresholds || {}) };
  const party = normaliseParty(partyIn);
  const { tokens: Q, dropped: qDropped } = tokenize(party.name);
  const qFold = fold(party.name);
  const best = new Map();           // record index -> best name hit
  if (Q.length && Q.join("").length >= 2) {
    for (const i of candidateNames(index, Q)) {
      const nm = index.names[i];
      const cmp = compareNames(Q, nm.toks, false, index.records[nm.r].t !== "person");
      let score = cmp.score;
      if (score < th.nearMiss) continue;
      const exactRaw = nm.folded === qFold;
      const had = best.get(nm.r);
      if (!had || score > had.score || (score === had.score && !nm.alias && had.alias)) best.set(nm.r, { i, score, exactRaw });
    }
  }
  const idHits = lookupIdentifiers(index, party.ids);
  const results = new Map();
  for (const [r, hit] of best) results.set(r, { r, name: hit, idHits: [] });
  for (const h of idHits) {
    const x = results.get(h.r) || results.set(h.r, { r: h.r, name: null, idHits: [] }).get(h.r);
    if (!x.idHits.some((y) => y.type === h.id.type && y.value === h.id.value)) x.idHits.push(h.id);
  }
  const potential = [], near = [];
  for (const x of results.values()) {
    const rec = index.records[x.r];
    const nm = x.name ? index.names[x.name.i] : null;
    const score = x.name ? x.name.score : 0;
    const isId = x.idHits.length > 0;
    if (!isId && score < th.review) { near.push({ x, rec, nm, score }); continue; }
    potential.push(explain(party, Q, qDropped, rec, nm, x, score, th));
  }
  potential.sort((a, b) => b.priority - a.priority || b.score - a.score || a.recordId.localeCompare(b.recordId));
  near.sort((a, b) => b.score - a.score);
  return {
    engineVersion: ENGINE_VERSION,
    datasetVersion: index.version,
    screenedAt: opts.now || new Date().toISOString(),
    thresholds: th,
    input: { name: party.name, type: party.type, country: party.country, dob: party.dob, identifiers: party.ids.map((i) => [i.type, i.value]) },
    potentialMatches: potential.slice(0, opts.max || 25),
    totalPotentialMatches: potential.length,
    nearMisses: near.slice(0, 3).map(({ rec, nm, score }) => ({ recordId: rec.id, listedName: nm.label, primaryName: rec.n, list: rec.list, source: rec.src, score })),
  };
}

function explain(party, Q, qDropped, rec, nm, x, score, th) {
  const fields = compareFields(party, rec);
  const why = [];
  let matchType = "identifier";
  if (nm) {
    const cmp = compareNames(Q, nm.toks, true, rec.t !== "person");
    matchType = x.name.exactRaw ? "exact" : cmp.kind === "exact" || cmp.kind === "reordered" ? "normalised" : cmp.kind === "joined" ? "normalised" : "fuzzy";
    const target = nm.alias ? `the listed alias “${nm.label}” of “${rec.n}”` : `the listed name “${rec.n}”`;
    if (matchType === "exact") why.push(`The name you entered is identical to ${target}.`);
    else if (matchType === "normalised") why.push(`The name you entered matches ${target} once case, accents, punctuation, legal-form words${cmp.kind === "reordered" ? " and word order" : ""} are ignored.`);
    else why.push(`The name you entered is ${Math.round(score * 100)}% similar to ${target}. Similarity is not identity.`);
    if (cmp.pairs && matchType === "fuzzy") {
      const shown = cmp.pairs.map((p) => p.how === "exact" ? `“${p.query}” = “${p.listed}”` : p.sim >= 0.85 ? `“${p.query}” ≈ “${p.listed}” (${p.how === "variant" ? "spelling variant" : p.how === "initial" ? "initial" : Math.round(p.sim * 100) + "%"})` : `“${p.query}” not found`);
      why.push("Word by word: " + shown.join("; ") + ".");
      if (cmp.onlyListed && cmp.onlyListed.length) why.push(`Words only in the listed name: ${cmp.onlyListed.join(", ")}.`);
    }
    const dropped = [...new Set([...qDropped, ...nm.dropped])];
    if (dropped.length) why.push(`Legal-form words ignored: ${dropped.join(", ")}.`);
  }
  for (const id of x.idHits) why.push(`Exact ${IDENTIFIER_LABELS[id.type] || id.type} match: ${id.raw} is published on this record.`);
  for (const c of fields.conflicting) why.push("Conflict: " + c.text);
  const band = x.idHits.length ? "identifier" : score >= th.strong ? "strong" : "possible";
  const priority = (band === "identifier" ? 2 : 0) + score - 0.05 * fields.conflicting.length + 0.02 * fields.matching.length;
  return {
    recordId: rec.id,
    source: rec.src,
    list: rec.list,
    authority: rec.auth,
    sourceRecordId: rec.sid || rec.id,
    officialReference: rec.ref || "",
    recordType: rec.t || "",
    primaryName: rec.n,
    matchedName: nm ? nm.label : rec.n,
    matchedAlias: nm && nm.alias ? nm.label : null,
    aliases: (rec.a || []).slice(0, 12),
    countries: rec.c || [],
    programmes: rec.prog || "",
    listedOn: rec.ld || "",
    identifiers: (rec.ids || []).map(([t, v]) => [t, v]),
    score: Math.round(score * 1000) / 1000,
    band,
    matchType,
    matchingIdentifiers: x.idHits.map((i) => [i.type, i.value]),
    fields,
    explanation: why,
    priority: Math.round(priority * 1000) / 1000,
  };
}

export const BAND_LABEL = { identifier: "Exact identifier match", strong: "Strong name similarity", possible: "Possible name similarity" };
