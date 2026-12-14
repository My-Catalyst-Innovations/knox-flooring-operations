import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BarcodeFormat, DecodeHintType } from "@zxing/library";
import { CameraScanButton } from "./CameraScanButton";

const fixture = vi.hoisted(() => ({ decode: vi.fn(), stop: vi.fn(), construct: vi.fn() }));
vi.mock("@zxing/browser", () => ({ BrowserMultiFormatReader: class {
  constructor(...args: unknown[]) { fixture.construct(...args); }
  decodeFromConstraints = fixture.decode;
} }));
beforeEach(() => {
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: vi.fn() } });
  fixture.decode.mockResolvedValue({ stop: fixture.stop });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.resetAllMocks(); });
async function openCamera() {
  fireEvent.click(screen.getByRole("button", { name: "Scan with camera" }));
  await waitFor(() => expect(fixture.decode).toHaveBeenCalled());
  return fixture.decode.mock.calls.at(-1)![2];
}
function read(decoded: (...args: any[]) => void, code: string, format = BarcodeFormat.CODE_128, times = 3) {
  act(() => { for (let i = 0; i < times; i++) decoded({ getText: () => code, getBarcodeFormat: () => format }, undefined, { stop: fixture.stop }); });
}

it("requests a rear camera only after a click, confirms stable Code128 readings, and waits for the user's choice", async () => {
  const scan = vi.fn();
  const verify = vi.fn().mockResolvedValue({ title: "CUT-01", description: "120 sq ft · Main warehouse" });
  render(<CameraScanButton onScan={scan} barcodeFormat="code128" validateCode={verify} confirmLabel="Open piece" />);
  expect(fixture.decode).not.toHaveBeenCalled();
  const decoded = await openCamera();
  expect(fixture.decode.mock.calls[0][0]).toEqual({ audio: false, video: {
    facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 },
  } });
  const [hints, options] = fixture.construct.mock.calls[0];
  expect(hints.get(DecodeHintType.POSSIBLE_FORMATS)).toEqual([BarcodeFormat.CODE_128]);
  expect(options.delayBetweenScanSuccess).toBe(200);
  expect(screen.getByText(/no shutter button/)).toBeVisible();
  read(decoded, "PIECE:CUT-01", BarcodeFormat.CODE_128, 2);
  expect(verify).not.toHaveBeenCalled();
  expect(screen.getByText(/2 of 3 readings/)).toBeVisible();
  read(decoded, "PIECE:CUT-01", BarcodeFormat.CODE_128, 1);
  expect(await screen.findByText("Ready to use: CUT-01")).toBeVisible();
  expect(verify).toHaveBeenCalledExactlyOnceWith("PIECE:CUT-01", expect.any(AbortSignal));
  expect(scan).not.toHaveBeenCalled();
  expect(screen.getByText(/120 sq ft/)).toBeVisible();
  expect(fixture.stop).toHaveBeenCalled();
  read(decoded, "WRONG-LATE");
  fireEvent.click(screen.getByRole("button", { name: "Open piece" }));
  expect(scan).toHaveBeenCalledExactlyOnceWith("PIECE:CUT-01");
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});

it("refuses numeric EAN misclassification on a Code128 piece/location screen", async () => {
  const scan = vi.fn(), verify = vi.fn();
  render(<CameraScanButton onScan={scan} barcodeFormat="code128" validateCode={verify} />);
  read(await openCamera(), "9286081668433", BarcodeFormat.EAN_13);
  expect(screen.getByRole("alert")).toHaveTextContent("not a supported label");
  expect(verify).not.toHaveBeenCalled();
  expect(scan).not.toHaveBeenCalled();
  expect(screen.getByRole("dialog")).toBeVisible();
});

it("keeps real product barcode formats available when the product validator accepts them", async () => {
  const scan = vi.fn(), verify = vi.fn().mockResolvedValue({ title: "Manufacturer product" });
  render(<CameraScanButton onScan={scan} validateCode={verify} />);
  read(await openCamera(), "0001234567895", BarcodeFormat.EAN_13);
  await screen.findByText("Ready to use: Manufacturer product");
  expect(fixture.construct.mock.calls[0][0].has(DecodeHintType.POSSIBLE_FORMATS)).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "Use label" }));
  expect(scan).toHaveBeenCalledWith("0001234567895");
});

it("requires a fresh stable run when the detected code changes", async () => {
  const verify = vi.fn().mockResolvedValue({ title: "Correct label" });
  render(<CameraScanButton onScan={vi.fn()} validateCode={verify} />);
  const decoded = await openCamera();
  read(decoded, "FIRST", BarcodeFormat.CODE_128, 2);
  read(decoded, "SECOND", BarcodeFormat.CODE_128, 1);
  read(decoded, "FIRST", BarcodeFormat.CODE_128, 2);
  expect(verify).not.toHaveBeenCalled();
  read(decoded, "FIRST", BarcodeFormat.CODE_128, 1);
  await screen.findByText("Ready to use: Correct label");
  expect(verify).toHaveBeenCalledTimes(1);
});

it("does not close or change search for an unknown label, and retries the same label only on request", async () => {
  const scan = vi.fn(), verify = vi.fn().mockRejectedValueOnce(new Error("No piece matches this label.")).mockResolvedValue({ title: "Retried piece" });
  render(<CameraScanButton onScan={scan} validateCode={verify} />);
  const decoded = await openCamera();
  read(decoded, "PIECE:CUT-01");
  expect(await screen.findByRole("alert")).toHaveTextContent("No piece matches");
  read(decoded, "PIECE:CUT-01");
  expect(verify).toHaveBeenCalledTimes(1);
  expect(scan).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(fixture.decode).toHaveBeenCalledTimes(2));
  read(fixture.decode.mock.calls[1][2], "PIECE:CUT-01");
  expect(await screen.findByText("Ready to use: Retried piece")).toBeVisible();
});

it("cancels a record lookup and ignores its late completion after closing", async () => {
  let finish!: (value: { title: string }) => void;
  const verify = vi.fn().mockReturnValue(new Promise(resolve => { finish = resolve; }));
  const scan = vi.fn();
  render(<CameraScanButton onScan={scan} validateCode={verify} />);
  read(await openCamera(), "PIECE:CUT-01");
  expect(screen.getByText("Checking label…")).toBeVisible();
  const signal = verify.mock.calls[0][1] as AbortSignal;
  fireEvent.click(screen.getByRole("button", { name: "Cancel scan" }));
  expect(signal.aborted).toBe(true);
  await act(async () => { finish({ title: "Late piece" }); });
  expect(scan).not.toHaveBeenCalled();
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});

it("bounds a stalled match lookup and keeps retry/manual recovery available", async () => {
  const verify = vi.fn().mockReturnValue(new Promise(() => {}));
  const scan = vi.fn();
  render(<CameraScanButton onScan={scan} validateCode={verify} />);
  const decoded = await openCamera();
  vi.useFakeTimers();
  read(decoded, "PIECE:CUT-01");
  await act(async () => { await vi.advanceTimersByTimeAsync(8000); });
  expect(screen.getByRole("alert")).toHaveTextContent("took too long");
  expect(verify.mock.calls[0][1].aborted).toBe(true);
  expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled();
  expect(scan).not.toHaveBeenCalled();
});

it("stops a permission request that finishes after the dialog closes", async () => {
  let ready!: (value: { stop: typeof fixture.stop }) => void;
  fixture.decode.mockReturnValue(new Promise(resolve => { ready = resolve; }));
  const scan = vi.fn();
  render(<CameraScanButton onScan={scan} />);
  const decoded = await openCamera();
  fireEvent.click(screen.getByRole("button", { name: "Cancel scan" }));
  await act(async () => { ready({ stop: fixture.stop }); });
  expect(fixture.stop).toHaveBeenCalled();
  read(decoded, "LATE");
  expect(scan).not.toHaveBeenCalled();
});

it("keeps manual entry available when camera permission is denied", async () => {
  fixture.decode.mockRejectedValue(new DOMException("No permission", "NotAllowedError"));
  const scan = vi.fn();
  render(<CameraScanButton onScan={scan} />);
  await openCamera();
  expect(await screen.findByRole("alert")).toHaveTextContent("Camera access was not allowed");
  expect(screen.getByRole("button", { name: "Cancel scan" })).toBeEnabled();
  expect(scan).not.toHaveBeenCalled();
});

it("does not start a reader when no camera API exists", async () => {
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: undefined });
  render(<CameraScanButton onScan={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "Scan with camera" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Camera scanning is unavailable");
  expect(fixture.decode).not.toHaveBeenCalled();
});

it("does not verify invalid control content or oversized values", async () => {
  const scan = vi.fn(), verify = vi.fn();
  render(<CameraScanButton onScan={scan} validateCode={verify} maxLength={10} />);
  const decoded = await openCamera();
  read(decoded, "ABC\nDEF");
  read(decoded, "TOO-LONG-BARCODE");
  expect(screen.getByRole("alert")).toBeVisible();
  expect(verify).not.toHaveBeenCalled();
  expect(scan).not.toHaveBeenCalled();
});

it("uses the latest parent callback without restarting the camera", async () => {
  const old = vi.fn(), latest = vi.fn();
  const { rerender } = render(<CameraScanButton onScan={old} />);
  const decoded = await openCamera();
  rerender(<CameraScanButton onScan={latest} />);
  expect(fixture.decode).toHaveBeenCalledTimes(1);
  read(decoded, "LABEL-1");
  fireEvent.click(await screen.findByRole("button", { name: "Use label" }));
  expect(old).not.toHaveBeenCalled();
  expect(latest).toHaveBeenCalledExactlyOnceWith("LABEL-1");
});

it("stops the stream on cancel and prevents use if the parent becomes disabled", async () => {
  const scan = vi.fn(), trackStop = vi.fn();
  const { rerender } = render(<CameraScanButton onScan={scan} />);
  await openCamera();
  const video = screen.getByLabelText("Barcode camera preview") as HTMLVideoElement;
  video.srcObject = { getTracks: () => [{ stop: trackStop }] } as unknown as MediaStream;
  rerender(<CameraScanButton onScan={scan} disabled />);
  expect(trackStop).toHaveBeenCalled();
  expect(scan).not.toHaveBeenCalled();
});
it("offers positioning and manual-entry help when no barcode is recognized", async () => {
  vi.useFakeTimers();
  render(<CameraScanButton onScan={vi.fn()} />);
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Scan with camera" }));
    await vi.dynamicImportSettled();
  });
  expect(fixture.decode).toHaveBeenCalledTimes(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(8000); });
  expect(screen.getByText(/Move the camera farther back/)).toBeVisible();
  expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled();
  expect(screen.getByRole("button", { name: "Cancel scan" })).toBeEnabled();
});