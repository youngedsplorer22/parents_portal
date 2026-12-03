/**
 * A school's logo image in a fixed slot. It only ever renders an image: when a school has no logo, or the logo fails to load,
 * the caller (PortalBrands) shows no school slot at all, so the page carries the Young Edsplorer logo alone, never a broken
 * image or a placeholder frame. The image keeps its aspect ratio inside the slot (see .school-logo in index.css).
 */
export default function SchoolLogo({ name = "", src, onError, className = "" }) {
  const label = name ? `${name} logo` : "School logo";
  return (
    <span className={`school-logo ${className}`.trim()}>
      <img src={src} alt={label} onError={onError} />
    </span>
  );
}
