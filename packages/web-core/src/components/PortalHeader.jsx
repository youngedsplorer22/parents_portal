import PortalBrands from "./PortalBrands.jsx";

/**
 * The parent-facing header: [Young Edsplorer] × [school logo] (see PortalBrands), with the signed-in actions on the right.
 * With no school logo, only the Young Edsplorer logo is shown.
 */
export default function PortalHeader({ schoolName = "", schoolLogo = null, children = null }) {
  return (
    <header className="portal-header">
      <PortalBrands schoolName={schoolName} schoolLogo={schoolLogo} />
      {children && <div className="portal-header-actions">{children}</div>}
    </header>
  );
}
