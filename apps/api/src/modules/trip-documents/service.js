import { createHash, randomUUID } from "node:crypto";
import { withTransaction } from "../../db/transaction.js";
import { forbiddenError } from "../staff/errors.js";
import { AppError } from "../email-otp/errors.js";
import { folderName } from "../pdf-storage/service.js";
import { DriveError } from "../pdf-storage/drive-client.js";
import { UUID } from "../itinerary/validation.js";
import { LOGO_MAX_BYTES, logoUrl as buildLogoUrl, sniffImageType } from "../catalog/logo.js";
// Minimal magic-byte check: returns true if bytes start with the expected signature for the MIME type.
const matchesBytes = (mimeType, buf) => {
  if (mimeType === "application/pdf") return buf.length >= 4 && buf.subarray(0, 4).equals(Buffer.from([0x25, 0x50, 0x44, 0x46])); // %PDF
  const sniffed = sniffImageType(buf);
  return sniffed === mimeType;
};
import { logoInvalidError } from "../catalog/errors.js";
import { SINGLE_DOC_TYPES } from "./validation.js";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const docView = (tripId, d) => ({
  id: d.id,
  tripId,
  documentType: d.document_type,
  displayName: d.display_name,
  mimeType: d.mime_type,
  sizeBytes: d.size_bytes,
  uploadedAt: d.uploaded_at,
});

const driveUnavailableError = () => new AppError(503, "DRIVE_NOT_CONFIGURED", "Document storage is not configured.");
const documentNotFoundError = () => new AppError(404, "DOCUMENT_NOT_FOUND", "Document not found.");

/**
 * Trip document upload and management, for Sales.
 * Authorization: the same gate as the itinerary service.
 *   - On a public portal (a verified portal key, set by that portal's own web server): any signed-in Sales account may manage the
 *     ONE trip currently bound to that portal while it is active, and no other trip. A bound trip that is draft or closed is
 *     out of reach on every path, including assignment.
 *   - With no verified portal (a direct API call): only trips explicitly assigned to the account (school_details.sales_assigned).
 * Drive: uses the same Google Drive account as registration PDFs, under a "Trip Documents" folder.
 */
export function createTripDocumentsService({ db, drive, deploymentTemplateKey = null, rootName = "Young Edsplorer", logger = console }) {
  const configured = Boolean(drive);

  /**
   * Throws unless `actor` is a Sales user and the trip is one they may manage.
   * With a verified `portalTemplateKey`: the trip must be that portal's deployed trip (is_deployed AND status active AND template_key match);
   * no assignment is needed. Without one: the trip must list actor.id in sales_assigned, and, if it is bound to a portal, be active (and, when a deployment template key is
   * configured, be that deployment's trip). Unknown, malformed and out-of-scope trips all return the same 403.
   */
  async function authorizeTrip(q, actor, tripId, portalTemplateKey = null) {
    if (actor?.role !== "sales" || typeof tripId !== "string" || !UUID.test(tripId)) throw forbiddenError();
    if (portalTemplateKey) {
      const { rows } = await q.query(
        "SELECT 1 FROM school_details sd WHERE sd.id = $1 AND sd.is_deployed = true AND sd.status = 'active' AND sd.template_key = $2",
        [tripId, portalTemplateKey],
      );
      if (rows.length === 0) throw forbiddenError();
      return;
    }
    const templateKey = deploymentTemplateKey;
    const deploymentClause = templateKey ? "AND sd.is_deployed = true AND sd.template_key = $3" : "";
    const params = templateKey ? [tripId, actor.id, templateKey] : [tripId, actor.id];
    const { rows } = await q.query(
      `SELECT 1 FROM school_details sd WHERE sd.id = $1 AND $2 = ANY(sd.sales_assigned) AND (sd.is_deployed = false OR sd.status = 'active') ${deploymentClause}`,
      params,
    );
    if (rows.length === 0) throw forbiddenError();
  }

  // --- Drive folder management -----------------------------------------------------------------------------------
  let accountVerified = false;
  async function verifyAccountOnce() {
    if (accountVerified) return;
    await drive.verifyAccount();
    accountVerified = true;
  }

  // In-memory folder cache: "${destination}/${folder_key}" → drive_folder_id
  const folderCache = new Map();

  async function cachedFolderId({ key, name, parentId }) {
    const destination = drive.account;
    const cacheKey = `${destination}/${key}`;
    if (folderCache.has(cacheKey)) return folderCache.get(cacheKey);
    const id = await drive.findOrCreateFolder(name, parentId, key);
    folderCache.set(cacheKey, id);
    return id;
  }

  async function ensureTripFolder(schoolSlug, branchSlug, schoolName, schoolBranch, tripId, tripTitle) {
    const root = await cachedFolderId({ key: "root", name: folderName(rootName, "Young Edsplorer"), parentId: null });
    const docs = await cachedFolderId({ key: "td:docs", name: "Trip Documents", parentId: root });
    const schoolKey = `td:school:${schoolSlug}:${branchSlug}`;
    const schoolLabel = schoolBranch ? `${schoolName} · ${schoolBranch}` : schoolName;
    const school = await cachedFolderId({ key: schoolKey, name: folderName(schoolLabel, "School"), parentId: docs });
    return cachedFolderId({ key: `td:trip:${tripId}`, name: folderName(tripTitle, "Trip"), parentId: school });
  }

  // --- public API ------------------------------------------------------------------------------------------------
  async function listDocuments(actor, tripId, portalTemplateKey = null) {
    await authorizeTrip(db, actor, tripId, portalTemplateKey);
    const { rows } = await db.query("SELECT documents FROM school_details WHERE id = $1", [tripId]);
    if (!rows[0]) return [];
    const docs = (rows[0].documents ?? []).slice().sort((a, b) =>
      a.document_type.localeCompare(b.document_type) || String(a.uploaded_at).localeCompare(String(b.uploaded_at)),
    );
    return docs.map((d) => docView(tripId, d));
  }

  async function uploadDocument(actor, tripId, { type, displayName, mimeType, bytes }, portalTemplateKey = null) {
    if (!configured) throw driveUnavailableError();
    await authorizeTrip(db, actor, tripId, portalTemplateKey);

    // Server-side content sniffing: reject files whose actual bytes don't match the declared MIME type.
    if (!matchesBytes(mimeType, bytes)) {
      throw new AppError(400, "INVALID_FILE_TYPE", `The file content does not match the declared type ${mimeType}.`);
    }

    const { rows: tripRows } = await db.query(
      "SELECT trip_title, school_key, branch_key, school_name, branch_name FROM school_details WHERE id = $1",
      [tripId],
    );
    if (!tripRows[0]) throw forbiddenError();
    const { trip_title: title, school_key: schoolSlug, branch_key: branchSlug, school_name: schoolName, branch_name: schoolBranch } = tripRows[0];

    // A storage failure here (for example Google refusing the saved authorisation) is reported as what it is, with its cause
    // code, instead of falling through to the generic "Something went wrong". Nothing is hidden: the code is also logged.
    let folderId;
    try {
      await verifyAccountOnce();
      folderId = await ensureTripFolder(schoolSlug, branchSlug, schoolName, schoolBranch, tripId, title);
    } catch (err) {
      if (err instanceof AppError) throw err;
      const code = err instanceof DriveError ? err.code : "INTERNAL";
      logger.error?.(`[trip-documents] storage unavailable (${code}): ${err?.message ?? err}`);
      throw new AppError(503, "DRIVE_UPLOAD_FAILED", `Could not upload the document (${code}).`);
    }
    const checksum = sha256(bytes);

    let driveFileId;
    try {
      ({ id: driveFileId } = await drive.uploadFile({
        name: displayName,
        mimeType,
        parentId: folderId,
        bytes,
        appProperties: { ye_key: `td:${tripId}:${type}` },
      }));
    } catch (err) {
      const code = err instanceof DriveError ? err.code : "INTERNAL";
      throw new AppError(503, "DRIVE_UPLOAD_FAILED", `Could not upload the document (${code}).`);
    }

    const newDoc = {
      id: randomUUID(),
      document_type: type,
      display_name: displayName,
      mime_type: mimeType,
      size_bytes: bytes.length,
      drive_file_id: driveFileId,
      drive_account: drive.account,
      sha256: checksum,
      uploaded_by_login_id: actor.id,
      uploaded_at: new Date().toISOString(),
    };

    let oldDriveFileId = null;
    const doc = await withTransaction(db, async (client) => {
      if (SINGLE_DOC_TYPES.has(type)) {
        const { rows } = await client.query(
          `SELECT d->>'drive_file_id' AS drive_file_id
             FROM school_details, jsonb_array_elements(documents) d
            WHERE id = $1 AND d->>'document_type' = $2`,
          [tripId, type],
        );
        if (rows[0]) oldDriveFileId = rows[0].drive_file_id;
        await client.query(
          `UPDATE school_details
              SET documents = (SELECT COALESCE(jsonb_agg(d), '[]'::jsonb) FROM jsonb_array_elements(documents) d WHERE d->>'document_type' != $2),
                  updated_at = clock_timestamp()
            WHERE id = $1`,
          [tripId, type],
        );
      }
      await client.query(
        `UPDATE school_details SET documents = documents || $2::jsonb, updated_at = clock_timestamp() WHERE id = $1`,
        [tripId, JSON.stringify([newDoc])],
      );
      return docView(tripId, newDoc);
    });

    if (oldDriveFileId) {
      drive.deleteFile(oldDriveFileId).catch(() => {});
    }

    return doc;
  }

  async function deleteDocument(actor, tripId, documentId, portalTemplateKey = null) {
    if (!configured) throw driveUnavailableError();
    await authorizeTrip(db, actor, tripId, portalTemplateKey);

    if (typeof documentId !== "string" || !UUID.test(documentId)) throw documentNotFoundError();

    let driveFileId = null;
    await withTransaction(db, async (client) => {
      const { rows } = await client.query(
        `SELECT d->>'drive_file_id' AS drive_file_id
           FROM school_details, jsonb_array_elements(documents) d
          WHERE id = $1 AND d->>'id' = $2`,
        [tripId, documentId],
      );
      if (!rows[0]) throw documentNotFoundError();
      driveFileId = rows[0].drive_file_id;
      await client.query(
        `UPDATE school_details
            SET documents = (SELECT COALESCE(jsonb_agg(d), '[]'::jsonb) FROM jsonb_array_elements(documents) d WHERE d->>'id' != $2),
                updated_at = clock_timestamp()
          WHERE id = $1`,
        [tripId, documentId],
      );
    });

    if (driveFileId) {
      drive.deleteFile(driveFileId).catch(() => {});
    }
  }

  async function downloadDocument(actor, tripId, documentId, portalTemplateKey = null) {
    if (!configured) throw driveUnavailableError();
    await authorizeTrip(db, actor, tripId, portalTemplateKey);

    if (typeof documentId !== "string" || !UUID.test(documentId)) throw documentNotFoundError();

    const { rows } = await db.query(
      `SELECT d->>'drive_file_id' AS drive_file_id, d->>'mime_type' AS mime_type, d->>'display_name' AS display_name
         FROM school_details, jsonb_array_elements(documents) d
        WHERE id = $1 AND d->>'id' = $2`,
      [tripId, documentId],
    );
    if (!rows[0]) throw documentNotFoundError();

    let bytes;
    try {
      bytes = await drive.downloadFile(rows[0].drive_file_id);
    } catch (err) {
      const code = err instanceof DriveError ? err.code : "INTERNAL";
      throw new AppError(503, "DRIVE_DOWNLOAD_FAILED", `Could not retrieve the document (${code}).`);
    }
    return { bytes, mimeType: rows[0].mime_type, displayName: rows[0].display_name };
  }

  async function getSchoolLogoInfo(actor, tripId, portalTemplateKey = null) {
    await authorizeTrip(db, actor, tripId, portalTemplateKey);
    const { rows } = await db.query(
      `SELECT school_key, branch_key,
              floor(extract(epoch FROM school_logo_updated_at) * 1000)::bigint AS logo_version
         FROM school_details WHERE id = $1`,
      [tripId],
    );
    if (!rows[0]) return { logoUrl: null };
    const { school_key, branch_key, logo_version } = rows[0];
    return { logoUrl: buildLogoUrl(school_key, branch_key, logo_version) };
  }

  async function uploadSchoolLogo(actor, tripId, bytes, portalTemplateKey = null) {
    await authorizeTrip(db, actor, tripId, portalTemplateKey);
    const type = sniffImageType(bytes);
    if (!type) throw logoInvalidError("Upload a PNG, JPEG or WebP image.");
    if (bytes.length > LOGO_MAX_BYTES) throw logoInvalidError("The logo can be at most 512 KB.");
    const { rows: tripRows } = await db.query(
      "SELECT school_key, branch_key FROM school_details WHERE id = $1",
      [tripId],
    );
    if (!tripRows[0]) throw forbiddenError();
    const { school_key: slug, branch_key: branchSlug } = tripRows[0];
    let version;
    await withTransaction(db, async (client) => {
      await client.query(
        `UPDATE school_details SET school_logo_data = $3, school_logo_type = $4, school_logo_updated_at = clock_timestamp(), updated_at = clock_timestamp()
          WHERE school_key = $1 AND branch_key = $2`,
        [slug, branchSlug, bytes, type],
      );
      const { rows } = await client.query(
        "SELECT floor(extract(epoch FROM school_logo_updated_at) * 1000)::bigint AS v FROM school_details WHERE school_key = $1 AND branch_key = $2 LIMIT 1",
        [slug, branchSlug],
      );
      version = rows[0]?.v ?? null;
    });
    return { logoUrl: buildLogoUrl(slug, branchSlug, version) };
  }

  return { configured, listDocuments, uploadDocument, deleteDocument, downloadDocument, getSchoolLogoInfo, uploadSchoolLogo };
}
