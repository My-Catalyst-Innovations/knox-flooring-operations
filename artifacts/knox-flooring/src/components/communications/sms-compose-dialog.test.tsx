import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SmsComposeDialog, messagesHref } from "./sms-compose-dialog";

const { useOperation, customFetch, auth } = vi.hoisted(() => ({
  useOperation: vi.fn(),
  customFetch: vi.fn(),
  auth: {
    user: {
      role: "owner",
      actualRole: "owner",
      previewRole: null as string | null,
    },
  },
}));
vi.mock("@/contexts/auth", () => ({ useAuth: () => auth }));
vi.mock("@/lib/operations", () => ({ useOperation }));
vi.mock("@workspace/api-client-react", () => ({ customFetch }));

const shareDescriptor = Object.getOwnPropertyDescriptor(navigator, "share");
const clipboardDescriptor = Object.getOwnPropertyDescriptor(
  navigator,
  "clipboard",
);
function capability(key: "share" | "clipboard", value: unknown) {
  Object.defineProperty(navigator, key, { value, configurable: true });
}
function permitted(to: string, allowed = true) {
  return {
    to,
    permission: {
      status: allowed ? "unknown" : "suppressed",
      canDeviceShare: allowed,
      canSendLive: false,
      reason: allowed
        ? "No provider consent recorded"
        : `Recipient ${to} is opted out`,
    },
  };
}
function query(result?: (to: string) => unknown) {
  useOperation.mockImplementation((path: string, roles?: string[]) => ({
    data: roles?.length
      ? (result?.(new URLSearchParams(path.split("?")[1]).get("to") ?? "") ??
        permitted(new URLSearchParams(path.split("?")[1]).get("to") ?? ""))
      : undefined,
    refetch: vi.fn(),
  }));
}
function composer({
  toNumber = "(865) 555-0123",
  defaultBody = "Prepared text ? # & +\nNext line 🚀",
  onSend = vi.fn(),
  open = true,
  captureDraft = false,
} = {}) {
  return render(
    <SmsComposeDialog
      open={open}
      onOpenChange={vi.fn()}
      toNumber={toNumber}
      customerName="Fictional customer"
      defaultBody={defaultBody}
      captureDraft={captureDraft}
      onSend={onSend}
    />,
  );
}
beforeEach(() => {
  auth.user = { role: "owner", actualRole: "owner", previewRole: null };
  capability("share", undefined);
  capability("clipboard", undefined);
  query();
});

it("saves the portal text to Demo Outbox and retries an uncertain result with the same draft key", async () => {
  const body = "Follow your project at https://works.fixture.invalid/p/fictional-job";
  const onSend = vi.fn();
  customFetch.mockRejectedValueOnce(new Error("Connection interrupted"))
    .mockResolvedValueOnce({ status: "captured" });
  composer({ captureDraft: true, defaultBody: body, onSend });
  fireEvent.click(screen.getByRole("button", { name: "Save draft to Demo Outbox" }));
  expect(await screen.findByText(/retry to check the same draft/i)).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Save draft to Demo Outbox" }));
  expect(await screen.findByText("Draft saved in Demo Outbox. No text was sent.")).toBeVisible();
  const [[endpoint, first], [, second]] = customFetch.mock.calls;
  expect(endpoint).toBe("/api/communications/sms/capture");
  expect(JSON.parse(first.body)).toMatchObject({ to: "+18655550123", body });
  expect(second.body).toBe(first.body);
  expect(onSend).not.toHaveBeenCalled();
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  for (const [key, descriptor] of [
    ["share", shareDescriptor],
    ["clipboard", clipboardDescriptor],
  ] as const) {
    if (descriptor) Object.defineProperty(navigator, key, descriptor);
    else Reflect.deleteProperty(navigator, key);
  }
});

it("starts in Message when the contact number is prefilled, leaving To editable", async () => {
  composer();
  await waitFor(() =>
    expect(screen.getByRole("textbox", { name: "Message" })).toHaveFocus(),
  );
  expect(screen.getByRole("textbox", { name: "To" })).toHaveValue(
    "(865) 555-0123",
  );
  expect(screen.getByRole("textbox", { name: "To" })).toBeEnabled();
});

it("shares only the body, keeps truthful history guidance, and never calls company submission", async () => {
  const share = vi.fn().mockResolvedValue(undefined),
    onSend = vi.fn();
  capability("share", share);
  composer({ onSend });
  fireEvent.click(screen.getByRole("button", { name: "Share from device" }));
  expect(await screen.findByRole("status")).toHaveTextContent(
    "Works does not record this as sent",
  );
  expect(share).toHaveBeenCalledExactlyOnceWith({
    text: "Prepared text ? # & +\nNext line 🚀",
  });
  expect(onSend).not.toHaveBeenCalled();
  expect(
    useOperation.mock.calls.every(([path]) =>
      path.startsWith("/sms-preferences/recipient?to="),
    ),
  ).toBe(true);
  expect(
    screen.queryByText(/enable SMS|Company texting|provider setup/i),
  ).not.toBeInTheDocument();
  expect(
    screen.queryByRole("button", { name: /Send from company|Submit company/ }),
  ).not.toBeInTheDocument();
});

it("allows native contact selection after clearing To while retaining the saved contact check", async () => {
  const share = vi.fn().mockResolvedValue(undefined);
  capability("share", share);
  composer();
  fireEvent.change(screen.getByRole("textbox", { name: "To" }), {
    target: { value: "" },
  });
  expect(
    screen.getByRole("button", { name: "Share from device" }),
  ).toBeEnabled();
  expect(
    screen.queryByRole("link", { name: "Open Messages" }),
  ).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Share from device" }));
  await waitFor(() => expect(share).toHaveBeenCalledTimes(1));
  expect(useOperation).toHaveBeenCalledWith(
    "/sms-preferences/recipient?to=%2B18655550123",
    ["owner", "sales", "operations"],
  );
});

it("lets an office user compose general native text when no saved phone exists", async () => {
  const share = vi.fn().mockResolvedValue(undefined);
  capability("share", share);
  composer({ toNumber: "" });
  expect(screen.getByText(/Optional for Share from device/)).toBeVisible();
  expect(
    screen.getByRole("button", { name: "Share from device" }),
  ).toBeEnabled();
  fireEvent.click(screen.getByRole("button", { name: "Share from device" }));
  await waitFor(() => expect(share).toHaveBeenCalledTimes(1));
  expect(useOperation.mock.calls.every(([, roles]) => roles.length === 0)).toBe(
    true,
  );
});

it.each(["", "+44 20 7946 0958"])(
  "cannot bypass a saved-contact opt-out by replacing To with %s",
  (replacement) => {
    capability("share", vi.fn());
    query((to) => permitted(to, to !== "+18655550123"));
    composer();
    fireEvent.change(screen.getByRole("textbox", { name: "To" }), {
      target: { value: replacement },
    });
    expect(
      screen.getByRole("button", { name: "Share from device" }),
    ).toBeDisabled();
    expect(screen.getByRole("button", { name: "Copy message" })).toBeDisabled();
    expect(
      screen.queryByRole("link", { name: "Open Messages" }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByText("Recipient +18655550123 is opted out"),
    ).toBeVisible();
  },
);

it("also blocks a suppressed newly entered recipient when the saved contact permits preparation", () => {
  capability("share", vi.fn());
  query((to) => permitted(to, to !== "+442079460958"));
  composer();
  fireEvent.change(screen.getByRole("textbox", { name: "To" }), {
    target: { value: "+44 20 7946 0958" },
  });
  expect(
    screen.getByRole("button", { name: "Share from device" }),
  ).toBeDisabled();
  expect(
    screen.queryByRole("link", { name: "Open Messages" }),
  ).not.toBeInTheDocument();
});

it.each(["isFetching", "isError"])(
  "fails closed for a saved contact lookup with %s, even after To is cleared",
  (state) => {
    capability("share", vi.fn());
    useOperation.mockImplementation((path: string, roles: string[]) => ({
      data: roles.length
        ? permitted(new URLSearchParams(path.split("?")[1]).get("to") ?? "")
        : undefined,
      [state]: true,
      refetch: vi.fn(),
    }));
    composer();
    fireEvent.change(screen.getByRole("textbox", { name: "To" }), {
      target: { value: "" },
    });
    expect(
      screen.getByRole("button", { name: "Share from device" }),
    ).toBeDisabled();
    expect(screen.getByRole("button", { name: "Copy message" })).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Refresh preference" }),
    ).toBeVisible();
  },
);

it.each([undefined, { to: "+18655550123" }, permitted("+19995550123")])(
  "rejects missing, malformed or stale permission data: %j",
  (data) => {
    capability("share", vi.fn());
    useOperation.mockImplementation(() => ({ data, refetch: vi.fn() }));
    composer();
    expect(
      screen.getByRole("button", { name: "Share from device" }),
    ).toBeDisabled();
    expect(
      screen.queryByRole("link", { name: "Open Messages" }),
    ).not.toBeInTheDocument();
  },
);

it("refreshes both saved and edited recipient checks without recording preference changes", () => {
  const calls = new Map<string, ReturnType<typeof vi.fn>>();
  useOperation.mockImplementation((path: string) => {
    const to = new URLSearchParams(path.split("?")[1]).get("to") ?? "";
    if (!calls.has(to)) calls.set(to, vi.fn());
    return { data: undefined, refetch: calls.get(to) };
  });
  composer();
  fireEvent.change(screen.getByRole("textbox", { name: "To" }), {
    target: { value: "+44 20 7946 0958" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Refresh preference" }));
  expect(calls.get("+18655550123")).toHaveBeenCalledOnce();
  expect(calls.get("+442079460958")).toHaveBeenCalledOnce();
});

it("keeps invalid phone input out of all device handoffs", () => {
  capability("share", vi.fn());
  composer();
  fireEvent.change(screen.getByRole("textbox", { name: "To" }), {
    target: { value: "+18655550123?body=Injected" },
  });
  expect(
    screen.getByRole("button", { name: "Share from device" }),
  ).toBeDisabled();
  expect(screen.getByRole("button", { name: "Copy message" })).toBeDisabled();
  expect(
    screen.queryByRole("link", { name: "Open Messages" }),
  ).not.toBeInTheDocument();
});

it("puts the complete encoded body into the addressed Messages link and explains paste fallback before leaving", () => {
  composer();
  const href = screen
    .getByRole("link", { name: "Open Messages" })
    .getAttribute("href")!;
  expect(href).toBe(
    "sms:+18655550123?body=Prepared%20text%20%3F%20%23%20%26%20%2B%0ANext%20line%20%F0%9F%9A%80",
  );
  expect(
    screen.getByText(/For a reliable fallback, copy the message here first/),
  ).toBeVisible();
  screen
    .getByRole("link", { name: "Open Messages" })
    .addEventListener("click", (event) => event.preventDefault());
  fireEvent.click(screen.getByRole("link", { name: "Open Messages" }));
  expect(screen.getByRole("status")).toHaveTextContent(
    "Works does not record this as sent",
  );
});

it("encodes valid emoji and safely replaces an unpaired surrogate rather than crashing", () => {
  expect(messagesHref("8655550123", "🚀 \ud83d")).toBe(
    "sms:+18655550123?body=%F0%9F%9A%80%20%EF%BF%BD",
  );
  expect(messagesHref("+18655550123?body=bad", "hello")).toBeNull();
});

it("copies exactly what was typed, including when To is blank", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  capability("clipboard", { writeText });
  composer();
  fireEvent.change(screen.getByRole("textbox", { name: "To" }), {
    target: { value: "" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Copy message" }));
  await waitFor(() =>
    expect(writeText).toHaveBeenCalledExactlyOnceWith(
      "Prepared text ? # & +\nNext line 🚀",
    ),
  );
  expect(screen.getByRole("status")).toHaveTextContent("Message copied");
});

it("keeps the complete message available for manual copying when clipboard access fails", async () => {
  capability("clipboard", {
    writeText: vi
      .fn()
      .mockRejectedValue(new DOMException("Denied", "NotAllowedError")),
  });
  composer();
  fireEvent.click(screen.getByRole("button", { name: "Copy message" }));
  expect(await screen.findByRole("status")).toHaveTextContent(
    "Copy the selected text before opening",
  );
  const input = screen.getByRole<HTMLTextAreaElement>("textbox", {
    name: "Message",
  });
  expect(input).toHaveFocus();
  expect(input.selectionStart).toBe(0);
  expect(input.selectionEnd).toBe(input.value.length);
});

it.each(["AbortError", "NotAllowedError"])(
  "keeps an unsent draft available after a native share %s",
  async (name) => {
    const share = vi
      .fn()
      .mockRejectedValue(new DOMException("Not shared", name));
    capability("share", share);
    composer();
    fireEvent.click(screen.getByRole("button", { name: "Share from device" }));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Share from device" }),
      ).toBeEnabled(),
    );
    expect(screen.getByRole("textbox", { name: "Message" })).toHaveValue(
      "Prepared text ? # & +\nNext line 🚀",
    );
    if (name === "AbortError")
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
    else
      expect(screen.getByRole("status")).toHaveTextContent(
        "Sharing is unavailable",
      );
  },
);

it("does not start a second share while the native chooser is open", async () => {
  let finish!: () => void;
  const share = vi.fn().mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  capability("share", share);
  composer();
  fireEvent.click(screen.getByRole("button", { name: "Share from device" }));
  expect(screen.getByRole("button", { name: "Sharing…" })).toBeDisabled();
  expect(screen.getByRole("textbox", { name: "Message" })).toBeDisabled();
  expect(share).toHaveBeenCalledOnce();
  finish();
  await waitFor(() =>
    expect(
      screen.getByRole("button", { name: "Share from device" }),
    ).toBeEnabled(),
  );
});

it("does not expose handoffs to a non-office role even with cached positive data", () => {
  auth.user.role = "installer";
  capability("share", vi.fn());
  useOperation.mockReturnValue({
    data: permitted("+18655550123"),
    refetch: vi.fn(),
  });
  composer({ toNumber: "" });
  expect(
    screen.getByRole("button", { name: "Share from device" }),
  ).toBeDisabled();
  expect(screen.getByRole("button", { name: "Copy message" })).toBeDisabled();
  expect(
    screen.getByText("Text sharing is available to office staff only."),
  ).toBeVisible();
});

it("offers no native action for an empty message", () => {
  capability("share", vi.fn());
  composer({ defaultBody: "  " });
  expect(
    screen.getByRole("button", { name: "Share from device" }),
  ).toBeDisabled();
  expect(screen.getByRole("button", { name: "Copy message" })).toBeDisabled();
  expect(
    screen.queryByRole("link", { name: "Open Messages" }),
  ).not.toBeInTheDocument();
});

it("resets the draft and permission binding when the source contact changes", () => {
  const view = composer();
  fireEvent.change(screen.getByRole("textbox", { name: "Message" }), {
    target: { value: "Old contact draft" },
  });
  view.rerender(
    <SmsComposeDialog
      open
      onOpenChange={vi.fn()}
      toNumber="+442079460958"
      customerName="Other fictional customer"
      defaultBody="Other contact message"
    />,
  );
  expect(screen.getByRole("textbox", { name: "To" })).toHaveValue(
    "+442079460958",
  );
  expect(screen.getByRole("textbox", { name: "Message" })).toHaveValue(
    "Other contact message",
  );
});

function pendingHandoff() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((accept, decline) => { resolve = accept; reject = decline; });
  return { promise, resolve, reject };
}
function draftFor(toNumber = "+442079460958", open = true) {
  return <SmsComposeDialog open={open} onOpenChange={vi.fn()} toNumber={toNumber} customerName="Other fictional customer" defaultBody="Other contact message" />;
}

it("ignores a previous contact's completed share without ending the new contact's pending share", async () => {
  const old = pendingHandoff(), current = pendingHandoff();
  const share = vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
  capability("share", share);
  const view = composer();
  fireEvent.click(screen.getByRole("button", { name: "Share from device" }));
  view.rerender(draftFor());
  expect(screen.getByRole("textbox", { name: "Message" })).toHaveValue("Other contact message");
  fireEvent.click(screen.getByRole("button", { name: "Share from device" }));
  await act(async () => old.resolve());
  expect(screen.queryByRole("status")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Sharing…" })).toBeDisabled();
  expect(screen.getByRole("textbox", { name: "Message" })).toHaveValue("Other contact message");
  await act(async () => current.resolve());
  expect(screen.getByRole("status")).toHaveTextContent("Works does not record this as sent");
  expect(screen.getByRole("button", { name: "Share from device" })).toBeEnabled();
});

it("ignores a previous dialog's rejected share after close and reopen with the same contact", async () => {
  const old = pendingHandoff();
  capability("share", vi.fn().mockReturnValue(old.promise));
  const view = render(draftFor());
  fireEvent.click(screen.getByRole("button", { name: "Share from device" }));
  view.rerender(draftFor(undefined, false));
  view.rerender(draftFor());
  await act(async () => old.reject(new DOMException("Old request failed", "NotAllowedError")));
  expect(screen.queryByRole("status")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Share from device" })).toBeEnabled();
  expect(screen.getByRole("textbox", { name: "Message" })).toHaveValue("Other contact message");
});

it("does not report an old contact's clipboard success on the replacement draft", async () => {
  const old = pendingHandoff();
  capability("clipboard", { writeText: vi.fn().mockReturnValue(old.promise) });
  const view = composer();
  fireEvent.click(screen.getByRole("button", { name: "Copy message" }));
  view.rerender(draftFor());
  await act(async () => old.resolve());
  expect(screen.queryByRole("status")).not.toBeInTheDocument();
  expect(screen.getByRole("textbox", { name: "Message" })).toHaveValue("Other contact message");
});

it("does not focus or select a new contact's text when the previous copy fails", async () => {
  const old = pendingHandoff();
  capability("clipboard", { writeText: vi.fn().mockReturnValue(old.promise) });
  const view = composer();
  fireEvent.click(screen.getByRole("button", { name: "Copy message" }));
  view.rerender(draftFor());
  const message = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message" });
  message.setSelectionRange(2, 2);
  const recipient = screen.getByRole("textbox", { name: "To" });
  recipient.focus();
  await act(async () => old.reject(new DOMException("Old copy denied", "NotAllowedError")));
  expect(recipient).toHaveFocus();
  expect(message.selectionStart).toBe(2);
  expect(message.selectionEnd).toBe(2);
  expect(screen.queryByRole("status")).not.toBeInTheDocument();
});

it("ignores clipboard completion after the user edits the draft and lets the current copy complete", async () => {
  const old = pendingHandoff();
  const writeText = vi.fn().mockReturnValueOnce(old.promise).mockResolvedValueOnce(undefined);
  capability("clipboard", { writeText });
  composer();
  fireEvent.click(screen.getByRole("button", { name: "Copy message" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Message" }), { target: { value: "Current edited message" } });
  await act(async () => old.resolve());
  expect(screen.queryByRole("status")).not.toBeInTheDocument();
  expect(screen.getByRole("textbox", { name: "Message" })).toHaveValue("Current edited message");
  fireEvent.click(screen.getByRole("button", { name: "Copy message" }));
  expect(await screen.findByRole("status")).toHaveTextContent("Message copied");
  expect(writeText).toHaveBeenLastCalledWith("Current edited message");
});

it("ignores a pending native result after the effective role changes", async () => {
  const old = pendingHandoff();
  capability("share", vi.fn().mockReturnValue(old.promise));
  const view = composer();
  fireEvent.click(screen.getByRole("button", { name: "Share from device" }));
  auth.user = { role: "installer", actualRole: "owner", previewRole: "installer" };
  view.rerender(<SmsComposeDialog open onOpenChange={vi.fn()} toNumber="(865) 555-0123" customerName="Fictional customer" defaultBody="Prepared text ? # & +\nNext line 🚀" />);
  await act(async () => old.resolve());
  expect(screen.getByRole("status")).toHaveTextContent("Text sharing is available to office staff only.");
  expect(screen.getByRole("status")).not.toHaveTextContent("Finish in the app");
  expect(screen.getByRole("button", { name: "Share from device" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Copy message" })).toBeDisabled();
});
