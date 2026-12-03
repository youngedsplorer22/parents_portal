import assert from "node:assert/strict";
import { after, afterEach, beforeEach, describe, it } from "node:test";
import { startApp } from "./harness.js";
import { startFakeDrive } from "./fake-drive.js";
import { createTestPool, resetTables, syncSchoolDetails } from "./helpers.js";

// Manage Trip documents, category by category (itinerary PDF, insurance, train/flight tickets): an empty category is an
// ordinary empty list, uploads land in their own category, survive a reload, and a broken storage account is reported as a
// clear 503 (with its cause logged), never as a generic 500, and never hidden.
const pool = createTestPool();
let h;
let drive;
let sales;
let trip;
const KEY = "key-domestic-none";
const PDF = Buffer.from("%PDF-1.4 fake pdf bytes");
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 0xa1)]);
const portal = { "x-portal-key": KEY };
const list = (who = sales) => who.as.get(`/api/admin/trips/${trip.id}/documents`, { headers: portal });
const upload = (type, name, bytes = PDF, mime = "application/pdf") =>
  sales.as.post(`/api/admin/trips/${trip.id}/documents?type=${type}&name=${encodeURIComponent(name)}`, bytes, { raw: true, headers: { ...portal, "content-type": mime } });

beforeEach(async () => {
  await resetTables(pool);
  drive = await startFakeDrive();
  h = await startApp({ db: pool, drive, portalSecrets: { domestic_none: KEY } });
  const dev = await h.staffUser({ email: "dev@example.com", role: "admin" });
  sales = await h.staffUser({ email: "sales@example.com", role: "sales", name: "Sam Sales" });
  const school = (await dev.as.post("/api/admin/schools", { name: "Docs School", branch: "Main City" })).body.school;
  trip = (await dev.as.post(`/api/admin/schools/${school.id}/trips`, { title: "Docs Trip", tourType: "domestic", paymentMode: "none", destination: "Somewhere" })).body.trip;
  await syncSchoolDetails(pool, trip.id, { isDeployed: true });
});
afterEach(async () => {
  await drive.close();
  await h.close();
});
after(() => pool.end());

describe("empty categories", () => {
  it("a trip with no documents lists an empty array (200), not an error", async () => {
    const res = await list();
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { documents: [] });
  });

  it("a category with nothing in it stays empty while another has a file", async () => {
    assert.equal((await upload("insurance", "policy.pdf")).status, 201);
    const docs = (await list()).body.documents;
    assert.deepEqual(docs.map((d) => d.documentType), ["insurance"]);
    assert.equal(docs.filter((d) => d.documentType === "transport").length, 0);
    assert.equal(docs.filter((d) => d.documentType === "itinerary").length, 0);
  });
});

describe("upload, list and download for each category", () => {
  const cases = [
    ["itinerary", "Itinerary (final) – résumé 1.pdf", PDF, "application/pdf"],
    ["insurance", "Insurance policy [2027].pdf", PDF, "application/pdf"],
    ["transport", "Train & Flight tickets #1.pdf", PDF, "application/pdf"],
    ["transport", "boarding-pass.png", PNG, "image/png"],
  ];
  for (const [type, name, bytes, mime] of cases) {
    it(`${type}: "${name}" uploads, appears in ${type} only, downloads the same bytes, and persists`, async () => {
      const up = await upload(type, name, bytes, mime);
      assert.equal(up.status, 201, JSON.stringify(up.body));
      assert.equal(up.body.document.documentType, type);
      assert.equal(up.body.document.displayName, name);
      const docs = (await list()).body.documents; // a new request: read back from the database, not from memory
      const mine = docs.filter((d) => d.documentType === type);
      assert.equal(mine.length, 1);
      assert.equal(docs.filter((d) => d.documentType !== type).length, 0);
      const dl = await sales.as.get(`/api/admin/trips/${trip.id}/documents/${mine[0].id}`, { headers: portal });
      assert.equal(dl.status, 200);
      assert.ok(dl.raw.equals(bytes));
    });
  }

  it("train/flight tickets keep several files; itinerary and insurance replace the earlier one", async () => {
    await upload("transport", "a.pdf");
    await upload("transport", "b.pdf");
    await upload("itinerary", "one.pdf");
    await upload("itinerary", "two.pdf");
    const docs = (await list()).body.documents;
    assert.equal(docs.filter((d) => d.documentType === "transport").length, 2);
    assert.deepEqual(docs.filter((d) => d.documentType === "itinerary").map((d) => d.displayName), ["two.pdf"]);
  });

  it("a different Sales account without portal access, and a signed-out caller, get nothing", async () => {
    await upload("itinerary", "mine.pdf");
    const anon = await h.api.get(`/api/admin/trips/${trip.id}/documents`, { headers: portal });
    assert.ok([401, 403].includes(anon.status));
    const noPortal = await sales.as.get(`/api/admin/trips/${trip.id}/documents`);
    assert.equal(noPortal.status, 403, "no portal key and not assigned: out of reach");
  });
});

describe("a broken storage account is a clear error", () => {
  it("revoked Google authorisation: upload answers 503 DRIVE_UPLOAD_FAILED naming the cause, the log has it, listing still works", async () => {
    drive.revoke();
    const res = await upload("insurance", "policy.pdf");
    assert.equal(res.status, 503, JSON.stringify(res.body));
    assert.equal(res.body.error.code, "DRIVE_UPLOAD_FAILED");
    assert.match(res.body.error.message, /AUTH_REVOKED/);
    assert.ok(h.logged.some((m) => /AUTH_REVOKED/.test(String(m))), "the real cause is logged");
    const docs = await list();
    assert.equal(docs.status, 200);
    assert.deepEqual(docs.body.documents, [], "nothing was recorded for a file that was not stored");
  });

  it("the same failure on transport and itinerary uploads is the same clear 503, never a 500", async () => {
    drive.revoke();
    for (const type of ["itinerary", "transport"]) {
      const res = await upload(type, "x.pdf");
      assert.equal(res.status, 503, type);
      assert.equal(res.body.error.code, "DRIVE_UPLOAD_FAILED");
    }
  });
});
