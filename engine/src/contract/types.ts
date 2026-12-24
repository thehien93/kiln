export type Runtime = "claude" | "codex";
export type VerifyTier = "V1" | "V2" | "V3" | "V4" | "V5";
export type TrustMode = "supervised" | "auto";
export type TaskType = "feature" | "bugfix" | "test-only" | "dep-patch" | "refactor" | "docs" | "chore";

export type AgentSpec = { runtime: Runtime; model: string };

export type Project = {
  kiln: 1;
  id: string;
  repo: { path: string; remote?: string; base_branch: string };
  tracker?: {
    kind: string;
    query?: Record<string, unknown>;
    states?: Record<string, string>;
    secret_ref?: string;
  };
  commands: {
    setup?: string;
    setup_install: string;
    setup_generate: string;
    start?: string;
    healthcheck?: string;
    verify: string;
    stop?: string;
  };
  workspace?: {
    ports?: Record<string, number>;
    required_checks?: string[];
    writable_paths?: string[];
    dependency_paths?: string[];
    services?: string[];
    /** Packages whose build scripts may run after the install (spec 7.4 step 1), read at base. See `rebuild.ts`. */
    rebuild?: { manager: "pnpm" | "npm"; packages: string[] };
  };
  agents: { implement: AgentSpec; evaluate?: AgentSpec; plan?: AgentSpec };
  risk?: { high?: string[]; medium?: string[]; max_low_diff_lines?: number };
  limits?: {
    max_attempts?: number;
    max_runs?: number;
    max_infra_retries?: number;
    stage_timeout_min?: number;
    run_budget_usd?: number;
    task_budget_usd?: number;
    daily_budget_usd?: number;
    budget_time_zone?: string;
    max_concurrency?: number;
    max_merge_laps?: number;
    setup_infra_retries?: number;
  };
  trust?: { default?: TrustMode; by_type?: Partial<Record<TaskType, TrustMode>> };
  knowledge?: { index?: string };
};

export type Task = {
  task_id: string;
  type: TaskType;
  title: string;
  objective: string;
  acceptance_criteria: string[];
  constraints?: string[];
  verification: { required: VerifyTier[] };
  depends_on?: string[];
  source?: { tracker: string; url?: string; fetched_at?: string };
  readiness: "ready" | "needs-clarification";
};

export type PlanStep = { id: string; title: string; description: string };

export type Plan = {
  task_id: string;
  definition_of_done: string;
  steps: PlanStep[];
  ac_map: { ac_index: number; verification: string; step_ids: string[] }[];
};

export type Handoff = {
  task_id: string;
  run_id: string;
  stage: "plan" | "implement" | "evaluate" | "rebase";
  attempt: number;
  agent: AgentSpec;
  status: "done" | "partial" | "blocked" | "replan";
  summary: string;
  completed_steps: string[];
  next_steps: string[];
  files_touched: string[];
  decisions: { what: string; why: string }[];
  dead_ends: { tried: string; why_failed: string }[];
  notes: string[];
  open_questions: string[];
  blocker: string | null;
  verify_ref: string | null;
  context_pointers: string[];
};

export type VerifyResult = {
  passed: boolean;
  tiers: { tier: VerifyTier; status: "pass" | "fail" | "skipped"; summary?: string; duration_ms?: number }[];
};

export type Verdict = {
  task_id: string;
  head_sha: string;
  agent: AgentSpec;
  decision: "accept" | "reject";
  criteria: { functional: "pass" | "fail"; scope: "pass" | "fail"; tests: "pass" | "fail"; code_quality: "pass" | "fail" };
  acceptance_criteria: { ac_index: number; status: "pass" | "fail"; evidence: string }[];
  findings: {
    criterion: "functional" | "scope" | "tests" | "code_quality" | "relaxation";
    severity: "critical" | "major" | "minor";
    file: string | null;
    line: number | null;
    description: string;
    repro: string;
  }[];
};
