import { describe, expect, it } from "vitest";
import { easternBusinessDate, formatBusinessDate, isActiveJob, isOverdueInvoice, recordedInvoicePayments, materialExceptionCount } from "@workspace/domain";
import { formatStageDate } from "./stages";
import { invoiceCollectionSummary } from "./invoices";
import { upcomingInstallationDays } from "./upcoming-installations";

describe("acceptance: business dates and consistent financial metrics", () => {
  it("preserves invoice and labor calendar dates across winter, summer and DST", () => {
    for (const [source, expected] of [["2026-11-27", "Nov 27, 2026"], ["2026-11-29", "Nov 29, 2026"], ["2026-03-08", "Mar 8, 2026"], ["2026-07-01", "Jul 1, 2026"]]) {
      expect(formatBusinessDate(source)).toBe(expected);
      expect(formatStageDate(source)).toBe(expected);
    }
    expect(formatBusinessDate("2026-11-30T02:00:00Z")).toBe("Nov 29, 2026");
    expect(easternBusinessDate(new Date("2026-11-30T02:00:00Z"))).toBe("2026-11-29");
    expect(formatBusinessDate("2026-02-30")).toBe("2026-02-30");
  });
  it("ages Sent invoices by due date and stops calling future-due invoices overdue", () => {
    const sent = { status: "Sent", total: 35, balanceAmount: 35, dueDate: "2026-11-29" };
    expect(isOverdueInvoice(sent, "2026-11-30")).toBe(true);
    expect(isOverdueInvoice({ ...sent, status: "Overdue", dueDate: "2026-12-01" }, "2026-11-30")).toBe(false);
    expect(isOverdueInvoice({ ...sent, dueDate: "2026-11-30" }, "2026-11-30")).toBe(false);
    for (const status of ["Draft", "Voided", "Credited", "Paid"]) expect(isOverdueInvoice({ ...sent, status }, "2026-11-30")).toBe(false);
  });
  it("does not count manual deposit credits as cash or unpaid drafts as paid", () => {
    const draft = { status: "Draft", total: 2500, depositAmount: 1000, balanceAmount: 1500, paidAmount: 0 };
    expect(recordedInvoicePayments(draft)).toBe(0);
    expect(recordedInvoicePayments({ ...draft, status: "Sent" })).toBe(0);
    expect(recordedInvoicePayments({ ...draft, status: "Partial", paidAmount: 500, refundedAmount: 100 })).toBe(400);
    expect(invoiceCollectionSummary([draft])).toBe("Draft only — not yet invoiced");
    expect(invoiceCollectionSummary([{ ...draft, status: "Sent" }])).toBe("$1,500.00 outstanding");
    expect(invoiceCollectionSummary([{ ...draft, status: "Credited", balanceAmount: 0 }])).toBe("No outstanding balance");
    expect(invoiceCollectionSummary([{ ...draft, status: "Paid", paidAmount: 2500, balanceAmount: 0, depositAmount: 0 }])).toBe("Paid in full");
  });
  it("agrees on active jobs and counts delayed job-only material risks once", () => {
    const jobs = [{ id: "j1", status: "Approved", materialStatus: "Delayed" }, { id: "j2", status: "Invoiced", materialStatus: "Delayed" }];
    expect(jobs.filter(isActiveJob).map(job => job.id)).toEqual(["j1"]);
    expect(materialExceptionCount(jobs, [], "2026-11-30")).toBe(1);
    expect(materialExceptionCount(jobs, [{ id: "m1", jobId: "j1", status: "Delayed" }, { id: "m2", jobId: "j1", damaged: true }], "2026-11-30")).toBe(1);
  });
  it("includes the confirmed Dec 3 booking without requiring an estimated start date", () => {
    const jobs = [{ id: "j1", status: "Approved" }, { id: "j2", status: "Completed" }];
    const booking = { jobId: "j1", status: "Confirmed", startAt: "2026-12-03T14:00:00Z", endAt: "2026-12-03T16:00:00Z" };
    const days = upcomingInstallationDays(jobs, [booking, { ...booking, startAt: "2026-12-04T14:00:00Z", endAt: "2026-12-04T16:00:00Z" }, { ...booking, jobId: "j2" }, { ...booking, jobId: "j3", status: "Cancelled" }], new Date("2026-11-30T14:00:00Z"));
    expect(days.reduce((n, day) => n + day.value, 0)).toBe(1);
    expect(days.find(day => day.date === "2026-12-03")).toEqual({ date: "2026-12-03", name: "Thu", value: 1 });
  });
});
