import test from "node:test";
import assert from "node:assert/strict";
import { buildIndex } from "../../web/shared/engine.js";
import { newState, addParty, screenParty, rescreenAll, changeCase, createShipment, screenShipment, shipmentState, deleteParty, dashboard, updateParty } from "../../web/shared/workspace.js";
import { checkTransition, partyReviewState } from "../../web/shared/cases.js";
import { can, canAssignRole } from "../../web/shared/permissions.js";
import { verifyChain } from "../../web/shared/audit.js";
import { parseCSV, guessMapping, validateRows, readXLSX } from "../../web/shared/importer.js";
import { partyReport, shipmentReport, reportToCSV, csvCell } from "../../web/shared/report.js";
import { MINI } from "../fixtures/mini-dataset.js";
import { makeXlsx } from "../fixtures/xlsx.js";

const analyst = { id: "u_a", name: "Ana Analyst", role: "analyst" };
const reviewer = { id: "u_r", name: "Rex Reviewer", role: "reviewer" };
const viewer = { id: "u_v", name: "Vic Viewer", role: "viewer" };
const owner = { id: "u_o", name: "Olu Owner", role: "owner" };

test("permissions: least privilege", () => {
  assert.equal(can("viewer", "party.write"), false);
  assert.equal(can("viewer", "report.export"), true);
  assert.equal(can("analyst", "case.decide"), false);
  assert.equal(can("reviewer", "case.confirm"), true);
  assert.equal(can("admin", "billing.manage"), false);
  assert.equal(canAssignRole("admin", "analyst", "reviewer"), true);
  assert.equal(canAssignRole("admin", "analyst", "owner"), false, "admins cannot create owners");
  assert.equal(canAssignRole("admin", "owner", "viewer"), false, "admins cannot demote owners");
  assert.equal(canAssignRole("analyst", "viewer", "reviewer"), false);
});

test("screen a party, open cases, review to false positive with reasoning, all audited", async () => {
  const s = newState({ name: "Demo Forwarding" });
  const idx = buildIndex(MINI);
  const p = await addParty(s, { name: "Velmora Marine", country: "AE", role: "consignee" }, analyst);
  const { opened } = await screenParty(s, idx, p.id, analyst);
  assert.equal(opened.length, 1);
  assert.equal(partyReviewState(p, s.cases).key, "pending");
  const c = opened[0];
  assert.ok(checkTransition(c, "false_positive", "analyst", { note: "different co", reason: "Different business or industry" }).length > 0, "analyst may not decide");
  await assert.rejects(changeCase(s, c.id, "false_positive", reviewer, { note: "short", reason: "Different business or industry" }), /at least 10/);
  await changeCase(s, c.id, "under_review", analyst);
  await changeCase(s, c.id, "false_positive", reviewer, { note: "Different trade licence; customer is a bakery in Dubai.", reason: "Different business or industry" });
  assert.equal(c.status, "false_positive");
  assert.equal(c.decision.by.name, "Rex Reviewer");
  assert.equal(partyReviewState(p, s.cases).key, "reviewed");
  // re-screening the same unchanged party does not reopen the reviewed alert
  const again = await screenParty(s, idx, p.id, analyst);
  assert.equal(again.opened.length, 0);
  assert.equal(again.suppressed.length, 1);
  // but changing the party's details does
  await updateParty(s, p.id, { country: "IR" }, analyst);
  const changed = await screenParty(s, idx, p.id, analyst);
  assert.equal(changed.opened.length, 1);
  assert.equal((await verifyChain(s.audit)).ok, true);
  assert.ok(s.audit.some((e) => e.type === "case.status_changed" && e.data.to === "false_positive" && e.actor.id === "u_r"));
});

test("confirmed match needs reviewer authority, evidence, long note and acknowledgement", async () => {
  const s = newState();
  const idx = buildIndex(MINI);
  const p = await addParty(s, { name: "Ocean Quartz", type: "vessel" }, analyst);
  const { opened: [c] } = await screenParty(s, idx, p.id, analyst);
  await changeCase(s, c.id, "escalated", analyst, { note: "IMO not provided by customer" });
  await assert.rejects(changeCase(s, c.id, "confirmed_match", analyst, { note: "x".repeat(30), evidence: "doc", ack: true }), /role/);
  await assert.rejects(changeCase(s, c.id, "confirmed_match", reviewer, { note: "x".repeat(30), evidence: "doc" }), /authority/);
  await changeCase(s, c.id, "confirmed_match", reviewer, { note: "IMO 9074729 on the bill of lading matches the listed vessel.", evidence: "B/L 4471 page 1", ack: true });
  assert.equal(partyReviewState(p, s.cases).key, "confirmed");
  await assert.rejects(changeCase(s, c.id, "reopen", analyst, { note: "mistake" }), /role/);
  await changeCase(s, c.id, "reopen", reviewer, { note: "Reopened: new documents" });
  assert.equal(c.status, "under_review");
});

test("viewer cannot create or screen parties", async () => {
  const s = newState();
  await assert.rejects(addParty(s, { name: "X Co" }, viewer), /role/);
});

test("re-screening on a new dataset version reports new, removed and changed matches", async () => {
  const s = newState();
  const v1 = buildIndex(MINI);
  const a = await addParty(s, { name: "Velmora Marine" }, analyst);
  const b = await addParty(s, { name: "Brightwater Logistics Ltd" }, analyst);
  await screenParty(s, v1, a.id, analyst); await screenParty(s, v1, b.id, analyst);
  const v2data = structuredClone(MINI);
  v2data.version = "test-2026-12-17";
  v2data.records = v2data.records.filter((r) => r.id !== "t:5");
  v2data.records.push({ id: "t:10", src: "test_src", list: "Test List", auth: "Test Authority", t: "entity", n: "Brightwater Logistics Limited", a: [], c: ["CU"], sid: "10" });
  const v2 = buildIndex(v2data);
  const run = await rescreenAll(s, v2, analyst);
  assert.equal(run.partiesScreened, 2);
  assert.deepEqual(run.fromVersions, ["test-2026-12-16"]);
  assert.equal(run.toVersion, "test-2026-12-17");
  assert.equal(run.newMatches.length, 1);
  assert.equal(run.newMatches[0].recordId, "t:10");
  assert.equal(run.removedMatches.length, 1);
  assert.equal(run.removedMatches[0].recordId, "t:5");
  assert.equal(s.cases.find((c) => c.recordId === "t:5").removedFromList, true, "removed records are flagged, not silently closed");
  const again = await rescreenAll(s, v2, analyst);
  assert.equal(again.partiesScreened, 0, "nothing to do when every party already used the current version");
});

test("shipment screening, status never says cleared, report export", async () => {
  const s = newState({ name: "Demo Forwarding" });
  const idx = buildIndex(MINI);
  const shipper = await addParty(s, { name: "Northwind Pumps Ltd", country: "GB" }, analyst);
  const consignee = await addParty(s, { name: "Zorvath Heavy Industries", country: "IR" }, analyst);
  const sh = await createShipment(s, { reference: "HBL-2026-0001", parties: [{ partyId: shipper.id, role: "shipper" }, { partyId: consignee.id, role: "consignee" }] }, analyst);
  assert.equal(shipmentState(s, sh).key, "not_screened");
  await screenShipment(s, idx, sh.id, analyst);
  assert.equal(shipmentState(s, sh).key, "pending");
  for (const c of s.cases.filter((c) => c.partyId === consignee.id)) await changeCase(s, c.id, "false_positive", reviewer, { note: "Test only: synthetic data closure", reason: "Other (explain in notes)" });
  assert.equal(shipmentState(s, sh).key, "no_open");
  assert.ok(!/clear/i.test(shipmentState(s, sh).label));
  const rep = shipmentReport(s, sh.id, { actor: reviewer, manifest: { version: "test", sources: [{ id: "x", name: "Test List", authority: "T", retrieved_at: "2026-12-16T00:00:00Z", record_count: 9, status: "current" }] } });
  assert.equal(rep.title, "Screening activity report: shipment");
  assert.ok(rep.limitations.some((l) => l.includes("not a government certificate")));
  const csv = reportToCSV(rep);
  assert.ok(csv.includes("HBL-2026-0001"));
  assert.ok(csv.includes("Northwind Pumps Ltd"));
  assert.ok(csv.includes("No potential match found"));
  assert.ok(partyReport(s, consignee.id, {}).parties[0].potentialMatches.length >= 1);
  await assert.rejects(createShipment(s, { reference: "HBL-2026-0001", parties: [{ partyId: shipper.id, role: "shipper" }] }, analyst), /already exists/);
});

test("deleting a party needs an owner/admin and a reason; the audit chain still verifies", async () => {
  const s = newState();
  const p = await addParty(s, { name: "Delete Me Ltd" }, analyst);
  await assert.rejects(deleteParty(s, p.id, analyst, "duplicate entry"), /role/);
  await assert.rejects(deleteParty(s, p.id, owner, ""), /reason/);
  await deleteParty(s, p.id, owner, "Duplicate entry created by mistake");
  assert.equal(s.parties.length, 0);
  assert.equal((await verifyChain(s.audit)).ok, true);
  assert.equal(dashboard(s).parties, 0);
});

test("CSV export neutralises spreadsheet formulas", () => {
  assert.equal(csvCell("=HYPERLINK(\"http://x\")"), "\"'=HYPERLINK(\"\"http://x\"\")\"");
  assert.equal(csvCell("+1 555"), "'+1 555");
  assert.equal(csvCell("normal"), "normal");
});

test("CSV import: quotes, embedded newlines, semicolons, mapping, validation, duplicates", () => {
  const rows = parseCSV('Company Name;Country;E-mail\r\n"Acme ""Best"" Ltd";GB;info@acme.example\r\n"Multi\nLine Co";Narnia;bad-email\r\n;US;\r\nAcme "Best" Ltd;GB;\r\n');
  assert.equal(rows.length, 5);
  const map = guessMapping(rows[0]);
  assert.deepEqual(map, { name: 0, country: 1, email: 2 });
  const v = validateRows(rows.slice(1), map, []);
  assert.equal(v.length, 4, "no row is skipped silently");
  assert.equal(v[0].party.name, 'Acme "Best" Ltd');
  assert.deepEqual(v[0].party.identifiers, [["email", "info@acme.example"]]);
  assert.ok(v[1].warnings.some((w) => w.includes("Narnia")));
  assert.ok(v[1].warnings.some((w) => w.includes("bad-email")));
  assert.ok(v[2].errors.includes("Name is empty."));
  assert.equal(v[3].duplicateOf.kind, "file");
});

test("XLSX import reads the first worksheet including shared and inline strings", async () => {
  const buf = await makeXlsx([["Name", "Country", "IMO"], ["Fjord Star Shipping AS", "NO", "9074729"], ["Café Ünïcode GmbH", "DE", ""]]);
  const rows = await readXLSX(buf);
  assert.deepEqual(rows[0], ["Name", "Country", "IMO"]);
  assert.equal(rows[2][0], "Café Ünïcode GmbH");
  const v = validateRows(rows.slice(1), guessMapping(rows[0]), []);
  assert.deepEqual(v[0].party.identifiers, [["imo", "9074729"]]);
});

test("malformed uploads are rejected with a clear message", async () => {
  await assert.rejects(readXLSX(new TextEncoder().encode("not a zip file at all").buffer), /not a valid .xlsx/);
  assert.throws(() => parseCSV("name\n" + "x\n".repeat(20005)), /more than/);
});
