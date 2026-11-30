import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { DepositEditor } from "./DepositEditor";
import type { Proposal } from "@/lib/types";
afterEach(cleanup);
const proposal={id:"p",depositType:"amount",depositValue:500,estimatedPrice:2500,revision:3} as Proposal;
it.each([-1,2501])("rejects invalid fixed deposit %s without a request", async value=>{
  const save=vi.fn(); render(<DepositEditor proposal={proposal} disabled={false} onSave={save}/>);
  fireEvent.change(screen.getByLabelText("Amount ($)"),{target:{value:String(value)}});
  fireEvent.click(screen.getByRole("button",{name:"Save deposit"}));
  expect(await screen.findByRole("alert")).toBeInTheDocument();expect(save).not.toHaveBeenCalled();
});
it("rejects 101 percent, then saves reviewed 20 percent with loaded revision",async()=>{
  const save=vi.fn().mockResolvedValue(undefined); render(<DepositEditor proposal={proposal} disabled={false} onSave={save}/>);
  fireEvent.change(screen.getByLabelText("Deposit Type"),{target:{value:"percent"}});
  fireEvent.change(screen.getByLabelText("Percent (%)"),{target:{value:"101"}});
  fireEvent.click(screen.getByRole("button",{name:"Save deposit"}));expect(await screen.findByRole("alert")).toHaveTextContent("0 and 100");
  fireEvent.change(screen.getByLabelText("Percent (%)"),{target:{value:"20"}});
  fireEvent.click(screen.getByRole("button",{name:"Save deposit"}));
  await waitFor(()=>expect(save).toHaveBeenCalledExactlyOnceWith({depositType:"percent",depositValue:20,revision:3}));
});
it("refreshes an untouched editor but retains a dirty draft and its original revision", async()=>{
  const save=vi.fn().mockRejectedValue(new Error("This proposal changed. Reload and review."));
  const view=render(<DepositEditor proposal={proposal} disabled={false} onSave={save}/>);
  view.rerender(<DepositEditor proposal={{...proposal,depositValue:600,revision:4}} disabled={false} onSave={save}/>);
  expect(screen.getByLabelText("Amount ($)")).toHaveValue(600);
  fireEvent.change(screen.getByLabelText("Amount ($)"),{target:{value:"650"}});
  view.rerender(<DepositEditor proposal={{...proposal,depositValue:700,revision:5}} disabled={false} onSave={save}/>);
  expect(screen.getByLabelText("Amount ($)")).toHaveValue(650);
  fireEvent.click(screen.getByRole("button",{name:"Save deposit"}));
  expect(await screen.findByRole("alert")).toHaveTextContent("Reload and review");
  expect(save).toHaveBeenCalledWith({depositType:"amount",depositValue:650,revision:4});
});
