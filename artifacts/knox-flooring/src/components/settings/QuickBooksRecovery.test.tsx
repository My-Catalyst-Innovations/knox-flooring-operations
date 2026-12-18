import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { QuickBooksConflictReview, QuickBooksRetryControls } from "./QuickBooksRecovery";

afterEach(cleanup);

it("holds an unsafe existing exception and never offers a Retry", () => {
  const retry = vi.fn();
  render(<QuickBooksRetryControls policy={{ mode: "held", available: false, message: "Review the original record first." }} disabled={false} onRetry={retry} />);
  expect(screen.getByRole("status")).toHaveTextContent("Review the original record first.");
  expect(screen.queryByRole("button")).not.toBeInTheDocument();
  expect(retry).not.toHaveBeenCalled();
});

it("shows the scheduled time and disables early retry", () => {
  const retry = vi.fn();
  render(<QuickBooksRetryControls policy={{ mode: "scheduled", available: false, message: "Wait for the scheduled retry." }} nextAttemptAt="2026-12-18T18:02:00Z" disabled={false} onRetry={retry} />);
  expect(screen.getByText(/Next attempt:/)).toBeVisible();
  expect(screen.getByRole("button", { name: "Retry when due" })).toBeDisabled();
  expect(retry).not.toHaveBeenCalled();
});

it("requires explicit correction before retrying validation", () => {
  const retry = vi.fn().mockResolvedValue(undefined);
  render(<QuickBooksRetryControls policy={{ mode: "corrected_validation", available: true, message: "Correct the issue before retrying." }} disabled={false} onRetry={retry} />);
  const button = screen.getByRole("button", { name: "Retry corrected export" });
  expect(button).toBeDisabled();
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.click(button);
  expect(retry).toHaveBeenCalledExactlyOnceWith(true);
  expect(button).toBeDisabled();
});

it("records the explicitly reviewed conflict decision with its exact version without claiming reconciliation", () => {
  const resolve = vi.fn().mockResolvedValue(undefined);
  render(<QuickBooksConflictReview conflict={{ id: "conflict-1", entityType: "invoice", localId: "local-1", quickbooksId: "123", localSnapshot: { invoiceNumber: "INV-TEST", dueDate: "2026-12-20", total: 100 }, quickbooksSnapshot: { DocNumber: "INV-TEST", DueDate: "2026-12-21", TotalAmt: 100 }, status: "open", version: "version-1", createdAt: "2026-12-18" }} disabled={false} onResolve={resolve} />);
  expect(screen.getByText("2026-12-20")).toBeVisible();
  expect(screen.getByText("2026-12-21")).toBeVisible();
  expect(screen.getByText(/does not change either accounting source/)).toBeVisible();
  const button = screen.getByRole("button", { name: "Record reviewed decision" });
  expect(button).toBeDisabled();
  fireEvent.click(screen.getByRole("radio", { name: "Use the reviewed QuickBooks source" }));
  expect(button).toBeDisabled();
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.click(button);
  expect(resolve).toHaveBeenCalledExactlyOnceWith("accept_quickbooks", "version-1");
});

it("retains source history and identifies exact reconciliation only after it is verified", () => {
  render(<QuickBooksConflictReview conflict={{ id: "conflict-1", entityType: "invoice", localId: "local-1", quickbooksId: "123", localSnapshot: { invoiceNumber: "INV-TEST", total: 101 }, quickbooksSnapshot: { DocNumber: "INV-TEST", TotalAmt: 102 }, status: "reconciled", version: "version-2", createdAt: "2026-12-18", resolution: "accept_quickbooks" }} disabled={false} onResolve={vi.fn()} />);
  expect(screen.getByText("Exact existing-invoice reconciliation verified")).toBeVisible();
  expect(screen.getByText("101")).toBeVisible();
  expect(screen.getByText("102")).toBeVisible();
  expect(screen.queryByText(/financial values remain held/)).not.toBeInTheDocument();
});
