/**
 * The address of a trip's public registration page: /join/<school>/<branch>/<trip>. The three words are fixed by the
 * server when the school and trip are created (a school with no branch uses "main"). They are NOT a secret and choose
 * nothing by themselves: the server decides, from its own records, whether that trip is public and open.
 */
export const SLUG = /^(?=.{1,70}$)[a-z0-9]+(-[a-z0-9]+)*$/;
/** The shape of a retired secret-link token (43 base64url characters), so an old link gets the right explanation. */
const OLD_TOKEN = /^[A-Za-z0-9_-]{43}$/;

export const isAddress = (a) => Boolean(a) && [a.school, a.branch, a.trip].every((w) => typeof w === "string" && SLUG.test(w));
export const isOldToken = (word) => typeof word === "string" && OLD_TOKEN.test(word) && !SLUG.test(word);
export const pagePath = (a) => `/join/${a.school}/${a.branch}/${a.trip}`;

/** The common login page, carrying the trip it was reached from: /parent/login?school=..&branch=..&trip=.. (no personal data, only the three public words). */
export const loginPath = (a) => (isAddress(a) ? `/parent/login?${new URLSearchParams({ school: a.school, branch: a.branch, trip: a.trip })}` : "/parent/login");
/** The trip named in a login page's query string, or null when there is none or it is malformed (so nothing odd can steer the redirect). */
export const addressFromSearch = (params) => {
  const a = { school: params.get("school"), branch: params.get("branch"), trip: params.get("trip") };
  return isAddress(a) ? a : null;
};
