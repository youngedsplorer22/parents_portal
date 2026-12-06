import PDFDocument from "pdfkit";
import { SCRIPTS, brandLogo, dateTimeIst, loadFonts, runsOf } from "../onboarding/pdf/registration-pdf.js";
import { minorToRupees } from "./amounts.js";

/**
 * The payment receipt as a real PDF, drawn from the receipt the server stored when the payment was verified (nothing from the
 * request). Same fonts and logo as the registration PDF. A simulated payment says so plainly, in one quiet line; it is never
 * presented as a real payment.
 */
const C = { ink: "#17243a", muted: "#5b6b86", line: "#d9e1ee", row: "#e6ebf3" };
const M = 50;

const rupees = (minor) => `₹${new Intl.NumberFormat("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(Number(minorToRupees(minor)))}`;
const STATUS = { MOCK_SUCCESS: "Successful", SUCCESS: "Paid" };

/** The wording shown on the receipt, the same for the on-screen sheet and the PDF. */
export function receiptLines(r) {
  const rows = [
    ["Receipt ID", r.receiptId],
    ["Transaction ID", r.txnid],
    ["Service", r.serviceName],
    ["Trip", r.tripTitle],
    ["School", r.school],
    ["Registration ID", r.registrationReference],
    ["Payment status", STATUS[r.status] ?? r.status],
    ["Customer name", r.customerName],
    ["Customer email", r.customerEmail],
    ["Date and time", r.paidAt ? dateTimeIst(r.paidAt) : ""],
  ].filter(([, v]) => v);
  return { rows, disclosure: r.simulated ? "Payment mode: Simulated · No money was collected" : null, amountLabel: r.simulated ? "Amount" : "Amount paid" };
}

export const receiptFilename = (r) => `YED-Payment-Receipt-${String(r.receiptId).replace(/[^A-Za-z0-9_-]/g, "")}.pdf`;

/** receipt -> Buffer (a complete PDF). */
export async function renderReceiptPdf(r) {
  const f = loadFonts();
  const { rows, disclosure, amountLabel } = receiptLines(r);
  const doc = new PDFDocument({
    size: "A4",
    margins: { top: 48, bottom: 48, left: M, right: M },
    info: {
      Title: `Young Edsplorer payment receipt ${r.receiptId}`, Author: "Young Edsplorer", Subject: "Payment receipt",
      CreationDate: new Date(r.paidAt), ModDate: new Date(r.paidAt),
    },
  });
  for (const [script] of SCRIPTS) {
    doc.registerFont(`${script}-regular`, f[script].regular);
    doc.registerFont(`${script}-bold`, f[script].bold);
  }
  const chunks = [];
  doc.on("data", (c) => chunks.push(c));
  const done = new Promise((resolve, reject) => { doc.on("end", resolve); doc.on("error", reject); });

  const width = doc.page.width - 2 * M;
  /** Text that may mix scripts, at (x, y), wrapping within w. */
  const write = (text, { x, y, w = width, size = 10, bold = false, color = C.ink } = {}) => {
    const { runs } = runsOf(String(text));
    doc.fontSize(size).fillColor(color);
    runs.forEach((run, i) => {
      doc.font(`${run.script}-${bold ? "bold" : "regular"}`);
      const opts = { width: w, continued: i < runs.length - 1 };
      if (i === 0) doc.text(run.text, x, y, opts); else doc.text(run.text, opts);
    });
  };
  const heightOf = (text, w, size) => {
    doc.font(`${runsOf(String(text)).runs[0]?.script ?? "latin"}-regular`).fontSize(size);
    return doc.heightOfString(String(text) || " ", { width: w });
  };

  doc.image(brandLogo(), M, 44, { height: 40 });
  write("Payment receipt", { x: M + 150, y: 46, w: width - 150, size: 20, bold: true });
  write(r.serviceName, { x: M + 150, y: 72, w: width - 150, size: 11, color: C.muted });
  doc.moveTo(M, 100).lineTo(M + width, 100).lineWidth(1.5).strokeColor(C.ink).stroke();

  write(amountLabel.toUpperCase(), { x: M, y: 122, size: 9, bold: true, color: C.muted });
  write(rupees(r.amountMinor), { x: M, y: 136, size: 30, bold: true });
  let y = 178;
  if (disclosure) {
    write(disclosure, { x: M, y, size: 9.5, color: C.muted });
    y += 22;
  }
  y += 8;

  const colW = (width - 28) / 2;
  for (let i = 0; i < rows.length; i += 2) {
    const pair = rows.slice(i, i + 2);
    const h = Math.max(...pair.map(([, v]) => heightOf(v, colW, 11))) + 30;
    pair.forEach(([label, value], j) => {
      const x = M + j * (colW + 28);
      write(label.toUpperCase(), { x, y, w: colW, size: 8, bold: true, color: C.muted });
      write(value, { x, y: y + 12, w: colW, size: 11 });
    });
    doc.moveTo(M, y + h - 6).lineTo(M + width, y + h - 6).lineWidth(0.5).strokeColor(C.row).stroke();
    y += h;
  }
  doc.end();
  await done;
  return Buffer.concat(chunks);
}
