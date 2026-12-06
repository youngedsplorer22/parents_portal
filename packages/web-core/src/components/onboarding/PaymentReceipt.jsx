import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Download, X } from "lucide-react";
import { downloadReceiptPdf } from "../../api/paymentApi.js";
import "./PaymentReceipt.css";

/** ₹12,980.00 from paise. */
const formatInr = (minor) => new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", minimumFractionDigits: 2 }).format(minor / 100);
const formatWhen = (iso) => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return `${new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "long", year: "numeric", hour: "numeric", minute: "2-digit", hour12: true, timeZone: "Asia/Kolkata" }).format(d)} IST`;
};
const STATUS_LABEL = { MOCK_SUCCESS: "Successful", SUCCESS: "Paid" };

/**
 * The payment receipt. Everything shown comes from the server's receipt: nothing is calculated here. A simulated payment says
 * so once, quietly ("Payment mode: Simulated"). "Download receipt" saves a real PDF that the server builds from the same stored
 * receipt (it never opens the print dialog). The sheet only closes when the parent presses Close.
 */
export default function PaymentReceipt({ receipt, onClose }) {
  const downloadRef = useRef(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    downloadRef.current?.focus();
    const root = document.getElementById("root");
    root?.setAttribute("inert", ""); // nothing behind the receipt can be tabbed to
    return () => root?.removeAttribute("inert");
  }, []);

  const download = async () => {
    setSaving(true);
    setError("");
    try {
      await downloadReceiptPdf(receipt.txnid, receipt.receiptId);
    } catch {
      setError("We couldn't download the receipt just now. Your payment and registration are not affected. Please try again.");
    } finally {
      setSaving(false);
    }
  };

  const rows = [
    ["Receipt ID", receipt.receiptId],
    ["Transaction ID", receipt.txnid],
    ["Service", receipt.serviceName],
    ["Trip", receipt.tripTitle],
    ["School", receipt.school],
    ["Registration ID", receipt.registrationReference],
    ["Payment status", STATUS_LABEL[receipt.status] ?? receipt.status],
    ["Customer name", receipt.customerName],
    ["Customer email", receipt.customerEmail],
    ["Date and time", formatWhen(receipt.paidAt)],
  ].filter(([, v]) => v);

  return createPortal(
    <div className="receipt-overlay" role="dialog" aria-modal="true" aria-labelledby="receipt-title">
      <div className="receipt-scroll">
        <article className="receipt-sheet" data-testid="receipt-sheet">
          <header className="receipt-head">
            <img className="receipt-logo" src="/company_logo.png" alt="Young Edsplorer" />
            <div>
              <h2 id="receipt-title" className="receipt-title">Payment receipt</h2>
              <p className="receipt-sub">{receipt.serviceName}</p>
            </div>
          </header>
          <p className="receipt-amount-label">{receipt.simulated ? "Amount" : "Amount paid"}</p>
          <p className="receipt-amount" aria-label={`Amount ${formatInr(receipt.amountMinor)}`}>{formatInr(receipt.amountMinor)}</p>
          {receipt.simulated && <p className="receipt-disclosure" role="note">Payment mode: Simulated · No money was collected</p>}
          <dl className="receipt-grid">
            {rows.map(([label, value]) => (
              <div className="receipt-row" key={label}>
                <dt>{label}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
        </article>
        {error && <div className="status-message error" role="alert"><span>{error}</span></div>}
        <div className="receipt-actions">
          <button ref={downloadRef} type="button" className="primary-button" onClick={download} disabled={saving}>
            <Download size={18} aria-hidden="true" /> {saving ? "Preparing PDF…" : "Download receipt"}
          </button>
          <button type="button" className="secondary-button" onClick={onClose}>
            <X size={18} aria-hidden="true" /> Close
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
