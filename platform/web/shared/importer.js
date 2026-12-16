// Bulk import: CSV and XLSX reading, column mapping, validation and duplicate detection.
// Everything runs on the user's device. No file is uploaded anywhere.
import { fold, toCountryCode, normId, imoCheck } from "./normalize.js";
import { PARTY_TYPES } from "./engine.js";

export const MAX_FILE_BYTES = 10 * 1024 * 1024;   // 10 MB
export const MAX_ROWS = 20000;
const MAX_UNZIPPED = 60 * 1024 * 1024;           // protects against zip bombs

export const ROLES = { customer: "Customer", supplier: "Supplier", shipper: "Shipper", consignee: "Consignee", importer: "Importer",
  exporter: "Exporter", forwarder: "Freight forwarder", beneficial_owner: "Beneficial owner", notify: "Notify party", end_user: "End user",
  carrier: "Carrier", vessel: "Vessel", bank: "Bank", other: "Other" };

export const FIELDS = {
  name: { label: "Name (required)", re: /^(name|full name|party|party name|company|company name|customer|customer name|consignee|shipper|supplier|account|legal name|business name)$/ },
  type: { label: "Type (company / individual / vessel)", re: /^(type|party type|entity type|kind)$/ },
  role: { label: "Role", re: /^(role|party role|relationship)$/ },
  country: { label: "Country", re: /^(country|country code|nation|country of registration|domicile)$/ },
  email: { label: "Email", re: /^(e ?mail|e ?mail address|contact e ?mail)$/ },
  phone: { label: "Phone", re: /^(phone|telephone|tel|mobile|phone number)$/ },
  web: { label: "Website", re: /^(web|website|url|site|domain)$/ },
  reg: { label: "Registration / tax number", re: /^(reg|registration|registration number|company number|tax id|vat|vat number|tax number|ein|crn)$/ },
  imo: { label: "IMO number", re: /^(imo|imo number|imo no)$/ },
  dob: { label: "Date of birth (individuals)", re: /^(dob|date of birth|birth date|birthdate)$/ },
  reference: { label: "Your reference", re: /^(ref|reference|customer id|account number|id|code)$/ },
  notes: { label: "Notes", re: /^(notes?|comments?|remarks?)$/ },
};

export const TEMPLATE_CSV = "name,type,role,country,email,phone,website,registration,imo,date_of_birth,reference,notes\r\n" +
  "Example Trading Ltd,company,customer,GB,info@example.com,+44 20 7946 0000,example.com,01234567,,,CUST-001,Demonstration row: replace it\r\n";

/** RFC 4180 CSV parser (quoted fields, doubled quotes, line breaks inside quotes). Detects , ; or tab. */
export function parseCSV(text) {
  const s = String(text || "").replace(/^﻿/, "");
  const first = s.split(/\r?\n/, 1)[0] || "";
  const counts = { ",": 0, ";": 0, "\t": 0 };
  let q = false;
  for (const c of first) { if (c === '"') q = !q; else if (!q && c in counts) counts[c]++; }
  const delim = Object.keys(counts).sort((a, b) => counts[b] - counts[a])[0] || ",";
  const rows = [];
  let row = [], cur = "", inQ = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inQ) {
      if (c === '"') { if (s[i + 1] === '"') { cur += '"'; i++; } else inQ = false; }
      else cur += c;
    } else if (c === '"' && cur === "") inQ = true;
    else if (c === delim) { row.push(cur); cur = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && s[i + 1] === "\n") i++;
      row.push(cur); cur = "";
      if (row.some((x) => x.trim() !== "")) rows.push(row);
      row = [];
      if (rows.length > MAX_ROWS + 1) throw new Error(`The file has more than ${MAX_ROWS.toLocaleString("en-US")} rows. Split it into smaller files.`);
    } else cur += c;
  }
  row.push(cur);
  if (row.some((x) => x.trim() !== "")) rows.push(row);
  return rows.map((r) => r.map((x) => x.trim()));
}

// ---------- XLSX (Office Open XML) reader: zip container + sheet XML, first worksheet only ----------
async function inflateRaw(bytes) {
  const ds = new DecompressionStream("deflate-raw");
  const stream = new Blob([bytes]).stream().pipeThrough(ds);
  const reader = stream.getReader();
  const parts = []; let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_UNZIPPED) { reader.cancel(); throw new Error("The spreadsheet is too large once unpacked."); }
    parts.push(value);
  }
  const out = new Uint8Array(total); let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
async function unzip(buf) {
  const u = new Uint8Array(buf), dv = new DataView(u.buffer, u.byteOffset, u.byteLength);
  let eocd = -1;
  for (let i = u.length - 22; i >= Math.max(0, u.length - 65557); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error("This is not a valid .xlsx file.");
  const n = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const files = new Map();
  const td = new TextDecoder();
  for (let k = 0; k < n; k++) {
    if (dv.getUint32(p, true) !== 0x02014b50) throw new Error("This .xlsx file is damaged.");
    const method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true), usize = dv.getUint32(p + 24, true);
    const nl = dv.getUint16(p + 28, true), el = dv.getUint16(p + 30, true), cl = dv.getUint16(p + 32, true), off = dv.getUint32(p + 42, true);
    const name = td.decode(u.subarray(p + 46, p + 46 + nl));
    files.set(name, { method, csize, usize, off });
    p += 46 + nl + el + cl;
  }
  return {
    has: (name) => files.has(name),
    async text(name) {
      const f = files.get(name);
      if (!f) return null;
      if (f.usize > MAX_UNZIPPED) throw new Error("The spreadsheet is too large once unpacked.");
      const lnl = dv.getUint16(f.off + 26, true), lel = dv.getUint16(f.off + 28, true);
      const data = u.subarray(f.off + 30 + lnl + lel, f.off + 30 + lnl + lel + f.csize);
      const raw = f.method === 0 ? data : f.method === 8 ? await inflateRaw(data) : null;
      if (!raw) throw new Error("This .xlsx file uses an unsupported compression method.");
      return td.decode(raw);
    },
  };
}
const xmlText = (s) => s.replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d))).replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&amp;/g, "&");
const colIndex = (ref) => { let n = 0; for (const ch of ref.replace(/\d+/g, "")) n = n * 26 + (ch.charCodeAt(0) - 64); return n - 1; };

/** Read the first worksheet of an .xlsx file into rows of strings. */
export async function readXLSX(arrayBuffer) {
  if (arrayBuffer.byteLength > MAX_FILE_BYTES) throw new Error("The file is larger than 10 MB.");
  const z = await unzip(arrayBuffer);
  const shared = [];
  const ss = await z.text("xl/sharedStrings.xml");
  if (ss) for (const m of ss.matchAll(/<si>([\s\S]*?)<\/si>/g)) shared.push(xmlText((m[1].match(/<t[^>]*>[\s\S]*?<\/t>/g) || []).join("")));
  let sheetPath = "xl/worksheets/sheet1.xml";
  const wb = await z.text("xl/workbook.xml"), rels = await z.text("xl/_rels/workbook.xml.rels");
  if (wb && rels) {
    const firstId = (/<sheet\b[^>]*\br:id="([^"]+)"/.exec(wb) || [])[1];
    const target = firstId && (new RegExp(`<Relationship\\b[^>]*Id="${firstId}"[^>]*Target="([^"]+)"`).exec(rels) || new RegExp(`<Relationship\\b[^>]*Target="([^"]+)"[^>]*Id="${firstId}"`).exec(rels) || [])[1];
    if (target) sheetPath = target.startsWith("/") ? target.slice(1) : "xl/" + target.replace(/^\.\//, "");
  }
  const xml = await z.text(sheetPath);
  if (!xml) throw new Error("The spreadsheet has no readable worksheet.");
  const rows = [];
  for (const rm of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    const row = [];
    for (const cm of rm[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = cm[1], body = cm[2] || "";
      const ref = (/\br="([A-Z]+\d+)"/.exec(attrs) || [])[1];
      const t = (/\bt="(\w+)"/.exec(attrs) || [])[1];
      let v = "";
      if (t === "inlineStr") v = xmlText((body.match(/<t[^>]*>[\s\S]*?<\/t>/g) || []).join(""));
      else { const vm = /<v>([\s\S]*?)<\/v>/.exec(body); v = vm ? xmlText(vm[1]) : ""; if (t === "s") v = shared[Number(v)] ?? ""; }
      row[ref ? colIndex(ref) : row.length] = v.trim();
    }
    for (let i = 0; i < row.length; i++) if (row[i] === undefined) row[i] = "";
    if (row.some((x) => x !== "")) rows.push(row);
    if (rows.length > MAX_ROWS + 1) throw new Error(`The file has more than ${MAX_ROWS.toLocaleString("en-US")} rows. Split it into smaller files.`);
  }
  return rows;
}

/** Guess which column holds which field from the header row. Returns { field: columnIndex }. */
export function guessMapping(header) {
  const map = {};
  const norm = header.map((h) => String(h || "").toLowerCase().replace(/[_\-]+/g, " ").replace(/\s+/g, " ").trim());
  for (const [field, def] of Object.entries(FIELDS)) {
    const i = norm.findIndex((h, k) => def.re.test(h) && !Object.values(map).includes(k));
    if (i >= 0) map[field] = i;
  }
  return map;
}

const TYPE_WORDS = { company: "entity", entity: "entity", organisation: "entity", organization: "entity", business: "entity", corporate: "entity",
  individual: "person", person: "person", natural: "person", vessel: "vessel", ship: "vessel", aircraft: "aircraft" };
const ROLE_WORDS = Object.fromEntries(Object.entries(ROLES).flatMap(([k, v]) => [[k, k], [v.toLowerCase(), k], [k.replace(/_/g, " "), k]]));

export const partyKey = (p) => fold(p.name) + "|" + (p.country || "");

/**
 * Turn rows into validated parties. Nothing is skipped silently: every row comes back with
 * { line, party, errors, warnings, duplicateOf }. Rows with errors are not imported.
 */
export function validateRows(rows, mapping, existingParties = []) {
  const out = [];
  const existing = new Map(existingParties.map((p) => [partyKey(p), p]));
  const seenInFile = new Map();
  const cell = (r, f) => (mapping[f] !== undefined && mapping[f] !== "" ? String(r[mapping[f]] ?? "").trim() : "");
  rows.forEach((r, k) => {
    const errors = [], warnings = [];
    const name = cell(r, "name");
    if (!name) errors.push("Name is empty.");
    else if (name.length > 300) errors.push("Name is longer than 300 characters.");
    const typeRaw = cell(r, "type").toLowerCase();
    const type = typeRaw ? TYPE_WORDS[typeRaw] : "";
    if (typeRaw && !type) warnings.push(`Type “${typeRaw}” is not recognised; left unclassified.`);
    const roleRaw = cell(r, "role").toLowerCase();
    const role = roleRaw ? ROLE_WORDS[roleRaw] || "" : "customer";
    if (roleRaw && !role) warnings.push(`Role “${roleRaw}” is not recognised; set to Other.`);
    const cRaw = cell(r, "country");
    const country = toCountryCode(cRaw);
    if (cRaw && !country) warnings.push(`Country “${cRaw}” is not recognised; left blank.`);
    const identifiers = [];
    for (const t of ["email", "phone", "web", "reg", "imo"]) {
      const raw = cell(r, t);
      if (!raw) continue;
      for (const piece of raw.split(/[;|]/).map((x) => x.trim()).filter(Boolean)) {
        const v = normId(t, piece);
        if (!v) warnings.push(`${FIELDS[t].label.split(" (")[0]} “${piece}” does not look valid; not used for screening.`);
        else {
          if (t === "imo" && !imoCheck(v)) warnings.push(`IMO number ${v} fails its check digit; please verify it.`);
          identifiers.push([t, piece]);
        }
      }
    }
    const dob = cell(r, "dob");
    if (dob && !/\d{4}/.test(dob)) warnings.push(`Date of birth “${dob}” has no year; not used.`);
    const party = { name, type: type || (PARTY_TYPES[typeRaw] !== undefined ? typeRaw : ""), role: role || "other", country, identifiers,
      dob: /\d{4}/.test(dob) ? dob : "", reference: cell(r, "reference"), notes: cell(r, "notes") };
    let duplicateOf = null;
    if (name) {
      const key = partyKey(party);
      if (seenInFile.has(key)) { duplicateOf = { kind: "file", line: seenInFile.get(key) }; warnings.push(`Same name and country as line ${seenInFile.get(key)} in this file.`); }
      else if (existing.has(key)) { duplicateOf = { kind: "directory", id: existing.get(key).id }; warnings.push("Already in your Customer Directory."); }
      else seenInFile.set(key, k + 2);
    }
    out.push({ line: k + 2, party, errors, warnings, duplicateOf });
  });
  return out;
}
