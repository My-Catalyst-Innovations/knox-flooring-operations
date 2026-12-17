import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CameraScanButton } from "./CameraScanButton";

const fixture = vi.hoisted(() => ({ decode: vi.fn(), stop: vi.fn() }));
vi.mock("@zxing/browser", () => ({ BrowserMultiFormatReader: class { decodeFromConstraints = fixture.decode; } }));
beforeEach(() => {
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: vi.fn() } });
  fixture.decode.mockResolvedValue({ stop: fixture.stop });
});
afterEach(() => { cleanup(); vi.resetAllMocks(); });

it("opens the camera on request and keeps the decoded barcode pending explicit confirmation", async () => {
  const scan = vi.fn();
  render(<CameraScanButton onScan={scan} />);
  expect(fixture.decode).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Scan with camera" }));
  await waitFor(() => expect(fixture.decode).toHaveBeenCalledOnce());
  expect(fixture.decode.mock.calls[0][0]).toMatchObject({ audio: false, video: { facingMode: { ideal: "environment" } } });
  const decoded = fixture.decode.mock.calls[0][2];
  act(() => {
    for (let reading = 0; reading < 3; reading++) {
      decoded({ getText: () => "000001" }, undefined, { stop: fixture.stop });
    }
    decoded({ getText: () => "DUPLICATE" }, undefined, { stop: fixture.stop });
  });
  const use = await screen.findByRole("button", { name: "Use barcode" });
  expect(scan).not.toHaveBeenCalled();
  expect(screen.getByText("000001")).toBeVisible();
  fireEvent.click(use);
  expect(scan).toHaveBeenCalledExactlyOnceWith("000001");
  expect(fixture.stop).toHaveBeenCalled();
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
});

it("stops a permission request that finishes after the dialog was closed", async () => {
  let ready!: (value: { stop: typeof fixture.stop }) => void;
  fixture.decode.mockReturnValue(new Promise(resolve => { ready = resolve; }));
  const scan = vi.fn();
  render(<CameraScanButton onScan={scan} />);
  fireEvent.click(screen.getByRole("button", { name: "Scan with camera" }));
  await waitFor(() => expect(fixture.decode).toHaveBeenCalledOnce());
  const decoded = fixture.decode.mock.calls[0][2];
  fireEvent.click(screen.getByRole("button", { name: "Cancel scan" }));
  await act(async () => { ready({ stop: fixture.stop }); });
  expect(fixture.stop).toHaveBeenCalled();
  act(() => decoded({ getText: () => "LATE" }, undefined, { stop: fixture.stop }));
  expect(scan).not.toHaveBeenCalled();
});

it("keeps manual entry available when camera permission is denied", async () => {
  fixture.decode.mockRejectedValue(new DOMException("No permission", "NotAllowedError"));
  const scan = vi.fn();
  render(<CameraScanButton onScan={scan} />);
  fireEvent.click(screen.getByRole("button", { name: "Scan with camera" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Camera access was not allowed");
  expect(scan).not.toHaveBeenCalled();
});

it("does not submit invalid or oversized barcode content", async () => {
  const scan = vi.fn();
  render(<CameraScanButton onScan={scan} maxLength={10} />);
  fireEvent.click(screen.getByRole("button", { name: "Scan with camera" }));
  await waitFor(() => expect(fixture.decode).toHaveBeenCalledOnce());
  const decoded = fixture.decode.mock.calls[0][2];
  act(() => decoded({ getText: () => "ABC\nDEF" }, undefined, { stop: fixture.stop }));
  expect(screen.getByRole("alert")).toBeVisible();
  expect(scan).not.toHaveBeenCalled();
  act(() => decoded({ getText: () => "TOO-LONG-BARCODE" }, undefined, { stop: fixture.stop }));
  expect(scan).not.toHaveBeenCalled();
});

it("shows positioning feedback and waits when the detected barcode falls outside the guide", async () => {
  const scan = vi.fn();
  render(<CameraScanButton onScan={scan} />);
  fireEvent.click(screen.getByRole("button", { name: "Scan with camera" }));
  await waitFor(() => expect(fixture.decode).toHaveBeenCalledOnce());

  const video = screen.getByLabelText("Barcode camera preview");
  Object.defineProperties(video, {
    videoWidth: { value: 1280 },
    videoHeight: { value: 720 },
  });
  fireEvent.loadedMetadata(video);
  const decode = fixture.decode.mock.calls[0][2];
  const scanAt = (y: number) => decode({
    getText: () => "0051222611",
    getResultPoints: () => [320, 960].map(x => ({ getX: () => x, getY: () => y })),
  }, undefined, { stop: fixture.stop });

  act(() => { scanAt(50); scanAt(50); scanAt(50); });
  expect(screen.getByText(/Barcode spotted outside the guide/)).toBeVisible();
  expect(screen.queryByRole("button", { name: "Use barcode" })).not.toBeInTheDocument();

  act(() => { scanAt(360); scanAt(360); scanAt(360); });
  expect(await screen.findByRole("button", { name: "Use barcode" })).toBeVisible();
  expect(scan).not.toHaveBeenCalled();
});

it("fits the guide to a portrait stream and follows camera rotation without restarting the scanner", async () => {
  const scan = vi.fn();
  render(<CameraScanButton onScan={scan} />);
  fireEvent.click(screen.getByRole("button", { name: "Scan with camera" }));
  await waitFor(() => expect(fixture.decode).toHaveBeenCalledOnce());

  const video = screen.getByLabelText("Barcode camera preview");
  const frame = video.parentElement!;
  const setDimensions = (width: number, height: number) => Object.defineProperties(video, {
    videoWidth: { value: width, configurable: true },
    videoHeight: { value: height, configurable: true },
  });
  const decode = fixture.decode.mock.calls[0][2];
  const scanAt = (x: number, y: number) => decode({
    getText: () => "0001234567890",
    getResultPoints: () => [x, x + 20].map(point => ({ getX: () => point, getY: () => y })),
  }, undefined, { stop: fixture.stop });

  expect(frame.querySelector("[aria-hidden]")).toBeNull();
  setDimensions(720, 1280);
  fireEvent.loadedMetadata(video);
  expect(Number.parseFloat(frame.style.aspectRatio)).toBe(720 / 1280);
  const guide = frame.querySelector<HTMLElement>("[aria-hidden=true]")!;
  expect(guide.style.insetInline).toBe("8%");
  expect(guide.style.insetBlock).toBe("27%");

  act(() => { scanAt(36, 640); scanAt(36, 640); scanAt(36, 640); });
  expect(screen.getByText(/Barcode spotted outside the guide/)).toBeVisible();
  expect(guide).toHaveClass("border-white");

  setDimensions(1280, 720);
  fireEvent(video, new Event("resize"));
  expect(Number.parseFloat(frame.style.aspectRatio)).toBe(1280 / 720);
  expect(fixture.decode).toHaveBeenCalledOnce();

  act(() => scanAt(640, 360));
  expect(guide).toHaveClass("border-emerald-400");
  act(() => { scanAt(640, 360); scanAt(640, 360); });
  const confirm = await screen.findByRole("button", { name: "Use barcode" });
  expect(frame).not.toBeVisible();
  expect(scan).not.toHaveBeenCalled();
  fireEvent.click(confirm);
  expect(scan).toHaveBeenCalledExactlyOnceWith("0001234567890");
});
