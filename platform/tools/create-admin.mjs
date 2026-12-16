// Makes an OPIIUS platform administrator (access to /admin). There is no way to become one from the web.
//   Local dev server:   node platform/tools/create-admin.mjs --local --email you@example.com --name "Your Name"
//   Production (D1):    node platform/tools/create-admin.mjs --sql --email you@example.com --name "Your Name"
//                       -> prints a SQL statement to run with: npx wrangler d1 execute trade-shield --remote --command "<sql>"
//   Promote an existing account:  add --promote (no password needed)
// The password is typed at a hidden prompt (or read from TS_ADMIN_PASSWORD) and only its PBKDF2 hash is stored.
import path from "node:path";
import { hashPassword, passwordPolicy } from "../worker/src/auth.js";
import { D1Shim } from "../dev/shims.mjs";
import { ROOT, MIGRATIONS } from "../dev/env.mjs";
import { randomId } from "../web/shared/cryptoutil.js";

const arg = (n) => { const i = process.argv.indexOf("--" + n); return i > 0 ? process.argv[i + 1] : undefined; };
const flag = (n) => process.argv.includes("--" + n);
const email = String(arg("email") || "").toLowerCase();
const name = arg("name") || "OPIIUS admin";
if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || (!flag("local") && !flag("sql"))) {
  console.error('Usage: node platform/tools/create-admin.mjs (--local | --sql) --email you@example.com [--name "Name"] [--promote]');
  process.exit(1);
}

function hiddenPrompt(q) {
  if (process.env.TS_ADMIN_PASSWORD) return Promise.resolve(process.env.TS_ADMIN_PASSWORD);
  return new Promise((res) => {
    process.stdout.write(q);
    const stdin = process.stdin; let s = "";
    stdin.setRawMode && stdin.setRawMode(true); stdin.resume(); stdin.setEncoding("utf8");
    stdin.on("data", function on(ch) {
      if (ch === "\r" || ch === "\n" || ch === "\u0004") { stdin.setRawMode && stdin.setRawMode(false); stdin.pause(); stdin.off("data", on); process.stdout.write("\n"); res(s); }
      else if (ch === "\u0003") process.exit(1);
      else if (ch === "\u007f" || ch === "\b") s = s.slice(0, -1);
      else s += ch;
    });
  });
}
const q = (v) => "'" + String(v).replace(/'/g, "''") + "'";
const now = new Date().toISOString();

if (flag("promote")) {
  const sql = `UPDATE users SET platform_admin = 1 WHERE email = ${q(email)};`;
  if (flag("sql")) { console.log(sql); process.exit(0); }
  const db = new D1Shim(path.join(ROOT, ".dev", "dev.sqlite")); db.migrate(MIGRATIONS);
  const r = await db.prepare("UPDATE users SET platform_admin = 1 WHERE email = ?").bind(email).run();
  console.log(r.meta?.changes ? `${email} is now an administrator.` : `No account with ${email}.`);
  process.exit(0);
}

const pw = await hiddenPrompt("Admin password (at least 12 characters, hidden): ");
const problem = passwordPolicy(pw, email);
if (problem) { console.error(problem); process.exit(1); }
const hash = await hashPassword(pw);
const id = "usr_" + randomId(12);
if (flag("sql")) {
  console.log(`INSERT INTO users(id, email, name, pw_hash, platform_admin, created_at) VALUES(${q(id)}, ${q(email)}, ${q(name)}, ${q(hash)}, 1, ${q(now)});`);
  console.log("\nRun it with:  npx wrangler d1 execute trade-shield --remote --command \"<the line above>\"   (do not save it in the repository)");
} else {
  const db = new D1Shim(path.join(ROOT, ".dev", "dev.sqlite")); db.migrate(MIGRATIONS);
  if (await db.prepare("SELECT id FROM users WHERE email = ?").bind(email).first()) { console.error("That email already has an account. Use --promote."); process.exit(1); }
  await db.prepare("INSERT INTO users(id, email, name, pw_hash, platform_admin, created_at) VALUES(?,?,?,?,1,?)").bind(id, email, name, hash, now).run();
  console.log(`Administrator ${email} created on the local dev server. Sign in at http://localhost:8787/admin`);
}
