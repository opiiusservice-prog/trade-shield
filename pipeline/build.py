"""Build a dataset release from the official sources.

    python pipeline/build.py                 download every source, validate, build a release
    python pipeline/build.py --offline       rebuild from the last valid copies on disk (no downloads)
    python pipeline/build.py --only uk_fcdo  refresh one source, reuse the last valid copies for the rest
    python pipeline/build.py --accept-anomaly ofac_sdn   accept a record-count jump you have checked by hand

Safety rules (see DATA_SOURCES.md):
  * A source is only replaced by a new download that parses AND passes validation.
  * A failed or suspicious download keeps the last valid copy, and the release says so for that source
    (status "failed_using_last_valid", with the error and the date of the copy that was used).
  * Publication dates are only taken from fields the authority itself publishes. If there is none, it stays empty.
Output: pipeline/out/<version>/dataset.json and manifest.json (unsigned; the server signs it when it is published).
"""
import argparse
import json
import os
import shutil
import sys
import traceback
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from common import HERE, download, sha256, utc_now  # noqa: E402
from adapters import ADAPTERS  # noqa: E402

CACHE = Path(os.environ.get("TS_PIPELINE_CACHE", HERE / "cache"))
OUT = Path(os.environ.get("TS_PIPELINE_OUT", HERE / "out"))
SCHEMA_DATASET = "hugo-ts-dataset/2"
SCHEMA_MANIFEST = "hugo-ts-manifest/1"
MAX_DROP = 0.20      # a fall of more than 20% in records is treated as a broken file
MAX_RISE = 0.60      # a rise of more than 60% needs a person to look first
MIN_TOTAL = 15000    # a release with fewer records overall is refused


class ValidationError(Exception):
    pass


def load_meta(sid):
    p = CACHE / sid / "meta.json"
    return json.loads(p.read_text(encoding="utf-8")) if p.exists() else {}


def save_meta(sid, meta):
    (CACHE / sid).mkdir(parents=True, exist_ok=True)
    tmp = CACHE / sid / "meta.json.tmp"
    tmp.write_text(json.dumps(meta, indent=2), encoding="utf-8")
    os.replace(tmp, CACHE / sid / "meta.json")


def cached_files(ad):
    d = CACHE / ad.id / "files"
    if not d.exists():
        return None
    files = {}
    for label, _ in ad.urls:
        f = d / label
        if not f.exists():
            return None
        files[label] = f.read_bytes()
    return files


def store_files(ad, files):
    """Replace the cached copy only after the new files were validated (write to a new folder, then swap)."""
    base = CACHE / ad.id
    base.mkdir(parents=True, exist_ok=True)
    new, old = base / "files.new", base / "files.old"
    shutil.rmtree(new, ignore_errors=True)
    new.mkdir()
    for label, data in files.items():
        (new / label).write_bytes(data)
    shutil.rmtree(old, ignore_errors=True)
    if (base / "files").exists():
        os.replace(base / "files", old)
    os.replace(new, base / "files")
    shutil.rmtree(old, ignore_errors=True)


def dedupe(records):
    seen, out, dup = set(), [], 0
    for r in records:
        if r["id"] in seen:
            dup += 1
            continue
        seen.add(r["id"])
        out.append(r)
    return out, dup


def validate(ad, files, records, meta, accept_anomaly):
    errors, warnings = [], []
    if len(records) < ad.min_records:
        errors.append(f"only {len(records)} records (expected at least {ad.min_records})")
    bad = [r for r in records if not r.get("n") or not r.get("sid")]
    if bad:
        errors.append(f"{len(bad)} records without a name or identifier")
    official = ad.authoritative_count(files)
    if official is not None and official != len(records):
        errors.append(f"the file says it holds {official} records but {len(records)} were read")
    prev = meta.get("record_count")
    if prev and not accept_anomaly:
        if len(records) < prev * (1 - MAX_DROP):
            errors.append(f"record count fell from {prev} to {len(records)} (more than {int(MAX_DROP * 100)}%)")
        if len(records) > prev * (1 + MAX_RISE):
            errors.append(f"record count rose from {prev} to {len(records)} (more than {int(MAX_RISE * 100)}%); check it, then rerun with --accept-anomaly {ad.id}")
    pub, prev_pub = ad.published_at(files), meta.get("published_at", "")
    if pub and prev_pub and pub < prev_pub:
        warnings.append(f"publication date went backwards ({prev_pub} -> {pub})")
    return errors, warnings, official


def run_source(ad, offline, accept_anomaly):
    meta = load_meta(ad.id)
    now = utc_now()
    entry = {"id": ad.id, "name": ad.name, "authority": ad.authority, "urls": [u for _, u in ad.urls], "parser_version": ad.parser_version,
             "max_age_days": ad.max_age_days, "schedule_note": ad.schedule_note, "authoritative_hash": "none published by the authority"}
    records = []
    try:
        if offline:
            raise RuntimeError("offline build: not downloaded")
        files, infos = {}, {}
        for label, url in ad.urls:
            files[label], infos[label] = download(url, deadline_s=ad.deadline_s)
        records = ad.parse(files)
        records, dup = dedupe(records)
        errors, warnings, official = validate(ad, files, records, meta, accept_anomaly)
        if dup:
            warnings.append(f"{dup} duplicate record ids removed")
        if errors:
            raise ValidationError("; ".join(errors))
        store_files(ad, files)
        meta.update({"retrieved_at": now, "published_at": ad.published_at(files), "record_count": len(records), "authoritative_count": official,
                     "files": [{"label": k, "sha256": sha256(v), "bytes": len(v)} for k, v in files.items()],
                     "sha256": sha256(b"".join(files[k] for k, _ in ad.urls)), "http_last_modified": "; ".join(i["last_modified"] for i in infos.values() if i["last_modified"]),
                     "parser_version": ad.parser_version, "last_success_at": now, "warnings": warnings})
        save_meta(ad.id, meta)
        entry.update({"status": "current", "validation": {"ok": True, "errors": [], "warnings": warnings}})
    except Exception as err:            # keep the last valid copy; never publish a broken one
        reason = str(err) or err.__class__.__name__
        if not offline:
            meta.update({"last_failure_at": now, "last_error": reason[:300]})
            if meta.get("retrieved_at"):
                save_meta(ad.id, meta)
            traceback.print_exc(limit=1)
        files = cached_files(ad)
        if files and meta.get("retrieved_at"):
            records, _ = dedupe(ad.parse(files))
            entry.update({"status": "cached" if offline else "failed_using_last_valid",
                          "validation": {"ok": offline, "errors": [] if offline else [reason], "warnings": meta.get("warnings", [])}})
        else:
            entry.update({"status": "unavailable", "validation": {"ok": False, "errors": [reason], "warnings": []}})
    for k in ("retrieved_at", "published_at", "record_count", "authoritative_count", "files", "sha256", "http_last_modified", "last_success_at", "last_failure_at", "last_error"):
        if k in meta:
            entry[k] = meta[k]
    entry["published_at_basis"] = {"ofac_sdn": "Publish_Date in SDN.XML", "ofac_cons": "Publish_Date in CONSOLIDATED.XML", "uk_fcdo": "Report Date line in the FCDO CSV",
                                   "eu_fsf": "fileGenerationDate column", "un_sc": "dateGenerated attribute"}.get(ad.id, "not published by the source")
    if entry["status"] == "unavailable":
        entry["record_count"] = 0
    return entry, records


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--offline", action="store_true")
    ap.add_argument("--only", nargs="*", default=None)
    ap.add_argument("--accept-anomaly", nargs="*", default=[])
    a = ap.parse_args(argv)
    entries, all_records = [], []
    for ad in ADAPTERS:
        offline = a.offline or (a.only is not None and ad.id not in a.only)
        entry, recs = run_source(ad, offline, ad.id in a.accept_anomaly)
        print(f"{ad.id:10s} {entry['status']:26s} {entry.get('record_count', 0):7d} records  published {entry.get('published_at') or '-'}")
        entries.append(entry)
        all_records.append((ad.id, recs))
    # The CSL repeats OFAC's lists. When OFAC's own files are present, their copy is used and the CSL's OFAC rows are left out,
    # so every record keeps the identity of the agency that issued it and nothing is counted twice.
    have_ofac = all(e["status"] != "unavailable" for e in entries if e["id"] in ("ofac_sdn", "ofac_cons"))
    records, dropped = [], 0
    for sid, recs in all_records:
        for r in recs:
            if sid == "us_csl" and have_ofac and "Treasury" in r.get("auth", ""):
                dropped += 1
                continue
            records.append(r)
    for e in entries:
        if e["id"] == "us_csl":
            e["included_record_count"] = e.get("record_count", 0) - dropped
            e["note"] = f"{dropped} OFAC rows in the CSL were left out because OFAC's own files are included." if dropped else ""
    unavailable = [e["id"] for e in entries if e["status"] == "unavailable"]
    if len(records) < MIN_TOTAL or len(unavailable) >= 2:
        print(f"REFUSED: {len(records)} records, unavailable sources: {unavailable}. No release was written.")
        return 2
    gen = utc_now()
    body = json.dumps({"schema": SCHEMA_DATASET, "generated_at": gen, "sources": [{"id": e["id"], "name": e["name"], "authority": e["authority"]} for e in entries],
                       "records": records}, ensure_ascii=False, separators=(",", ":"), sort_keys=True).encode("utf-8")
    digest = sha256(body)
    version = gen[:10].replace("-", ".") + "." + gen[11:16].replace(":", "") + "-" + digest[:8]
    # the version is written into the dataset after hashing would change the hash, so the dataset carries it in a wrapper key
    body = body[:-1] + b',"version":' + json.dumps(version).encode() + b"}"
    digest = sha256(body)
    manifest = {"schema": SCHEMA_MANIFEST, "version": version, "generated_at": gen, "engine_min": "2.0.0",
                "dataset": {"file": "dataset.json", "sha256": digest, "bytes": len(body), "record_count": len(records)},
                "sources": entries,
                "notes": ["Each record keeps its issuing authority and source record identifier.",
                          "OFAC weak aliases are kept for reviewers but are not used for name matching.",
                          "Passport and national identity numbers are not included."]}
    out = OUT / version
    out.mkdir(parents=True, exist_ok=True)
    (out / "dataset.json").write_bytes(body)
    (out / "manifest.json").write_text(json.dumps(manifest, indent=2, ensure_ascii=False), encoding="utf-8")
    (OUT / "latest.json").write_text(json.dumps({"version": version}), encoding="utf-8")
    print(f"release {version}: {len(records)} records, {len(body) / 1e6:.1f} MB -> {out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
