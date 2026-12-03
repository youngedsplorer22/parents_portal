import assert from "node:assert/strict";
import { after, afterEach, beforeEach, describe, it } from "node:test";
import { startApp } from "./harness.js";
import { createTestPool, resetTables } from "./helpers.js";

// The API behind the portal web servers trusts exactly ONE hop (TRUST_PROXY_HOPS=1): the web server, which sends exactly one
// validated X-Forwarded-For address. The per-IP limit on the public trip lookup records the address it used
// (trip_link_lookups.request_ip), which is what these tests read.
const pool = createTestPool();
after(() => pool.end());

// The per-IP limit on the public trip lookup is the visible effect of "which address did the API use for this request". The
// limit is set to ONE lookup per minute, so a second request that lands in a second request's bucket is answered 429, and one
// from a different address is not. (The lookup keeps nothing in the database: its limiter is in memory.)
const LIMITED = 429;
const lookup = (h, headers) => h.api.get("/api/join/some-school/main/some-trip", { headers });
/** true when `second` is counted against the same address as `first` (a fresh app each time). */
const sameAddress = async (h, first, second) => {
  assert.notEqual((await lookup(h, first)).status, LIMITED, "the first lookup is never limited");
  return (await lookup(h, second)).status === LIMITED;
};
const startOne = (trustProxyHops) => startApp({ db: pool, trustProxyHops, staff: { joinLookups: { windowSeconds: 60, max: 1 } } });

describe("TRUST_PROXY_HOPS=1 with exactly one sanitized upstream address", () => {
  let h;
  beforeEach(async () => {
    await resetTables(pool);
    h = await startOne(1);
  });
  afterEach(() => h.close());

  it("uses the one address the web server sent (IPv4 and IPv6), and separates different addresses", async () => {
    assert.equal(await sameAddress(h, { "x-forwarded-for": "203.0.113.9" }, { "x-forwarded-for": "203.0.113.9" }), true);
    assert.equal((await lookup(h, { "x-forwarded-for": "203.0.113.10" })).status === LIMITED, false, "another address has its own allowance");
    await h.close();
    h = await startOne(1);
    assert.equal(await sameAddress(h, { "x-forwarded-for": "2001:db8::7" }, { "x-forwarded-for": "2001:db8::7" }), true);
  });

  it("with no header at all it falls back to the connection's own address, never to nothing", async () => {
    assert.equal(await sameAddress(h, {}, {}), true);
  });

  it("a garbage value falls back to the connection's own address (a bad header can only cost the caller)", async () => {
    assert.equal(await sameAddress(h, {}, { "x-forwarded-for": "not-an-ip" }), true);
  });

  it("if a caller somehow reached the API with a longer chain, only the rightmost entry counts; the left side is ignored", async () => {
    assert.equal(await sameAddress(h, { "x-forwarded-for": "203.0.113.9" }, { "x-forwarded-for": "6.6.6.6, 5.5.5.5, 203.0.113.9" }), true);
  });

  it("X-Real-IP, Forwarded and X-Forwarded-Host are never used", async () => {
    const decoys = { "x-real-ip": "6.6.6.6", forwarded: "for=7.7.7.7", "x-forwarded-host": "evil.example" };
    assert.equal(await sameAddress(h, { "x-forwarded-for": "203.0.113.9" }, { "x-forwarded-for": "203.0.113.9", ...decoys }), true);
    await h.close();
    h = await startOne(1);
    assert.equal(await sameAddress(h, {}, decoys), true, "decoys alone leave the visitor on the connection's own address");
  });

  it("per-IP limits count each visitor separately, because each gets their own address", async () => {
    assert.notEqual((await lookup(h, { "x-forwarded-for": "203.0.113.10" })).status, LIMITED);
    assert.notEqual((await lookup(h, { "x-forwarded-for": "203.0.113.11" })).status, LIMITED);
    assert.equal((await lookup(h, { "x-forwarded-for": "203.0.113.10" })).status, LIMITED);
    assert.equal((await lookup(h, { "x-forwarded-for": "203.0.113.11" })).status, LIMITED);
  });
});

describe("with 0 hops (local development) the header is ignored entirely", () => {
  let h;
  beforeEach(async () => {
    await resetTables(pool);
    h = await startOne(0);
  });
  afterEach(() => h.close());

  it("uses the socket address whatever the header says", async () => {
    assert.equal(await sameAddress(h, { "x-forwarded-for": "203.0.113.9" }, { "x-forwarded-for": "198.51.100.4" }), true);
  });
});
