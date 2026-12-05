import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Handoff, Plan } from "../contract/index.ts";
import { initDossier } from "./dossier.ts";
import type { Dossier } from "./dossier.ts";

/** Test-only helpers shared by the dossier tests and their child process. */
export const TASK_ID = "wedding-invite#142";

export const TASK_YAML = `task_id: "${TASK_ID}"
type: bugfix
title: Fix RSVP encoding
objective: Emoji names must survive the RSVP insert.
acceptance_criteria:
  - Emoji guest names are stored intact
verification:
  required: [V1, V2]
readiness: ready
`;

export const PLAN: Plan = {
  task_id: TASK_ID,
  definition_of_done: "Emoji names round-trip.",
  steps: [
    { id: "plan#1", title: "Reproduce", description: "Write a failing test." },
    { id: "plan#2", title: "Fix", description: "Use utf8mb4." },
    { id: "plan#3", title: "Edge", description: "255 character names." },
  ],
  ac_map: [{ ac_index: 1, verification: "e2e emoji test", step_ids: ["plan#1", "plan#2"] }],
};

export function makeHome(): string {
  return mkdtempSync(join(tmpdir(), "kiln-dossier-"));
}

export function makeDossier(taskYaml = TASK_YAML): { home: string; dossier: Dossier } {
  const home = makeHome();
  return { home, dossier: initDossier(home, "wedding-invite", taskYaml).dossier };
}

export function handoff(runId: string, over: Partial<Handoff> = {}): Handoff {
  return {
    task_id: TASK_ID,
    run_id: runId,
    stage: "implement",
    attempt: 1,
    agent: { runtime: "codex", model: "gpt-x" },
    status: "partial",
    summary: "did a thing",
    completed_steps: ["plan#1"],
    next_steps: ["plan#2: fix"],
    files_touched: ["src/a.ts"],
    decisions: [{ what: "use utf8mb4", why: "emoji" }],
    dead_ends: [{ tried: "client normalize", why_failed: "API path still fails" }],
    notes: ["shared validator"],
    open_questions: [],
    blocker: null,
    verify_ref: null,
    context_pointers: [],
    ...over,
  };
}
