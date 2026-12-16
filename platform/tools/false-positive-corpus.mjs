// Measures, against the REAL dataset in pipeline/out/latest, two things the engine must balance:
//  1. false alarms: how often ordinary, made-up (synthetic) trade-party names open a review case
//  2. detection: how often real listed names are still caught after common changes (typo, word order, legal form)
// Everything is generated from a fixed seed, so results are repeatable.
//   npm run measure:false-positives            (writes docs/measurements/false-positives-<version>.json)
import fs from "node:fs";
import path from "node:path";
import { ROOT } from "../dev/env.mjs";
import { buildIndex, screen, DEFAULT_THRESHOLDS } from "../web/shared/engine.js";

let seed = 20261216;
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const pick = (a) => a[Math.floor(rnd() * a.length)];

const A = "Amber Atlas Beacon Birch Blue Bright Cedar Clear Coastal Copper Crest Crown Delta Eastern Evergreen Falcon Fern Golden Granite Green Harbor Hill Horizon Iron Juniper Keystone Lake Lantern Maple Meadow Meridian Northern Oak Orchard Pine Prairie Quarry River Rock Sapphire Silver Summit Swift True Valley Willow".split(" ");
const B = "Logistics Freight Shipping Trading Imports Exports Supply Packaging Foods Textiles Machinery Plastics Electronics Furniture Paper Ceramics Tools Coffee Spices Apparel Auto Parts Marine Cargo Forwarding Distribution Chemicals Pharma Metals Timber Agro".split(" ");
const C = ["Ltd", "LLC", "Inc", "Co.", "GmbH", "S.A.", "Pvt Ltd", "B.V.", "Pty Ltd", "Corp", "SARL", "S.p.A.", ""];
const FIRST = "James Mary John Patricia Robert Jennifer Michael Linda David Elizabeth William Barbara Richard Susan Joseph Jessica Thomas Sarah Daniel Karen Priya Rahul Wei Mei Hiroshi Yuki Carlos Ana Luca Sofia Pierre Claire Hans Greta Olu Amara Diego Lucia Raj Anita Kenji Aiko Lars Ingrid".split(" ");
const LAST = "Smith Johnson Williams Brown Jones Garcia Miller Davis Wilson Taylor Anderson Thomas Moore Martin Lee Thompson White Clark Lewis Walker Sharma Patel Chen Wang Tanaka Sato Rossi Bianchi Dubois Martin Schmidt Fischer Okafor Mensah Silva Santos Kumar Gupta Nakamura Larsen Berg".split(" ");

function typo(w) { if (w.length < 5) return w; const i = 1 + Math.floor(rnd() * (w.length - 3)); return w.slice(0, i) + w[i + 1] + w[i] + w.slice(i + 2); }

const out = path.join(ROOT, "pipeline", "out");
const { version } = JSON.parse(fs.readFileSync(path.join(out, "latest.json"), "utf8"));
const dataset = JSON.parse(fs.readFileSync(path.join(out, version, "dataset.json"), "utf8"));
const t0 = Date.now();
const index = buildIndex(dataset);
const buildMs = Date.now() - t0;

function run(parties) {
  const res = { n: parties.length, flagged: 0, byBand: { identifier: 0, strong: 0, possible: 0 }, examples: [], ms: 0 };
  const t = Date.now();
  for (const p of parties) {
    const r = screen(index, p);
    if (r.potentialMatches.length) {
      res.flagged++;
      res.byBand[r.potentialMatches[0].band]++;
      if (res.examples.length < 15) res.examples.push({ name: p.name, matched: r.potentialMatches[0].matchedName, list: r.potentialMatches[0].list, score: r.potentialMatches[0].score });
    }
  }
  res.ms = Date.now() - t;
  res.rate = Math.round((res.flagged / res.n) * 10000) / 100;
  return res;
}

const companies = [], seen = new Set();
while (companies.length < 3000) {
  const name = [pick(A), pick(B), pick(C)].filter(Boolean).join(" ");
  if (!seen.has(name)) { seen.add(name); companies.push({ name, type: "entity" }); }
}
const people = [];
while (people.length < 1000) { const name = `${pick(FIRST)} ${pick(LAST)}`; if (!seen.has(name)) { seen.add(name); people.push({ name, type: "person" }); } }

const listedEntities = dataset.records.filter((r) => r.t === "entity" && r.n.split(/\s+/).length >= 2 && r.n.length <= 60);
const sample = Array.from({ length: 400 }, () => pick(listedEntities));
const variants = {
  exact: sample.map((r) => ({ name: r.n })),
  lowercase_plus_legal_form: sample.map((r) => ({ name: r.n.toLowerCase() + " ltd" })),
  one_transposed_letter: sample.map((r) => { const w = r.n.split(/\s+/); const i = w.findIndex((x) => x.length >= 5); if (i >= 0) w[i] = typo(w[i]); return { name: w.join(" ") }; }),
  words_reordered: sample.map((r) => ({ name: r.n.split(/\s+/).reverse().join(" ") })),
};

const result = {
  datasetVersion: version, records: dataset.records.length, thresholds: DEFAULT_THRESHOLDS, indexBuildMs: buildMs, seed: 20261216,
  falseAlarms: { syntheticCompanies: run(companies), syntheticPeople: run(people) },
  detection: Object.fromEntries(Object.entries(variants).map(([k, v]) => { const r = run(v); return [k, { n: r.n, caught: r.flagged, rate: r.rate }]; })),
  note: "Synthetic names are invented combinations of ordinary words; a real customer list will differ. Common person names legitimately resemble listed individuals more often.",
};
const dir = path.join(ROOT, "docs", "measurements");
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, `false-positives-${version}.json`), JSON.stringify(result, null, 1));
const f = result.falseAlarms;
console.log(`Dataset ${version}: ${result.records} records, index built in ${buildMs} ms`);
console.log(`False alarms, synthetic companies: ${f.syntheticCompanies.flagged}/${f.syntheticCompanies.n} = ${f.syntheticCompanies.rate}% (${f.syntheticCompanies.ms} ms total)`);
console.log(`False alarms, synthetic people:    ${f.syntheticPeople.flagged}/${f.syntheticPeople.n} = ${f.syntheticPeople.rate}%`);
for (const [k, v] of Object.entries(result.detection)) console.log(`Detection, ${k.padEnd(26)} ${v.caught}/${v.n} = ${v.rate}%`);
console.log("Examples of company false alarms:", f.syntheticCompanies.examples.slice(0, 6).map((e) => `${e.name} ~ ${e.matched} (${Math.round(e.score * 100)}%)`).join("; "));
