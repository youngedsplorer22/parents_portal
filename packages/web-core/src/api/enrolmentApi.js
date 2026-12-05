// Client for POST /api/enrolments: a signed-in parent joining a trip from its public page (for example a
// returning student starting a new year). The server works out the person from the session cookie and the
// trip from the page's address words, and checks the trip is public and open; nothing here sends an id.
import { ApiError, getJson, postJson } from "./http.js";

/** The trip roles the server accepts, exactly as it spells them (the account itself stays a parent). */
export const PARTICIPANT_ROLES = ["student", "teacher", "team_leader"];

/** Resolves only if the server confirms the enrolment (new or already existing). `participantRole` is sent only when given (default: the server's, student). */
export async function enrolInTrip(address, { signal, participantRole } = {}) {
  const body = { trip: { school: address.school, branch: address.branch, trip: address.trip } };
  if (participantRole !== undefined) {
    if (!PARTICIPANT_ROLES.includes(participantRole)) throw new ApiError("VALIDATION_ERROR");
    body.participantRole = participantRole;
  }
  const data = await postJson("/api/enrolments", body, signal);
  if (data.enrolled !== true) throw new ApiError("SERVER_ERROR");
  return { created: data.created === true, enrolmentId: typeof data.enrolmentId === "string" ? data.enrolmentId : null };
}

/** Read-only: does the signed-in parent already have a registration in this trip? -> { enrolled, enrolmentId } (nothing is created). */
export async function enrolmentStatus(address, { signal } = {}) {
  const data = await postJson("/api/enrolments/status", { trip: { school: address.school, branch: address.branch, trip: address.trip } }, signal);
  if (typeof data.enrolled !== "boolean") throw new ApiError("SERVER_ERROR");
  return { enrolled: data.enrolled, enrolmentId: typeof data.enrolmentId === "string" ? data.enrolmentId : null };
}

/**
 * After login with no trip in the address, which of the parent's own registrations to open, decided by the server:
 * -> { status: "none" } | { status: "one", enrolmentId } | { status: "several" }
 */
export async function resumeTarget({ signal } = {}) {
  const data = await getJson("/api/enrolments/resume", signal);
  if (data.status === "none") return { status: "none" };
  if (data.status === "one" && typeof data.enrolmentId === "string") return { status: "one", enrolmentId: data.enrolmentId };
  if (data.status === "several") return { status: "several" };
  throw new ApiError("SERVER_ERROR");
}


/**
 * The itinerary of one of the signed-in person's OWN registrations (read-only; Sales write it). The server finds the trip from
 * the registration, so nothing here names a trip, and another person's id is simply "not found".
 * -> { trip: { title, destination }, items: [{ id, dayNumber, title, details, updatedAt }] }
 */
export async function getItinerary(enrolmentId, { signal } = {}) {
  const data = await getJson(`/api/enrolments/${encodeURIComponent(enrolmentId)}/itinerary`, signal);
  if (!data || !Array.isArray(data.items) || typeof data.trip?.title !== "string") throw new ApiError("SERVER_ERROR");
  return {
    trip: { title: data.trip.title, destination: typeof data.trip.destination === "string" ? data.trip.destination : "" },
    items: data.items
      .filter((i) => Number.isInteger(i?.dayNumber) && typeof i?.title === "string")
      .map((i) => ({ id: String(i.id), dayNumber: i.dayNumber, title: i.title, details: typeof i.details === "string" ? i.details : "", updatedAt: i.updatedAt ?? null })),
  };
}

/**
 * Trip documents of one type for one of the signed-in parent's own enrolments.
 * The server resolves the trip from the enrolment; the client never names a trip.
 * -> [{ id, displayName, mimeType, sizeBytes }]
 */
export async function getTripDocuments(enrolmentId, type, { signal } = {}) {
  const data = await getJson(`/api/enrolments/${encodeURIComponent(enrolmentId)}/documents?type=${encodeURIComponent(type)}`, signal);
  if (!data || !Array.isArray(data.documents)) throw new ApiError("SERVER_ERROR");
  return data.documents
    .filter((d) => d && typeof d.id === "string")
    .map((d) => ({
      id: String(d.id),
      displayName: typeof d.displayName === "string" ? d.displayName : "document",
      mimeType: typeof d.mimeType === "string" ? d.mimeType : "",
      sizeBytes: Number.isFinite(d.sizeBytes) ? d.sizeBytes : 0,
    }));
}

/** Returns the URL to download a parent-accessible trip document inline or as an attachment. */
export function tripDocumentDownloadUrl(enrolmentId, documentId) {
  return `/api/enrolments/${encodeURIComponent(enrolmentId)}/documents/${encodeURIComponent(documentId)}`;
}

/** User-facing text. Raw server text is never shown. */
export function enrolmentErrorMessage(err) {
  switch (err?.code) {
    case "TRIP_NOT_FOUND":
      return "This trip's registration page isn't available any more, so we couldn't add this trip. Please check with your school.";
    case "TRIP_NOT_OPEN":
      return "Registration isn't open for that trip right now. Please check with your school.";
    case "NETWORK_ERROR":
      return "Can't reach the server, so we couldn't add this trip. Check your connection and try again.";
    default:
      return "We couldn't add this trip. Please try again.";
  }
}
