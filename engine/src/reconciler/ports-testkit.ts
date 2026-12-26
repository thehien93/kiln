import { createServer } from "node:http";
import { after } from "node:test";
import type { Server } from "node:http";
import { createGithubClient } from "../doctor/github.ts";
import { createGithubIssuesAdapter } from "../tracker/index.ts";
import type { TrackerAdapter } from "../tracker/index.ts";
import { commitFiles, initBare, tmp, cleanup } from "../git/test-helpers.ts";
import type { Files } from "../git/test-helpers.ts";
import { runGit } from "../git/index.ts";

// Helpers of the tests of the production ports (#168). Not a test.

export const ENGINE_LOGIN = "kiln-app[bot]";
/** Servers a test left open when an assertion failed before `stop`: closed when the file ends, so a red test ends the process instead of hanging it (L144). */
const open = new Set<Server>();
after(async () => { for (const s of open) { s.closeAllConnections(); s.close(); } });

/** `at`: when GitHub last changed the comment (what `since` compares). Default: long before any test's clock. */
export type Comment = { user: string; body: string; at?: string };
export type Fault = { status: number; body?: string };

/** A local GitHub that serves what the tickets port reads (issue, events, comments, permission, graphql) over real HTTP. */
export class FakeIssues {
  server!: Server;
  base = "";
  title = "Fix the form";
  body = "Body.\n\n## Acceptance criteria\n- it saves\n";
  state: "open" | "closed" = "open";
  closedBy: { login: string; type: string } | null = null;
  createdAt = "2026-01-01T00:00:00Z";
  author = { login: "alice", type: "User" };
  lastEditedAt: string | null = null;
  editor: { login: string; type: string } | null = null;
  permissions = new Map<string, string>([["alice", "write"]]);
  comments: Comment[] = [];
  events: object[] = [];
  /** Returns a fault for a request, or undefined to answer normally. */
  fault: ((method: string, path: string) => Fault | undefined) | undefined;
  log: string[] = [];
  /** GitHub's clock (ms). The engine's clock is the rig's; a test moves one against the other. */
  time: () => number = () => Date.now();
  /** What the `Date` header says: undefined, the real GitHub time; "none", no header; any other text is sent as it is. */
  dateHeader: string | undefined;
  /** Holds the answer to a list of comments, so two processes are inside the search together. */
  listDelayMs = 0;

  async start(): Promise<this> {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const u = new URL(req.url ?? "/", "http://x");
        const method = req.method ?? "GET";
        this.log.push(`${method} ${u.pathname}${u.search}`);
        const f = this.fault?.(method, u.pathname + u.search);
        if (f !== undefined) { res.writeHead(f.status); res.end(f.body ?? ""); return; }
        const out = this.route(method, u, Buffer.concat(chunks).toString("utf8"));
        const delay = method === "GET" && u.pathname.endsWith("/comments") && u.searchParams.get("per_page") === "100" ? this.listDelayMs : 0;
        setTimeout(() => {
          if (this.dateHeader === "none") res.sendDate = false;
          else res.setHeader("Date", this.dateHeader ?? new Date(this.time()).toUTCString());
          res.writeHead(out.status, { "content-type": "application/json", ...(out.link === undefined ? {} : { link: out.link }) });
          res.end(JSON.stringify(out.body));
        }, delay);
      });
    });
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.server.unref();
    open.add(this.server);
    this.base = `http://127.0.0.1:${(this.server.address() as { port: number }).port}`;
    return this;
  }

  stop(): Promise<void> {
    open.delete(this.server);
    this.server.closeAllConnections();
    return new Promise((r) => this.server.close(() => r()));
  }

  posts(): string[] { return this.log.filter((l) => l.startsWith("POST /repos/")); }

  private route(method: string, u: URL, raw: string): { status: number; body: unknown; link?: string } {
    const p = u.pathname;
    const page = Number(u.searchParams.get("page") ?? "1");
    const per = Number(u.searchParams.get("per_page") ?? "30");
    if (method === "GET" && /^\/repos\/acme\/app\/issues\/1$/.test(p)) {
      return { status: 200, body: {
        number: 1, html_url: "https://github.com/acme/app/issues/1", title: this.title, body: this.body, state: this.state, state_reason: this.state === "closed" ? "completed" : null,
        closed_at: this.state === "closed" ? "2026-02-01T00:00:00Z" : null, closed_by: this.closedBy, updated_at: "2026-01-01T00:00:00Z", labels: [{ name: "kiln:ready" }],
      } };
    }
    // Like GitHub: a list of more than one page says where it ends (`rel="last"`).
    const linkOf = (total: number): string | undefined => (total > per ? `<${this.base}${p}?page=2>; rel="next", <${this.base}${p}?page=${Math.ceil(total / per)}>; rel="last"` : undefined);
    if (method === "GET" && p === "/repos/acme/app/issues/1/events") {
      const link = linkOf(this.events.length);
      return { status: 200, body: this.events.slice((page - 1) * per, page * per), ...(link === undefined ? {} : { link }) };
    }
    if (method === "GET" && p === "/repos/acme/app/issues/1/comments") {
      const since = u.searchParams.get("since");
      const list = since === null ? this.comments : this.comments.filter((c) => (c.at ?? "2020-01-01T00:00:00.000Z") >= since);
      const link = linkOf(list.length);
      return { status: 200, body: list.slice((page - 1) * per, page * per).map((c) => ({ id: this.comments.indexOf(c) + 1, body: c.body, user: { login: c.user } })), ...(link === undefined ? {} : { link }) };
    }
    if (method === "POST" && p === "/repos/acme/app/issues/1/comments") {
      this.comments.push({ user: ENGINE_LOGIN, body: (JSON.parse(raw) as { body: string }).body, at: new Date(this.time()).toISOString() });
      return { status: 201, body: { id: this.comments.length, created_at: "2026-03-01T00:00:00Z" } };
    }
    if (method === "POST" && p === "/graphql") {
      return { status: 200, body: { data: { repository: { issue: { createdAt: this.createdAt, lastEditedAt: this.lastEditedAt, author: { login: this.author.login, __typename: this.author.type }, editor: this.editor === null ? null : { login: this.editor.login, __typename: this.editor.type } } } } } };
    }
    const perm = /^\/repos\/acme\/app\/collaborators\/([^/]+)\/permission$/.exec(p);
    if (method === "GET" && perm !== null) {
      const v = this.permissions.get(decodeURIComponent(perm[1]!));
      return v === undefined ? { status: 404, body: { message: "Not Found" } } : { status: 200, body: { permission: v } };
    }
    return { status: 404, body: { message: "Not Found" } };
  }

  adapter(): TrackerAdapter { return adapterFor(this.base); }
}

/** A bare repo with `main`, built with `commit-tree` (identity set by `-c`). */
export class Repo {
  dir = "";
  tip = "";
  async init(dir?: string): Promise<this> {
    this.dir = dir ?? (await tmp());
    await initBare(this.dir);
    return this;
  }
  /** One commit on top of `parent` (default: the tip) and the branch moves to it. */
  async commit(message: string, files: Files, opts: { parent?: string | null; branch?: string } = {}): Promise<string> {
    const parent = opts.parent === undefined ? (this.tip === "" ? undefined : this.tip) : (opts.parent ?? undefined);
    const sha = await commitFiles(this.dir, files, { ...(parent === undefined ? {} : { parent }), message, branch: opts.branch ?? "main", date: `2026-01-${String(10 + this.n++).padStart(2, "0")}T00:00:00Z` });
    if ((opts.branch ?? "main") === "main") this.tip = sha;
    return sha;
  }
  /** A commit with the same tree as the tip and a message of any size, given on stdin (an argument is limited by the OS). */
  async commitMessage(message: string): Promise<string> {
    const tree = (await runGit(["rev-parse", `${this.tip}^{tree}`], { gitDir: this.dir })).stdout.toString().trim();
    const r = await runGit(["-c", "user.name=t", "-c", "user.email=t@example.com", "commit-tree", tree, "-p", this.tip, "-F", "-"], { gitDir: this.dir, input: message, env: { GIT_AUTHOR_DATE: `2026-02-${String(10 + this.n++).padStart(2, "0")}T00:00:00Z`, GIT_COMMITTER_DATE: "2026-02-01T00:00:00Z" } });
    const sha = r.stdout.toString().trim();
    await runGit(["update-ref", "refs/heads/main", sha], { gitDir: this.dir });
    this.tip = sha;
    return sha;
  }
  private n = 0;
  async forcePoint(branch: string, sha: string): Promise<void> {
    await runGit(["update-ref", `refs/heads/${branch}`, sha], { gitDir: this.dir });
    if (branch === "main") this.tip = sha;
  }
  done(): Promise<void> { return cleanup(this.dir); }
}

/** The tracker adapter of the engine, talking to a fake GitHub at `base` over real HTTP. */
export function adapterFor(base: string): TrackerAdapter {
  const client = createGithubClient({ token: "t".repeat(40), userAgent: "kiln-test", timeoutMs: 5000, fetch: (url, init) => fetch(String(url).replace("https://api.github.com", base), init) });
  return createGithubIssuesAdapter({
    api: client, owner: "acme", repo: "app", readyLabels: ["kiln:ready"], states: { claimed: "kiln:running", review: "kiln:review", blocked: "kiln:blocked" }, engineLogin: ENGINE_LOGIN,
  });
}
