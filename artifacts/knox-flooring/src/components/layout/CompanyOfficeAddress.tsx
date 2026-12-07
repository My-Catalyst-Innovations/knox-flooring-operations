/** The office address already included in customer-document company metadata. */
export function CompanyOfficeAddress({ address }: { address?: string | null }) {
  if (!address?.trim()) return null;
  return (
    <address
      aria-label="Company office address"
      style={{ whiteSpace: "pre-line", overflowWrap: "anywhere", fontStyle: "normal" }}
    >
      {address}
    </address>
  );
}
