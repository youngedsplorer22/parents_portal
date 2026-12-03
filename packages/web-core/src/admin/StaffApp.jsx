import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, Navigate, Route, Routes, useLocation } from "react-router-dom";
import { Briefcase, LayoutDashboard, ListChecks, LoaderCircle, LogOut } from "lucide-react";
import { adminErrorMessage, getStaffSession, staffLogout } from "./adminApi.js";
import ItineraryListPage from "./ItineraryListPage.jsx";
import ItineraryPage from "./ItineraryPage.jsx";
import DashboardPage from "./DashboardPage.jsx";
import ManageTripPage from "./ManageTripPage.jsx";
import { PORTALS, StaffContext, homeOf, useStaff } from "./staffContext.js";

// There is one login page for everyone (parents and Sales). A visitor with no Sales session is sent there; the server decides
// from its database who they are once they have entered their email code. There is no separate Sales login screen.
const COMMON_LOGIN = "/parent/login";

/**
 * The Sales portal (/sales/...): sign in, the trips a developer assigned to this person, and their itineraries. Nothing else.
 * There is no admin portal. Staff have their own login and session (a parent's session does nothing here), and the server
 * enforces every permission again: this is a convenience, never the protection.
 */
export default function StaffApp({ portal = "sales" }) {
  const info = PORTALS[portal];
  const [session, setSession] = useState({ status: "loading", staff: null });


  useEffect(() => {
    const controller = new AbortController();
    getStaffSession({ signal: controller.signal })
      .then((staff) => setSession(staff ? { status: "in", staff } : { status: "out", staff: null }))
      .catch((err) => {
        if (err?.name !== "AbortError") setSession({ status: "out", staff: null, error: adminErrorMessage(err) });
      });
    return () => controller.abort();
  }, []);

  const expire = useCallback(() => setSession({ status: "out", staff: null, notice: "Your session has ended. Please log in again." }), []);
  const value = useMemo(() => ({ staff: session.staff, expire, portal, base: info.base }), [session.staff, expire, portal, info.base]);
  const loading = <div className="admin"><Loading /></div>;

  return (
    <Routes>
      <Route
        path="login"
        element={
          session.status === "in" ? <Navigate to={homeOf()} replace />
            : session.status === "loading" ? loading
            : <Navigate to={COMMON_LOGIN} replace />
        }
      />
      <Route
        path="*"
        element={
          session.status === "loading" ? loading
            : session.status !== "in" ? <Navigate to={COMMON_LOGIN} replace />
            : (
              <div className={`admin admin-portal-${portal}`}>
                <StaffContext.Provider value={value}>
                  <Shell onSignedOut={() => setSession({ status: "out", staff: null, notice: "You have been logged out." })} />
                </StaffContext.Provider>
              </div>
            )
        }
      />
    </Routes>
  );
}

function Loading() {
  return (
    <p className="admin-loading" role="status">
      <LoaderCircle size={18} className="spin" aria-hidden="true" /> Loading…
    </p>
  );
}

/** One link in the top bar; current on its own path and under `also` (a school's page still counts as "Schools"). */
function SectionLink({ to, also = [], icon: Icon, children }) {
  const { pathname } = useLocation();
  const current = pathname === to || also.some((p) => pathname === p || pathname.startsWith(`${p}/`));
  return (
    <Link to={to} aria-current={current ? "page" : undefined}>
      <Icon size={16} aria-hidden="true" /> {children}
    </Link>
  );
}

function Shell({ onSignedOut }) {
  const { staff, portal, base } = useStaff();
  const [busy, setBusy] = useState(false);
  const info = PORTALS[portal];

  const logOut = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await staffLogout();
    } catch {
      /* the server session may already be gone; the browser side is cleared either way */
    }
    onSignedOut();
  };

  return (
    <>
      <header className="admin-header">
        <div className="admin-header-bar">
          <Link to={`${base}/dashboard`} className="admin-brand">
            {/* The official full logo (the same file as the sign-in screens), at its own aspect ratio. */}
            <img className="admin-brand-logo" src="/company_logo.png" alt="Young Edsplorer" width="1487" height="455" />
            <span className="admin-brand-sub">{info.name}</span>
          </Link>
          <nav aria-label={`${info.name} sections`} className="admin-nav">
            <SectionLink to={`${base}/dashboard`} icon={LayoutDashboard}>Dashboard</SectionLink>
            <SectionLink to={`${base}/itineraries`} also={[`${base}/itineraries`]} icon={ListChecks}>My itineraries</SectionLink>
            <SectionLink to={`${base}/manage`} icon={Briefcase}>Manage trip</SectionLink>
          </nav>
          <div className="admin-account" role="group" aria-label="Your account">
            <div className="admin-who">
              <span className="admin-name" title={staff.name || staff.email}>{staff.name || staff.email}</span>
              <em className={`admin-role admin-role-${staff.role}`}>{staff.role}</em>
            </div>
            <button type="button" className="admin-button" onClick={logOut} disabled={busy}>
              <LogOut size={16} aria-hidden="true" /> Log out
            </button>
          </div>
        </div>
      </header>
      <main className="admin-main">
        <Routes>
          <Route index element={<Navigate to={`${base}/dashboard`} replace />} />
          <Route path="dashboard" element={<DashboardPage />} />
          <Route path="itineraries" element={<ItineraryListPage />} />
          <Route path="itineraries/:tripId" element={<ItineraryPage />} />
          <Route path="manage" element={<ManageTripPage />} />
          <Route path="*" element={<NotFound base={base} />} />
        </Routes>
      </main>
    </>
  );
}

function NotFound({ base }) {
  return (
    <section className="admin-card" role="alert" aria-labelledby="not-found-title">
      <h1 id="not-found-title">Page not found</h1>
      <p className="admin-muted">There's nothing at this address in this portal.</p>
      <Link className="admin-button" to={`${base}/dashboard`}>Back to the dashboard</Link>
    </section>
  );
}
