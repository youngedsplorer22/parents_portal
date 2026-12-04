import { AppError } from "../email-otp/errors.js";

export const paymentUnavailableError = () =>
  new AppError(503, "PAYMENT_UNAVAILABLE", "Online payment is not available right now. Please try again later.");
export const paymentNotConfiguredError = () =>
  new AppError(503, "PAYMENT_NOT_CONFIGURED", "Payment is not set up for this trip yet. Please contact your school or Young Edsplorer.");
export const paymentNotRequiredError = () =>
  new AppError(409, "PAYMENT_NOT_REQUIRED", "This trip does not take an online payment.");
export const paymentInProgressError = () =>
  new AppError(409, "PAYMENT_IN_PROGRESS", "A payment for this registration is already in progress. Please wait a moment.");
export const portalMismatchError = () =>
  new AppError(403, "PORTAL_MISMATCH", "This registration cannot be paid for from this portal.");
export const paymentNotFoundError = () => new AppError(404, "PAYMENT_NOT_FOUND", "That payment was not found.");
export const receiptNotAvailableError = (status) =>
  new AppError(409, "RECEIPT_NOT_AVAILABLE", "There is no receipt for this payment.", { status });
export const paymentFailedError = (code = "PAYMENT_DECLINED") =>
  new AppError(402, "PAYMENT_FAILED", "The payment did not go through. Nothing was submitted and your answers are saved. Please try again.", { reason: code });
/** A direct submission of a paid registration while online payment is on: only a verified payment may submit it. */
export const paymentRequiredError = () =>
  new AppError(409, "PAYMENT_REQUIRED", "This registration is submitted when the payment is made. Please use Make payment.");
