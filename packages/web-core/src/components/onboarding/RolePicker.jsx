import { useState } from "react";
import { Users } from "lucide-react";

const OPTIONS = [
  { value: "student", label: "Student" },
  { value: "teacher", label: "Teacher" },
  { value: "team_leader", label: "Team Lead" },
];

/**
 * Shown when a parent who already has an account opens a trip they are not part of yet: which part do they play on THIS trip?
 * The notice says what will and won't change. Nothing is created until they choose. The account stays a parent account; the role belongs to this trip only.
 */
export default function RolePicker({ trip, onChoose }) {
  const [role, setRole] = useState("");
  const [error, setError] = useState("");
  const submit = (e) => {
    e.preventDefault();
    if (!role) { setError("Please select your role."); return; }
    onChoose(role);
  };
  return (
    <section className="resume-notice" aria-labelledby="role-pick-title">
      <Users className="resume-icon" size={26} aria-hidden="true" />
      <h1 id="role-pick-title">Join {trip?.title ? `“${trip.title}”` : "this trip"}</h1>
      <p>You already have an account. Choose your role on this trip.</p>
      <div className="status-message info" role="note" data-testid="existing-account-notice">
        <span>Your account already exists. Your saved name, phone number and password will not be changed. Only your enrolment for this trip will be created or resumed.</span>
      </div>
      <form onSubmit={submit} noValidate>
        <div className="field">
          <label htmlFor="join-role">Role</label>
          <div className={`input-wrap select-wrap ${error ? "has-error" : ""}`}>
            <select id="join-role" value={role} aria-invalid={error ? "true" : undefined} onChange={(e) => { setRole(e.target.value); setError(""); }}>
              <option value="">Select role</option>
              {OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          </div>
          {error && <p className="field-error" role="alert">{error}</p>}
        </div>
        <button type="submit" className="primary-button">Continue</button>
      </form>
    </section>
  );
}
