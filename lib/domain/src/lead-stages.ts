export function leadStageSettingsError(stages: string[]): string | null {
  if (!stages.length || stages.length > 30) return "Provide between 1 and 30 open pipeline stages.";
  if (stages.some(stage => !stage.trim() || stage.trim().length > 80)) return "Every stage needs a name between 1 and 80 characters.";
  const normalized = stages.map(stage => stage.trim().toLowerCase());
  if (normalized.includes("won") || normalized.includes("lost")) return "Won and Lost are reserved and remain available automatically.";
  if (new Set(normalized).size !== stages.length) return "Pipeline stage names must be unique.";
  return null;
}
