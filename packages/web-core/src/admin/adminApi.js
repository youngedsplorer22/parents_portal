// Client for the Sales staff API under /api/admin (emailed-code sign-in, itinerary, trip documents and school logo). Identity is the staff member's own HttpOnly cookie, which this
// code can't read. Nothing here logs or stores request or response bodies.
import { ApiError, deleteJson, getJson, patchJson, postJson, rawRequest, serverBusyMessage } from "../api/http.js";

const A = "/api/admin";

function requireStaff(data) {
  const s = data?.staff;
  if (data?.authenticated !== true || typeof s?.email !== "string" || s?.role !== "sales") throw new ApiError("SERVER_ERROR");
  return { email: s.email, name: s.name ?? "", role: s.role };
}

const normalize = (email) => String(email).trim().toLowerCase();
/** Step 1: asks for a sign-in code. The answer is the same whether or not the address is a Sales account. */
export async function sendStaffLoginCode(email, { signal } = {}) {
  const data = await postJson(`${A}/auth/otp/send`, { email: normalize(email) }, signal);
  if (typeof data?.expiresInSeconds !== "number") throw new ApiError("SERVER_ERROR");
  return { expiresInSeconds: data.expiresInSeconds, resendAvailableInSeconds: data.resendAvailableInSeconds ?? 0 };
}
/** "Send a new code": the pending code stops working and a new one is sent (the same answer for every address). */
export async function resendStaffLoginCode(email, { signal } = {}) {
  const data = await postJson(`${A}/auth/otp/resend`, { email: normalize(email) }, signal);
  if (typeof data?.expiresInSeconds !== "number") throw new ApiError("SERVER_ERROR");
  return { expiresInSeconds: data.expiresInSeconds, resendAvailableInSeconds: data.resendAvailableInSeconds ?? 0 };
}
/** Step 2: the 6-digit code from the email. On success the server sets the staff cookies; nothing secret is kept here. */
export const staffLoginWithCode = async (email, code, { signal } = {}) =>
  requireStaff(await postJson(`${A}/auth/otp/login`, { email: normalize(email), code: String(code).trim() }, signal));
export const staffLogout = async ({ signal } = {}) => {
  await postJson(`${A}/auth/logout`, undefined, signal);
};
/** The signed-in staff member, or null when there is no staff session. */
export async function getStaffSession({ signal } = {}) {
  try {
    return requireStaff(await getJson(`${A}/auth/session`, signal));
  } catch (err) {
    if (err?.code === "UNAUTHENTICATED") return null;
    throw err;
  }
}

const list = async (url, key, signal) => {
  const data = await getJson(url, signal);
  if (!Array.isArray(data[key])) throw new ApiError("SERVER_ERROR");
  return data[key];
};
const one = (data, key) => {
  if (!data[key] || typeof data[key] !== "object") throw new ApiError("SERVER_ERROR");
  return data[key];
};

/** Itinerary: a Sales person, only for trips a developer assigned to them. The server decides which trips they may see. */
export const listItineraryTrips = ({ signal } = {}) => list(`${A}/itinerary/trips`, "trips", signal);
export const listItinerary = (tripId, { signal } = {}) => list(`${A}/trips/${tripId}/itinerary`, "items", signal);
export const addItineraryItem = async (tripId, input, { signal } = {}) => one(await postJson(`${A}/trips/${tripId}/itinerary`, input, signal), "item");
export const updateItineraryItem = async (tripId, itemId, patch, { signal } = {}) => one(await patchJson(`${A}/trips/${tripId}/itinerary/${itemId}`, patch, signal), "item");

/** Trip documents: itinerary PDF, insurance, and transport files. */
export const listTripDocuments = (tripId, { signal } = {}) => list(`${A}/trips/${tripId}/documents`, "documents", signal);
export const uploadTripDocument = (tripId, type, name, bytes, mimeType, { signal } = {}) =>
  rawRequest("POST", `${A}/trips/${tripId}/documents?${new URLSearchParams({ type, name })}`, { body: bytes, contentType: mimeType, signal });
export const deleteTripDocument = (tripId, docId, { signal } = {}) => deleteJson(`${A}/trips/${tripId}/documents/${docId}`, signal);
export const tripDocumentDownloadUrl = (tripId, docId) => `${A}/trips/${tripId}/documents/${docId}`;

/** School logo for the trip's school. */
export const getSchoolLogoInfo = (tripId, { signal } = {}) => getJson(`${A}/trips/${tripId}/school-logo`, signal);
export const uploadSchoolLogo = (tripId, bytes, mimeType, { signal } = {}) =>
  rawRequest("PUT", `${A}/trips/${tripId}/school-logo`, { body: bytes, contentType: mimeType, signal });

/** User-facing text for a failed admin call. The server's own field messages are shown for validation errors. */
export function adminErrorMessage(err) {
  switch (err?.code) {
    case "INVALID_CREDENTIALS":
      return "That code didn't work. Check the code, or ask for a new one.";
    case "INVALID_CODE":
      return "That code is incorrect.";
    case "OTP_EXPIRED":
      return "This code has expired. Ask for a new one.";
    case "OTP_NOT_FOUND":
      return "No code is waiting for this email. Ask for a new one.";
    case "TOO_MANY_ATTEMPTS":
      return "Too many incorrect codes. Ask for a new one.";
    case "RESEND_COOLDOWN":
      return typeof err.details?.retryAfterSeconds === "number" ? `Please wait ${err.details.retryAfterSeconds}s before asking for a new code.` : "Please wait a moment before asking for a new code.";
    case "RATE_LIMITED":
      return "Too many attempts. Please wait a while and try again.";
    case "UNAUTHENTICATED":
      return "Your session has ended. Please log in again.";
    case "FORBIDDEN":
      return "You don't have permission to do that.";
    case "CROSS_SITE_REQUEST":
      return "This request was blocked. Reload the page and try again.";
    case "NOT_FOUND":
      return "That item no longer exists.";
    case "STAFF_EXISTS":
      return "A staff account with that email already exists.";
    case "STAFF_PROTECTED":
      return "Admin accounts can't be changed here. They are managed with the command-line tool.";
    case "SCHOOL_EXISTS":
      return "A school with that name and branch already exists.";
    case "LOGO_INVALID":
      return typeof err.details?.message === "string" ? err.details.message : "Upload a PNG, JPEG or WebP image of at most 512 KB.";
    case "PAYLOAD_TOO_LARGE":
      return "The logo can be at most 512 KB.";
    case "SCHOOL_ARCHIVED":
      return "That school is archived.";
    case "INVALID_STATUS_CHANGE":
      return "That change isn't allowed for the trip's current status.";
    case "NOT_A_TEAM_LEADER":
      return "Choose someone registered for this trip as a Team Leader.";
    case "INVALID_ASSIGNEE":
      return "Only active Sales accounts can be assigned to a trip.";
    case "DRIVE_NOT_CONFIGURED":
      return "File storage is not set up for this portal. Contact the administrator.";
    case "DRIVE_UPLOAD_FAILED":
      return "The file could not be saved. Please try again.";
    case "DRIVE_DOWNLOAD_FAILED":
      return "The file could not be retrieved. Please try again.";
    case "DOCUMENT_NOT_FOUND":
      return "That document no longer exists.";
    case "INVALID_DOCUMENT_TYPE":
      return "That document type is not supported.";
    case "INVALID_FILE_TYPE":
      return typeof err.details?.message === "string" ? err.details.message : "That file type is not supported for this document.";
    case "MISSING_FILE":
      return "No file was received. Please try again.";
    case "TEMPLATE_MISMATCH":
      return "That trip uses a different registration template.";
    case "TRIP_ARCHIVED":
      return "An archived trip can't be deployed.";
    case "TRIP_LOCKED":
      return "The tour type and payment mode can only be changed while the trip is a draft.";
    case "VALIDATION_ERROR": {
      const first = Array.isArray(err.details?.fields) ? err.details.fields.find((f) => typeof f?.message === "string") : null;
      return first ? first.message : "Please check the details and try again.";
    }
    case "SERVER_BUSY":
      return serverBusyMessage(err);
    case "NETWORK_ERROR":
      return "Can't reach the server. Check your connection and try again.";
    default:
      return "Something went wrong. Please try again.";
  }
}
