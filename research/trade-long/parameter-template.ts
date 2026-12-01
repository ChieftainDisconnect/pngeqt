// Shared parameter-template machinery for the bounded parameter-search hook
// and the robustness parameter probes. The hook renders the template and
// records the selected values; the robustness suite re-renders the template
// with perturbed values to test parameter stability.

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

export interface ParameterSpec {
  templateTs: string;
  parameters: Array<{
    name: string;
    values: Array<string | number | boolean>;
  }>;
}

export function loadParameterSpec(cwd: string): ParameterSpec | null {
  const specPath = path.join(cwd, "research/trade-long/parameter-search.json");
  if (!existsSync(specPath)) return null;
  const raw = JSON.parse(readFileSync(specPath, "utf8")) as unknown;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const templateTs = (raw as { templateTs?: unknown }).templateTs;
  const parameters = (raw as { parameters?: unknown }).parameters;
  if (typeof templateTs !== "string" || !Array.isArray(parameters)) return null;
  const parsed = parameters
    .filter((item): item is Record<string, unknown> => !!item && typeof item === "object")
    .filter((item) => typeof item.name === "string" && Array.isArray(item.values))
    .map((item) => ({
      name: item.name as string,
      values: item.values as Array<string | number | boolean>,
    }));
  if (parsed.length === 0) return null;
  return { templateTs, parameters: parsed };
}

export function loadSelectedParameters(
  cwd: string,
): Record<string, string | number | boolean> | null {
  const sidecar = path.join(cwd, ".autoresearch/trade-long/selected-parameters.json");
  if (!existsSync(sidecar)) return null;
  const raw = JSON.parse(readFileSync(sidecar, "utf8")) as unknown;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const values = (raw as { values?: unknown }).values ?? raw;
  if (!values || typeof values !== "object" || Array.isArray(values)) return null;
  return values as Record<string, string | number | boolean>;
}

// Rendering accepts nested JSON even though parameter-search grids use scalars.
type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

export function renderTemplate(
  template: string,
  values: Record<string, JsonValue>,
): string {
  let output = template;
  for (const [name, value] of Object.entries(values)) {
    output = output
      .replaceAll(`{{${name}}}`, String(value))
      .replaceAll(`{{json:${name}}}`, JSON.stringify(value))
      .replaceAll(`__PARAM_${name}__`, String(value));
  }
  return output;
}
