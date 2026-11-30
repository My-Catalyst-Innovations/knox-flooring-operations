export function proposalDepositError(input: { depositType: string; depositValue: number; estimatedPrice: number }): string | null {
  const { depositType, depositValue, estimatedPrice } = input;
  if (!Number.isFinite(estimatedPrice) || estimatedPrice < 0) return "The proposal total must be a non-negative amount.";
  if (!Number.isFinite(depositValue) || depositValue < 0) return "Deposit must be zero or greater.";
  if (depositType === "percent" && depositValue > 100) return "Deposit percentage must be between 0 and 100.";
  if (depositType === "amount" && Math.round(depositValue * 100) > Math.round(estimatedPrice * 100)) return "Deposit cannot exceed the proposal total.";
  if (!["none", "percent", "amount"].includes(depositType)) return "Choose a valid deposit type.";
  return null;
}
