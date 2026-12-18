import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SmsComposeDialog } from "./sms-compose-dialog";
import { webcrypto } from "node:crypto";

const { toast, useOperation, customFetch, auth } = vi.hoisted(() => ({
  toast: vi.fn(),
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
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast }) }));
vi.mock("@/lib/operations", () => ({ useOperation }));
vi.mock("@workspace/api-client-react", () => ({ customFetch }));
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
  sessionStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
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

const portalContext = { jobId: "fictional-job", url: "https://works.example.test/p/fictional-token" };
const portalMessage = `Follow your project here.\n\n${portalContext.url}`;
const portalProps = { onOpenChange: vi.fn(), toNumber: "(865) 555-0123", customerName: "Test customer", defaultBody: portalMessage, portalCapture: portalContext, onSend: vi.fn() };
function confirmedCapture(_url: string, options: { body: string }) {
  const payload = JSON.parse(options.body);
  return Promise.resolve({ id: "saved-draft", status: "captured", channel: "sms", direction: "outbound", customerKey: `job:${payload.jobId}`, fromAddress: "Demo Outbox", toAddress: payload.to, body: payload.body, providerMessageId: "demo:saved-draft" });
}

it("captures the exact portal draft without using company send and recovers the original uncertain request", async () => {
  queryWithProvider({ mode: "live", serverSendAvailable: true });
  customFetch.mockRejectedValueOnce(new Error("Connection interrupted")).mockImplementation(confirmedCapture);
  const view = render(<SmsComposeDialog {...portalProps} open />);
  const save = screen.getByRole("button", { name: "Save draft to Demo Outbox" });
  expect(screen.queryByRole("button", { name: "Send from company number" })).not.toBeInTheDocument();
  fireEvent.click(save);
  expect(await screen.findByText(/Retry to check the same draft/)).toBeVisible();
  expect(screen.getByRole("textbox", { name: "Message" })).toBeDisabled();
  view.rerender(<SmsComposeDialog {...portalProps} open={false} />);
  view.rerender(<SmsComposeDialog {...portalProps} open />);
  expect(screen.getByRole("textbox", { name: "Message" })).toHaveValue(portalMessage);
  fireEvent.click(screen.getByRole("button", { name: "Save draft to Demo Outbox" }));
  expect(await screen.findByText("Draft saved in Demo Outbox. No text was sent.")).toBeVisible();
  const [[endpoint, first], [, second]] = customFetch.mock.calls;
  expect(endpoint).toBe("/api/communications/sms/capture-portal");
  expect(JSON.parse(first.body)).toMatchObject({ jobId: portalContext.jobId, to: "+18655550123", body: portalMessage });
  expect(second.body).toBe(first.body);
  expect(screen.getByRole("button", { name: "Draft saved" })).toBeDisabled();
  expect(portalProps.onSend).not.toHaveBeenCalled();
});

it("retains only an opaque request key across remounts and recovers the identical portal draft", async () => {
  vi.stubGlobal("crypto", webcrypto);
  customFetch.mockRejectedValueOnce(new Error("Response lost")).mockImplementation(confirmedCapture);
  const view = render(<SmsComposeDialog {...portalProps} open />);
  fireEvent.click(screen.getByRole("button", { name: "Save draft to Demo Outbox" }));
  expect(await screen.findByText(/Retry to check the same draft/)).toBeVisible();
  expect(sessionStorage.length).toBe(1);
  const storedName = sessionStorage.key(0)!;
  expect(storedName).toMatch(/^works:portal-draft:[a-f0-9]{64}$/);
  expect(sessionStorage.getItem(storedName)).toMatch(/^[a-f0-9-]{36}$/);
  expect(JSON.stringify({ [storedName]: sessionStorage.getItem(storedName) })).not.toMatch(/fictional-token|Test customer|8655550123/);
  view.unmount();
  render(<SmsComposeDialog {...portalProps} open />);
  fireEvent.click(screen.getByRole("button", { name: "Save draft to Demo Outbox" }));
  expect(await screen.findByText("Draft saved in Demo Outbox. No text was sent.")).toBeVisible();
  expect(customFetch.mock.calls[1][1].body).toBe(customFetch.mock.calls[0][1].body);
});

it("allows an explicit recipient for a blank job phone but does not offer capture for a mismatched saved phone or missing link", async () => {
  customFetch.mockImplementation(confirmedCapture);
  const view = render(<SmsComposeDialog {...portalProps} open />);
  const to = screen.getByRole("textbox", { name: "To" });
  fireEvent.change(to, { target: { value: "+18655550101" } });
  expect(screen.getByRole("button", { name: "Save draft to Demo Outbox" })).toBeDisabled();
  expect(screen.getByText(/Use the saved job phone number/)).toBeVisible();
  view.rerender(<SmsComposeDialog {...portalProps} toNumber="" open />);
  fireEvent.change(screen.getByRole("textbox", { name: "To" }), { target: { value: "+18655550101" } });
  fireEvent.change(screen.getByRole("textbox", { name: "Message" }), { target: { value: "Wrong link" } });
  expect(screen.getByRole("button", { name: "Save draft to Demo Outbox" })).toBeDisabled();
  fireEvent.change(screen.getByRole("textbox", { name: "Message" }), { target: { value: portalMessage } });
  fireEvent.click(screen.getByRole("button", { name: "Save draft to Demo Outbox" }));
  expect(await screen.findByText("Draft saved in Demo Outbox. No text was sent.")).toBeVisible();
  expect(JSON.parse(customFetch.mock.calls[0][1].body).to).toBe("+18655550101");
});

it("does not save in role preview and keeps an unverified capture result held", async () => {
  auth.user.previewRole = "sales";
  const view = render(<SmsComposeDialog {...portalProps} open />);
  expect(screen.getByRole("button", { name: "Save draft to Demo Outbox" })).toBeDisabled();
  expect(screen.getByText(/Exit role preview before saving/)).toBeVisible();
  auth.user.previewRole = null;
  view.rerender(<SmsComposeDialog {...portalProps} open />);
  customFetch.mockResolvedValue({ status: "captured" });
  fireEvent.click(screen.getByRole("button", { name: "Save draft to Demo Outbox" }));
  expect(await screen.findByText(/Retry to check the same draft/)).toBeVisible();
  expect(screen.queryByText("Draft saved in Demo Outbox. No text was sent.")).not.toBeInTheDocument();
});

it("explains a held portal draft without discarding its original request or allowing edits", async () => {
  customFetch.mockRejectedValue({ status: 409 });
  render(<SmsComposeDialog {...portalProps} open />);
  fireEvent.click(screen.getByRole("button", { name: "Save draft to Demo Outbox" }));
  expect(await screen.findByText(/Refresh the job or review Demo Outbox/)).toBeVisible();
  expect(screen.getByRole("textbox", { name: "Message" })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Save draft to Demo Outbox" }));
  await waitFor(() => expect(customFetch).toHaveBeenCalledTimes(2));
  expect(customFetch.mock.calls[1][1].body).toBe(customFetch.mock.calls[0][1].body);
});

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

it("does not surface a company action for device-only forms or capture mode", () => {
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
