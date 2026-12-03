import { CreditCard, Route, ShieldCheck, Ticket, UserRound } from "lucide-react";

/**
 * The dashboard's sections, in the order they appear in the sidebar. To add real content to one later, give it a
 * `component` (a React component that receives the dashboard's data) and drop its `placeholder`; nothing else in the
 * dashboard changes. `id` is the word in the address (#payment-status) that opens it.
 *
 * Personal Details has content. The others show one quiet sentence and deliberately nothing else: no amounts, dates,
 * documents or reference numbers, because none exist yet.
 */
export const DASHBOARD_SECTIONS = [
  { id: "personal-details", label: "Personal Details", icon: UserRound },
  { id: "payment-status", label: "Payment Status", icon: CreditCard, placeholder: "Payment information will be available here soon." },
  { id: "itinerary", label: "Itinerary", icon: Route, placeholder: "Your trip itinerary will be available here soon." },
  { id: "insurance", label: "Insurance", icon: ShieldCheck, placeholder: "Insurance information will be available here soon." },
  { id: "tickets", label: "Train / Flight Tickets", icon: Ticket, placeholder: "Your travel tickets will be available here soon." },
];

export const DEFAULT_SECTION = DASHBOARD_SECTIONS[0].id;

/**
 * The sections this parent sees. Payment Status is only for a paid trip (trip.payment.required, decided by the server from the
 * trip); on a Free trip it is not listed and "#payment-status" opens the first section instead.
 */
export function visibleSections(trip) {
  return DASHBOARD_SECTIONS.filter((s) => s.id !== "payment-status" || trip?.payment?.required === true);
}

/** The section named by an address hash such as "#insurance". Anything else (including junk, or a hidden section) is the first section. */
export function sectionFromHash(hash, sections = DASHBOARD_SECTIONS) {
  const id = String(hash ?? "").replace(/^#/, "");
  return sections.some((s) => s.id === id) ? id : DEFAULT_SECTION;
}
