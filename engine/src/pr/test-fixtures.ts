import { createGithubClient } from "../doctor/github.ts";
import { createPrClient } from "./client.ts";
import type { PrClient } from "./client.ts";

export const TOKEN = `ghs_${"a1B2c3D4e5".repeat(4)}`;
export const REPO = "acme/app";
export const BASE = "main";
export const ENGINE = "kiln[bot]";
export const sha = (n: number): string => n.toString(16).padStart(40, "0");

export type FakePr = {
  number: number;
  state: "open" | "closed";
  draft: boolean;
  mergedAt: string | null;
  mergeSha: string | null;
  mergedBy: string | null;
  author: string | null;
  headRef: string;
  headSha: string;
  headRepo: string | null;
  baseRepo: string;
  baseRef: string;
};

export type FakeReview = {
  id: number; pr: number; user: string | null; type?: "User" | "Bot"; association?: string; state: string; body: string; submittedAt: string;
  comments: { id: number; user: string; path: string; line: number | null; body: string }[];
};

/** What a failing network does to a write: `lose-answer` applies it and then drops the answer. */
export type Fault = "lose-answer" | "fail-before" | "http-502" | "garbage-201";

/** An in-memory GitHub for the endpoints the pr module uses. It records every request as `METHOD path`. */
export class FakeGithub {
  prs: FakePr[] = [];
  log: string[] = [];
  branches = new Map<string, string>();
  comments: { number: number; body: string; author?: string }[] = [];
  nextCreateFault: Fault | undefined;
  /** Reviews of the PRs, in the order GitHub lists them. */
  reviews: FakeReview[] = [];
  /** `GET /collaborators/{login}/permission`: the role of each login; "fail" answers 500; a login that is not here is 404. */
  roles = new Map<string, "admin" | "maintain" | "write" | "triage" | "read" | "fail">();
  /** The head a PR gets when it is created, instead of the branch head: a push that lands right at the create. */
  createHeadSha: string | undefined;
  /** When true the list answers with every PR whatever `head` says, like a server that ignored the filter. */
  ignoreHeadFilter = true;
  /** Hold the list answer until released: lets a test put two calls side by side. */
  gate: Promise<void> | undefined;
  /** Runs once, after the next list answer was built: another process acting between our list and our create. */
  afterNextList: (() => void) | undefined;
  private n = 100;

  addPr(p: Partial<FakePr> & { headRef: string }): FakePr {
    const pr: FakePr = {
      number: ++this.n, state: "open", draft: true, mergedAt: null, mergeSha: null, mergedBy: null, author: ENGINE, headSha: sha(1),
      headRepo: REPO, baseRepo: REPO, baseRef: BASE, ...p,
    };
    this.prs.push(pr);
    return pr;
  }

  private json(o: unknown, status = 200, headers: Record<string, string> = {}): Response {
    return new Response(JSON.stringify(o), { status, headers });
  }

  /** A page of a list, with the `Link` header GitHub adds when there is more than one page. */
  private paged<T>(all: T[], u: URL): Response {
    const page = Number(u.searchParams.get("page") ?? "1");
    const last = Math.max(1, Math.ceil(all.length / 100));
    const link: Record<string, string> = last > 1 ? { link: `<https://api.github.com${u.pathname}?per_page=100&page=2>; rel="next", <https://api.github.com${u.pathname}?per_page=100&page=${last}>; rel="last"` } : {};
    return this.json(all.slice((page - 1) * 100, page * 100), 200, link);
  }

  private wireReview(r: FakeReview): unknown {
    return { id: r.id, ...(r.user === null ? {} : { user: { login: r.user, type: r.type ?? "User" } }), author_association: r.association ?? "NONE", state: r.state, body: r.body, submitted_at: r.submittedAt };
  }

  private wire(p: FakePr): unknown {
    return {
      number: p.number, node_id: `PR_${p.number}`, html_url: `https://github.com/${REPO}/pull/${p.number}`, state: p.state, draft: p.draft,
      merged_at: p.mergedAt, merge_commit_sha: p.mergeSha, ...(p.author === null ? {} : { user: { login: p.author } }), ...(p.mergedBy === null ? {} : { merged_by: { login: p.mergedBy } }),
      head: { ref: p.headRef, sha: p.headSha, repo: p.headRepo === null ? null : { full_name: p.headRepo } },
      base: { ref: p.baseRef, repo: { full_name: p.baseRepo } },
    };
  }

  fetch: typeof fetch = async (url, init) => {
    const u = new URL(String(url));
    const method = init?.method ?? "GET";
    this.log.push(`${method} ${u.pathname}${u.search}`);
    const path = u.pathname;
    if (method === "GET" && path === `/repos/${REPO}/pulls`) {
      if (this.gate !== undefined) await this.gate;
      const head = u.searchParams.get("head") ?? "";
      const list = this.prs.filter((p) => this.ignoreHeadFilter || `${p.headRepo?.split("/")[0]}:${p.headRef}` === head);
      const answer = this.json(list.map((p) => this.wire(p)));
      const hook = this.afterNextList;
      this.afterNextList = undefined;
      hook?.();
      return answer;
    }
    if (method === "POST" && path === `/repos/${REPO}/pulls`) return this.create(JSON.parse(String(init?.body)) as Record<string, string>);
    const one = /^\/repos\/acme\/app\/pulls\/(\d+)$/.exec(path);
    const pr = one === null ? undefined : this.prs.find((p) => p.number === Number(one[1]));
    if (one !== null && pr === undefined) return this.json({}, 404);
    if (pr !== undefined && method === "GET") return this.json(this.wire(pr));
    if (pr !== undefined && method === "PATCH") {
      pr.state = "closed";
      return this.json(this.wire(pr));
    }
    const rev = /^\/repos\/acme\/app\/pulls\/(\d+)\/reviews$/.exec(path);
    if (rev !== null && method === "GET") {
      return this.paged(this.reviews.filter((r) => r.pr === Number(rev[1])).map((r) => this.wireReview(r)), u);
    }
    const one1 = /^\/repos\/acme\/app\/pulls\/(\d+)\/reviews\/(\d+)$/.exec(path);
    if (one1 !== null && method === "GET") {
      const r = this.reviews.find((x) => x.pr === Number(one1[1]) && x.id === Number(one1[2]));
      return r === undefined ? this.json({}, 404) : this.json(this.wireReview(r));
    }
    const rc = /^\/repos\/acme\/app\/pulls\/(\d+)\/reviews\/(\d+)\/comments$/.exec(path);
    if (rc !== null && method === "GET") {
      const page = Number(u.searchParams.get("page") ?? "1");
      const r = this.reviews.find((x) => x.pr === Number(rc[1]) && x.id === Number(rc[2]));
      const all = (r?.comments ?? []).map((c) => ({ id: c.id, user: { login: c.user }, path: c.path, line: c.line, body: c.body }));
      return this.json(all.slice((page - 1) * 100, page * 100));
    }
    const perm = /^\/repos\/acme\/app\/collaborators\/([^/]+)\/permission$/.exec(path);
    if (perm !== null && method === "GET") {
      const role = this.roles.get(decodeURIComponent(perm[1] as string));
      if (role === undefined) return this.json({ message: "Not Found" }, 404);
      if (role === "fail") return this.json({}, 500);
      return this.json({ permission: role === "maintain" ? "write" : role === "triage" ? "read" : role, role_name: role });
    }
    const com = /^\/repos\/acme\/app\/issues\/(\d+)\/comments$/.exec(path);
    const list = /^\/repos\/acme\/app\/issues\/(\d+)\/comments$/.exec(path);
    if (list !== null && method === "GET") {
      const all = this.comments.filter((c) => c.number === Number(list[1])).map((c) => ({ user: { login: c.author ?? ENGINE }, body: c.body }));
      return this.paged(all, u);
    }
    if (com !== null && method === "POST") {
      this.comments.push({ number: Number(com[1]), body: (JSON.parse(String(init?.body)) as { body: string }).body });
      return this.json({ id: 1 }, 201);
    }
    if (path === "/graphql" && method === "POST") {
      const id = (JSON.parse(String(init?.body)) as { variables: { id: string } }).variables.id;
      const target = this.prs.find((p) => `PR_${p.number}` === id);
      if (target) target.draft = false;
      return this.json({ data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } } });
    }
    const ref = /^\/repos\/acme\/app\/git\/ref\/heads\/(.+)$/.exec(path);
    if (ref !== null && method === "GET") {
      const head = this.branches.get(decodeURIComponent(ref[1] as string));
      return head === undefined ? this.json({}, 404) : this.json({ object: { sha: head } });
    }
    return this.json({}, 404);
  };

  private create(req: Record<string, string>): Response {
    const fault = this.nextCreateFault;
    this.nextCreateFault = undefined;
    if (fault === "fail-before") throw new TypeError(`connect failed ${TOKEN}`);
    if (fault === "http-502") return this.json({}, 502);
    const dup = this.prs.find((p) => p.state === "open" && p.headRef === req["head"] && p.headRepo === REPO && p.baseRef === req["base"]);
    if (dup !== undefined) return this.json({ message: "A pull request already exists" }, 422);
    const pr = this.addPr({ headRef: req["head"] as string, baseRef: req["base"] as string, draft: true, headSha: this.createHeadSha ?? this.branches.get(req["head"] as string) ?? sha(1) });
    if (fault === "lose-answer") throw new TypeError("socket hang up");
    if (fault === "garbage-201") return new Response("not json", { status: 201 });
    return this.json(this.wire(pr), 201);
  }

  client(): PrClient {
    return createPrClient({ github: createGithubClient({ token: TOKEN, fetch: this.fetch, userAgent: "kiln-pr" }), repo: REPO, engineLogins: [ENGINE], baseBranch: BASE });
  }

  posts(): string[] {
    return this.log.filter((l) => l.startsWith("POST /repos/acme/app/pulls"));
  }
}
