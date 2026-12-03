import { useState } from "react";
import SchoolLogo from "./SchoolLogo.jsx";

/**
 * [Young Edsplorer] × [school logo]. The school's logo is the one Sales uploaded in Manage Trip, as the server reports it for
 * this trip (never a logo built into the website). The × is a quiet typographic separator, hidden from screen readers, which
 * hear "Young Edsplorer in partnership with <school>" instead. Both slots share one height (--brand-h), so a square crest and a
 * wide wordmark sit in balance and nothing is stretched or cropped.
 *
 * With no school, no uploaded logo, or a logo that fails to load, only the Young Edsplorer logo is shown (and no ×): the page
 * keeps working and never shows another school's logo or a placeholder.
 */
export default function PortalBrands({ schoolName = "", schoolLogo = null, className = "" }) {
  const [failed, setFailed] = useState(null); // the address that failed, so a new address (a replaced logo) is tried again
  const withSchool = Boolean(schoolName && schoolLogo && failed !== schoolLogo);
  return (
    <div
      className={`portal-brands ${className}`.trim()}
      role={withSchool ? "group" : undefined}
      aria-label={withSchool ? `Young Edsplorer in partnership with ${schoolName}` : undefined}
    >
      <img src="/company_logo.png" alt="Young Edsplorer" className="portal-logo" />
      {withSchool && (
        <>
          <span className="portal-cross" aria-hidden="true">×</span>
          <SchoolLogo name={schoolName} src={schoolLogo} onError={() => setFailed(schoolLogo)} />
        </>
      )}
    </div>
  );
}
