import { LoaderCircle, LogOut } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useOptionalNavigate } from "../../useOptionalNavigate.js";
import { logout } from "../../api/authApi.js";
import { enrolInTrip, enrolmentErrorMessage, enrolmentStatus, resumeTarget } from "../../api/enrolmentApi.js";
import { loadOnboarding, onboardingErrorMessage, saveDraft } from "../../api/onboardingApi.js";
import { logoForSchool } from "../../portal/deployment.js";
import { usePortal } from "../../portal/PortalContext.jsx";
import PortalHeader from "../PortalHeader.jsx";
import RolePicker from "./RolePicker.jsx";
import OnboardingWizard from "./OnboardingWizard.jsx";
import ParentDashboard from "../dashboard/ParentDashboard.jsx";
import { NoTripYet, SeveralRegistrations } from "./ResumeNotices.jsx";
import TourPicker from "./TourPicker.jsx";

/**
 * Everything after sign-in: loads the saved state from the server (so a returning
 * user resumes exactly where they left off), then shows the tour picker, the
 * wizard, or the submitted registration's confirmation and details.
 *
 * Which registration, always from the server's records, never "the newest" by default:
 *  - from a trip's public page (join): THAT trip's registration (joining is a no-op if the parent already has it), so
 *    a draft resumes at its saved section and a submitted one opens its confirmation, with no duplicate;
 *  - /registrations/<id> (chosen): that one, checked against the session by the server;
 *  - otherwise (plain homepage) the server decides: no registration -> ask them to open their school's trip page;
 *    exactly one -> open it; several -> a short message asking them to open their school's trip link (no list, no guess).
 */
export default function OnboardingFlow({ user, onSignedOut, join = null, enrolmentId: chosen = null, existingOnly = false, autosaveDelayMs = 800, pdfPollMs, pdfMaxPolls, liveRefreshMs }) {
  const navigate = useOptionalNavigate();
  const { deployment } = usePortal();
  const [state, setState] = useState({ phase: "loading" }); // loading | error | ready
  const [generation, setGeneration] = useState(0); // bumps to remount the wizard with fresh server data
  const [logoutError, setLogoutError] = useState("");
  const [notice, setNotice] = useState("");
  const [loggingOut, setLoggingOut] = useState(false);
  const flushRef = useRef(async () => true);
  const [joinRole, setJoinRole] = useState(null); // the role picked for THIS trip by an existing account joining it

  const [reloadKey, setReloadKey] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    // On a trip's public page the parent joins THAT trip first (a new parent was already joined by
    // registering; enrolling again is a no-op on the server). The trip comes from the address bar, so this
    // repeats safely after a refresh. A refused trip is explained and never swapped for another trip.
    // An existing account joining a trip it is not in yet is first asked for its role (read-only check; nothing is created
    // until it chooses). A new account was enrolled by registering with its chosen role, so it never sees this.
    const enrolOrAsk = () =>
      joinRole
        ? enrolInTrip(join.address, { signal: controller.signal, participantRole: joinRole })
        : enrolmentStatus(join.address, { signal: controller.signal }).then((s) =>
            // Already in this trip: the same no-role call as always (a no-op on the server) resumes it, so nothing about it changes.
            s.enrolled ? enrolInTrip(join.address, { signal: controller.signal }) : { askRole: true },
          );
    const joined = join
      ? enrolOrAsk().then(
          (r) => {
            if (r.askRole) return { stop: { phase: "pick-role" } };
            setNotice("");
            return r.enrolmentId; // this trip's registration: the form shown is THIS one, not just the newest
          },
          (err) => {
            if (err?.name === "AbortError" || err?.code === "UNAUTHENTICATED") throw err;
            if (err?.code === "NETWORK_ERROR") throw err; // "Try again" repeats it
            // Refused (closed or no longer public): say so, and fall back to the server's choice among the parent's
            // OWN registrations; never another trip, never simply the newest.
            setNotice(enrolmentErrorMessage(err));
            return resume();
          },
        )
      : chosen
        ? Promise.resolve(chosen)
        : resume();
    function resume() {
      return resumeTarget({ signal: controller.signal }).then((r) =>
        r.status === "one" ? r.enrolmentId : { stop: { phase: r.status === "none" ? "no-trip" : "several" } },
      );
    }
    joined
      .then((picked) => {
        if (picked?.stop) return picked;
        return loadOnboarding({ signal: controller.signal, enrolmentId: picked });
      })
      .then(async (data) => {
        if (data.stop) {
          setState(data.stop);
          return;
        }
        // Opened by address (/registrations/legacy) but there is nothing there: don't offer to start a trip-less form.
        if (existingOnly && !data.form && !data.trip) {
          setState({ phase: "no-trip" });
          return;
        }
        // Tour type is determined by the trip: skip the TourPicker and create the initial draft immediately.
        if (!data.form && data.trip?.tourType && data.definitions?.[data.trip.tourType]) {
          const def = data.definitions[data.trip.tourType];
          const form = await saveDraft({ tourType: data.trip.tourType, data: {}, currentSection: def.sections[0].id, version: null, enrolmentId: data.enrolmentId ?? undefined });
          data = { ...data, form };
        }
        // Remember exactly which registration this is, so every save and the submit go to it.
        setState({ phase: "ready", ...data, enrolmentId: data.enrolmentId ?? (chosen === "legacy" ? "legacy" : null) });
        setGeneration((g) => g + 1);
      })
      .catch((err) => {
        if (err?.name === "AbortError") return;
        if (err?.code === "UNAUTHENTICATED") onSignedOut("Your session has ended. Please log in again.");
        else if (err?.code === "NETWORK_ERROR") {
          // Nothing has loaded yet, so nothing can be "unsaved": say what happened and offer Try again.
          setState({ phase: "error", message: join ? enrolmentErrorMessage(err) : "Can't reach the server. Check your connection and try again." });
        } else setState({ phase: "error", message: onboardingErrorMessage(err) });
      });
    return () => controller.abort();
  }, [onSignedOut, reloadKey, join, chosen, existingOnly, joinRole]);

  // Reload from the server (retry, or after a conflict): show the loading state, then fetch.
  const reload = () => {
    setState({ phase: "loading" });
    setReloadKey((k) => k + 1);
  };

  /**
   * The server has committed the submission. Go to the dashboard at its own address, and read the saved registration back
   * from the server (rather than trusting the form on the screen). Nothing is downloaded and nothing is sent again.
   */
  const goToDashboard = () => {
    reload();
    navigate?.(`/parent/registrations/${encodeURIComponent(state.enrolmentId ?? "legacy")}`, { replace: true });
  };

  const sessionEnded = useCallback(() => {
    onSignedOut("Your session has ended. Please log in again.");
  }, [onSignedOut]);

  const choose = async (tourType) => {
    const def = state.definitions[tourType];
    const form = await saveDraft({ tourType, data: {}, currentSection: def.sections[0].id, version: null, enrolmentId: state.enrolmentId ?? undefined });
    setState((s) => ({ ...s, form }));
    setGeneration((g) => g + 1);
  };

  const signOut = async () => {
    setLoggingOut(true);
    setLogoutError("");
    try {
      await flushRef.current(); // don't lose pending edits
      await logout();
      onSignedOut();
    } catch {
      setLogoutError("We couldn't log you out. Check your connection and try again.");
      setLoggingOut(false);
    }
  };

  let body;
  if (state.phase === "loading") {
    body = (
      <p className="onboarding-loading" role="status">
        <LoaderCircle size={18} className="spin" /> Loading your form…
      </p>
    );
  } else if (state.phase === "error") {
    body = (
      <div className="status-message error" role="alert">
        <span>{state.message}</span>
        <button type="button" className="text-button" onClick={reload}>Try again</button>
      </div>
    );
  } else if (state.phase === "no-trip") {
    body = <NoTripYet />;
  } else if (state.phase === "several") {
    body = <SeveralRegistrations />;
  } else if (state.phase === "pick-role") {
    body = <RolePicker trip={join?.trip} onChoose={(role) => { setState({ phase: "loading" }); setJoinRole(role); }} />;
  } else if (!state.form) {
    body = <TourPicker role={state.role} definitions={state.definitions} trip={state.trip} onChoose={choose} />;
  } else if (state.form.status === "submitted") {
    body = <ParentDashboard data={state} pdfPollMs={pdfPollMs} pdfMaxPolls={pdfMaxPolls} onSessionEnded={sessionEnded} liveRefreshMs={liveRefreshMs} />;
  } else {
    body = (
      <OnboardingWizard
        key={generation}
        definition={state.definitions[state.form.tourType]}
        form={state.form}
        autosaveDelayMs={autosaveDelayMs}
        flushRef={flushRef}
        onSubmitted={goToDashboard}
        onReload={reload}
        onUnauthenticated={sessionEnded}
        enrolmentId={state.enrolmentId}
        destination={state.trip?.destination ?? ""}
        declaration={state.declaration}
        paymentRequired={state.trip?.payment?.required === true}
        paymentOnline={state.trip?.payment?.status === "mock"}
      />
    );
  }

  return (
    <div className={`onboarding-shell${state.phase === "ready" && state.form?.status === "submitted" ? " dashboard-shell" : ""}`}>
      <PortalHeader schoolName={state.trip?.school ?? ""} schoolLogo={state.trip?.schoolLogo ?? logoForSchool(deployment, state.trip?.address) ?? null}>
        <span className="onboarding-hello">Hi, {user.firstName}</span>
        <button type="button" className="text-button" onClick={signOut} disabled={loggingOut}>
          <LogOut size={15} aria-hidden="true" /> Log out
        </button>
      </PortalHeader>
      {notice && <div className="status-message info" role="status"><span>{notice}</span></div>}
      {logoutError && <div className="status-message error" role="alert"><span>{logoutError}</span></div>}
      {body}
    </div>
  );
}
