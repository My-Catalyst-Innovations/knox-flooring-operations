import { useRef, useState } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "./dialog";

afterEach(cleanup);

function Fixture({ trigger = false, custom = false, prevent = false, removeOpener = false, nested = false, autoFocus = false }: {
  trigger?: boolean; custom?: boolean; prevent?: boolean; removeOpener?: boolean; nested?: boolean; autoFocus?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [innerOpen, setInnerOpen] = useState(false);
  const [removed, setRemoved] = useState(false);
  const destination = useRef<HTMLButtonElement>(null);
  return <>
    <button ref={destination}>Other destination</button>
    {!trigger && !removed && <button onClick={() => setOpen(true)}>Open editor</button>}
    <Dialog open={open} onOpenChange={setOpen}>
      {trigger && <DialogTrigger>Open editor</DialogTrigger>}
      <DialogContent onCloseAutoFocus={custom ? event => { event.preventDefault(); destination.current?.focus(); } : prevent ? event => event.preventDefault() : undefined}>
        <DialogTitle>Editor</DialogTitle><DialogDescription>Practice form</DialogDescription>
        <input aria-label="Name" autoFocus={autoFocus} />
        <button onClick={() => { if (removeOpener) setRemoved(true); setOpen(false); }}>Cancel editor</button>
        {nested && <>
          <button onClick={() => setInnerOpen(true)}>Open nested editor</button>
          <Dialog open={innerOpen} onOpenChange={setInnerOpen}>
            <DialogContent><DialogTitle>Nested editor</DialogTitle><DialogDescription>Second form</DialogDescription><input aria-label="Nested name" /></DialogContent>
          </Dialog>
        </>}
      </DialogContent>
    </Dialog>
  </>;
}

function openEditor() {
  const opener = screen.getByRole("button", { name: "Open editor" });
  opener.focus(); fireEvent.click(opener); return opener;
}

it.each(["escape", "cancel", "close"])("restores the controlled dialog opener after %s", async method => {
  render(<Fixture />); const opener = openEditor();
  expect(screen.getByLabelText("Name")).toHaveFocus();
  if (method === "escape") fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  else fireEvent.click(screen.getByRole("button", { name: method === "cancel" ? "Cancel editor" : "Close" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  await waitFor(() => expect(opener).toHaveFocus());
});

it("preserves the Radix trigger's default restoration", async () => {
  render(<Fixture trigger />); const opener = openEditor();
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  await waitFor(() => expect(opener).toHaveFocus());
});

it("remembers the opener before a child React autoFocus runs", async () => {
  render(<Fixture autoFocus />); const opener = openEditor();
  expect(screen.getByLabelText("Name")).toHaveFocus();
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  await waitFor(() => expect(opener).toHaveFocus());
});

it("respects caller-managed close focus and explicit prevention", async () => {
  const view = render(<Fixture custom />); openEditor();
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  await waitFor(() => expect(screen.getByRole("button", { name: "Other destination" })).toHaveFocus());
  view.unmount(); render(<Fixture prevent />); const opener = openEditor();
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(opener).not.toHaveFocus();
});

it("never focuses a removed opener", async () => {
  render(<Fixture removeOpener />); const opener = openEditor();
  const focus = vi.spyOn(opener, "focus");
  fireEvent.click(screen.getByRole("button", { name: "Cancel editor" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(focus).not.toHaveBeenCalled();
});

it("returns to the nested opener before returning to the outer opener", async () => {
  render(<Fixture nested />); const outer = openEditor();
  const inner = screen.getByRole("button", { name: "Open nested editor" });
  inner.focus(); fireEvent.click(inner);
  expect(screen.getByLabelText("Nested name")).toHaveFocus();
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  await waitFor(() => expect(inner).toHaveFocus());
  expect(screen.getByRole("dialog", { name: "Editor" })).toBeVisible();
  fireEvent.keyDown(inner, { key: "Escape" });
  await waitFor(() => expect(outer).toHaveFocus());
});
