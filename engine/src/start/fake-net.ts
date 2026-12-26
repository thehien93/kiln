// The outer edge of the process tests: GitHub and the model as `fetch`, with their state in files so it outlives a SIGKILL.
// Not a test and not production code. The engine under test is the real `kiln start`; only the network behind its `fetch` is fake.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type FakeIssue = { number: number; title: string; body: string; labels: string[]; state: "open" | "closed"; author: string; comments: { id: number; user: string; body: string; at: string }[]; events: { event: string; label?: string; at: string }[] };
export type FakePull = { number: number; branch: string; sha: string; title: string; draft: boolean; author: string };
export type FakePrComment = { id: number; user: string; body: string };
export type FakeNetReview = { id: number; pr: number; user: string; state: string; body: string; at: string; comments: { id: number; user: string; path: string; line: number | null; body: string }[] };
export type NetState = { issues: FakeIssue[]; nextId: number; pulls?: FakePull[]; reviews?: FakeNetReview[]; prComments?: Record<string, FakePrComment[]> };
export type NetOptions = {
  dir: string;
  repo: string;
  /** Called with `METHOD path` before a request is answered (a test kills the process here). */
  onRequest?: (line: string) => void;
  /** Called after a request changed the state and before its answer is returned (a test kills the process between a write and its record). */
  afterRoute?: (line: string) => void;
  /** The branches GitHub holds, by name: the head the engine pushed. */
  branches?: Readonly<Record<string, string>>;
  /** The head of a branch read when it is asked (the bare repository the engine really pushed to), in place of `branches`. */
  headOf?: (branch: string) => string | undefined;
  /** The model's answer to each readiness question. */
  verdict?: () => string;
};
const T0 = "2026-12-01T10:00:00Z";
const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const issueBody = (i: FakeIssue): Record<string, unknown> => ({ number: i.number, html_url: `https://github.com/acme/site/issues/${i.number}`, title: i.title, body: i.body, state: i.state, state_reason: null, closed_at: null, updated_at: T0, labels: i.labels.map((name) => ({ name })) });

export function readNet(dir: string): NetState {
  const f = join(dir, "net.json");
  return existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as NetState) : { issues: [], nextId: 1 };
}
const save = (dir: string, s: NetState): void => writeFileSync(join(dir, "net.json"), JSON.stringify(s));
export const netLog = (dir: string): string[] => (existsSync(join(dir, "net.log")) ? readFileSync(join(dir, "net.log"), "utf8").split("\n").filter(Boolean) : []);

/** `fetch` for the engine: api.github.com and api.anthropic.com, nothing else (anything else fails the request). */
export function fakeNet(o: NetOptions): typeof fetch {
  const base = `/repos/${o.repo}`;
  return async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const path = `${url.pathname}${url.search}`;
    appendFileSync(join(o.dir, "net.log"), `${method} ${url.host}${path}\n`);
    o.onRequest?.(`${method} ${path}`);
    if (url.host === "api.anthropic.com") {
      return json(200, { stop_reason: "end_turn", content: [{ type: "text", text: (o.verdict ?? (() => JSON.stringify({ verdict: "ready", questions: [] })))() }], usage: { input_tokens: 100, output_tokens: 20 } });
    }
    if (url.host !== "api.github.com") return json(502, { message: `unexpected host ${url.host}` });
    const st = readNet(o.dir);
    const body = init?.body === undefined ? undefined : (JSON.parse(String(init.body)) as Record<string, unknown>);
    const out = route(o, st, method, url, body);
    save(o.dir, st);
    o.afterRoute?.(`${method} ${path}`);
    return out;
  };
}

function route(o: NetOptions, st: NetState, method: string, url: URL, body: Record<string, unknown> | undefined): Response {
  const base = `/repos/${o.repo}`;
  const p = url.pathname;
  const issueAt = (n: string): FakeIssue | undefined => st.issues.find((i) => String(i.number) === n);
  if (method === "POST" && /^\/app\/installations\/\d+\/access_tokens$/.test(p)) {
    return json(201, { token: `ghs_${"a1B2c3D4e5".repeat(4)}`, expires_at: new Date(Date.now() + 3_600_000).toISOString(), repository_selection: "selected", repositories: [{ full_name: o.repo }], permissions: (body?.["permissions"] as object | undefined) ?? {} });
  }
  if (method === "POST" && p === "/graphql") {
    const n = Number((body?.["variables"] as { number?: number } | undefined)?.number);
    const i = issueAt(String(n));
    if (i === undefined) return json(200, { data: { repository: { issue: null } } });
    return json(200, { data: { repository: { issue: { createdAt: T0, lastEditedAt: null, author: { login: i.author, __typename: "User" }, editor: null } } } });
  }
  if (method === "GET" && p === `${base}/issues`) {
    const want = (url.searchParams.get("labels") ?? "").split(",").filter(Boolean);
    return json(200, st.issues.filter((i) => i.state === "open" && want.every((l) => i.labels.includes(l))).map(issueBody));
  }
  const m = new RegExp(`^${base}/issues/(\\d+)(/[a-z/%:.A-Z0-9_-]*)?$`).exec(p);
  if (m !== null && (st.pulls ?? []).some((x) => String(x.number) === m[1])) return prCommentRoute(st, m[1]!, m[2] ?? "", method, body);
  if (m !== null) return issueRoute(st, issueAt(m[1]!), method, m[2] ?? "", body);
  if (method === "GET" && /\/collaborators\/[^/]+\/permission$/.test(p)) {
    const who = decodeURIComponent(p.split("/").at(-2) ?? "");
    return who === "ghost" ? json(404, { message: "Not Found" }) : json(200, { permission: who === "maint" ? "write" : "read" });
  }
  const rv = reviewRoute(st, base, p, method, url, body);
  if (rv !== undefined) return rv;
  const pulls = (st.pulls ??= []);
  const pullJson = (x: FakePull): Record<string, unknown> => ({
    number: x.number, node_id: `PR_${x.number}`, html_url: `https://github.com/${o.repo}/pull/${x.number}`, state: "open", draft: x.draft, merged_at: null, merge_commit_sha: null,
    user: { login: x.author }, head: { ref: x.branch, sha: x.sha, repo: { full_name: o.repo } }, base: { ref: "main", repo: { full_name: o.repo } },
  });
  if (method === "GET" && p === `${base}/pulls`) {
    const head = (url.searchParams.get("head") ?? "").split(":")[1] ?? "";
    return json(200, pulls.filter((x) => x.branch === head).map(pullJson));
  }
  if (method === "POST" && p === `${base}/pulls`) {
    const branch = String(body?.["head"] ?? "");
    const made: FakePull = { number: st.nextId++, branch, sha: o.headOf?.(branch) ?? o.branches?.[branch] ?? "0".repeat(40), title: String(body?.["title"] ?? ""), draft: body?.["draft"] === true, author: "kiln-app[bot]" };
    pulls.push(made);
    return json(201, pullJson(made));
  }
  const one = new RegExp(`^${base}/pulls/(\\d+)$`).exec(p);
  if (method === "GET" && one !== null) {
    const x = pulls.find((q) => String(q.number) === one[1]);
    return x === undefined ? json(404, { message: "Not Found" }) : json(200, pullJson(x));
  }
  if (method === "GET" && p.startsWith(`${base}/git/ref/heads/`)) {
    const branchName = decodeURIComponent(p.slice(`${base}/git/ref/heads/`.length));
    const sha = o.headOf?.(branchName) ?? o.branches?.[branchName];
    return sha === undefined ? json(404, { message: "Not Found" }) : json(200, { ref: "refs/heads/x", object: { sha, type: "commit" } });
  }
  return json(404, { message: `fake GitHub: no route for ${method} ${p}` });
}

/** The comments of a pull request (an issue comment on its number): the engine's reply is posted here. */
function prCommentRoute(st: NetState, pr: string, rest: string, method: string, body: Record<string, unknown> | undefined): Response {
  const all = ((st.prComments ??= {})[pr] ??= []);
  if (rest !== "/comments") return json(404, { message: `fake GitHub: no route for ${method} pull ${pr}${rest}` });
  if (method === "GET") return json(200, all.map((c) => ({ id: c.id, body: c.body, user: { login: c.user }, created_at: T0 })));
  const c = { id: st.nextId++, user: "kiln-app[bot]", body: String(body?.["body"] ?? "") };
  all.push(c);
  return json(201, { id: c.id, created_at: T0, body: c.body, user: { login: c.user } });
}

/** `GET /pulls/{n}/reviews` and `/reviews/{id}/comments`, paged like GitHub. */
function reviewRoute(st: NetState, base: string, p: string, method: string, url: URL, _body: Record<string, unknown> | undefined): Response | undefined {
  if (method !== "GET") return undefined;
  const page = Number(url.searchParams.get("page") ?? "1");
  const slice = <T>(xs: T[]): T[] => xs.slice((page - 1) * 100, page * 100);
  const list = new RegExp(`^${base}/pulls/(\\d+)/reviews$`).exec(p);
  if (list !== null) return json(200, slice((st.reviews ?? []).filter((r) => String(r.pr) === list[1]).map((r) => ({ id: r.id, user: { login: r.user, type: "User" }, state: r.state, body: r.body, submitted_at: r.at }))));
  const one = new RegExp(`^${base}/pulls/(\\d+)/reviews/(\\d+)/comments$`).exec(p);
  if (one === null) return undefined;
  const r = (st.reviews ?? []).find((x) => String(x.pr) === one[1] && String(x.id) === one[2]);
  return json(200, slice((r?.comments ?? []).map((c) => ({ id: c.id, user: { login: c.user }, path: c.path, line: c.line, body: c.body }))));
}

function issueRoute(st: NetState, i: FakeIssue | undefined, method: string, rest: string, body: Record<string, unknown> | undefined): Response {
  if (i === undefined) return json(404, { message: "Not Found" });
  if (rest === "" && method === "GET") return json(200, issueBody(i));
  if (rest === "" && method === "PATCH") { if (body?.["state"] === "closed") i.state = "closed"; return json(200, issueBody(i)); }
  if (rest === "/events" && method === "GET") return json(200, i.events.map((e) => ({ event: e.event, created_at: e.at, actor: { login: "maint", type: "User" }, ...(e.label === undefined ? {} : { label: { name: e.label } }) })));
  if (rest === "/comments" && method === "GET") return json(200, i.comments.map((c) => ({ id: c.id, body: c.body, user: { login: c.user }, created_at: c.at })));
  if (rest === "/comments" && method === "POST") {
    const c = { id: st.nextId++, user: "kiln-app[bot]", body: String(body?.["body"] ?? ""), at: new Date().toISOString() };
    i.comments.push(c);
    return json(201, { id: c.id, created_at: c.at, body: c.body, user: { login: c.user } });
  }
  if (rest === "/labels" && method === "POST") {
    for (const l of (body?.["labels"] as string[] | undefined) ?? []) if (!i.labels.includes(l)) { i.labels.push(l); i.events.push({ event: "labeled", label: l, at: new Date().toISOString() }); }
    return json(200, i.labels.map((name) => ({ name })));
  }
  const del = /^\/labels\/(.+)$/.exec(rest);
  if (del !== null && method === "DELETE") {
    const name = decodeURIComponent(del[1]!);
    if (!i.labels.includes(name)) return json(404, { message: "Label does not exist" });
    i.labels = i.labels.filter((l) => l !== name);
    return json(200, i.labels.map((n) => ({ name: n })));
  }
  return json(404, { message: `fake GitHub: no route for ${method} issue ${i.number}${rest}` });
}

/** A ticket as a person left it: opened by `maint`, labelled ready by `maint` before anything else happened. */
export function ticket(number: number, title: string, labels: string[] = ["kiln:ready"]): FakeIssue {
  return { number, title, body: `${title}.\n\n## Acceptance criteria\n- Given a guest, When the form is saved, Then the name is kept.\n- Given an existing guest, When the name is read back, Then it is shown.`, labels, state: "open", author: "maint", comments: [], events: labels.map((l) => ({ event: "labeled", label: l, at: "2026-12-01T10:00:01Z" })) };
}
export function seedNet(dir: string, issues: FakeIssue[]): void {
  save(dir, { issues, nextId: 1000 });
}

/** A review that a person left on the pull request `pr` (the number the engine will give it): written before the engine starts, so no process races the file. */
export function seedReview(dir: string, review: FakeNetReview): void {
  const st = readNet(dir);
  save(dir, { ...st, reviews: [...(st.reviews ?? []), review] });
}
