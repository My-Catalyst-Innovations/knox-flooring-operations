export const TRAINING_MANIFEST_VERSION = "2026.5";
// Additive page guides keep existing mission runs resumable. New guide IDs and
// script-content audio hashes prevent reuse of narration from another guide.

export type TrainingRole = "owner" | "sales" | "operations" | "installer";
export type TrainingPlacement = "top" | "right" | "bottom" | "left" | "center";
export type TrainingStepKind = "info" | "action";
export type TrainingOutcome = "lead" | "measured-estimate" | "proposal";

export type TrainingStep = {
  id: string;
  route: string;
  target: string;
  placement: TrainingPlacement;
  kind: TrainingStepKind;
  outcome?: TrainingOutcome;
  title: string;
  explanation: string;
  instruction: string;
  narration: string;
  seconds: number;
};

export type MissionDefinition = {
  key: string;
  name: string;
  role: TrainingRole;
  minutes: number;
  summary: string;
  steps: TrainingStep[];
};

export type PageGuide = {
  key: string;
  name: string;
  route: string;
  role: TrainingRole[];
  summary: string;
  target: string;
  narration: string;
};

const info = (
  id: string,
  route: string,
  target: string,
  title: string,
  explanation: string,
  instruction: string,
  narration: string,
  placement: TrainingPlacement = "right",
  seconds = 28,
): TrainingStep => ({ id, route, target, placement, kind: "info", title, explanation, instruction, narration, seconds });

const action = (
  outcome: TrainingOutcome,
  id: string,
  route: string,
  target: string,
  title: string,
  explanation: string,
  instruction: string,
  narration: string,
  placement: TrainingPlacement = "bottom",
  seconds = 32,
): TrainingStep => ({ id, route, target, placement, kind: "action", outcome, title, explanation, instruction, narration, seconds });

export const TRAINING_MISSIONS: MissionDefinition[] = [
  {
    key: "executive",
    name: "Executive Tour",
    role: "owner",
    minutes: 15,
    summary: "See the complete lead-to-payment story and the numbers Will needs to run the business.",
    steps: [
      info("executive-dashboard", "/", "nav-dashboard", "Your command center", "The dashboard brings sales, production, cash, crew load, and urgent exceptions into one owner view.", "Review the priority cards before moving into the sales pipeline.", "Welcome to the Knoxville Flooring command center. This page answers the owner's first questions every morning: what needs attention, what revenue is moving, and where a job may be at risk."),
      info("executive-pipeline", "/pipeline", "nav-pipeline", "Follow the job workflow", "The workflow board follows work through Sales, Preparation, Installation, and Closeout, with responsibility, material readiness, blockers, and next actions.", "Choose a job card and review its next action, materials, and schedule before opening the linked record.", "The workflow board connects sales to installation and closeout. Each card shows who is responsible, what needs to happen next, and which material or scheduling issues need attention. Open the linked record to review or complete that action."),
      info("executive-ai", "/estimator", "estimator-ai", "AI-assisted estimating", "The copilot drafts scope, risk, labor, waste, and product guidance while Knox keeps final pricing and calculations authoritative.", "Review the AI control and the approval boundary around its suggestions.", "The quote copilot helps the estimator think faster without giving up control. It can suggest scope, waste, labor, and risks, but a person approves every recommendation and Knox performs the final math."),
      info("executive-job", "/jobs", "nav-jobs", "Follow the installation", "The job record connects scope, crew, schedule, material readiness, costs, notes, and progress photos.", "Review the jobs list and open a fictional sample job if one is available.", "Once work is approved, the job record becomes the operating source of truth. Sales, operations, installers, and the owner can see the same scope, schedule, materials, and progress."),
      info("executive-invoice", "/invoices", "nav-invoices", "Invoice and payment visibility", "Invoices show deposits, paid amounts, balances, due dates, credits, and overdue risk.", "Review how accounting outcomes return to Knox without replacing its local records.", "The finance area keeps invoice status and customer balances visible to the owner. QuickBooks can remain the accounting authority while Knox shows the operational team exactly what has been paid and what remains."),
      info("executive-integrations", "/integration-health", "integration-health", "Trust every connection", "Integration Health distinguishes live, sandbox, simulated, disconnected, and error states so the demonstration never overstates a connection.", "Review OpenAI, QuickBooks, calendar, measurement, and communication status.", "The integration health page makes the system honest and supportable. Every connection is labeled clearly, with live AI usage and simulated demonstration services separated from production services.", "left"),
    ],
  },
  {
    key: "owner",
    name: "Owner Mission",
    role: "owner",
    minutes: 9,
    summary: "Review margin risks, cash flow, profitability, commissions, and accounting exceptions.",
    steps: [
      info("owner-priorities", "/", "dashboard-priorities", "Start with exceptions", "Priority alerts put overdue cash, material delays, risk, and unscheduled work ahead of decorative charts.", "Identify the item that needs an owner decision today.", "A useful owner dashboard should lead with exceptions, not decoration. These priorities identify cash, material, scheduling, and margin issues that deserve attention first."),
      info("owner-reports", "/reports", "nav-reports", "Profitability and trends", "Reports connect completed work to revenue, margin, flooring type, crews, and material delays.", "Compare revenue and profit rather than relying on sales volume alone.", "Reports turn completed work into operating insight. Revenue matters, but margin, crew performance, and recurring material delays reveal whether growth is healthy."),
      info("owner-receivables", "/invoices", "nav-invoices", "Protect cash flow", "The invoice view separates drafts, sent invoices, partial payments, paid work, and overdue balances.", "Locate an overdue or partially paid invoice and review its balance.", "Cash flow depends on knowing the difference between revenue booked and money collected. This view makes deposits, partial payments, balances, and overdue invoices easy to act on."),
      info("owner-commissions", "/commissions", "nav-commissions", "Commission control", "Commission reporting ties salesperson compensation to approved performance and the configured commission basis.", "Review the calculation basis before approving payouts.", "Commission reporting helps the owner reward performance without spreadsheet guesswork. The configured basis and rate stay visible so every payout can be explained."),
      info("owner-quickbooks", "/settings", "nav-settings", "Approve accounting deliberately", "QuickBooks activity is approval-based. Operational edits do not silently become accounting transactions.", "Review where to find accounting settings and the review queue.", "The QuickBooks review queue is where the owner controls what reaches accounting. Each proposed customer, project, estimate, invoice, payment, or cost can be inspected before approval."),
    ],
  },
  {
    key: "sales",
    name: "Sales & Estimating Mission",
    role: "sales",
    minutes: 12,
    summary: "Capture a lead, measure rooms, create an AI quote, protect margin, and prepare a proposal.",
    steps: [
      action("lead", "sales-lead", "/leads", "leads-new", "Capture the opportunity", "A complete lead record creates accountability for the customer, source, next follow-up, and estimated value.", "Save a new lead using the practice customer name shown below. Use fictional project details and leave phone and email blank.", "Start by capturing the opportunity while the conversation is fresh. Customer details, source, project type, value, and next action give the entire team a clean handoff."),
      action("measured-estimate", "sales-measure", "/estimator", "estimator-rooms", "Enter verified measurements", "Room measurements establish the quantity baseline used by waste, material, labor, and pricing calculations.", "Select the practice customer or enter the exact name below. Enter a 10 by 12 foot room, confirm the 120 square foot total and let the estimate save.", "Measurements are the foundation of a trustworthy flooring quote. Enter each room carefully and verify the total before asking AI or pricing tools to make recommendations."),
      info("sales-ai", "/estimator", "estimator-ai", "Review the Quote Copilot", "AI summarizes scope and highlights assumptions, risks, and missing facts. Pricing and measurements require review.", "Locate the copilot. This lesson explains how to review its suggestions.", "The quote copilot turns measurements and project notes into a structured recommendation. Pay attention to the distinction between supplied facts, calculated values, and AI assumptions."),
      info("sales-margin", "/estimator", "estimator-summary", "Protect the margin", "The pricing summary remains deterministic and shows material, labor, additional costs, selling price, and expected margin.", "Review the total and margin before creating a customer document.", "Before presenting a quote, confirm both the customer's total and the company's expected margin. AI can flag risk, but Knox remains responsible for every price extension and final total."),
      action("proposal", "sales-proposal", "/estimator", "estimator-proposal", "Prepare the proposal", "Converting creates a branded draft for review before any customer communication.", "Complete the practice estimate, convert it to a proposal, and verify the saved draft.", "A proposal should communicate scope and value clearly, not just show a number. Conversion carries the approved estimate into a branded document for final review and customer acceptance."),
      info("sales-outbox", "/demo-outbox", "nav-demo-outbox", "Practice communication safely", "Demo emails and text messages are captured internally so training cannot contact a real customer.", "Review the safe outbox and confirm the simulated delivery label.", "The Demo Outbox makes customer communication safe to rehearse. Messages remain visible for review, but no email or text leaves the demonstration environment."),
    ],
  },
  {
    key: "operations",
    name: "Operations Mission",
    role: "operations",
    minutes: 10,
    summary: "Turn approved work into a scheduled, supplied installation with a clear crew handoff.",
    steps: [
      info("operations-accepted", "/jobs", "nav-jobs", "Find accepted work", "The jobs tracker shows the lifecycle after a customer accepts the work.", "Filter mentally for approved or material-stage work that needs an operational next action.", "Operations begins when sold work becomes executable work. The jobs tracker shows which projects need materials, dates, crews, or exception handling."),
      info("operations-materials", "/materials", "nav-materials", "Confirm material readiness", "Material readiness prevents a crew from arriving before product, transitions, padding, or sundries are available.", "Review ordered, received, ready, and delayed material states.", "Before promising an installation date, verify every required material. A single missing transition or delayed product can waste a crew day and damage the customer experience."),
      info("operations-crew", "/calendar", "nav-calendar", "Assign responsibility", "Every scheduled job needs an accountable crew and a scope they can understand.", "Review the crew schedule and how crew assignments are shown.", "Crew assignment makes ownership explicit. Match job complexity, product type, and timing to the appropriate team before committing the schedule."),
      info("operations-schedule", "/schedule", "nav-schedule", "Build a realistic schedule", "The crew schedule combines dates, workload, risk, and material readiness.", "Check for overlaps and warning badges before treating a date as committed.", "Scheduling is more than placing a job on a calendar. It requires a ready scope, ready materials, adequate labor, and room for known risks."),
      info("operations-exceptions", "/materials", "materials-overview", "Resolve exceptions early", "Delayed or incomplete material records stay visible until the responsible person can act.", "Identify a delayed order and the supplier or next action attached to it.", "Exception visibility keeps small issues from becoming missed installations. Delayed materials should have an owner, a supplier update, and a next decision date."),
    ],
  },
  {
    key: "installer",
    name: "Installer Mission",
    role: "installer",
    minutes: 9,
    summary: "Run an assigned installation from scope review through documented completion.",
    steps: [
      info("installer-job", "/work-guides", "installer-work", "Open the assigned job", "The job header confirms the customer, address, stage, crew, and expected timing.", "Select your assigned fictional job in My work. Ask operations for an assignment if the list is empty.", "The installer starts with the assigned job. Confirm the address, schedule, crew, and job number before reviewing the detailed scope."),
      info("installer-scope", "/work-guides", "installer-work", "Review scope before work", "Scope, flooring type, rooms, risks, and material notes define what the customer approved.", "Read the scope and risk notes before recording labor or progress.", "A clear scope prevents surprises in the field. Review rooms, product, preparation, transitions, risks, and customer expectations before installation begins."),
      info("installer-labor", "/work-guides", "installer-work", "Record labor accurately", "Labor entries support costing, crew performance, payroll review, and project profitability.", "Job actuals record the work date, crew, hours, and notes.", "Record labor on the day it occurs. Accurate crew and hour entries make job costing useful and help operations plan future work realistically."),
      info("installer-usage", "/work-guides", "installer-work", "Record material usage", "Actual usage explains waste, shortages, returns, and differences between estimate and final job cost.", "Record the material and quantity used. The office reviews costing; this field record does not issue warehouse stock.", "Material usage connects the warehouse and the job site. Recording actual quantities helps explain variance and improves future estimates."),
      info("installer-photos", "/work-guides", "installer-work", "Document the work", "Photos create a private work record for operations and the owner. Only office review can publish them to the customer portal.", "Photo captions should identify the work stage and location in the job scope.", "Photos make progress visible and protect everyone involved. Capture preparation, installation, details, and the completed room with useful captions."),
      info("installer-complete", "/work-guides", "installer-work", "Request completion", "Completion should follow recorded labor, material usage, photos, notes, and a final scope check.", "Save your hours, material usage, photos and notes, mark your tasks Done, then send a completion request. The office still approves job closeout.", "Completion is a documented handoff, not just the end of installation. Confirm scope, notes, actuals, photos, and any remaining customer item before requesting closeout."),
    ],
  },
];

const allRoles: TrainingRole[] = ["owner", "sales", "operations", "installer"];
const ownerSales: TrainingRole[] = ["owner", "sales"];
const ownerOps: TrainingRole[] = ["owner", "operations"];

export const PAGE_GUIDES: PageGuide[] = [
  { key: "installer-work", name: "My Work", route: "/work-guides", role: ["installer"], target: "installer-work", summary: "Choose an assigned job. Review scope and directions, save labor, material usage, private photos and a field note, then mark your tasks Done and request office closeout. Task Done and a completion request do not complete the job or publish customer photos.", narration: "Welcome to My Work. Select a job assigned to your account and review its scope before starting. Save the actual hours, quantities, photos and notes as work happens. Mark your own tasks done when finished, then request completion. The office reviews the handoff and approves the final job stage. Your photos stay private until office review." },
  { key: "dashboard", name: "Dashboard", route: "/", role: allRoles, target: "nav-dashboard", summary: "Priorities, pipeline, production, cash, and workload at a glance.", narration: "Use the dashboard to decide what deserves attention first, then move into the underlying record for action." },
  { key: "ai-operations", name: "AI Operations Briefing", route: "/ai-operations", role: ownerSales.concat("operations"), target: "nav-ai-operations", summary: "A grounded daily briefing across leads, jobs, cash, and handoffs.", narration: "The AI operations briefing organizes current system facts into priorities and recommended next actions without changing records automatically." },
  { key: "leads", name: "Leads", route: "/leads", role: allRoles, target: "nav-leads", summary: "Capture, qualify, assign, and follow up with potential customers.", narration: "Leads are opportunities that have not yet become approved jobs. Keep contact details, source, value, and next action current." },
  { key: "pipeline", name: "Job Workflow", route: "/pipeline", role: allRoles, target: "nav-pipeline", summary: "Follow work through Sales, Preparation, Installation, and Closeout. Read each card's responsible team, next action, schedule, material readiness, and blockers, then open its linked record to act.", narration: "This is the job workflow board. It brings sales, preparation, installation, and closeout into one view. Review each card's next action and responsible team, check material readiness and scheduling blockers, then open the linked record to move the work forward." },
  { key: "estimator", name: "AI Quote Copilot", route: "/estimator", role: ownerSales, target: "nav-ai-quote-copilot", summary: "Combine measurements, catalog pricing, deterministic totals, and AI guidance.", narration: "The estimator keeps final quantities and prices under human control while AI helps draft scope, labor, waste, and risk guidance." },
  { key: "proposals", name: "Proposals", route: "/proposals", role: ownerSales, target: "nav-proposals", summary: "Review, send, revise, accept, and convert customer proposals.", narration: "Proposals turn an estimate into a customer-ready scope and price, while preserving approval and acceptance history." },
  { key: "jobs", name: "Jobs", route: "/jobs", role: allRoles, target: "nav-jobs", summary: "Manage approved work from preparation through completion.", narration: "Jobs connect the customer promise to scheduling, materials, installation, costs, documents, and closeout." },
  { key: "schedule", name: "Schedule", route: "/schedule", role: allRoles, target: "nav-schedule", summary: "Plan crews and installation dates with readiness warnings.", narration: "The schedule helps operations balance workload while checking material and risk conditions before a date is committed." },
  { key: "calendar", name: "Calendar", route: "/calendar", role: allRoles, target: "nav-calendar", summary: "See appointments, site visits, and installation events.", narration: "The calendar provides a time-based view of customer appointments and operational commitments." },
  { key: "tasks", name: "Task Calendar", route: "/tasks", role: allRoles, target: "nav-task-calendar", summary: "Assign follow-ups and operational tasks with due dates.", narration: "Tasks turn conversations and exceptions into accountable work with an owner and deadline." },
  { key: "materials", name: "Materials", route: "/materials", role: allRoles, target: "nav-materials", summary: "Track required, ordered, received, ready, and delayed materials.", narration: "Material readiness protects the schedule by showing what is available and what still threatens an installation." },
  { key: "inventory", name: "Inventory", route: "/inventory", role: allRoles, target: "nav-inventory", summary: "Maintain flooring products, services, pricing, stock, and reorder information.", narration: "The inventory catalog supplies the approved products and services used by estimates, proposals, and job costing." },
  { key: "phone-warehouse", name: "iPhone Warehouse Mode", route: "/inventory/phone", role: ownerOps, target: "phone-warehouse", summary: "Receive, move, reserve, issue, return, and count inventory from your phone while connected to the internet. Select a product manually or scan its mapped code; practice barcodes can be shown on another screen. Review the product, quantity, location, job, and cost before confirming Save. Submitted counts require owner review. The fictional practice kit is available only in the isolated practice workspace and never replaces real inventory.", narration: "Warehouse Mode brings six everyday actions to your phone: receive, move, reserve, issue, return, and count. Stay connected to the internet. Select a product manually or scan its mapped barcode. For practice, display a sample barcode on another screen, or choose the product without scanning. Review the quantity, location, job, and cost before confirming Save; scanning alone does not change stock. Counts wait for owner review. The fictional practice kit is available only in the isolated practice workspace. Reopening the kit preserves your saved progress." },
  { key: "invoices", name: "Invoices", route: "/invoices", role: ["owner"], target: "nav-invoices", summary: "Track totals, deposits, payments, balances, credits, and overdue accounts.", narration: "Invoices connect completed work to cash collection and QuickBooks accounting status." },
  { key: "commissions", name: "Commissions", route: "/commissions", role: ["owner"], target: "nav-commissions", summary: "Review salesperson commissions using the configured basis and rates.", narration: "Commission reporting makes compensation transparent and traceable to approved business results." },
  { key: "sales", name: "Sales Performance", route: "/sales", role: ownerSales, target: "nav-sales-performance", summary: "Compare sales activity, conversion, revenue, and team performance.", narration: "Sales performance shows where coaching, follow-up, or process changes can improve results." },
  { key: "customers", name: "Customers", route: "/customers", role: ownerSales, target: "nav-customers", summary: "See the full relationship across leads, jobs, proposals, invoices, and communication.", narration: "The customer record provides a complete history so the team does not have to reconstruct context from separate tools." },
  { key: "reports", name: "Reports", route: "/reports", role: ["owner"], target: "nav-reports", summary: "Analyze revenue, profit, flooring mix, crews, delays, and completed work.", narration: "Reports turn operational records into decisions about pricing, staffing, suppliers, and growth." },
  { key: "settings", name: "Settings", route: "/settings", role: ["owner"], target: "nav-settings", summary: "Configure the company, estimator, commissions, demo data, and QuickBooks.", narration: "Settings control the business rules and integrations that apply throughout Knox Operations." },
  { key: "integration-health", name: "Integration Health", route: "/integration-health", role: ownerOps, target: "nav-integration-health", summary: "Distinguish live, sandbox, simulated, disconnected, and error states.", narration: "Integration Health gives the owner an honest, supportable view of every connected service." },
  { key: "demo-outbox", name: "Demo Outbox", route: "/demo-outbox", role: ownerSales, target: "nav-demo-outbox", summary: "Review safely captured demonstration emails and text messages.", narration: "The Demo Outbox lets the team rehearse communications without contacting a real customer." },
  { key: "suppliers", name: "Supplier Contacts", route: "/suppliers", role: ["owner"], target: "suppliers-overview", summary: "Search or add supplier contacts, review imported source identities, and edit contact details. When importing, inspect matches and validation errors before approving the batch; contacts do not create purchase orders or accounting entries.", narration: "Supplier contacts give your team a reliable place to find the people behind material orders. Search for an existing contact before adding one. For imports, review the proposed matches and source identities carefully, then approve the validated batch. This page manages contacts; ordering and accounting remain separate actions." },
  { key: "legacy-history", name: "History Archive", route: "/legacy-history", role: ["owner"], target: "legacy-history-overview", summary: "Search read-only historical records and open their evidence and original source files. Use Import history to preview and approve a batch. Archive records do not create opening inventory, current balances, or accounting exports.", narration: "The history archive preserves the past without changing today's operations. Search for a completed job or old transaction, then inspect its source evidence. When importing history, review the preview and approve the batch. Archived records remain read-only and do not change opening stock or send accounting transactions." },
  { key: "active-job-imports", name: "Import Active Jobs", route: "/active-job-imports", role: ["owner"], target: "active-job-imports-overview", summary: "Preview a source file, review customer and product matches, resolve issues, and approve only the active jobs to carry forward. Review each imported job's remaining scope and cutover evidence before scheduling or accounting actions.", narration: "Active-job import brings unfinished work into the operating system. Start with the source-file preview, inspect customer and product matches, and correct blocking issues before approval. After importing, open each job to review the remaining scope and cutover evidence. Import approval is not a replacement for readiness or accounting review." },
  { key: "open-po-imports", name: "Import Open Orders", route: "/open-po-imports", role: ["owner"], target: "open-po-imports-overview", summary: "Carry forward supplier quantities still due. Preview the file, match suppliers and products, then choose Create, Link, or Skip for each order and approve the reviewed batch. This does not place an order, receive stock, or create bills or balances.", narration: "Open-order import carries forward what suppliers still owe you. Preview the file, review supplier and product matches, and choose whether to create, link, or skip each order. Approve the reviewed batch only after resolving its issues. Importing does not place an order, receive stock, or create a bill or balance." },
  { key: "messages", name: "Messages", route: "/communications", role: ownerSales, target: "messages-overview", summary: "Search customer messages and filter Incoming, Unassigned incoming, or Needs attention. Review delivery status, open a linked lead, or use Compose text to review a reply before sending. Captured demo messages and live delivery must be distinguished by their recorded status.", narration: "Messages keeps customer conversations and delivery status visible. Search by customer, number, or message, and use the filters to find incoming or failed items. Open the linked lead for context before composing a reply. Review the recipient and delivery mode carefully; a captured demo message is different from a live send." },
  { key: "warehouse-bins", name: "Warehouse Bins", route: "/inventory/bins", role: ownerOps, target: "warehouse-bins-overview", summary: "Select a warehouse, find or scan a bin label, and inspect the stock stored there. Use the reviewed move action to relocate stock between bins in the same warehouse; a bin move is not an issue to a job or a new purchase.", narration: "Warehouse bins answer the practical question of where a product is stored. Select the warehouse, search or scan a bin label, and review its stock. When relocating material, confirm the source, destination, and quantity before saving. Moving between bins changes location, not job consumption or purchase cost." },
  { key: "physical-pieces", name: "Rolls & Remnants", route: "/inventory/physical-pieces", role: ownerOps, target: "physical-pieces-overview", summary: "Find labeled pieces by label, SKU, dye lot, warehouse, or availability. Review dimensions, location, history, and cost provenance before a cut, transfer, or job issue. Registering a physical label does not invent a purchase cost; unpriced pieces require cost review.", narration: "Rolls and remnants tracks individual measured pieces. Search or scan the label, then confirm the dimensions, dye lot, warehouse, and history before moving or cutting material. Review the selected piece and job before issuing it. A physical label alone does not establish purchase cost; unpriced stock needs an owner cost review." },
  { key: "purchase-orders", name: "Purchase Orders", route: "/inventory/purchase-orders", role: ownerOps, target: "purchase-orders-overview", summary: "Create a supplier order with products, quantities, prices, and receiving warehouse. Select an order to review outstanding lines, delivery dates, and receipt history. Receive only the quantity actually delivered to the chosen location; partial deliveries leave the remainder outstanding.", narration: "Purchase orders connect supplier commitments to warehouse receipts. Create the order with its products, quantities, prices, and destination warehouse. When delivery arrives, open the order and receive only the quantity actually delivered into the correct location. Review receipt history and outstanding quantities before recording another delivery." },
  { key: "customer-detail", name: "Customer Record", route: "/customers/:customerId", role: ownerSales, target: "customer-overview", summary: "Review this customer's contact details, sites, and linked jobs, proposals, leads, and available invoices. Open a linked record for the underlying workflow; use Edit details or the site controls to maintain the customer relationship.", narration: "This customer record brings the relationship together. Confirm contact information and project sites, then review the linked jobs, proposals, leads, and any invoices available to your role. Open a linked record for its next action. Maintain contact and site details here so future work uses the right information." },
];

export function findTrainingStep(stepId: string) {
  for (const mission of TRAINING_MISSIONS) {
    const step = mission.steps.find((candidate) => candidate.id === stepId);
    if (step) return { mission, step };
  }
  const guide = PAGE_GUIDES.find((candidate) => `guide-${candidate.key}` === stepId);
  return guide ? { guide, step: { id: stepId, narration: guide.narration } } : null;
}

export function canCompleteTrainingStep(step: Pick<TrainingStep, "kind">, persistedOutcome: boolean, skipped = false) {
  return skipped || step.kind === "info" || persistedOutcome;
}
