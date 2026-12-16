import { CameraScanButton, type CameraLabelMatch } from "./CameraScanButton";

export function PieceCameraScanButton({ onScan, disabled, validateCode }: {
  onScan: (code: string) => void;
  disabled?: boolean;
  validateCode: (code: string, signal: AbortSignal) => CameraLabelMatch | Promise<CameraLabelMatch>;
}) {
  return <CameraScanButton
    onScan={onScan}
    disabled={disabled}
    validateCode={validateCode}
    format="code128"
    maxLength={100}
    dialogTitle="Scan a piece label"
    confirmationLabel="Open piece"
  />;
}
