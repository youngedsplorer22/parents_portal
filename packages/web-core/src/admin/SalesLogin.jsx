import { useEffect, useRef, useState } from "react";
import { ArrowRight, KeyRound, LoaderCircle, Mail } from "lucide-react";
import { adminErrorMessage, resendStaffLoginCode, sendStaffLoginCode, staffLoginWithCode } from "./adminApi.js";
import StaffAuthLayout, { Field } from "./StaffAuthLayout.jsx";
import { PORTALS } from "./staffContext.js";

/**
 * Sales sign in with a one-time code emailed to their address: there is no password. Step 1 asks for the code (the answer is
 * the same for every address, so it never says whether an address is a Sales account); step 2 enters it. The code is sent to
 * the server once and never kept here.
 */
export default function SalesLogin({ portal = "sales", notice, onSignedIn }) {
  const info = PORTALS[portal];
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [step, setStep] = useState("email");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const request = useRef(null);
  useEffect(() => () => request.current?.abort(), []);

  const run = async (work) => {
    if (busy) return;
    setError("");
    setBusy(true);
    request.current?.abort();
    request.current = new AbortController();
    try {
      await work(request.current.signal);
      return;
    } catch (err) {
      if (err?.name === "AbortError") return;
      setError(adminErrorMessage(err));
    }
    setBusy(false);
  };

  const askForCode = (event) => {
    event.preventDefault();
    if (!email.trim()) {
      setError("Enter your email address.");
      return;
    }
    return run(async (signal) => {
      await sendStaffLoginCode(email, { signal });
      setCode("");
      setStep("code");
      setBusy(false);
    });
  };

  const signIn = (event) => {
    event.preventDefault();
    if (!/^\d{6}$/.test(code.trim())) {
      setError("Enter the 6-digit code from your email.");
      return;
    }
    return run(async (signal) => {
      try {
        onSignedIn(await staffLoginWithCode(email, code, { signal }));
      } catch (err) {
        setCode("");
        throw err;
      }
    });
  };

  const resend = () =>
    run(async (signal) => {
      await resendStaffLoginCode(email, { signal });
      setCode("");
      setBusy(false);
    });

  return (
    <StaffAuthLayout>
      <form className="auth-form" onSubmit={step === "email" ? askForCode : signIn} noValidate>
        <div className="form-heading">
          <h1 className="text-center">{info.login}</h1>
          <p className="staff-caption">Young Edsplorer sales team only</p>
        </div>
        {notice && <div className="status-message info" role="status"><span>{notice}</span></div>}
        {step === "email" ? (
          <Field id="admin-email" label="Email address">
            <div className="input-wrap">
              <Mail size={18} />
              <input id="admin-email" type="email" autoComplete="username" inputMode="email" placeholder="you@company.com" value={email} onChange={(e) => { setEmail(e.target.value); setError(""); }} disabled={busy} autoFocus />
            </div>
          </Field>
        ) : (
          <>
            <div className="status-message info" role="status">
              <span>If {email.trim().toLowerCase()} is a Sales account, a 6-digit code was sent to it.</span>
            </div>
            <Field id="admin-code" label="6-digit code">
              <div className="input-wrap">
                <KeyRound size={18} />
                <input id="admin-code" type="text" inputMode="numeric" autoComplete="one-time-code" maxLength={6} placeholder="123456" value={code} onChange={(e) => { setCode(e.target.value.replace(/\D/g, "")); setError(""); }} disabled={busy} autoFocus />
              </div>
            </Field>
            <div className="forgot-row">
              <button type="button" className="text-button" onClick={resend} disabled={busy}>Send a new code</button>
              <button type="button" className="text-button" onClick={() => { setStep("email"); setCode(""); setError(""); }} disabled={busy}>Use a different email</button>
            </div>
          </>
        )}
        {error && <div className="status-message error" role="alert"><span>{error}</span></div>}
        <button className="primary-button" type="submit" disabled={busy}>
          {busy ? (<><LoaderCircle size={18} className="spin" aria-hidden="true" /> Please wait…</>) : step === "email" ? (<>Send me a code <ArrowRight size={18} aria-hidden="true" /></>) : (<>Log in <ArrowRight size={18} aria-hidden="true" /></>)}
        </button>
        {/* No parent entry point here: parents arrive through the trip registration link the Sales team shares. */}
      </form>
    </StaffAuthLayout>
  );
}
