import { createTripDocumentsRouter } from "./routes.js";
import { createTripDocumentsService } from "./service.js";

/** Trip document uploads (itinerary, insurance, transport) and school logo, for Sales. `router` requires staff authentication. */
export function createTripDocumentsModule({ db, drive, deploymentTemplateKey = null, rootName = "Young Edsplorer", logger = console }) {
  const service = createTripDocumentsService({ db, drive, deploymentTemplateKey, rootName, logger });
  return { service, router: createTripDocumentsRouter({ service }) };
}
