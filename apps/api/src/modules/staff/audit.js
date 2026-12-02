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

// Emits a structured JSON audit line to stdout. The audit_log table was dropped in migration 034.
export async function recordAudit(q, actor, action, entityType, entityId, details) {
  const safe = safeDetails(details);
  console.log(JSON.stringify({
    audit: true, action, entityType,
    entityId: entityId ? String(entityId) : null,
    actorId: actor?.id ?? null,
    details: safe,
  }));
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
