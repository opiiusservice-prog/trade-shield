// Local stand-ins for Cloudflare D1 (SQL database) and R2 (file storage), so the exact Worker code runs on a PC
// and in tests with no Cloudflare account. D1 is SQLite, so the built-in node:sqlite module is a faithful match.
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";

const val = (v) => (v === undefined ? null : typeof v === "boolean" ? (v ? 1 : 0) : v);

class Stmt {
  constructor(d1, sql, args = []) { this.d1 = d1; this.sql = sql; this.args = args; }
  bind(...a) { return new Stmt(this.d1, this.sql, a.map(val)); }
  async first(col) { const r = this.d1.db.prepare(this.sql).get(...this.args); return r ? (col ? r[col] : { ...r }) : null; }
  async all() { return { success: true, results: this.d1.db.prepare(this.sql).all(...this.args).map((r) => ({ ...r })) }; }
  async run() { return this._run(); }
  _run() { const i = this.d1.db.prepare(this.sql).run(...this.args); return { success: true, meta: { changes: i.changes, last_row_id: Number(i.lastInsertRowid) } }; }
}

export class D1Shim {
  constructor(file = ":memory:") {
    if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec("PRAGMA foreign_keys = ON;");
  }
  prepare(sql) { return new Stmt(this, sql); }
  async batch(stmts) {
    this.db.exec("BEGIN");
    try { const out = stmts.map((s) => s._run()); this.db.exec("COMMIT"); return out; }
    catch (e) { this.db.exec("ROLLBACK"); throw e; }
  }
  async exec(sql) { this.db.exec(sql); }
  /** Apply each migration file once, in order, like `wrangler d1 migrations apply` (which records them in d1_migrations). */
  migrate(dir) {
    this.db.exec("CREATE TABLE IF NOT EXISTS d1_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)");
    const done = new Set(this.db.prepare("SELECT name FROM d1_migrations").all().map((r) => r.name));
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".sql")).sort()) {
      if (done.has(f)) continue;
      // databases made before this tracking existed already hold 0001: its statements are all IF NOT EXISTS, so re-running is safe
      this.db.exec(fs.readFileSync(path.join(dir, f), "utf8"));
      this.db.prepare("INSERT INTO d1_migrations(name, applied_at) VALUES(?, ?)").run(f, new Date().toISOString());
    }
  }
}

export class R2Shim {
  constructor(dir) { this.dir = dir; this.mem = dir ? null : new Map(); }
  _p(key) { const p = path.resolve(this.dir, key); if (!p.startsWith(path.resolve(this.dir))) throw new Error("bad key"); return p; }
  async put(key, data) {
    const buf = Buffer.from(data instanceof ArrayBuffer ? new Uint8Array(data) : data);
    if (this.mem) { this.mem.set(key, buf); return; }
    fs.mkdirSync(path.dirname(this._p(key)), { recursive: true });
    fs.writeFileSync(this._p(key), buf);
  }
  async get(key) {
    let buf;
    if (this.mem) buf = this.mem.get(key);
    else if (fs.existsSync(this._p(key))) buf = fs.readFileSync(this._p(key));
    if (!buf) return null;
    return { body: new Blob([buf]).stream(), arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength), size: buf.length };
  }
}
