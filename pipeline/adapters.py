"""One adapter per official source. Each adapter knows its URL(s), how to parse the official format, what a healthy
file looks like, and where the authority states a publication date. Nothing is scraped from third-party copies.

Record shape (dataset schema hugo-ts-dataset/2), short keys to keep the file small:
  id   unique id in the dataset: "<source id>:<source record id>"
  src  source id                    list  list name as the authority names it
  auth issuing authority            t     entity | person | vessel | aircraft
  n    primary name                 a     aliases (strong aliases only for OFAC)
  aw   OFAC "weak" aliases (shown to reviewers, not used for name matching)
  c    country codes (address, nationality, citizenship, flag)
  dob  dates or years of birth as published
  prog programmes / regimes         ids   [[kind, value], ...] published identifiers
  ref  official reference URL       sid   the source's own record identifier
  ld   listed / designation date as published
"""
import csv
import io
import re
import xml.etree.ElementTree as ET
from datetime import datetime

from common import clean, country_code, add_id, year_or_date

CSV_LIMIT = 10 ** 9
csv.field_size_limit(CSV_LIMIT)


class Adapter:
    id = ""
    name = ""
    authority = ""
    urls = []                 # list of (label, url)
    parser_version = "1"
    max_age_days = 3          # older than this = "potentially stale"
    min_records = 1
    schedule_note = ""
    deadline_s = 240          # whole-file download time limit

    def published_at(self, files):
        return ""

    def authoritative_count(self, files):
        return None

    def parse(self, files):
        raise NotImplementedError


def _rec(src, list_name, auth, sid, t, n, a=(), c=(), dob=(), prog="", ids=(), ref="", ld="", aw=()):
    r = {"id": f"{src}:{sid}", "src": src, "list": list_name, "auth": auth, "t": t, "n": clean(n), "sid": str(sid)}
    aliases = []
    for x in a:
        x = clean(x)
        if x and x != r["n"] and x not in aliases:
            aliases.append(x)
    if aliases:
        r["a"] = aliases[:40]
    weak = [clean(x) for x in aw if clean(x) and clean(x) not in aliases]
    if weak:
        r["aw"] = weak[:20]
    cs = []
    for x in c:
        cc = country_code(x) if len(str(x)) != 2 else str(x).upper()
        if cc and cc not in cs:
            cs.append(cc)
    if cs:
        r["c"] = cs
    d = [x for x in dict.fromkeys(year_or_date(x) for x in dob) if x]
    if d:
        r["dob"] = d[:6]
    if prog:
        r["prog"] = clean(prog)[:160]
    if ids:
        r["ids"] = list(ids)[:20]
    if ref:
        r["ref"] = ref
    if ld:
        r["ld"] = clean(ld)
    return r


# ---------------- OFAC (US Treasury) — SDN.XML and CONSOLIDATED.XML share one schema ----------------
NS = "{https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/XML}"
OFAC_ID_KIND = {"email address": "email", "website": "web", "phone number": "phone", "telephone": "phone", "mmsi": "mmsi", "swift/bic": "swift"}
OFAC_REG = ("registration number", "registration id", "tax id no.", "business registration number", "company number",
            "unified social credit code (uscc)", "commercial registry number", "legal entity number", "economic register number (cbls)",
            "identification number", "r.f.c.", "ruc #", "nit #", "folio mercantil no.", "government gazette number", "v.a.t. number")
OFAC_TYPE = {"individual": "person", "entity": "entity", "vessel": "vessel", "aircraft": "aircraft"}


def _strip_ns(root):
    for el in root.iter():
        if el.tag.startswith("{"):
            el.tag = el.tag.split("}", 1)[1]
    return root


class OfacXml(Adapter):
    authority = "United States Department of the Treasury, Office of Foreign Assets Control (OFAC)"
    parser_version = "ofac-xml-1"
    file_label = ""
    list_name = ""

    def _root(self, files):
        return _strip_ns(ET.fromstring(files[self.file_label]))

    def published_at(self, files):
        m = re.search(rb"<Publish_Date>(\d{2})/(\d{2})/(\d{4})</Publish_Date>", files[self.file_label][:4000])
        return f"{m.group(3).decode()}-{m.group(1).decode()}-{m.group(2).decode()}" if m else ""

    def authoritative_count(self, files):
        m = re.search(rb"<Record_Count>(\d+)</Record_Count>", files[self.file_label][:4000])
        return int(m.group(1)) if m else None

    def parse(self, files):
        out = []
        for e in self._root(files).iter("sdnEntry"):
            g = lambda k: clean(e.findtext(k))
            uid = g("uid")
            name = " ".join(x for x in (g("firstName"), g("lastName")) if x)
            t = OFAC_TYPE.get(g("sdnType").lower(), "entity")
            strong, weak = [], []
            for aka in e.iter("aka"):
                n = " ".join(x for x in (clean(aka.findtext("firstName")), clean(aka.findtext("lastName"))) if x)
                (weak if clean(aka.findtext("category")).lower() == "weak" else strong).append(n)
            countries = [clean(a.findtext("country")) for a in e.iter("address")]
            countries += [clean(n.findtext("country")) for n in e.iter("nationality")]
            countries += [clean(n.findtext("country")) for n in e.iter("citizenship")]
            vi = e.find("vesselInfo")
            if vi is not None:
                countries.append(clean(vi.findtext("vesselFlag")))
            dobs = [clean(d.findtext("dateOfBirth")) for d in e.iter("dateOfBirthItem")]
            ids = []
            for i in e.iter("id"):
                kind, num = clean(i.findtext("idType")).lower(), clean(i.findtext("idNumber"))
                if kind == "vessel registration identification":
                    add_id(ids, "imo", num)
                elif kind in OFAC_ID_KIND:
                    add_id(ids, OFAC_ID_KIND[kind], num)
                elif kind in OFAC_REG:
                    add_id(ids, "reg", num)
            progs = "; ".join(clean(p.text) for p in e.iter("program") if clean(p.text))
            out.append(_rec(self.id, self.list_name, self.authority, uid, t, name, strong, countries, dobs, progs, ids,
                            "https://sanctionssearch.ofac.treas.gov/", "", weak))
        return out


class OfacSdn(OfacXml):
    id = "ofac_sdn"
    name = "OFAC Specially Designated Nationals and Blocked Persons List (SDN)"
    list_name = "OFAC SDN List"
    file_label = "SDN.XML"
    urls = [("SDN.XML", "https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.XML")]
    min_records = 8000
    schedule_note = "Updated irregularly, often several times a week."


class OfacConsolidated(OfacXml):
    id = "ofac_cons"
    name = "OFAC Consolidated Sanctions List (Non-SDN lists)"
    list_name = "OFAC Consolidated (Non-SDN)"
    file_label = "CONSOLIDATED.XML"
    urls = [("CONSOLIDATED.XML", "https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/CONSOLIDATED.XML")]
    min_records = 150
    max_age_days = 3
    schedule_note = "Updated irregularly."


# ---------------- US Consolidated Screening List (Department of Commerce / trade.gov) ----------------
CSL_AGENCY = {"Treasury": "United States Department of the Treasury (OFAC)", "Bureau of Industry and Security": "United States Department of Commerce, Bureau of Industry and Security (BIS)",
              "State": "United States Department of State"}


class UsCsl(Adapter):
    id = "us_csl"
    name = "US Consolidated Screening List (CSL)"
    authority = "United States Department of Commerce, International Trade Administration (publisher; each list keeps its own agency)"
    urls = [("consolidated.csv", "https://data.trade.gov/downloadable_consolidated_screening_list/v1/consolidated.csv")]
    parser_version = "csl-csv-1"
    min_records = 8000
    schedule_note = "Rebuilt daily by trade.gov from the member lists."

    def parse(self, files):
        out = []
        text = files["consolidated.csv"].decode("utf-8-sig")
        for r in csv.DictReader(io.StringIO(text, newline="")):
            src_list = clean(r.get("source"))
            agency = next((v for k, v in CSL_AGENCY.items() if k in src_list), src_list)
            short = re.sub(r"\s*-\s*[^-]+$", "", src_list) or src_list
            t = {"individual": "person", "entity": "entity", "vessel": "vessel", "aircraft": "aircraft"}.get(clean(r.get("type")).lower(), "entity")
            countries = []
            for a in (r.get("addresses") or "").split(";"):
                bits = [b.strip() for b in a.split(",") if b.strip()]
                if bits:
                    countries.append(bits[-1])
            countries += [x for x in re.split(r"[;,]", r.get("nationalities") or "") if x.strip()]
            countries += [x for x in re.split(r"[;,]", r.get("citizenships") or "") if x.strip()]
            if r.get("vessel_flag"):
                countries.append(r["vessel_flag"])
            ids = []
            for part in (r.get("ids") or "").split(";"):
                bits = [b.strip() for b in part.split(",")]
                if len(bits) < 2 or not bits[1]:
                    continue
                kind, val = bits[0].lower(), bits[1]
                if kind == "email address":
                    add_id(ids, "email", val)
                elif kind == "website":
                    add_id(ids, "web", val)
                elif kind.startswith("phone"):
                    add_id(ids, "phone", val)
                elif kind == "vessel registration identification":
                    add_id(ids, "imo", val)
                elif kind == "mmsi":
                    add_id(ids, "mmsi", val)
                elif kind == "swift/bic":
                    add_id(ids, "swift", val)
                elif kind in OFAC_REG:
                    add_id(ids, "reg", val)
            sid = clean(r.get("entity_number")) or clean(r.get("_id"))
            rec = _rec(self.id, short, agency, sid, t, r.get("name"), (r.get("alt_names") or "").split(";"), countries,
                       (r.get("dates_of_birth") or "").split(";"), r.get("programs") or "", ids,
                       clean(r.get("source_information_url")) or clean(r.get("source_list_url")), r.get("start_date") or "")
            rec["agency_list"] = src_list
            out.append(rec)
        return out


# ---------------- UK Sanctions List (FCDO) ----------------
class UkSanctions(Adapter):
    id = "uk_fcdo"
    name = "UK Sanctions List"
    authority = "United Kingdom Foreign, Commonwealth and Development Office (FCDO)"
    urls = [("UK-Sanctions-List.csv", "https://sanctionslist.fcdo.gov.uk/docs/UK-Sanctions-List.csv")]
    parser_version = "uk-csv-1"
    min_records = 3000
    schedule_note = "Updated when designations change; the FCDO publishes the file the same day. The old OFSI Consolidated List stopped updating on 28 January 2026 and is not used."

    def published_at(self, files):
        m = re.match(rb"\xef?\xbb?\xbf?Report Date:\s*(\d{1,2}-[A-Za-z]{3}-\d{4})", files["UK-Sanctions-List.csv"][:200])
        if not m:
            return ""
        return datetime.strptime(m.group(1).decode(), "%d-%b-%Y").strftime("%Y-%m-%d")

    def parse(self, files):
        f = io.StringIO(files["UK-Sanctions-List.csv"].decode("utf-8-sig"), newline="")
        f.readline()
        groups = {}
        for r in csv.DictReader(f):
            gid = clean(r.get("Unique ID") or r.get("OFSI Group ID"))
            parts = [clean(r.get(f"Name {i}")) for i in (1, 2, 3, 4, 5)]
            name = " ".join(p for p in parts + [clean(r.get("Name 6"))] if p)
            g = groups.setdefault(gid, {"primary": "", "names": [], "type": "", "c": [], "dob": [], "regime": "", "ids": [], "ld": ""})
            nonlatin = clean(r.get("Name non-latin script"))
            if name:
                if (r.get("Name type") or "").lower().startswith("primary") and not g["primary"]:
                    g["primary"] = name
                elif name not in g["names"]:
                    g["names"].append(name)
            if nonlatin and nonlatin not in g["names"]:
                g["names"].append(nonlatin)
            g["type"] = g["type"] or clean(r.get("Designation Type"))
            g["regime"] = g["regime"] or clean(r.get("Regime Name"))
            g["ld"] = g["ld"] or clean(r.get("Date Designated"))
            for k in ("Address Country", "Nationality(/ies)", "Country of birth", "Current believed flag of ship"):
                for piece in re.split(r"[;|]|\(\d+\)", r.get(k) or ""):
                    if clean(piece):
                        g["c"].append(clean(piece))
            for piece in re.split(r"[;|]|\(\d+\)", r.get("D.O.B") or ""):
                if clean(piece):
                    g["dob"].append(clean(piece).replace("dd/mm/", "").replace("dd/", ""))
            for col, kind in (("Email address", "email"), ("Website", "web"), ("Phone number", "phone"),
                              ("Business registration number (s)", "reg"), ("IMO number", "imo")):
                for piece in re.split(r"[;|]|\s{2,}|\(\d+\)", r.get(col) or ""):
                    add_id(g["ids"], kind, piece)
        out = []
        for gid, g in groups.items():
            primary = g["primary"] or (g["names"].pop(0) if g["names"] else "")
            if not primary:
                continue
            ty = g["type"].lower()
            t = "person" if ty.startswith("individual") else "vessel" if "ship" in ty else "entity"
            out.append(_rec(self.id, "UK Sanctions List", self.authority, gid, t, primary, g["names"], g["c"], g["dob"], g["regime"], g["ids"],
                            "https://search-uk-sanctions-list.service.gov.uk/", g["ld"]))
        return out


# ---------------- EU consolidated financial sanctions (European Commission) ----------------
class EuFsf(Adapter):
    id = "eu_fsf"
    name = "EU Consolidated List of Persons, Groups and Entities Subject to EU Financial Sanctions"
    authority = "European Commission (DG FISMA), on behalf of the Council of the European Union"
    urls = [("csvFullSanctionsList_1_1.csv", "https://webgate.ec.europa.eu/fsd/fsf/public/files/csvFullSanctionsList_1_1/content?token=dG9rZW4tMjAxNw")]
    parser_version = "eu-csv-1"
    min_records = 3000
    deadline_s = 900          # the EU server is often slow (it stalled for 4+ minutes on 21 Nov and 16 Dec 2026)
    schedule_note = "Updated when the Council adopts new acts."

    def published_at(self, files):
        head = files["csvFullSanctionsList_1_1.csv"][:6000].decode("utf-8-sig", "replace").splitlines()
        if len(head) < 2:
            return ""
        cols = head[0].split(";")
        if "fileGenerationDate" not in cols:
            return ""
        val = head[1].split(";")[cols.index("fileGenerationDate")]
        try:
            return datetime.strptime(val.strip(), "%Y-%m-%d").strftime("%Y-%m-%d")
        except ValueError:
            m = re.search(r"\d{4}-\d{2}-\d{2}", val)
            return m.group(0) if m else ""

    def parse(self, files):
        groups = {}
        text = files["csvFullSanctionsList_1_1.csv"].decode("utf-8-sig")
        for r in csv.DictReader(io.StringIO(text, newline=""), delimiter=";"):
            lid = clean(r.get("Entity_LogicalId"))
            if not lid:
                continue
            g = groups.setdefault(lid, {"names": [], "type": clean(r.get("Entity_SubjectType_ClassificationCode")), "c": [], "dob": [],
                                        "prog": clean(r.get("Entity_Regulation_Programme")), "ref": clean(r.get("Entity_EU_ReferenceNumber")),
                                        "url": clean(r.get("Entity_Regulation_PublicationUrl")), "ids": [], "ld": clean(r.get("Entity_DesignationDate"))})
            n = clean(r.get("NameAlias_WholeName"))
            if n and n not in g["names"]:
                g["names"].append(n)
            for k in ("Address_CountryIso2Code", "Citizenship_CountryIso2Code", "BirthDate_CountryIso2Code"):
                v = clean(r.get(k))
                if v and v != "00":
                    g["c"].append(v)
            if clean(r.get("BirthDate_BirthDate")):
                g["dob"].append(clean(r.get("BirthDate_BirthDate")))
            elif clean(r.get("BirthDate_Year")):
                g["dob"].append(clean(r.get("BirthDate_Year")))
            num, kind = clean(r.get("Identification_Number")), clean(r.get("Identification_TypeCode")).lower()
            if kind == "imo":
                add_id(g["ids"], "imo", num)
            elif kind == "swiftbic":
                add_id(g["ids"], "swift", num)
            elif kind in ("regnumber", "fiscalcode", "taxid", "euvat", "other"):
                add_id(g["ids"], "reg", num)
            info = r.get("Address_ContactInfo") or ""
            for m in re.findall(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}", info):
                add_id(g["ids"], "email", m)
            for m in re.findall(r"(?:https?://|www\.)[^\s\]\[;,]+", info):
                add_id(g["ids"], "web", m)
        out = []
        for lid, g in groups.items():
            latin = [n for n in g["names"] if re.search(r"[A-Za-z]", n)]
            names = latin + [n for n in g["names"] if n not in latin]
            if not names:
                continue
            t = "person" if g["type"] == "person" else "entity"
            out.append(_rec(self.id, "EU Financial Sanctions", self.authority, lid, t, names[0], names[1:], g["c"], g["dob"], g["prog"], g["ids"],
                            g["url"] or "https://data.europa.eu/data/datasets/consolidated-list-of-persons-groups-and-entities-subject-to-eu-financial-sanctions", g["ld"]))
            if g["ref"]:
                out[-1]["eu_ref"] = g["ref"]
        return out


# ---------------- UN Security Council Consolidated List ----------------
class UnScsl(Adapter):
    id = "un_sc"
    name = "United Nations Security Council Consolidated List"
    authority = "United Nations Security Council"
    urls = [("consolidated.xml", "https://scsanctions.un.org/resources/xml/en/consolidated.xml")]
    parser_version = "un-xml-1"
    min_records = 600
    max_age_days = 7
    schedule_note = "Updated when a sanctions committee amends the list."

    def published_at(self, files):
        m = re.search(rb'dateGenerated="(\d{4}-\d{2}-\d{2})', files["consolidated.xml"][:2000])
        return m.group(1).decode() if m else ""

    def parse(self, files):
        root = ET.fromstring(files["consolidated.xml"])
        out = []
        for kind, tag in (("person", "INDIVIDUAL"), ("entity", "ENTITY")):
            for el in root.iter(tag):
                g = lambda k: clean(el.findtext(k))
                name = " ".join(x for x in (g("FIRST_NAME"), g("SECOND_NAME"), g("THIRD_NAME"), g("FOURTH_NAME")) if x)
                aliases = [clean(a.findtext("ALIAS_NAME")) for a in el.iter(f"{tag}_ALIAS") if clean(a.findtext("ALIAS_NAME"))]
                if g("NAME_ORIGINAL_SCRIPT"):
                    aliases.append(g("NAME_ORIGINAL_SCRIPT"))
                countries = [clean(a.findtext("COUNTRY")) for a in el.iter(f"{tag}_ADDRESS")]
                countries += [clean(v.text) for v in el.findall("NATIONALITY/VALUE")]
                dobs = []
                for d in el.iter("INDIVIDUAL_DATE_OF_BIRTH"):
                    dobs.append(clean(d.findtext("DATE")) or clean(d.findtext("YEAR")))
                ref = g("REFERENCE_NUMBER") or g("DATAID")
                out.append(_rec(self.id, "UN Security Council Consolidated List", self.authority, g("DATAID") or ref, kind, name, aliases, countries, dobs,
                                g("UN_LIST_TYPE"), [], "https://main.un.org/securitycouncil/en/content/un-sc-consolidated-list", g("LISTED_ON")))
                out[-1]["un_ref"] = ref
        return out


# ---------------- Canada: Consolidated Canadian Autonomous Sanctions List (SEMA and JVCFOA) ----------------
class CanadaSema(Adapter):
    id = "ca_sema"
    name = "Consolidated Canadian Autonomous Sanctions List"
    authority = "Global Affairs Canada"
    urls = [("sema-lmes.xml", "https://www.international.gc.ca/world-monde/assets/office_docs/international_relations-relations_internationales/sanctions/sema-lmes.xml")]
    parser_version = "ca-xml-1"
    min_records = 2000
    max_age_days = 7
    schedule_note = "Canada's autonomous sanctions only (SEMA and the Justice for Victims of Corrupt Foreign Officials Act). It is not every Canadian restriction; UN sanctions applied by Canada are covered by the UN list."

    def parse(self, files):
        out = []
        for i, rec in enumerate(ET.fromstring(files["sema-lmes.xml"])):
            d = {c.tag.split("-")[0]: clean(c.text) for c in rec}
            person = " ".join(x for x in (d.get("GivenName", ""), d.get("LastName", "")) if x)
            name = d.get("EntityOrShip") or person
            if not name:
                continue
            aliases = [a.strip(" ,") for a in re.split(r";|a\.k\.a\.?|f\.k\.a\.?", d.get("Aliases", "")) if clean(a).strip(" ,")]
            t = "vessel" if d.get("ShipIMONumber") else ("person" if person and not d.get("EntityOrShip") else "entity")
            ids = []
            if d.get("ShipIMONumber"):
                add_id(ids, "imo", d["ShipIMONumber"])
            country = d.get("Country", "").split(" / ")[0]
            sid = f"{country}-{d.get('Schedule', '')}-{d.get('Item', i)}"
            dob = d.get("DateOfBirthOrShipBuildDate", "") if t == "person" else ""
            out.append(_rec(self.id, "Canada Autonomous Sanctions", self.authority, sid, t, name, aliases, [country] if country else [], [dob] if dob else [],
                            ("Schedule " + d["Schedule"]) if d.get("Schedule") else "", ids,
                            "https://www.international.gc.ca/world-monde/international_relations-relations_internationales/sanctions/consolidated-consolide.aspx?lang=eng",
                            d.get("DateOfListing", "")))
        return out


ADAPTERS = [OfacSdn(), OfacConsolidated(), UsCsl(), UkSanctions(), EuFsf(), UnScsl(), CanadaSema()]
