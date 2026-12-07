import { useEffect, useState } from "react";
import { BookOpen } from "lucide-react";
import { customFetch } from "@workspace/api-client-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

type ResetCapabilities = {
  progressReset: { available: boolean; scope: "self"; entrypoint: "training_center" };
  restoration: { available: false; reason: string };
};

export function DemoSettings() {
  const [capabilities, setCapabilities] = useState<ResetCapabilities | null>(null);
  useEffect(() => {
    let current = true;
    void customFetch<ResetCapabilities>("/api/demo/reset/preview", { responseType: "json" })
      .then((value) => { if (current) setCapabilities(value); }).catch(() => undefined);
    return () => { current = false; };
  }, []);
  if (!capabilities?.progressReset.available) return null;
  return <Card>
    <CardHeader>
      <CardTitle>Practice training</CardTitle>
      <CardDescription>Manage your own training history in the Training Center.</CardDescription>
    </CardHeader>
    <CardContent className="space-y-4">
      <p className="text-sm">Use Reset my training to clear only your mission progress and training preferences. Other users, saved practice records and business data are preserved.</p>
      <Button variant="outline" data-training-launcher="true" onClick={() => window.dispatchEvent(new Event("knox:demo-center"))}>
        <BookOpen className="mr-2 h-4 w-4" />Open Training Center
      </Button>
      <p className="text-sm text-muted-foreground">{capabilities.restoration.reason}</p>
    </CardContent>
  </Card>;
}
