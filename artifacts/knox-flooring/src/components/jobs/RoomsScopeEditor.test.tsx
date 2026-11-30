import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { RoomsScopeEditor } from "./RoomsScopeEditor";
import type { Job } from "@/lib/types";
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
afterEach(cleanup);
it("keeps scope's loaded revision while a dirty draft survives a job refetch", async () => {
  const update = vi.fn().mockRejectedValue(new Error("This record changed. Refresh before saving."));
  const job = { id: "job", revision: 1, rooms: [], scopeOfWork: "Original scope" } as unknown as Job;
  const { rerender } = render(<RoomsScopeEditor job={job} updateJob={update} />);
  fireEvent.change(screen.getByRole("textbox", { name: /scope/i }), { target: { value: "My draft scope" } });
  rerender(<RoomsScopeEditor job={{ ...job, revision: 2, scopeOfWork: "Newer saved scope" }} updateJob={update} />);
  fireEvent.click(screen.getByRole("button", { name: "Save Scope" }));
  await waitFor(() => expect(update).toHaveBeenCalledWith("job", { scopeOfWork: "My draft scope", revision: 1 }));
  expect(screen.getByRole("textbox", { name: /scope/i })).toHaveValue("My draft scope");
  expect(await screen.findByRole("alert")).toHaveTextContent("Refresh before saving");
});
