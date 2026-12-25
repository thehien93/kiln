import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { LABELS_DIR, parseLabels } from "./labels.ts";
import type { Labels } from "./labels.ts";
import { outcomeOf } from "./outcome-of.ts";
import type { EvaluateResult } from "./outcome-of.ts";
import { buildCaseRepo } from "./repo.ts";
import type { CaseRepo } from "./repo.ts";
import { formatScore, scoreSet } from "./score.ts";
import type { Outcome, Score } from "./score.ts";

/** What the caller gets for one case: a repository of two commits, and the task. It never gets the label. */
export type CaseToEvaluate = CaseRepo & { id: string };
export type EvaluateCase = (c: CaseToEvaluate) => Promise<EvaluateResult>;

/**
 * Runs every case one after the other (each one starts containers) and scores the set. The evaluate function is
 * `evaluateHead` of #26 part B wrapped with the project's slot, image, key and brief; a throw is reported as "no verdict" with
 * its message, never as an accept or a reject.
 */
export async function runSet(labels: Labels, evaluate: EvaluateCase, tmp?: string): Promise<Score> {
  const outcomes: { id: string; outcome: Outcome }[] = [];
  for (const entry of labels.cases) {
    let outcome: Outcome;
    try {
      const repo = await buildCaseRepo(entry.id, tmp);
      outcome = outcomeOf(await evaluate({ id: entry.id, ...repo }), repo);
    } catch (e) {
      outcome = { kind: "no_verdict", reason: `evaluation failed: ${e instanceof Error ? e.message : "unknown error"}` };
    }
    outcomes.push({ id: entry.id, outcome });
  }
  return scoreSet(labels, outcomes);
}

export const RUN_USAGE = `usage: node engine/src/dryrun/run-set.ts --evaluator <module> [--labels <file>]
  <module> exports evaluateCase(c): Promise<EvaluateHeadResult>, where c = { id, dir, baseSha, headSha, taskYaml }.
  Exit codes: 0 criteria met with confirmed labels, 1 not met, 3 a case had no verdict, 4 met but the labels are only proposed, 2 bad usage.
`;

export async function main(argv: readonly string[], out: (s: string) => void): Promise<number> {
  const { values } = parseArgs({ args: [...argv], options: { evaluator: { type: "string" }, labels: { type: "string" } } });
  if (values.evaluator === undefined) {
    out(RUN_USAGE);
    return 2;
  }
  const labels = parseLabels(await readFile(values.labels === undefined ? join(LABELS_DIR, "labels.json") : resolve(values.labels), "utf8"));
  const mod = (await import(pathToFileURL(resolve(values.evaluator)).href)) as { evaluateCase?: EvaluateCase };
  if (typeof mod.evaluateCase !== "function") {
    out("the evaluator module does not export evaluateCase\n");
    return 2;
  }
  const score = await runSet(labels, mod.evaluateCase);
  out(`${formatScore(score)}\n`);
  if (score.criteria === "incomplete") return 3;
  if (score.criteria === "not_met") return 1;
  return score.provisional ? 4 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(process.argv.slice(2), (s) => process.stdout.write(s)).then(
    (code) => process.exit(code),
    (e: unknown) => {
      process.stderr.write(`dry-run: ${e instanceof Error ? e.message : "failed"}\n`);
      process.exit(2);
    },
  );
}
