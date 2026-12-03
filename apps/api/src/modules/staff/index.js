import { listAudit } from "./audit.js";
import { createStaffAuthService } from "./auth-service.js";
import { createStaffManagement } from "./management.js";
import { requireRole, requireStaff, sameOriginForWrites } from "./middleware.js";
import { createSalesLoginHandoff } from "./login-handoff.js";
import { createStaffAuthRouter } from "./routes.js";

export { requireRole, requireStaff, sameOriginForWrites };

/**
 * Staff identity and sessions (separate from parent auth).
 *   emailOtp - the email-otp module's service (Sales sign in with an emailed code only; there is no Sales password)
 *   config - { hmacSecret, sessionTtlSeconds, cookieSecure }
 */
export function createStaffModule({ db, config, emailOtp, logger }) {
  const service = createStaffAuthService({ db, config, logger, emailOtp });
  // Sales accounts are added by the developer commands (scripts/ops.js); there is no staff-management HTTP route.
  const management = createStaffManagement({ db });
  return {
    service,
    management,
    authRouter: createStaffAuthRouter({ service, config }),
    // The common login page's "Send OTP" for a registered Sales address (see login-handoff.js). Mount before the generic OTP router.
    loginHandoff: createSalesLoginHandoff({ db, emailOtp, service, config }),
    requireStaff: requireStaff(service),
    listAudit: (opts) => listAudit(db, opts),
  };
}
