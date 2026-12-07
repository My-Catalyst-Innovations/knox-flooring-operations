export type IntegrationHealthStatus = "Verified" | "Configured" | "Simulated" | "Disconnected" | "Error" | "Needs review";
export interface IntegrationHealthItem {
  key: string;
  name: string;
  status: IntegrationHealthStatus;
  mode: string;
  detail: string;
  observations: { label: string; value: string; at?: string | null }[];
  actions: { label: string; href: string }[];
}
export interface IntegrationHealthReport {
  generatedAt: string;
  evidenceNote: string;
  controls: { workspaceDemo: boolean; emailMode: string; smsMode: string; quickbooksMode: string; outlookMode: string };
  integrations: IntegrationHealthItem[];
}
