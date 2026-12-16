"""Pipeline tests: parsers for every official format (small synthetic files, fictional names only),
validation, anomaly detection, rollback to the last valid copy, and release refusal.
Run:  python -m unittest discover -s pipeline/tests -v
"""
import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import common  # noqa: E402
import adapters  # noqa: E402

OFAC_XML = b"""<?xml version="1.0" standalone="yes"?>
<sdnList xmlns="https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/XML">
  <publshInformation><Publish_Date>12/15/2026</Publish_Date><Record_Count>2</Record_Count></publshInformation>
  <sdnEntry><uid>101</uid><lastName>ZORVATH TEST LOGISTICS LLC</lastName><sdnType>Entity</sdnType>
    <programList><program>TEST</program></programList>
    <idList><id><uid>1</uid><idType>Email Address</idType><idNumber>ops@zorvath.example</idNumber></id>
            <id><uid>2</uid><idType>Registration Number</idType><idNumber>REG-445566</idNumber></id></idList>
    <akaList><aka><uid>5</uid><type>a.k.a.</type><category>strong</category><lastName>ZORVATH LOGISTICS</lastName></aka>
             <aka><uid>6</uid><type>a.k.a.</type><category>weak</category><lastName>ZTL</lastName></aka></akaList>
    <addressList><address><uid>9</uid><country>Iran</country></address></addressList></sdnEntry>
  <sdnEntry><uid>102</uid><lastName>OCEAN TESTSHIP</lastName><sdnType>Vessel</sdnType>
    <idList><id><uid>3</uid><idType>Vessel Registration Identification</idType><idNumber>IMO 9074729</idNumber></id></idList>
    <vesselInfo><vesselFlag>Korea, North</vesselFlag></vesselInfo></sdnEntry>
</sdnList>"""

UK_CSV = ("Report Date: 15-Dec-2026\r\n"
          "Last Updated,Unique ID,OFSI Group ID,Name 6,Name 1,Name 2,Name 3,Name 4,Name 5,Name type,Name non-latin script,Regime Name,Designation Type,Date Designated,Address Country,Nationality(/ies),Country of birth,Current believed flag of ship,D.O.B,Email address,Website,Phone number,Business registration number (s),IMO number\r\n"
          "x,UKT0001,1,Petrov,Ivan,,,,,Primary name,Иван Петров,Test Regime,Individual,01/01/2025,Russia,Russia,,,14/03/1968,,,,,\r\n"
          "x,UKT0001,1,Petroff,Ivan,,,,,Alias,,Test Regime,Individual,01/01/2025,,,,,,,,,,\r\n"
          "x,UKT0002,2,Fictional Freight Ltd,,,,,,Primary name,,Test Regime,Entity,02/02/2025,United Arab Emirates,,,,,info@fictional.example,www.fictional.example,+971 4 555 0100,,\r\n").encode("utf-8")

EU_CSV = ("﻿fileGenerationDate;Entity_LogicalId;Entity_EU_ReferenceNumber;Entity_SubjectType_ClassificationCode;Entity_Regulation_Programme;Entity_Regulation_PublicationUrl;Entity_DesignationDate;NameAlias_WholeName;Address_CountryIso2Code;Citizenship_CountryIso2Code;BirthDate_CountryIso2Code;BirthDate_BirthDate;BirthDate_Year;Identification_Number;Identification_TypeCode;Address_ContactInfo\n"
          "2026-12-10;5001;EU.1.1;enterprise;TEST;https://eur-lex.example/x;2025-01-01;Velmora Test Shipping;AE;;;;;IMO 9074729;imo;\n"
          "2026-12-10;5001;EU.1.1;enterprise;TEST;https://eur-lex.example/x;2025-01-01;Велмора;;;;;;;;email: a@velmora.example\n"
          "2026-12-10;5002;EU.2.2;person;TEST;;2025-02-01;Anna Fictiva;00;BY;;1970-01-02;;;;\n").encode("utf-8")

UN_XML = b"""<?xml version="1.0" encoding="UTF-8"?>
<CONSOLIDATED_LIST dateGenerated="2026-12-16T00:00:02.458Z"><INDIVIDUALS>
<INDIVIDUAL><DATAID>900001</DATAID><FIRST_NAME>TEST</FIRST_NAME><SECOND_NAME>PERSON ONE</SECOND_NAME><UN_LIST_TYPE>TST</UN_LIST_TYPE>
<REFERENCE_NUMBER>TSTi.001</REFERENCE_NUMBER><LISTED_ON>2020-01-01</LISTED_ON><NATIONALITY><VALUE>Syrian Arab Republic</VALUE></NATIONALITY>
<INDIVIDUAL_ALIAS><QUALITY>Good</QUALITY><ALIAS_NAME>T. P. One</ALIAS_NAME></INDIVIDUAL_ALIAS>
<INDIVIDUAL_DATE_OF_BIRTH><TYPE_OF_DATE>EXACT</TYPE_OF_DATE><DATE>1961-05-05</DATE></INDIVIDUAL_DATE_OF_BIRTH></INDIVIDUAL>
</INDIVIDUALS><ENTITIES><ENTITY><DATAID>900002</DATAID><FIRST_NAME>TEST FRONT COMPANY</FIRST_NAME><UN_LIST_TYPE>TST</UN_LIST_TYPE>
<REFERENCE_NUMBER>TSTe.001</REFERENCE_NUMBER><ENTITY_ADDRESS><COUNTRY>Democratic People's Republic of Korea</COUNTRY></ENTITY_ADDRESS></ENTITY></ENTITIES>
</CONSOLIDATED_LIST>"""

CA_XML = """<?xml version="1.0" encoding="UTF-8"?><data-set>
<record><Country-Pays>Belarus / Bélarus</Country-Pays><LastName-NomDeFamille>Testovich</LastName-NomDeFamille><GivenName-Prenom>Pavel</GivenName-Prenom>
<DateOfBirthOrShipBuildDate-DateDeNaissanceOuDateDeConstructionDuNavire>1972</DateOfBirthOrShipBuildDate-DateDeNaissanceOuDateDeConstructionDuNavire>
<Schedule-Annexe>1, Part 1</Schedule-Annexe><Item-NumeroDarticle>1</Item-NumeroDarticle><DateOfListing-DateDinscription>2020-09-28</DateOfListing-DateDinscription></record>
<record><Country-Pays>Russia / Russie</Country-Pays><EntityOrShip-EntiteOuNavire>Testflot Tanker</EntityOrShip-EntiteOuNavire><ShipIMONumber-NumeroOMINavire>9074729</ShipIMONumber-NumeroOMINavire>
<Schedule-Annexe>1, Part 2</Schedule-Annexe><Item-NumeroDarticle>7</Item-NumeroDarticle><Aliases-Alias>Test Flot; a.k.a. TF Tanker</Aliases-Alias></record>
</data-set>""".encode("utf-8")

CSL_CSV = ("_id,source,entity_number,type,programs,name,addresses,alt_names,citizenships,dates_of_birth,nationalities,source_information_url,source_list_url,ids,start_date,vessel_flag\r\n"
           "a1,Entity List (EL) - Bureau of Industry and Security,,Entity,EAR,Fictional Electronics Co,\"1 Road, Shenzhen, CN\",Fictional Elec,,,,https://bis.example,,\"Website, www.fictional-elec.example\",2024-01-01,\r\n"
           "a2,Specially Designated Nationals (SDN) - Treasury Department,101,Entity,TEST,ZORVATH TEST LOGISTICS LLC,\"Tehran, IR\",,,,,https://ofac.example,,,,\r\n").encode("utf-8")


class Parsers(unittest.TestCase):
    def test_ofac(self):
        ad = adapters.OfacSdn()
        files = {"SDN.XML": OFAC_XML}
        recs = ad.parse(files)
        self.assertEqual(len(recs), 2)
        self.assertEqual(ad.published_at(files), "2026-12-15")
        self.assertEqual(ad.authoritative_count(files), 2)
        z = recs[0]
        self.assertEqual(z["id"], "ofac_sdn:101")
        self.assertEqual(z["a"], ["ZORVATH LOGISTICS"])
        self.assertEqual(z["aw"], ["ZTL"], "weak aliases kept apart")
        self.assertEqual(z["c"], ["IR"])
        self.assertIn(["email", "ops@zorvath.example"], z["ids"])
        self.assertEqual(recs[1]["t"], "vessel")
        self.assertEqual(recs[1]["c"], ["KP"])
        self.assertIn(["imo", "IMO 9074729"], recs[1]["ids"])

    def test_uk(self):
        ad = adapters.UkSanctions()
        files = {"UK-Sanctions-List.csv": UK_CSV}
        recs = ad.parse(files)
        self.assertEqual(ad.published_at(files), "2026-12-15")
        ivan = next(r for r in recs if r["sid"] == "UKT0001")
        self.assertEqual(ivan["n"], "Ivan Petrov")
        self.assertIn("Ivan Petroff", ivan["a"])
        self.assertIn("Иван Петров", ivan["a"])
        self.assertEqual(ivan["dob"], ["1968-03-14"])
        f = next(r for r in recs if r["sid"] == "UKT0002")
        self.assertEqual(f["c"], ["AE"])
        self.assertEqual(sorted(k for k, _ in f["ids"]), ["email", "phone", "web"])

    def test_eu(self):
        ad = adapters.EuFsf()
        files = {"csvFullSanctionsList_1_1.csv": EU_CSV}
        recs = ad.parse(files)
        self.assertEqual(ad.published_at(files), "2026-12-10")
        v = next(r for r in recs if r["sid"] == "5001")
        self.assertEqual(v["n"], "Velmora Test Shipping")
        self.assertIn("Велмора", v["a"])
        self.assertIn(["imo", "IMO 9074729"], v["ids"])
        self.assertIn(["email", "a@velmora.example"], v["ids"])
        p = next(r for r in recs if r["sid"] == "5002")
        self.assertEqual(p["t"], "person")
        self.assertEqual(p["c"], ["BY"], "00 = unknown country is ignored")

    def test_un(self):
        ad = adapters.UnScsl()
        files = {"consolidated.xml": UN_XML}
        recs = ad.parse(files)
        self.assertEqual(ad.published_at(files), "2026-12-16")
        self.assertEqual(recs[0]["n"], "TEST PERSON ONE")
        self.assertEqual(recs[0]["c"], ["SY"])
        self.assertEqual(recs[0]["dob"], ["1961-05-05"])
        self.assertEqual(recs[1]["c"], ["KP"])
        self.assertEqual(recs[1]["un_ref"], "TSTe.001")

    def test_canada(self):
        ad = adapters.CanadaSema()
        recs = ad.parse({"sema-lmes.xml": CA_XML})
        self.assertEqual(ad.published_at({"sema-lmes.xml": CA_XML}), "", "Canada publishes no date in the file: none is invented")
        self.assertEqual(recs[0]["n"], "Pavel Testovich")
        self.assertEqual(recs[0]["c"], ["BY"])
        self.assertEqual(recs[0]["dob"], ["1972"])
        self.assertEqual(recs[1]["t"], "vessel")
        self.assertIn("TF Tanker", recs[1]["a"])

    def test_csl_keeps_agency(self):
        recs = adapters.UsCsl().parse({"consolidated.csv": CSL_CSV})
        self.assertEqual(recs[0]["list"], "Entity List (EL)")
        self.assertIn("Bureau of Industry and Security", recs[0]["auth"])
        self.assertEqual(recs[0]["c"], ["CN"])
        self.assertIn("Treasury", recs[1]["auth"])

    def test_dates_never_invented(self):
        self.assertEqual(common.year_or_date("circa 1960"), "1960")
        self.assertEqual(common.year_or_date("05 Jan 1960"), "1960-01-05")
        self.assertEqual(common.year_or_date("unknown"), "")


class BuildSafety(unittest.TestCase):
    """Uses a temporary cache and fake downloads, so it never touches the network or the real cache."""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        os.environ["TS_PIPELINE_CACHE"] = str(self.tmp / "cache")
        os.environ["TS_PIPELINE_OUT"] = str(self.tmp / "out")
        import importlib
        import build
        self.build = importlib.reload(build)
        self.ad = adapters.OfacSdn()
        self.ad.min_records = 1

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)
        os.environ.pop("TS_PIPELINE_CACHE", None)
        os.environ.pop("TS_PIPELINE_OUT", None)

    def fake(self, body):
        return mock.patch.object(self.build, "download", return_value=(body, {"http_status": 200, "final_url_host": "x", "last_modified": "", "etag": "", "content_type": ""}))

    def test_good_download_is_stored(self):
        with self.fake(OFAC_XML):
            entry, recs = self.build.run_source(self.ad, False, False)
        self.assertEqual(entry["status"], "current")
        self.assertEqual(entry["record_count"], 2)
        self.assertEqual(entry["published_at"], "2026-12-15")
        self.assertEqual(len(entry["sha256"]), 64)

    def test_failed_download_keeps_last_valid(self):
        with self.fake(OFAC_XML):
            self.build.run_source(self.ad, False, False)
        with mock.patch.object(self.build, "download", side_effect=TimeoutError("server too slow")):
            entry, recs = self.build.run_source(self.ad, False, False)
        self.assertEqual(entry["status"], "failed_using_last_valid")
        self.assertEqual(len(recs), 2, "the previous valid records are still used")
        self.assertIn("server too slow", entry["last_error"])
        self.assertTrue(entry["last_failure_at"])

    def test_broken_file_does_not_replace_valid_copy(self):
        with self.fake(OFAC_XML):
            self.build.run_source(self.ad, False, False)
        broken = OFAC_XML.replace(b"<Record_Count>2</Record_Count>", b"<Record_Count>5000</Record_Count>")
        with self.fake(broken):
            entry, recs = self.build.run_source(self.ad, False, False)
        self.assertEqual(entry["status"], "failed_using_last_valid")
        self.assertIn("says it holds 5000", entry["validation"]["errors"][0])
        cached = (self.tmp / "cache" / "ofac_sdn" / "files" / "SDN.XML").read_bytes()
        self.assertEqual(cached, OFAC_XML, "the cache still holds the last valid file")

    def test_unparseable_file_rejected(self):
        with self.fake(OFAC_XML):
            self.build.run_source(self.ad, False, False)
        with self.fake(b"<html>maintenance page</html>" * 100):
            entry, _ = self.build.run_source(self.ad, False, False)
        self.assertEqual(entry["status"], "failed_using_last_valid")

    def test_record_count_anomaly(self):
        meta_dir = self.tmp / "cache" / "ofac_sdn"
        with self.fake(OFAC_XML):
            self.build.run_source(self.ad, False, False)
        meta = json.loads((meta_dir / "meta.json").read_text())
        meta["record_count"] = 100          # pretend the last valid release had 100 records
        (meta_dir / "meta.json").write_text(json.dumps(meta))
        with self.fake(OFAC_XML):
            entry, _ = self.build.run_source(self.ad, False, False)
        self.assertEqual(entry["status"], "failed_using_last_valid")
        self.assertIn("fell from 100 to 2", entry["validation"]["errors"][0])
        with self.fake(OFAC_XML):
            entry, _ = self.build.run_source(self.ad, False, True)
        self.assertEqual(entry["status"], "current", "a person can accept a checked anomaly")

    def test_no_copy_at_all_is_unavailable(self):
        with mock.patch.object(self.build, "download", side_effect=OSError("network down")):
            entry, recs = self.build.run_source(self.ad, False, False)
        self.assertEqual(entry["status"], "unavailable")
        self.assertEqual(recs, [])

    def test_release_refused_when_too_small(self):
        with mock.patch.object(self.build, "download", side_effect=OSError("network down")):
            code = self.build.main([])
        self.assertEqual(code, 2)
        self.assertFalse((self.tmp / "out" / "latest.json").exists())


if __name__ == "__main__":
    unittest.main()
