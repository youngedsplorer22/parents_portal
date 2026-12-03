import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { after, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { run } from "../scripts/staff.js";
import { ProvisionError, createStaff, setStaffDisabled } from "../src/modules/staff/provision.js";
import { createTestPool, resetTables } from "./helpers.js";

const pool = createTestPool();
beforeEach(() => resetTables(pool));
after(() => pool.end());

const make = (over = {}) => createStaff(pool, { email: "sales@example.com", name: "Sam Sales", role: "sales", ...over });
const rows = async () => (await pool.query("SELECT * FROM login_details WHERE role NOT IN ('parent', 'system') ORDER BY created_at")).rows;
const refused = (promise, pattern) =>
  assert.rejects(promise, (err) => err instanceof ProvisionError && pattern.test(err.message));

describe("createStaff: controlled creation (Sales only)", () => {
  it("creates a Sales account with no password at all (they sign in with an emailed code)", async () => {
    const made = await make();
    assert.equal(made.role, "sales");
    const [row] = await rows();
    assert.equal(row.password_hash, null);
    assert.equal(row.disabled_at, null);
    assert.equal(row.email_normalized, "sales@example.com");
  });

  it("there is no admin role: an admin cannot be created, and the first account needs no special role", async () => {
    await refused(make({ role: "admin" }), /Role must be one of: sales/);
    await refused(make({ role: "admin", allowAdditionalAdmin: true }), /Role must be/);
    assert.equal((await rows()).length, 0);
    await make();
    assert.equal((await rows()).length, 1);
  });

  it("never overwrites an existing email, whatever its case", async () => {
    await make();
    await refused(make({ email: "SALES@example.com" }), /already exists/);
    assert.equal((await rows()).length, 1);
  });

  it("racing creations of one email produce exactly one account", async () => {
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => make()));
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    assert.equal((await rows()).length, 1);
  });

  it("validates email, name and role", async () => {
    await refused(make({ email: "nope" }), /valid email/);
    await refused(make({ name: "   " }), /name/);
    await refused(make({ role: "root" }), /Role must be/);
    assert.equal((await rows()).length, 0);
  });

  it("single-word name: first_name and last_name both set to that word", async () => {
    await make({ name: "Unassigned" });
    const [row] = await rows();
    assert.equal(row.first_name, "Unassigned");
    assert.equal(row.last_name, "Unassigned");
  });

  it("multi-word name: first word is first_name, the rest is last_name", async () => {
    await make({ name: "Sam Sales Rep" });
    const [row] = await rows();
    assert.equal(row.first_name, "Sam");
    assert.equal(row.last_name, "Sales Rep");
  });
});

describe("disable and enable", () => {
  it("disabling ends sessions; enabling brings the account back", async () => {
    await make();
    const { rows: [{ id }] } = await pool.query("SELECT id FROM login_details WHERE role = 'sales'");
    // Plant a session directly in login_details.sessions JSONB.
    const fakeSession = { id: "00000000-0000-0000-0000-000000000001", access_token_hash: "a".repeat(64), access_expires_at: new Date(Date.now() + 3600000).toISOString(), idle_expires_at: new Date(Date.now() + 3600000).toISOString(), expires_at: new Date(Date.now() + 86400000).toISOString(), revoke_reason: null, created_at: new Date().toISOString(), refresh_tokens: [] };
    await pool.query("UPDATE login_details SET sessions = $2::jsonb WHERE id = $1", [id, JSON.stringify([fakeSession])]);
    await setStaffDisabled(pool, { email: "sales@example.com", disabled: true });
    assert.notEqual((await pool.query("SELECT disabled_at FROM login_details WHERE id = $1", [id])).rows[0].disabled_at, null);
    const { rows: [{ sessions }] } = await pool.query("SELECT sessions FROM login_details WHERE id = $1", [id]);
    assert.equal(sessions[0].revoke_reason, "deactivated");
    await setStaffDisabled(pool, { email: "sales@example.com", disabled: false });
    assert.equal((await pool.query("SELECT disabled_at FROM login_details WHERE id = $1", [id])).rows[0].disabled_at, null);
    await refused(setStaffDisabled(pool, { email: "ghost@example.com", disabled: true }), /No staff account/);
  });
});

describe("the provisioning script's prompts", () => {
  const prompt = (answers) => {
    const queue = [...answers];
    return { ask: async () => queue.shift(), askHidden: async () => queue.shift() };
  };
  const logs = () => {
    const lines = [];
    return { lines, log: (m) => lines.push(m) };
  };

  it("creates a Sales account from two prompts (email and name) and asks for no password", async () => {
    const out = logs();
    const asked = [];
    const spy = { ask: async (label) => { asked.push(label); return ["sales@example.com", "Sam Sales"][asked.length - 1]; } };
    await run(["create", "sales"], { db: pool, prompt: spy, log: out.log });
    const [row] = await rows();
    assert.equal(asked.length, 2);
    assert.equal(row.password_hash, null);
    assert.equal(row.role, "sales");
    assert.equal(row.disabled_at, null);
    assert.match(out.lines.join("\n"), /Created sales account for sales@example.com/);
    assert.match(out.lines.join("\n"), /code sent to that email/);
    assert.doesNotMatch(out.lines.join("\n"), /password|admin/i);
  });

  it("an existing email is never overwritten", async () => {
    await make();
    await refused(make(), /already exists/);
    assert.equal((await rows()).length, 1);
  });

  it("rejects bad commands and roles: there is no 'create admin'", async () => {
    await refused(run(["wat"], { db: pool }), /Commands:/);
    await refused(run(["create", "root"], { db: pool }), /Usage: create/);
    await refused(run(["create", "admin"], { db: pool }), /Usage: create/);
    await refused(run(["disable"], { db: pool }), /Usage/);
    await refused(run(["set-password", "x@example.com"], { db: pool }), /Commands:/);
  });

  it("works as a real process with the answers piped on stdin", async (t) => {
    const url = process.env.TEST_DATABASE_URL;
    if (!["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname)) {
      t.skip("staff.js enforces localhost-only DATABASE_URL; skipped for remote test database");
      return;
    }
    const script = fileURLToPath(new URL("../scripts/staff.js", import.meta.url));
    const child = spawn(process.execPath, [script, "create", "sales"], {
      env: { PATH: process.env.PATH, DATABASE_URL: url },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (d) => (output += d));
    child.stderr.on("data", (d) => (output += d));
    child.stdin.end("piped@example.com\nPiped Sales\n");
    const code = await new Promise((resolve) => child.on("close", resolve));
    assert.equal(code, 0, output);
    assert.match(output, /Created sales account for piped@example.com/);
    assert.deepEqual((await rows()).map((r) => r.email_normalized), ["piped@example.com"]);
  });

  it("refuses a database that isn't local", async () => {
    const script = fileURLToPath(new URL("../scripts/staff.js", import.meta.url));
    const child = spawn(process.execPath, [script, "disable", "x@example.com"], {
      env: { PATH: process.env.PATH, DATABASE_URL: "postgresql://u:secret-value@erp.internal.example:5432/erp" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (d) => (output += d));
    child.stderr.on("data", (d) => (output += d));
    const code = await new Promise((resolve) => child.on("close", resolve));
    assert.equal(code, 1);
    assert.match(output, /must point at localhost/);
    assert.ok(!output.includes("secret-value"));
  });
});
