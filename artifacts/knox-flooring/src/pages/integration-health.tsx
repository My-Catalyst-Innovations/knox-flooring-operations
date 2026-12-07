import { Activity, Bot, CalendarDays, Calculator, Mail, RefreshCw, Volume2 } from "lucide-react";
import type { IntegrationHealthReport } from "@workspace/domain";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { DataBoundary, blocksLoadedData } from "@/components/layout/DataBoundary";
import { useOperation } from "@/lib/operations";

const icons: Record<string, typeof Activity> = { openai: Bot, tutorial_voice: Volume2, quickbooks: Activity, outlook: CalendarDays, calendar: CalendarDays, measure_square: Calculator, communications: Mail };
const styles: Record<string, string> = { Verified: "bg-emerald-500/15 text-emerald-700", Configured: "bg-blue-500/15 text-blue-700", Simulated: "bg-amber-500/15 text-amber-700", Disconnected: "bg-muted text-muted-foreground", Error: "bg-red-500/15 text-red-700", "Needs review": "bg-amber-500/15 text-amber-800" };
const time = (value: string) => Number.isFinite(Date.parse(value)) ? new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(value)) : "Unknown time";

export default function IntegrationHealth() {
  const query = useOperation<IntegrationHealthReport>("/integrations/health", ["owner", "operations"]);
  const report = query.data;
  const failedRefresh = query.isError && !blocksLoadedData(query);
  if (!query.allowed) return <p role="alert">Integration health is available to Owner and Operations.</p>;
  return <div className="mx-auto max-w-5xl space-y-6" data-training-id="integration-health">
    <div className="flex items-start justify-between gap-4"><h1 data-training-id="nav-integration-health" className="text-3xl font-bold">Integration Health</h1><Button variant="outline" onClick={() => void query.refetch()} disabled={query.isFetching}><RefreshCw className={`mr-2 h-4 w-4 ${query.isFetching ? "animate-spin" : ""}`} />Refresh status</Button></div>
    <DataBoundary query={query} name="integration health">
      {report && Array.isArray(report.integrations) ? <div className="space-y-6">
        <div className="rounded-lg border bg-muted/40 p-4 text-sm"><p>{report.evidenceNote}</p><p className="mt-2 font-medium">{failedRefresh ? "Saved result — refresh failed" : "Metadata loaded"}: <time dateTime={report.generatedAt}>{time(report.generatedAt)}</time></p></div>
        <div className="grid gap-4 md:grid-cols-2">{report.integrations.map(item => { const Icon = icons[item.key] || Activity; return <Card key={item.key} aria-label={item.name}>
          <CardHeader><div className="flex flex-wrap items-start justify-between gap-3"><CardTitle className="flex items-center gap-2 text-base"><Icon className="h-5 w-5 text-primary" />{item.name}</CardTitle><Badge className={failedRefresh ? "bg-muted text-muted-foreground" : styles[item.status]}>{failedRefresh ? `Saved: ${item.status}` : item.status}</Badge></div><p className="text-sm font-medium">Mode: {item.mode}</p><CardDescription>{item.detail}</CardDescription></CardHeader>
          <CardContent className="space-y-4"><dl className="space-y-3">{item.observations.map(observation => <div key={observation.label}><dt className="text-xs font-semibold text-muted-foreground">{observation.label}</dt><dd className="mt-1 text-sm">{observation.value}{observation.at && <time className="mt-1 block text-xs text-muted-foreground" dateTime={observation.at}>{time(observation.at)}</time>}</dd></div>)}</dl><div className="flex flex-wrap gap-3">{item.actions.map(action => <a key={action.href} href={action.href} className="text-sm font-medium text-primary underline underline-offset-4">{action.label}</a>)}</div></CardContent>
        </Card>; })}</div>
        <Card><CardHeader><CardTitle className="text-base">Current delivery and accounting controls</CardTitle><CardDescription>Each provider follows its own configuration. A demo workspace does not automatically simulate every external connection.</CardDescription></CardHeader><CardContent><dl className="grid gap-3 text-sm sm:grid-cols-2">{Object.entries({ "Workspace demo flag": report.controls.workspaceDemo ? "Enabled" : "Disabled", Email: report.controls.emailMode, SMS: report.controls.smsMode, QuickBooks: report.controls.quickbooksMode, "Outlook calendar": report.controls.outlookMode }).map(([label, value]) => <div key={label}><dt className="font-medium">{label}</dt><dd className="text-muted-foreground">{value}</dd></div>)}</dl></CardContent></Card>
      </div> : !query.isLoading && !query.isError ? <div role="alert" className="rounded-lg border p-4"><p>Integration status was unavailable in the response. Retry before relying on these results.</p><Button className="mt-3" variant="outline" onClick={() => void query.refetch()}>Retry</Button></div> : null}
    </DataBoundary>
  </div>;
}
