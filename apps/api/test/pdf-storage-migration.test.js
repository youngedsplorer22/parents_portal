import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, beforeEach, describe, it } from "node:test";
import { startApp, validAnswers } from "./harness.js";
import { ACK, createTestPool, registrationFields, resetTables } from "./helpers.js";

const UP = readFileSync(new URL("../src/db/migrations/016_pdf_storage.sql", import.meta.url), "utf8");
const DOWN = readFileSync(new URL("../src/db/rollbacks/016_pdf_storage.down.sql", import.meta.url), "utf8");
const pool = createTestPool();
after(() => pool.end());
beforeEach(() => resetTables(pool));

const statements = (sql) =>
  sql
    .split("\n")
    .filter((l) => !l.trim().startsWith("--"))
    .join("\n")
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);

describe("migration 016 is additive and reversible", () => {
  it("only creates new tables, indexes and comments: it never alters, deletes, updates or inserts existing data", () => {
    for (const s of statements(UP)) assert.match(s, /^(CREATE TABLE|CREATE (UNIQUE )?INDEX|COMMENT ON)\b/i, s.slice(0, 60));
    // ("ON DELETE CASCADE" inside the new table's own foreign key is a rule about its own rows, not a deletion.)
    assert.ok(!/\b(ALTER|DROP|TRUNCATE|UPDATE|INSERT)\b/i.test(statements(UP).join(";")), "no statement alters, drops, updates or inserts");
    assert.ok(!/\bDELETE\s+FROM\b/i.test(UP), "no statement deletes rows");
    for (const table of ["onboarding_details", "login_details", "school_details"]) {
      assert.ok(!new RegExp(`ALTER TABLE ${table}`, "i").test(UP), `${table} is not altered`);
    }
  });

  it("the rollback only drops what the migration created", () => {
    const drops = statements(DOWN);
    assert.ok(drops.every((s) => /^DROP TABLE IF EXISTS (registration_pdfs|drive_folders)$/i.test(s) || /^DELETE FROM schema_migrations WHERE name = '016_pdf_storage.sql'$/i.test(s)), drops.join(" | "));
  });

  it("rolling back in a transaction leaves every existing record exactly as it was", async () => {
    // Note: re-applying migration 016 UP is not possible in the current schema because onboarding_forms
    // was dropped in migration 023 and registration_pdfs/drive_folders were dropped in 032/033.
    // We verify only that rolling back (DOWN) does not corrupt existing data.
    const h = await startApp({ db: pool });
    try {
      const admin = await h.staffUser({ email: "admin@example.com", role: "admin" });
      const school = (await admin.as.post("/api/admin/schools", { name: "Greenwood School" })).body.school;
      const trip = (await admin.as.post(`/api/admin/schools/${school.id}/trips`, { title: "Trip", tourType: "domestic", paymentMode: "none" })).body.trip;
      await admin.as.post(`/api/admin/trips/${trip.id}/status`, { status: "active" });
      await admin.as.post(`/api/admin/trips/${trip.id}/public-registration`, { enabled: true });
      const verificationToken = await h.verifiedToken("p@example.com", "registration");
      const reg = await h.api.post("/api/registrations", { ...registrationFields("p@example.com", { role: "Student" }), verificationToken, publicTrip: { school: school.slug, branch: school.branchSlug, trip: trip.slug } });
      const cookie = h.cookieOf(reg);
      const enrolmentId = (await h.api.get("/api/enrolments/resume", { cookie })).body.enrolmentId;
      const saved = await h.api.put("/api/onboarding", { tourType: "domestic", data: validAnswers("domestic", "student"), currentSection: null, version: null, enrolmentId }, { cookie });
      assert.equal((await h.api.post("/api/onboarding/submit", { version: saved.body.form.version, enrolmentId, ...ACK }, { cookie })).status, 200);

      const snapshot = async (c) => JSON.stringify((await Promise.all(["onboarding_details", "login_details", "school_details"].map((t) => c.query(`SELECT * FROM ${t} ORDER BY 1`)))).map((r) => r.rows));
      const client = await pool.connect();
      try {
        const before = await snapshot(client);
        await client.query("BEGIN");
        // DOWN drops registration_pdfs and drive_folders (both already removed in migrations 032/033): no-op.
        for (const s of statements(DOWN).filter((x) => /^DROP/i.test(x))) await client.query(s);
        assert.equal((await client.query("SELECT to_regclass('registration_pdfs') AS t")).rows[0].t, null);
        await client.query("ROLLBACK");
        assert.equal(await snapshot(client), before, "rolling back changes nothing");
      } finally {
        client.release();
      }
    } finally {
      await h.close();
    }
  });
});

describe("the onboarding_details.pdf column enforces its DB-level constraint", () => {
  // registration_pdfs and drive_folders were dropped in migrations 032/033.
  // PDF state is now stored as a JSONB column on onboarding_details.
  // Field-level constraints (status values, file id shape, checksum pattern,
  // unique-per-form) are enforced by the service layer; the DB only requires
  // the column to be a JSONB object when non-null.

  it("the pdf column accepts a valid JSONB object and rejects a non-object JSON value", async () => {
    const h = await startApp({ db: pool });
    try {
      const verificationToken = await h.verifiedToken("q@example.com", "registration");
      const reg = await h.api.post("/api/registrations", { ...registrationFields("q@example.com", { role: "Student" }), verificationToken });
      const cookie = h.cookieOf(reg);
      const saved = await h.api.put("/api/onboarding", { tourType: "domestic", data: validAnswers("domestic", "student"), currentSection: null, version: null, enrolmentId: "legacy" }, { cookie });
      assert.equal(saved.status, 200);
      const { rows } = await pool.query("SELECT id FROM onboarding_details WHERE status IS NOT NULL LIMIT 1");
      const id = rows[0].id;

      // A valid JSONB object must be accepted.
      await pool.query("UPDATE onboarding_details SET pdf = $1 WHERE id = $2", [JSON.stringify({ status: "pending", attempts: 0 }), id]);
      const { rows: updated } = await pool.query("SELECT pdf->>'status' AS status FROM onboarding_details WHERE id = $1", [id]);
      assert.equal(updated[0].status, "pending");

      // A non-object JSON value (array) must be rejected by the CHECK constraint.
      await assert.rejects(
        pool.query("UPDATE onboarding_details SET pdf = $1 WHERE id = $2", ["[1,2,3]", id]),
        (err) => err.code === "23514",
        "non-object JSON rejected",
      );
    } finally {
      await h.close();
    }
  });
});
