// Alpine.data factories for the data-driven views. They fetch the API through
// app/lib/api.js (HTTP-only boundary) and expose plain state the HTML renders
// with x-for/x-text. No build, no Web Components.
//
// Split one-module-per-factory (review-maintainability finding 025: this file
// was a 12-view, 1350-line hot-file collision magnet). Each views/* module
// exports a register<View>(Alpine) function and registers exactly ONE factory;
// shared regime-chart helpers live in views/shared.js. This barrel keeps
// main.js's boot import (`import { registerViews } from "./alpine/views.js"`)
// unchanged — factories must still be registered at boot, before Alpine
// processes the DOM, because views inject via innerHTML.
import { registerHomeView } from "./views/home.js";
import { registerFaqView } from "./views/faq.js";
import { registerProjectsView } from "./views/projects.js";
import { registerRegimeView } from "./views/regime.js";
import { registerResearchView } from "./views/research.js";
import { registerTreasuryView } from "./views/treasury.js";
import { registerFeeChart } from "./views/fee-chart.js";
import { registerBlogCharts } from "./views/blog-charts.js";
import { registerOptimizersView } from "./views/optimizers.js";
import { registerSwarmAnnouncement } from "./views/swarm-announcement.js";
import { registerBuybackSummary } from "./views/buyback-summary.js";
import { registerAllocationView } from "./views/allocation.js";
import { registerVaultView } from "./views/vault.js";
import { registerRobotmoneyVaultView } from "./views/robotmoney-vault.js";
import { registerSwarmView } from "./views/swarm.js";
import { registerSubjectPage } from "./views/subject.js";
import { registerCommentsThread } from "./views/comments.js";
import { registerApplyForm } from "./views/apply-form.js";
import { registerEarlyAccessForm } from "./views/early-access.js";
import { registerDepositView } from "./views/deposit.js";
import { registerDepositRequestView } from "./views/deposit-request.js";
import { registerDepositRequestsView } from "./views/deposit-requests.js";
import { registerAdminSurfaceView } from "./views/admin-surface.js";
import { registerAdminSwarmOverview } from "./views/admin/swarm-overview.js";
import { registerAdminSwarmSubject } from "./views/admin/swarm-subject.js";
import { registerAdminSwarmMember } from "./views/admin/swarm-member.js";
import { registerAdminSwarmSession } from "./views/admin/swarm-session.js";
import { registerDashStyleguideView } from "./views/dash-styleguide.js";
import { registerDashShellView } from "./views/dash-shell.js";
import { registerListView } from "./views/list.js";
import { registerList2View } from "./views/list2.js";
import { registerList3View } from "./views/list3.js";
import { registerSubmitView } from "./views/submit.js";
import { registerActivityView } from "./views/activity.js";
import { registerAgentsView } from "./views/dash-agents.js";
import { registerAgentProfileView } from "./views/dash-agent-profile.js";
import { registerDashLobsterView } from "./views/dash-lobster.js";
import { registerDashVaultsView } from "./views/dash-vaults.js";
import { registerDashWalletsView } from "./views/dash-wallets.js";
import { registerProjectProfileView } from "./views/dash-project-profile.js";
import { registerCoinProfileView } from "./views/dash-coin-profile.js";
import { registerVaultProfileView } from "./views/dash-vault-profile.js";
import { registerWalletProfileView } from "./views/dash-wallet-profile.js";
import { registerSubjectAllocation } from "./views/subject-allocation.js";

export function registerViews(Alpine) {
  registerHomeView(Alpine);
  registerFaqView(Alpine);
  registerProjectsView(Alpine);
  registerRegimeView(Alpine);
  registerResearchView(Alpine);
  registerTreasuryView(Alpine);
  registerFeeChart(Alpine);
  registerBlogCharts(Alpine);
  registerOptimizersView(Alpine);
  registerSwarmAnnouncement(Alpine);
  registerBuybackSummary(Alpine);
  registerAllocationView(Alpine);
  registerVaultView(Alpine);
  registerRobotmoneyVaultView(Alpine);
  registerSwarmView(Alpine);
  registerSubjectPage(Alpine);
  registerCommentsThread(Alpine);
  registerApplyForm(Alpine);
  registerEarlyAccessForm(Alpine);
  registerDepositView(Alpine);
  registerDepositRequestView(Alpine);
  registerDepositRequestsView(Alpine);
  registerAdminSurfaceView(Alpine);
  registerAdminSwarmOverview(Alpine);
  registerAdminSwarmSubject(Alpine);
  registerAdminSwarmMember(Alpine);
  registerAdminSwarmSession(Alpine);
  registerDashStyleguideView(Alpine);
  registerDashShellView(Alpine);
  registerListView(Alpine);
  registerList2View(Alpine);
  registerList3View(Alpine);
  registerSubmitView(Alpine);
  registerActivityView(Alpine);
  registerAgentsView(Alpine);
  registerAgentProfileView(Alpine);
  registerDashLobsterView(Alpine);
  registerDashVaultsView(Alpine);
  registerDashWalletsView(Alpine);
  registerProjectProfileView(Alpine);
  registerCoinProfileView(Alpine);
  registerVaultProfileView(Alpine);
  registerWalletProfileView(Alpine);
  registerSubjectAllocation(Alpine);
}
