// Name normalisation for screening. Pure functions: no page, no storage, no network.
// Used by the browser app, the server and the tests, so every place normalises a name the same way.
import { COUNTRIES } from "./countries.js";

// Letters that Unicode decomposition does not turn into plain Latin letters.
const SPECIAL = { "ß": "ss", "æ": "ae", "Æ": "ae", "ø": "o", "Ø": "o", "œ": "oe", "Œ": "oe", "ł": "l", "Ł": "l", "đ": "d", "Đ": "d",
  "þ": "th", "Þ": "th", "ð": "d", "ı": "i", "ħ": "h", "ŋ": "ng", "ſ": "s" };

// Cyrillic -> Latin (close to the BGN/PCGN romanisation that most sanctions lists use).
const CYR = { "а": "a", "б": "b", "в": "v", "г": "g", "д": "d", "е": "e", "ё": "e", "ж": "zh", "з": "z", "и": "i", "й": "y", "к": "k",
  "л": "l", "м": "m", "н": "n", "о": "o", "п": "p", "р": "r", "с": "s", "т": "t", "у": "u", "ф": "f", "х": "kh", "ц": "ts", "ч": "ch",
  "ш": "sh", "щ": "shch", "ъ": "", "ы": "y", "ь": "", "э": "e", "ю": "yu", "я": "ya", "і": "i", "ї": "yi", "є": "ye", "ґ": "g", "ў": "u",
  "ј": "j", "љ": "lj", "њ": "nj", "ћ": "c", "ђ": "dj", "џ": "dz", "ѓ": "gj", "ќ": "kj", "ѕ": "dz" };

// Greek -> Latin (ELOT 743, simplified).
const GRK = { "α": "a", "β": "v", "γ": "g", "δ": "d", "ε": "e", "ζ": "z", "η": "i", "θ": "th", "ι": "i", "κ": "k", "λ": "l", "μ": "m",
  "ν": "n", "ξ": "x", "ο": "o", "π": "p", "ρ": "r", "σ": "s", "ς": "s", "τ": "t", "υ": "y", "φ": "f", "χ": "ch", "ψ": "ps", "ω": "o" };

// Legal-form words. They are ignored when names are compared (and the explanation says so).
export const LEGAL_FORMS = new Set(("ltd limited llc l l c inc incorporated co company corp corporation plc gmbh mbh sa s a ooo oao zao jsc pjsc " +
  "ojsc cjsc ao pao llp lp srl sro s r o bv nv ag kg fze fzco fzc fz llc est establishment pte pvt private sdn bhd kft spa sarl ltda cia " +
  "sas sl sociedad anonima the of de la el al ab oy as asa aps tov pp chp ip").split(" "));

// Words so common in company names that they carry little evidence on their own.
export const COMMON_WORDS = new Set(("global logistics logistic trading trade shipping international intl group services service industries " +
  "industry holding holdings enterprises enterprise import export imports exports freight cargo express general technology " +
  "technologies tech solutions transport transportation line lines marine sea air world worldwide oil gas energy bank " +
  "investment investments development products supply supplies systems engineering and electronics electronic electric " +
  "chemicals chemical machinery equipment materials metals steel parts auto motors food foods textile textiles " +
  "pharma pharmaceutical medical petroleum petrochemical commercial manufacturing factory works plant center centre " +
  "maritime shipping navigation agency agencies partners associates consulting management capital").split(" "));

// Spelling variants of common given names and name parts. Tokens in the same group compare as "variant" (0.97),
// never as an exact match, so the explanation can say a spelling variant was used.
const VARIANT_GROUPS = [
  "muhammad mohammed mohammad mohamed mohamad muhammed mohammod mukhammad mukhammed magomed mehmet",
  "ahmad ahmed akhmed achmed", "husayn hussein husain hussain hosein hossein", "hasan hassan khasan",
  "yusuf yousef youssef yousuf yusef iosif", "abdullah abdulla abdallah abdollah", "abdul abdel abd",
  "ali aly", "omar umar omer", "osama usama usamah", "said saeed sayed sayyid", "khalid khaled", "mahmoud mahmud makhmud",
  "aleksandr alexander aleksander oleksandr alexandr", "sergey sergei serhiy serguei", "yuri yury yuriy iurii", "dmitry dmitri dmitriy dmytro",
  "andrey andrei andriy", "alexey aleksei aleksey oleksiy alexei", "nikolay nikolai mykola", "mikhail michail mykhailo",
  "vladimir volodymyr", "evgeny yevgeny evgeniy yevgeniy", "igor ihor", "olga olha", "tatyana tatiana tetiana", "natalya natalia nataliya",
  "yelena elena olena", "pyotr petr petro", "grigory grigoriy hryhoriy", "viktor victor", "valery valeriy valerii",
  "zhang chang", "li lee", "wang wong", "chen chan", "kim gim", "park pak", "choi choe",
];
const VARIANT = new Map();
VARIANT_GROUPS.forEach((g, i) => g.split(" ").forEach((w) => VARIANT.set(w, i)));
export const isVariant = (a, b) => a !== b && VARIANT.has(a) && VARIANT.get(a) === VARIANT.get(b);

function translit(s) {
  let out = "";
  for (const ch of s) {
    const lo = ch.toLowerCase();
    out += CYR[lo] ?? GRK[lo] ?? SPECIAL[ch] ?? ch;
  }
  return out;
}

/** Fold a string for comparison: Unicode-compatible forms, transliteration, accents removed, lower case, punctuation to spaces.
 *  Arabic, Chinese and other scripts that cannot be transliterated reliably are kept as they are (compared exactly). */
export function fold(s) {
  // transliterate before (й, ё keep their own spelling) and after removing accents (accented Greek letters)
  return translit(translit(String(s ?? "").normalize("NFKC"))
    .normalize("NFKD").replace(/[̀-ͯ]/g, ""))
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/['’`ʼ]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

// Long legal-form words typed with letters in the wrong order ("Limtied", "Copmany") are treated as those words.
const sortLetters = (w) => [...w].sort().join("");
const SCRAMBLED_FORMS = new Map([...LEGAL_FORMS].filter((w) => w.length >= 6).map((w) => [w[0] + sortLetters(w), w]));
const isLegalForm = (t) => LEGAL_FORMS.has(t) || (t.length >= 6 && SCRAMBLED_FORMS.has(t[0] + sortLetters(t)));

/** Split a name into comparison tokens. Legal-form words are removed unless nothing else is left. */
export function tokenize(name) {
  const all = fold(name).split(" ").filter(Boolean);
  const kept = all.filter((t) => !isLegalForm(t));
  return { tokens: kept.length ? kept : all, dropped: kept.length ? all.filter((t) => isLegalForm(t)) : [] };
}
export const tokens = (name) => tokenize(name).tokens;

// ---------- countries ----------
const BY_NAME = new Map();
const CODES = new Set();
for (const [code, ...names] of COUNTRIES) {
  CODES.add(code);
  for (const n of names) BY_NAME.set(fold(n), code);
}
export const countryName = (code) => (COUNTRIES.find((c) => c[0] === code) || [])[1] || "";
/** Turn a country code or name ("ir", "Iran (Islamic Republic of)", "Belarus / Bélarus") into an ISO alpha-2 code, or "" if unknown. */
export function toCountryCode(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  if (/^[A-Za-z]{2}$/.test(raw) && CODES.has(raw.toUpperCase())) return raw.toUpperCase();
  for (const part of raw.split(" / ")) {
    const hit = BY_NAME.get(fold(part));
    if (hit) return hit;
  }
  return "";
}

// ---------- identifiers ----------
export const FREE_MAIL = new Set(("gmail.com yahoo.com hotmail.com outlook.com live.com aol.com icloud.com mail.ru yandex.ru yandex.com bk.ru list.ru " +
  "inbox.ru rambler.ru 163.com 126.com qq.com sina.com foxmail.com protonmail.com proton.me gmx.com gmx.de web.de msn.com me.com " +
  "ymail.com googlemail.com hotmail.co.uk yahoo.co.uk naver.com yahoo.fr hotmail.fr tutanota.com zoho.com").split(" "));

export const IDENTIFIER_LABELS = { imo: "IMO number", email: "email address", web: "website domain", phone: "phone number",
  reg: "registration or tax number", swift: "SWIFT/BIC code", mmsi: "MMSI number" };

/** Normalise one identifier value of a known type. Returns "" when the value is not valid for that type. */
export function normId(type, value) {
  const v = String(value ?? "").trim();
  switch (type) {
    // any 7 digits are kept (official lists are not altered); imoCheck() is used to warn about a mistyped number on input
    case "imo": { const m = /(?:^|\D)(\d{7})(?:\D|$)/.exec(v); return m ? m[1] : ""; }
    case "mmsi": { const d = v.replace(/\D/g, ""); return d.length === 9 ? d : ""; }
    case "email": { const e = v.toLowerCase().replace(/^mailto:/, ""); return /^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(e) ? e : ""; }
    case "web": {
      const d = v.toLowerCase().replace(/^[a-z]+:\/\//, "").replace(/^www\./, "").split(/[/?#:\s]/)[0].replace(/\.$/, "");
      return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d) ? d : "";
    }
    case "phone": { const d = v.replace(/\D/g, ""); return d.length >= 8 && d.length <= 15 ? d : ""; }
    case "reg": { const a = v.toUpperCase().replace(/[^A-Z0-9]/g, ""); return a.length >= 5 && /\d{3}/.test(a) ? a : ""; }
    case "swift": { const a = v.toUpperCase().replace(/[^A-Z0-9]/g, ""); return /^[A-Z]{6}[A-Z0-9]{2}([A-Z0-9]{3})?$/.test(a) ? a.slice(0, 8) : ""; }
    default: return "";
  }
}

/** IMO ship identification numbers carry a check digit: the first six digits weighted 7..2, sum mod 10 = the last digit. */
export function imoCheck(d) {
  if (!/^\d{7}$/.test(d)) return false;
  let s = 0;
  for (let i = 0; i < 6; i++) s += Number(d[i]) * (7 - i);
  return s % 10 === Number(d[6]);
}
