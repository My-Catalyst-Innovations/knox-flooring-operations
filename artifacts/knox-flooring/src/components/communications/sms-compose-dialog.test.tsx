import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SmsComposeDialog } from "./sms-compose-dialog";

const { toast, useOperation, auth } = vi.hoisted(() => ({
  toast: vi.fn(),
  useOperation: vi.fn(),
  auth: {
    user: {
      role: "owner",
      actualRole: "owner",
      previewRole: null as string | null,
    },
  },
}));
vi.mock("@/contexts/auth", () => ({ useAuth: () => auth }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast }) }));
vi.mock("@/lib/operations", () => ({ useOperation }));
vi.mock("./sms-preference-panel", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./sms-preference-panel")>()),
  SmsPreferencePanel: () => null,
}));

function queryWithProvider(provider: unknown) {
  useOperation.mockImplementation((path: string) =>
    path.startsWith("/sms-preferences/")
      ? {
          data: {
            to: new URLSearchParams(path.split("?")[1]).get("to"),
            revision: 1,
            permission: {
              status: "consented",
              canSendLive: true,
              canDeviceShare: true,
              reason: "Synthetic UI permission fixture",
            },
            history: [],
            binding: null,
          },
          refetch: vi.fn(),
        }
      : { data: provider },
  );
}

const shareDescriptor = Object.getOwnPropertyDescriptor(navigator, "share");
const clipboardDescriptor = Object.getOwnPropertyDescriptor(
  navigator,
  "clipboard",
);

function setCapability(key: "share" | "clipboard", value: unknown) {
  Object.defineProperty(navigator, key, { value, configurable: true });
}

beforeEach(() => {
  auth.user = { role: "owner", actualRole: "owner", previewRole: null };
  setCapability("share", undefined);
  setCapability("clipboard", undefined);
  queryWithProvider(undefined);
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

function composer(
  onSend = vi.fn(),
  defaultBody = "A synthetic quote is ready. https://works.example.test/q/example",
) {
  return render(
    <SmsComposeDialog
      open
      onOpenChange={vi.fn()}
      toNumber="(865) 555-0123"
      customerName="Test customer"
      defaultBody={defaultBody}
      onSend={onSend}
    />,
  );
}

it("shares a prepared message with the device without submitting it to Catalyst Works", async () => {
  const share = vi.fn().mockResolvedValue(undefined);
  const onSend = vi.fn();
  setCapability("share", share);
  composer(onSend, "Your synthetic order is ready.");

  expect(screen.getByRole("link", { name: "Open Messages" })).toHaveAttribute(
    "href",
    "sms:+18655550123",
  );
  fireEvent.click(screen.getByRole("button", { name: "Share from device" }));

  expect(await screen.findByRole("status")).toHaveTextContent(
    "Check the recipient there before sending",
  );
  expect(share).toHaveBeenCalledExactlyOnceWith({
    text: "Your synthetic order is ready.",
  });
  expect(onSend).not.toHaveBeenCalled();
  expect(
    screen.queryByRole("button", { name: "Send from company number" }),
  ).not.toBeInTheDocument();
  expect(toast).not.toHaveBeenCalled();
});

it("keeps the message available when sharing is cancelled or clipboard access is denied", async () => {
  const share = vi
    .fn()
    .mockRejectedValue(new DOMException("Cancelled", "AbortError"));
  const writeText = vi
    .fn()
    .mockRejectedValue(new DOMException("Denied", "NotAllowedError"));
  setCapability("share", share);
  setCapability("clipboard", { writeText });
  composer();

  fireEvent.click(screen.getByRole("button", { name: "Share from device" }));
  await waitFor(() =>
    expect(
      screen.getByRole("button", { name: "Share from device" }),
    ).toBeEnabled(),
  );
  expect(screen.queryByRole("status")).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "Copy message" }));
  expect(await screen.findByRole("status")).toHaveTextContent(
    "Copy the selected text",
  );
  const message = screen.getByRole<HTMLTextAreaElement>("textbox", {
    name: "Message",
  });
  expect(message).toHaveFocus();
  expect(message.selectionStart).toBe(0);
  expect(message.selectionEnd).toBe(message.value.length);
});

it("offers an addressed Messages link and copy when browser sharing is unavailable", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  setCapability("clipboard", { writeText });
  composer(undefined, "Quote link with punctuation ? # &");

  expect(
    screen.queryByRole("button", { name: "Share from device" }),
  ).not.toBeInTheDocument();
  fireEvent.change(screen.getByRole("textbox", { name: "To" }), {
    target: { value: "+18655550123?body=Injected" },
  });
  expect(
    screen.queryByRole("link", { name: "Open Messages" }),
  ).not.toBeInTheDocument();
  fireEvent.change(screen.getByRole("textbox", { name: "To" }), {
    target: { value: "+44 20 7946 0958" },
  });
  expect(screen.getByRole("link", { name: "Open Messages" })).toHaveAttribute(
    "href",
    "sms:+442079460958",
  );

  fireEvent.click(screen.getByRole("button", { name: "Copy message" }));
  expect(await screen.findByRole("status")).toHaveTextContent("Message copied");
  expect(writeText).toHaveBeenCalledExactlyOnceWith(
    "Quote link with punctuation ? # &",
  );
});

it("makes an enabled company test send an explicit action and retains an unconfirmed attempt", async () => {
  queryWithProvider({ serverSendAvailable: true, mode: "allowlist" });
  const onSend = vi.fn().mockResolvedValue({ status: "unknown" });
  composer(onSend, "Internal test");

  expect(
    screen.getByText("Only approved test numbers receive texts."),
  ).toBeVisible();
  expect(onSend).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Submit company test" }));
  await waitFor(() =>
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Submission unconfirmed" }),
    ),
  );
  expect(screen.getByRole("dialog", { name: "Compose text" })).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Submit company test" }));
  await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
  expect(onSend.mock.calls[0][0]).toMatchObject({
    to: "+18655550123",
    body: "Internal test",
    idempotencyKey: expect.any(String),
  });
  expect(onSend.mock.calls[0][0]).toEqual(onSend.mock.calls[1][0]);
});

it("does not surface provider delivery for device-only forms or capture mode", () => {
  queryWithProvider({ serverSendAvailable: true, mode: "capture" });
  const existing = composer();
  expect(
    screen.queryByRole("button", { name: "Send from company number" }),
  ).not.toBeInTheDocument();
  expect(
    screen.queryByRole("button", { name: "Submit company test" }),
  ).not.toBeInTheDocument();
  existing.unmount();

  queryWithProvider({ serverSendAvailable: true, mode: "live" });
  render(
    <SmsComposeDialog
      open
      onOpenChange={vi.fn()}
      toNumber="8655550123"
      defaultBody="Your portal is ready."
    />,
  );
  expect(
    screen.queryByRole("button", { name: "Send from company number" }),
  ).not.toBeInTheDocument();
  expect(useOperation).toHaveBeenCalledWith("/communications/sms/status", []);
});

it("captures a practice message without a live sender or recipient consent grant", async () => {
  useOperation.mockImplementation((path: string) => path.startsWith("/sms-preferences/")
    ? { data: undefined, refetch: vi.fn() }
    : { data: { serverSendAvailable: false, captureAvailable: true, mode: "capture" } });
  const onSend = vi.fn().mockResolvedValue({ status: "captured", providerMessageId: "demo:practice-message" });
  composer(onSend, "Fictional portal https://works.example.test/p/practice");
  expect(screen.queryByRole("button", { name: "Send from company number" })).toBeNull();
  expect(screen.getByText(/Nothing will be sent to the recipient/)).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Capture in Demo Outbox" }));
  await waitFor(() => expect(onSend).toHaveBeenCalledExactlyOnceWith({
    to: "+18655550123", body: "Fictional portal https://works.example.test/p/practice", customerName: "Test customer", idempotencyKey: expect.any(String), captureOnly: true,
  }));
  expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: "Captured in demo", description: "Saved in Demo Outbox. No text was sent." }));
});

it("keeps the same capture request after an interrupted response and blocks double submission", async () => {
  queryWithProvider({ serverSendAvailable: false, captureAvailable: true, mode: "capture" });
  let reject!: (error: Error) => void;
  const onSend = vi.fn().mockImplementationOnce(() => new Promise((_resolve, rejectRequest) => { reject = rejectRequest; })).mockResolvedValue({ status: "captured" });
  composer(onSend);
  const capture = screen.getByRole("button", { name: "Capture in Demo Outbox" });
  fireEvent.click(capture);
  fireEvent.click(capture);
  expect(onSend).toHaveBeenCalledTimes(1);
  reject(new Error("Connection interrupted"));
  await waitFor(() => expect(screen.getByRole("button", { name: "Capture in Demo Outbox" })).toBeEnabled());
  expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: "Text capture not confirmed" }));
  fireEvent.click(screen.getByRole("button", { name: "Capture in Demo Outbox" }));
  await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
  expect(onSend.mock.calls[0][0]).toEqual(onSend.mock.calls[1][0]);
});

it("does not offer capture when recovery or role policy disables it", () => {
  queryWithProvider({ serverSendAvailable: false, captureAvailable: false, mode: "capture" });
  composer();
  expect(screen.queryByRole("button", { name: "Capture in Demo Outbox" })).toBeNull();
});

it.each([
  [
    "capture",
    "Company texting is paused. Ask your administrator to enable SMS testing or delivery; device sharing is available.",
  ],
  [
    "allowlist",
    "Company texting needs at least one approved test number. Ask your administrator to set the SMS test list.",
  ],
  [
    "live",
    "Company texting needs provider setup and an approved sender. Device sharing is available.",
  ],
])(
  "explains gated company texting in %s mode while keeping device actions available",
  (mode, detail) => {
    queryWithProvider({ serverSendAvailable: false, mode, detail });
    const onSend = vi.fn();
    composer(onSend);
    expect(screen.getByText(detail)).toBeVisible();
    expect(screen.getByRole("link", { name: "Open Messages" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Copy message" })).toBeEnabled();
    expect(
      screen.queryByRole("button", { name: "Submit company test" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Send from company number" }),
    ).not.toBeInTheDocument();
    expect(onSend).not.toHaveBeenCalled();
  },
);

it("blocks provider sends and all prepared device shortcuts for a known company opt-out", () => {
  const share = vi.fn(),
    copy = vi.fn(),
    onSend = vi.fn();
  setCapability("share", share);
  setCapability("clipboard", { writeText: copy });
  useOperation.mockImplementation((path: string) =>
    path.startsWith("/sms-preferences/")
      ? {
          data: {
            to: "+18655550123",
            permission: {
              status: "suppressed",
              canSendLive: false,
              canDeviceShare: false,
              reason: "Recipient is opted out",
            },
          },
        }
      : { data: { serverSendAvailable: true, mode: "live" } },
  );
  composer(onSend);
  expect(screen.getByText("Recipient is opted out")).toBeVisible();
  expect(
    screen.getByRole("button", { name: "Share from device" }),
  ).toBeDisabled();
  expect(screen.getByRole("button", { name: "Copy message" })).toBeDisabled();
  expect(
    screen.queryByRole("link", { name: "Open Messages" }),
  ).not.toBeInTheDocument();
  expect(
    screen.queryByRole("button", { name: "Send from company number" }),
  ).not.toBeInTheDocument();
  expect(share).not.toHaveBeenCalled();
  expect(copy).not.toHaveBeenCalled();
  expect(onSend).not.toHaveBeenCalled();
});

it("refuses stale preference data for another recipient and unknown query results", () => {
  queryWithProvider({ serverSendAvailable: true, mode: "live" });
  composer();
  useOperation.mockImplementation((path: string) =>
    path.startsWith("/sms-preferences/")
      ? {
          data: {
            to: "+18655550123",
            permission: { canSendLive: true, canDeviceShare: true },
          },
          refetch: vi.fn(),
        }
      : { data: { serverSendAvailable: true, mode: "live" } },
  );
  fireEvent.change(screen.getByRole("textbox", { name: "To" }), {
    target: { value: "5005550007" },
  });
  expect(
    screen.queryByRole("link", { name: "Open Messages" }),
  ).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Copy message" })).toBeDisabled();
  expect(
    screen.queryByRole("button", { name: "Send from company number" }),
  ).not.toBeInTheDocument();
});

it.each(["isFetching", "isError"])(
  "does not use an earlier positive lookup while the recipient check has %s",
  (state) => {
    const onSend = vi.fn(),
      share = vi.fn(),
      copy = vi.fn();
    setCapability("share", share);
    setCapability("clipboard", { writeText: copy });
    useOperation.mockImplementation((path: string) =>
      path.startsWith("/sms-preferences/")
        ? {
            data: {
              to: "+18655550123",
              permission: { canSendLive: true, canDeviceShare: true },
            },
            [state]: true,
            refetch: vi.fn(),
          }
        : { data: { serverSendAvailable: true, mode: "live" } },
    );
    composer(onSend);
    expect(
      screen.getByRole("button", { name: "Share from device" }),
    ).toBeDisabled();
    expect(screen.getByRole("button", { name: "Copy message" })).toBeDisabled();
    expect(
      screen.queryByRole("link", { name: "Open Messages" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Send from company number" }),
    ).not.toBeInTheDocument();
    expect(share).not.toHaveBeenCalled();
    expect(copy).not.toHaveBeenCalled();
    expect(onSend).not.toHaveBeenCalled();
  },
);

it("keeps device sharing available for a checked recipient with no server-send evidence", async () => {
  const share = vi.fn().mockResolvedValue(undefined),
    onSend = vi.fn();
  setCapability("share", share);
  useOperation.mockImplementation((path: string) =>
    path.startsWith("/sms-preferences/")
      ? {
          data: {
            to: "+18655550123",
            permission: {
              status: "unknown",
              canSendLive: false,
              canDeviceShare: true,
              reason: "No owner-reviewed permission is recorded.",
            },
          },
          refetch: vi.fn(),
        }
      : { data: { serverSendAvailable: true, mode: "live" } },
  );
  composer(onSend, "Prepared operational message");
  fireEvent.click(screen.getByRole("button", { name: "Share from device" }));
  await waitFor(() =>
    expect(share).toHaveBeenCalledWith({
      text: "Prepared operational message",
    }),
  );
  expect(
    screen.queryByRole("button", { name: "Send from company number" }),
  ).not.toBeInTheDocument();
  expect(onSend).not.toHaveBeenCalled();
});

it("never offers a provider action during role preview even with an earlier live status", () => {
  auth.user = { role: "sales", actualRole: "owner", previewRole: "sales" };
  queryWithProvider({ serverSendAvailable: true, mode: "live" });
  const onSend = vi.fn();
  composer(onSend);
  expect(
    screen.getByText(
      "Company texts are not sent while role preview is active.",
    ),
  ).toBeVisible();
  expect(
    screen.queryByRole("button", { name: "Send from company number" }),
  ).not.toBeInTheDocument();
  expect(
    screen.queryByRole("button", { name: "Submit company test" }),
  ).not.toBeInTheDocument();
  expect(onSend).not.toHaveBeenCalled();
});
