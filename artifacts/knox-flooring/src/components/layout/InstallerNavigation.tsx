import { useState } from "react";
import { Link, useLocation } from "wouter";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/contexts/auth";
import { DemoCenter } from "@/components/demo/DemoCenter";

/** Installer navigation intentionally never imports the global workspace store. */
export function InstallerNavigation() {
  const [location] = useLocation();
  const { user, logout, switchPersona } = useAuth();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function act(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "Your account action could not be completed.",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="space-y-2 print:hidden">
      <nav
        aria-label="Installer navigation"
        className="flex flex-wrap items-center justify-between gap-3"
      >
        <div className="flex flex-wrap items-center gap-2">
          <Button asChild variant={location === "/work-guides" ? "secondary" : "outline"}>
            <Link href="/work-guides" aria-current={location === "/work-guides" ? "page" : undefined}>My work</Link>
          </Button>
          <Button asChild variant={location === "/profile" ? "secondary" : "ghost"}>
            <Link href="/profile" aria-current={location === "/profile" ? "page" : undefined}>My profile</Link>
          </Button>
          <Button data-training-launcher="true" variant="outline" onClick={() => window.dispatchEvent(new Event("knox:demo-center"))}>
            Training
          </Button>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm">
            {user?.previewRole
              ? "Previewing installer"
              : `Signed in as ${user?.name ?? "team member"}`}
          </span>
          {user?.actualRole === "owner" && user.previewRole === "installer" && (
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => void act(() => switchPersona(null))}
            >
              Exit role preview
            </Button>
          )}
          <Button
            variant="ghost"
            disabled={busy}
            onClick={() => void act(logout)}
          >
            Sign out
          </Button>
        </div>
      </nav>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <DemoCenter />
    </div>
  );
}
