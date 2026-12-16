"""Shared helpers for the official-source pipeline (Python standard library only)."""
import hashlib
import json
import re
import time
import unicodedata
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
USER_AGENT = "HugoTradeShield-DataPipeline/2.0 (+https://opiiusservice-prog.github.io/trade-shield/)"


def utc_now():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def download(url, deadline_s=240, min_bytes=1000):
    """Download one file. Returns (bytes, info). A whole-file deadline stops a server that trickles bytes forever."""
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "*/*"})
    end, chunks = time.monotonic() + deadline_s, []
    with urllib.request.urlopen(req, timeout=60) as r:
        info = {"http_status": r.status, "final_url_host": urllib.request.urlparse(r.geturl()).netloc,
                "last_modified": r.headers.get("Last-Modified", ""), "etag": r.headers.get("ETag", ""),
                "content_type": r.headers.get("Content-Type", "")}
        while True:
            if time.monotonic() > end:
                raise TimeoutError(f"download took longer than {deadline_s} s")
            piece = r.read(1 << 20)
            if not piece:
                break
            chunks.append(piece)
    body = b"".join(chunks)
    if len(body) < min_bytes:
        raise ValueError(f"file is only {len(body)} bytes")
    return body, info


def clean(s):
    return " ".join(str(s or "").replace(" ", " ").split())


def fold(s):
    s = unicodedata.normalize("NFKD", str(s or ""))
    s = "".join(c for c in s if not unicodedata.combining(c)).lower().replace("&", " and ")
    return " ".join(re.sub(r"[^\w]+", " ", s).split())


# ---------- countries: the same table the app uses (platform/web/shared/countries.js) ----------
def _load_countries():
    text = (ROOT / "platform" / "web" / "shared" / "countries.js").read_text(encoding="utf-8")
    data = json.loads(text.split("export const COUNTRIES = ", 1)[1].rsplit(";", 1)[0])
    by_name = {}
    codes = set()
    for code, *names in data:
        codes.add(code)
        for n in names:
            by_name[fold(n)] = code
    return codes, by_name


COUNTRY_CODES, COUNTRY_BY_NAME = _load_countries()


def country_code(value):
    v = clean(value)
    if not v:
        return ""
    if len(v) == 2 and v.upper() in COUNTRY_CODES:
        return v.upper()
    for part in v.split(" / "):
        hit = COUNTRY_BY_NAME.get(fold(part))
        if hit:
            return hit
    return ""


# ---------- identifiers (same rules as platform/web/shared/normalize.js normId) ----------
def id_email(v):
    v = clean(v).lower()
    return v if re.fullmatch(r"[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)+", v) else ""


def id_web(v):
    v = re.sub(r"^[a-z]+://", "", clean(v).lower())
    v = re.sub(r"^www\.", "", v)
    v = re.split(r"[/?#:\s]", v)[0].rstrip(".")
    return v if re.fullmatch(r"[a-z0-9-]+(\.[a-z0-9-]+)+", v) else ""


def id_phone(v):
    d = re.sub(r"\D", "", str(v or ""))
    return d if 8 <= len(d) <= 15 else ""


def id_reg(v):
    a = re.sub(r"[^A-Z0-9]", "", str(v or "").upper())
    return a if len(a) >= 5 and re.search(r"\d{3}", a) else ""


def id_imo(v):
    m = re.search(r"(?:^|\D)(\d{7})(?:\D|$)", str(v or ""))
    return m.group(1) if m else ""


def id_mmsi(v):
    d = re.sub(r"\D", "", str(v or ""))
    return d if len(d) == 9 else ""


def id_swift(v):
    a = re.sub(r"[^A-Z0-9]", "", str(v or "").upper())
    return a[:8] if re.fullmatch(r"[A-Z]{6}[A-Z0-9]{2}([A-Z0-9]{3})?", a) else ""


ID_FN = {"email": id_email, "web": id_web, "phone": id_phone, "reg": id_reg, "imo": id_imo, "mmsi": id_mmsi, "swift": id_swift}


def add_id(lst, kind, raw):
    """Append [kind, raw-value] if the value is valid for its kind and not already present. Keeps the published spelling."""
    raw = clean(raw)
    if not raw or not ID_FN[kind](raw):
        return
    if [kind, raw] not in lst and len(lst) < 20:
        lst.append([kind, raw])


def year_or_date(v):
    """Keep a published date of birth as YYYY-MM-DD or YYYY. Never invents a missing part."""
    s = clean(v)
    m = re.fullmatch(r"(\d{4})-(\d{2})-(\d{2})", s)
    if m:
        return s
    for fmt in ("%d %b %Y", "%d %B %Y", "%d/%m/%Y", "%m/%d/%Y", "%d.%m.%Y"):
        try:
            return datetime.strptime(s, fmt).strftime("%Y-%m-%d")
        except ValueError:
            pass
    y = re.search(r"\b(1[89]\d\d|20\d\d)\b", s)
    return y.group(1) if y else ""
