import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { Download, X } from "lucide-react";
import "./PaymentReceipt.css";

/** ₹12,980.00 from paise. */
const formatInr = (minor) => new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", minimumFractionDigits: 2 }).format(minor / 100);
const formatWhen = (iso) => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return `${new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "long", year: "numeric", hour: "numeric", minute: "2-digit", hour12: true, timeZone: "Asia/Kolkata" }).format(d)} IST`;
};
const STATUS_LABEL = { MOCK_SUCCESS: "Mock success (simulated)", SUCCESS: "Paid" };
const MODE_LABEL = { SIMULATED: "Simulated payment", LIVE: "Online payment" };

/**
 * The payment receipt. Everything shown comes from the server's receipt: nothing is calculated here. A simulated payment
 * says so, loudly. "Download receipt" opens the browser's print dialog (Save as PDF); the print rules show only this sheet.
 * The sheet only closes when the parent presses Close.
 */
export default function PaymentReceipt({ receipt, onClose }) {
  const downloadRef = useRef(null);
  useEffect(() => {
    downloadRef.current?.focus();
    const root = document.getElementById("root");
    root?.setAttribute("inert", ""); // nothing behind the receipt can be tabbed to
    return () => root?.removeAttribute("inert");
  }, []);

  const download = () => {
    // The file name Save-as-PDF suggests comes from the page title.
    const previous = document.title;
    document.title = `Young-Edsplorer-Receipt-${receipt.receiptId}`;
    const restore = () => {
      document.title = previous;
      window.removeEventListener("afterprint", restore);
    };
    window.addEventListener("afterprint", restore);
    window.print();
  };

  const rows = [
    ["Receipt ID", receipt.receiptId],
    ["Transaction ID", receipt.txnid],
    ["Service", receipt.serviceName],
    ["Trip", receipt.tripTitle],
    ["School", receipt.school],
    ["Registration", receipt.registrationReference],
    ["Payment status", STATUS_LABEL[receipt.status] ?? receipt.status],
    ["Payment mode", MODE_LABEL[receipt.paymentMode] ?? receipt.paymentMode],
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
          {receipt.simulated && <p className="receipt-simulated" role="note">{receipt.notice || "SIMULATED PAYMENT – NO MONEY COLLECTED"}</p>}
          <p className="receipt-amount-label">Amount {receipt.simulated ? "(simulated)" : "paid"}</p>
          <p className="receipt-amount" aria-label={`Amount ${formatInr(receipt.amountMinor)}`}>{formatInr(receipt.amountMinor)}</p>
          <dl className="receipt-grid">
            {rows.map(([label, value]) => (
              <div className="receipt-row" key={label}>
                <dt>{label}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
          {receipt.simulated && <p className="receipt-foot">This is a test receipt from a simulated payment. It is not proof that any money was paid.</p>}
        </article>
        <div className="receipt-actions">
          <button ref={downloadRef} type="button" className="primary-button" onClick={download}>
            <Download size={18} aria-hidden="true" /> Download receipt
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
