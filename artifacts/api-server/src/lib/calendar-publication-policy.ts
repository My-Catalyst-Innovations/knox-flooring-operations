import { workspaceEnvironment } from "@workspace/db/workspace";
import { DomainError } from "./operations-rules";

export const CALENDAR_PUBLICATION_BLOCKED = "Calendar publishing is disabled in practice and evaluation workspaces. Local schedules remain saved; no event was sent.";

/** Calendar provider access requires an explicitly production-mode workspace. */
export function calendarPublicationAllowed(env = workspaceEnvironment()) {
  return env.DEMO_MODE === "false" && env.DEMO_ACCESS_ENABLED !== "true";
}

export function assertCalendarPublicationAllowed() {
  if (!calendarPublicationAllowed()) throw new DomainError(409, CALENDAR_PUBLICATION_BLOCKED);
}
