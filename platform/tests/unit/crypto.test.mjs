import test from "node:test";
import assert from "node:assert/strict";
import { createVault, unlockVault, encryptJSON, decryptJSON, changeVaultPassword, makeBackup, openBackup, passwordProblems } from "../../web/shared/vault.js";
import { appendEvent, verifyChain, verifyAnchors } from "../../web/shared/audit.js";
import { generateSigningKey, importPrivateJwk, importPublicJwk, signObject, verifyObject, signToken, verifyToken, canonical, safeEqual } from "../../web/shared/cryptoutil.js";

const IT = 1000; // fewer PBKDF2 iterations in tests only; production uses 600,000
const PW = "correct horse battery staple";

test("vault: encrypt, decrypt, wrong password rejected", async () => {
  const { header, key } = await createVault(PW, IT);
  assert.ok(!JSON.stringify(header).includes(PW));
  const box = await encryptJSON(key, { secret: "Acme customer list" }, "state");
  assert.ok(!box.ct.includes("Acme"));
  const k2 = await unlockVault(header, PW);
  assert.deepEqual(await decryptJSON(k2, box, "state"), { secret: "Acme customer list" });
  await assert.rejects(unlockVault(header, "wrong password here"), /Wrong password/);
});

test("vault: data key is not extractable after unlock", async () => {
  const { header } = await createVault(PW, IT);
  const k = await unlockVault(header, PW);
  assert.equal(k.extractable, false);
  await assert.rejects(globalThis.crypto.subtle.exportKey("raw", k));
});

test("vault: ciphertext bound to its purpose (AAD) and tampering detected", async () => {
  const { key } = await createVault(PW, IT);
  const box = await encryptJSON(key, { a: 1 }, "state");
  await assert.rejects(decryptJSON(key, box, "other"));
  const bad = { ...box, ct: box.ct.slice(0, -4) + (box.ct.endsWith("AAAA") ? "BBBB" : "AAAA") };
  await assert.rejects(decryptJSON(key, bad, "state"));
});

test("vault: change password keeps data readable, old password stops working", async () => {
  const { header, key } = await createVault(PW, IT);
  const box = await encryptJSON(key, { x: 42 }, "state");
  const h2 = await changeVaultPassword(header, PW, "a brand new long password", IT);
  const k2 = await unlockVault(h2, "a brand new long password");
  assert.deepEqual(await decryptJSON(k2, box, "state"), { x: 42 });
  await assert.rejects(unlockVault(h2, PW));
});

test("vault: weak passwords refused", async () => {
  assert.ok(passwordProblems("short").length > 0);
  assert.ok(passwordProblems("password12345").length > 0);
  assert.equal(passwordProblems("a long enough passphrase").length, 0);
  await assert.rejects(createVault("short", IT));
});

test("backup: round trip, wrong password, tampered file, wrong file", async () => {
  const text = await makeBackup({ parties: [{ name: "Fictional Co" }] }, PW, { org: "Demo" }, IT);
  assert.ok(!text.includes("Fictional"));
  const { payload, header } = await openBackup(text, PW);
  assert.equal(payload.parties[0].name, "Fictional Co");
  assert.equal(header.org, "Demo");
  await assert.rejects(openBackup(text, "the wrong password!"), /Wrong backup password/);
  const doc = JSON.parse(text); doc.org = "Changed";            // header is authenticated (AAD)
  await assert.rejects(openBackup(JSON.stringify(doc), PW), /Wrong backup password|damaged/);
  await assert.rejects(openBackup("{\"hello\":1}", PW), /not a Trade Shield/);
  await assert.rejects(openBackup("garbage", PW), /not a Trade Shield/);
});

test("audit chain: verifies, detects edits, deletions and reordering", async () => {
  const chain = [];
  const actor = { id: "u1", name: "Test User", role: "analyst" };
  for (let i = 0; i < 5; i++) await appendEvent(chain, { type: "screening.performed", actor, data: { n: i } });
  assert.equal((await verifyChain(chain)).ok, true);
  const edited = structuredClone(chain); edited[2].data.n = 99;
  assert.deepEqual([(await verifyChain(edited)).ok, (await verifyChain(edited)).brokenAt], [false, 3]);
  const removed = structuredClone(chain); removed.splice(1, 1);
  assert.equal((await verifyChain(removed)).ok, false);
  const swapped = structuredClone(chain); [swapped[1], swapped[2]] = [swapped[2], swapped[1]];
  assert.equal((await verifyChain(swapped)).ok, false);
  await assert.rejects(appendEvent(chain, { type: "made.up", actor }));
});

test("audit anchors: a server receipt detects a rebuilt chain", async () => {
  const chain = [];
  const actor = { id: "u1", name: "A", role: "owner" };
  for (let i = 0; i < 3; i++) await appendEvent(chain, { type: "party.created", actor, data: { i } });
  const { privateJwk, publicJwk } = await generateSigningKey();
  const payload = { org: "o1", device: "d1", seq: 3, head: chain[2].hash, serverTime: new Date().toISOString() };
  const receipt = { payload, sig: await signObject(await importPrivateJwk(privateJwk), payload) };
  let r = await verifyAnchors(chain, [receipt], publicJwk);
  assert.deepEqual([r[0].signatureValid, r[0].matchesChain], [true, true]);
  // attacker rewrites history and recomputes all hashes: chain verifies on its own, but no longer matches the receipt
  const forged = [];
  for (let i = 0; i < 3; i++) await appendEvent(forged, { type: "party.created", actor, data: { i: i === 1 ? "changed" : i } });
  assert.equal((await verifyChain(forged)).ok, true);
  r = await verifyAnchors(forged, [receipt], publicJwk);
  assert.equal(r[0].matchesChain, false);
  // a forged receipt fails its signature
  const fake = { payload: { ...payload, head: forged[2].hash }, sig: receipt.sig };
  r = await verifyAnchors(forged, [fake], publicJwk);
  assert.equal(r[0].signatureValid, false);
});

test("signatures over canonical JSON and ES256 tokens", async () => {
  const { privateJwk, publicJwk } = await generateSigningKey();
  const priv = await importPrivateJwk(privateJwk), pub = await importPublicJwk(publicJwk);
  assert.equal(canonical({ b: 1, a: [2, { d: 1, c: 2 }] }), '{"a":[2,{"c":2,"d":1}],"b":1}');
  const sig = await signObject(priv, { a: 1, b: 2 });
  assert.equal(await verifyObject(pub, { b: 2, a: 1 }, sig), true);
  assert.equal(await verifyObject(pub, { a: 1, b: 3 }, sig), false);
  const now = Math.floor(Date.now() / 1000);
  const tok = await signToken(priv, "k1", { sub: "u", exp: now + 60 });
  assert.equal((await verifyToken(pub, tok)).sub, "u");
  assert.equal(await verifyToken(pub, tok, now + 120), null, "expired token rejected");
  const [h, b, s] = tok.split(".");
  const evil = Buffer.from(JSON.stringify({ sub: "admin", exp: now + 60 })).toString("base64url");
  assert.equal(await verifyToken(pub, `${h}.${evil}.${s}`), null, "edited payload rejected");
  const none = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
  assert.equal(await verifyToken(pub, `${none}.${b}.`), null, "alg=none rejected");
  assert.equal(safeEqual("abc", "abc"), true);
  assert.equal(safeEqual("abc", "abd"), false);
});
