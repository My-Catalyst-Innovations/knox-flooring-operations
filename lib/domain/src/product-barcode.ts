export const productBarcodeMaxLength = 512;

export function productBarcodeError(value: string): string | undefined {
  if (value.trim().length > productBarcodeMaxLength ||
      /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(value)) {
    return `Enter a barcode of up to ${productBarcodeMaxLength} characters on one line.`;
  }
  return undefined;
}
