// Route name -> page renderer.
import { overview, screenView, directory, partyView, bulkView, shipmentsView, shipmentView, reviewView, caseView } from "./views-work.js";
import { auditView, sourcesView, teamView, settingsView } from "./views-manage.js";

export const VIEWS = {
  overview, screen: screenView, directory, party: partyView, bulk: bulkView, shipments: shipmentsView, shipment: shipmentView,
  review: reviewView, case: caseView, audit: auditView, sources: sourcesView, team: teamView, settings: settingsView,
};
