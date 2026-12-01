// Structured audit logging. All administrative changes are written to stdout as JSON
// so they appear in application logs and can be shipped to any log aggregator.
// The audit_log database table is no longer written (Phase 7 migration).
//
// Only small, plain values are kept; any key that looks like a secret is dropped,
// so passwords, tokens and hashes never appear in logs even by mistake.
const SECRET_KEY = /token|password|secret|hash|cookie|authorization|credential/i;

export function safeDetails(details = {}) {
  const out = {};
  for (const [key, value] of Object.entries(details)) {
    if (SECRET_KEY.test(key)) continue;
    if (typeof value === "string") out[key] = value.slice(0, 200);
    else if (typeof value === "number" || typeof value === "boolean" || value === null) out[key] = value;
  }
  return out;
}

// Writes to audit_log (for query-able audit trail) and also emits a structured JSON log line to stdout.
// The DB write uses the passed transaction client `q`; the console write is non-transactional.
export async function recordAudit(q, actor, action, entityType, entityId, details) {
  const safe = safeDetails(details);
  console.log(JSON.stringify({
    audit: true, action, entityType,
    entityId: entityId ? String(entityId) : null,
    actorId: actor?.id ?? null,
    details: safe,
  }));
  if (!q?.query) return;
  try {
    await q.query(
      `INSERT INTO audit_log (staff_id, staff_email, action, entity_type, entity_id, details)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [actor?.id ?? null, actor?.email ?? actor?.email_normalized ?? 'system', action, entityType, entityId ? String(entityId) : null, JSON.stringify(safe)],
    );
  } catch {
    // audit_log may be absent or trigger may prevent certain ops; never fail the calling operation
  }
}

export async function listAudit(db, { limit = 100 } = {}) {
  try {
    const { rows } = await db.query(
      `SELECT id, staff_email, action, entity_type, entity_id, details, created_at
         FROM audit_log ORDER BY id DESC LIMIT $1`,
      [Math.min(Math.max(1, limit), 500)],
    );
    return rows.map((r) => ({
      id: Number(r.id),
      staffEmail: r.staff_email,
      action: r.action,
      entityType: r.entity_type,
      entityId: r.entity_id,
      details: r.details,
      at: r.created_at,
    }));
  } catch (err) {
    if (err?.code === "42P01") return []; // audit_log table removed
    throw err;
  }
}
