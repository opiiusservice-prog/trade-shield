import test from "node:test";
import assert from "node:assert/strict";
import { buildIndex, screen, ENGINE_VERSION } from "../../web/shared/engine.js";
import { fold, tokens, toCountryCode, normId, imoCheck } from "../../web/shared/normalize.js";
import { compareNames, jaroWinkler } from "../../web/shared/matcher.js";
import { MINI } from "../fixtures/mini-dataset.js";

const idx = buildIndex(MINI);
const run = (p, o) => screen(idx, p, o);
const top = (r) => r.potentialMatches[0];

test("normalisation folds case, accents, punctuation and transliterates Cyrillic and Greek", () => {
  assert.equal(fold("  Société Générale, S.A. "), "societe generale s a");
  assert.equal(fold("Иван Кузьменков"), "ivan kuzmenkov");
  assert.equal(fold("Straße & Søn"), "strasse and son");
  assert.equal(fold("Λάμδα"), "lamda");
  assert.deepEqual(tokens("Acme Trading Co., Ltd."), ["acme", "trading"]);
  assert.deepEqual(tokens("The Company Ltd"), ["the", "company", "ltd"], "legal words kept when nothing else is left");
});

test("country names and codes normalise to ISO codes", () => {
  assert.equal(toCountryCode("ir"), "IR");
  assert.equal(toCountryCode("Iran (Islamic Republic of)"), "IR");
  assert.equal(toCountryCode("Belarus / Bélarus"), "BY");
  assert.equal(toCountryCode("Narnia"), "");
});

test("identifiers normalise and IMO check digit works", () => {
  assert.equal(normId("email", "Sales@Example.COM"), "sales@example.com");
  assert.equal(normId("web", "https://www.Example.com/path"), "example.com");
  assert.equal(normId("phone", "+44 (20) 7946-0000"), "442079460000");
  assert.equal(normId("imo", "IMO 9074729"), "9074729");
  assert.equal(imoCheck("9074729"), true);
  assert.equal(imoCheck("9074728"), false);
  assert.equal(normId("email", "not an email"), "");
});

test("Jaro-Winkler basics", () => {
  assert.equal(jaroWinkler("abc", "abc"), 1);
  assert.equal(jaroWinkler("", "abc"), 0);
  assert.ok(jaroWinkler("martha", "marhta") > 0.95);
});

test("exact match is labelled exact with score 1", () => {
  const m = top(run({ name: "Zorvath Heavy Industries LLC" }));
  assert.equal(m.score, 1);
  assert.equal(m.matchType, "exact");
  assert.equal(m.band, "strong");
});

test("legal form and punctuation differences are 'normalised', not 'exact'", () => {
  const m = top(run({ name: "ZORVATH HEAVY INDUSTRIES, L.L.C." }));
  assert.equal(m.score, 1);
  assert.equal(m.matchType, "normalised");
});

test("alias match reports the alias and the primary name", () => {
  const m = top(run({ name: "Velmora Marine" }));
  assert.equal(m.recordId, "t:5");
  assert.equal(m.matchedAlias, "Velmora Marine");
  assert.equal(m.primaryName, "Velmora Shipping Company Limited");
  assert.ok(m.explanation[0].includes("alias"));
});

test("misspellings still produce a potential match, explained word by word", () => {
  const m = top(run({ name: "Zorvat Heavy Industires" }));
  assert.equal(m.recordId.startsWith("t:"), true);
  assert.ok(m.score >= 0.88 && m.score < 1, `score ${m.score}`);
  assert.equal(m.matchType, "fuzzy");
  assert.ok(m.explanation.some((e) => e.startsWith("Word by word")));
});

test("reversed name order matches the same record", () => {
  const m = top(run({ name: "Kuzmenkov Ivan Petrovich" }));
  assert.equal(m.recordId, "t:2");
  assert.equal(m.score, 1);
});

test("Cyrillic input finds the Latin record and vice versa", () => {
  assert.equal(top(run({ name: "Иван Петрович Кузьменков" })).recordId, "t:2");
  assert.equal(top(run({ name: "Lamda Naftiliaki" })).recordId, "t:8");
  assert.equal(top(run({ name: "Λάμδα Ναυτιλιακή" })).recordId, "t:8");
});

test("spelling variants of given names are recognised (Mohammed vs Muhammad)", () => {
  const m = top(run({ name: "Mohammed Rahimullah Tareen" }));
  assert.equal(m.recordId, "t:4");
  assert.ok(m.explanation.join(" ").includes("spelling variant"));
});

test("similar but different names stay below the review threshold", () => {
  const r = run({ name: "Zephyr Heavy Equipment Rentals" });
  assert.equal(r.potentialMatches.length, 0);
  const r2 = run({ name: "Ivan Petrov" });
  assert.ok(!r2.potentialMatches.some((m) => m.score >= 0.95), "a common shorter name must not be a strong match");
});

test("a generic common-word name alone does not hit every company containing those words", () => {
  const r = run({ name: "Global Trading Solutions" });
  assert.ok(r.potentialMatches.every((m) => m.score < 0.95));
});

test("duplicate records with the same name in the dataset are each reported once, by record id", () => {
  const r = run({ name: "Zorvath Heavy Industries" });
  const ids = r.potentialMatches.map((m) => m.recordId);
  assert.deepEqual([...new Set(ids)].length, ids.length);
  assert.ok(ids.includes("t:1") && ids.includes("t:9"));
});

test("identifier match finds a renamed party by email, phone and website", () => {
  const byEmail = run({ name: "Totally New Name Co", identifiers: [["email", "sales@zorvath-hi.example"]] });
  assert.equal(top(byEmail).recordId, "t:1");
  assert.equal(top(byEmail).band, "identifier");
  assert.ok(top(byEmail).explanation.some((e) => e.includes("Exact email address match")));
  const byPhone = run({ name: "Other Name", identifiers: [["phone", "0098 21 5555 0101"]] });
  assert.equal(top(byPhone).recordId, "t:1");
  const byWeb = run({ name: "Other Name", identifiers: [["web", "https://zorvath-hi.example/contact"]] });
  assert.equal(top(byWeb).recordId, "t:1");
});

test("vessel IMO match, and an IMO conflict is shown as a conflicting field", () => {
  const hit = top(run({ name: "Some Ship", type: "vessel", identifiers: [["imo", "IMO 9074729"]] }));
  assert.equal(hit.recordId, "t:3");
  assert.equal(hit.band, "identifier");
  const conflict = top(run({ name: "Ocean Quartz", type: "vessel", identifiers: [["imo", "9300001"]] }));
  assert.equal(conflict.recordId, "t:3");
  assert.ok(conflict.fields.conflicting.some((f) => f.field === "imo"));
  assert.notEqual(conflict.band, "identifier");
});

test("missing identifiers are reported as unknown, never invented", () => {
  const m = top(run({ name: "Ocean Quartz" }));
  assert.ok(m.fields.unknown.some((f) => f.field === "country"));
  assert.equal(m.fields.matching.length, 0);
});

test("conflicting country, type and date of birth are listed as conflicts", () => {
  const m = top(run({ name: "Ivan Petrovich Kuzmenkov", type: "entity", country: "DE", dob: "1990-01-01" }));
  const f = m.fields.conflicting.map((x) => x.field).sort();
  assert.deepEqual(f, ["country", "dob", "type"]);
  const ok = top(run({ name: "Ivan Petrovich Kuzmenkov", type: "person", country: "RU", dob: "1968" }));
  assert.deepEqual(ok.fields.matching.map((x) => x.field).sort(), ["country", "dob", "type"]);
});

test("joined/split spelling (Sovkrastflot vs Sov Krast Flot)", () => {
  const m = top(run({ name: "Sovkrast Flot" }));
  assert.equal(m.recordId, "t:7");
  assert.ok(m.score >= 0.95);
});

test("thresholds are configurable", () => {
  const strict = run({ name: "Zorvat Heavy Industires" }, { thresholds: { review: 0.99 } });
  assert.equal(strict.potentialMatches.length, 0);
  assert.ok(strict.nearMisses.length > 0, "near misses are still reported for information");
});

test("result carries dataset version, engine version, timestamp and input", () => {
  const r = run({ name: "Velmora Marine", country: "United Arab Emirates" });
  assert.equal(r.datasetVersion, "test-2026-12-16");
  assert.equal(r.engineVersion, ENGINE_VERSION);
  assert.ok(Date.parse(r.screenedAt));
  assert.equal(r.input.country, "AE");
});

test("empty or 1-letter input returns nothing rather than everything", () => {
  assert.equal(run({ name: "" }).potentialMatches.length, 0);
  assert.equal(run({ name: "a" }).potentialMatches.length, 0);
});

test("compareNames exposes unmatched words", () => {
  const c = compareNames(["acme", "zorvath"], ["zorvath", "heavy", "industries"], true);
  assert.ok(c.onlyQuery.includes("acme"));
  assert.ok(c.onlyListed.includes("heavy"));
});

// regressions found by platform/tools/false-positive-corpus.mjs against the real dataset (16 Dec 2026)
const T = (s) => tokens(s);
test("one shared word plus unrelated words is not an alert for a company", () => {
  assert.ok(compareNames(T("Eastern Imports Corp"), T("Eastern Pearl"), false, true).score < 0.88);
  assert.ok(compareNames(T("Rock Pharma Pvt Ltd"), T("Polar Rock"), false, true).score < 0.88);
  assert.ok(compareNames(T("Sapphire Metals SpA"), T("Star Sapphire Co Ltd"), false, true).score < 0.88);
});
test("a typed company name found whole inside a longer listed name still alerts", () => {
  assert.ok(compareNames(T("Mahan Air"), T("Mahan Air General Trading LLC"), false, true).score >= 0.88);
});
test("an individual's extra middle name on the list does not hide the match", () => {
  assert.ok(compareNames(T("Ivan Petrov"), T("Ivan Sergeyevich Petrov"), false, false).score >= 0.88);
});
test("misspelled long legal-form words are ignored like the correct spelling", () => {
  assert.deepEqual(T("Tida Co., Liimted"), ["tida"]);
  assert.deepEqual(T("Copmany Limited Komax"), ["komax"]);
});
test("a swap of the 2nd and 3rd letters still finds the listed name", () => {
  const ix = buildIndex({ version: "t", records: [{ id: "x:1", src: "x", list: "Test list", auth: "Test", t: "entity", n: "Persia Zorvath Bank" }] });
  const r = screen(ix, { name: "Presia Zorvath Bank" });
  assert.equal(r.potentialMatches[0]?.recordId, "x:1");
});
