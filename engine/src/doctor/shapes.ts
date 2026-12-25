// Every answer from GitHub is untrusted: each reader below checks the shape it needs, bounds every list, and returns
// undefined for anything else. A caller reads undefined as "not proved", never as "fine".

const MAX_ITEMS = 1000;
const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const REPO_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;

function rec(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

/** `GET /repos/{o}/{r}/branches/{b}`: the sha of the branch head. */
export function readBranchSha(body: unknown): string | undefined {
  const sha = rec(rec(body)?.["commit"])?.["sha"];
  return typeof sha === "string" && SHA_RE.test(sha) ? sha : undefined;
}

/** `GET /repos/{o}/{r}/commits/{sha}/check-runs`: the names of the runs seen (at most 1000 are kept). */
export function readCheckRuns(body: unknown): string[] | undefined {
  const o = rec(body);
  const runs = o?.["check_runs"];
  const total = o?.["total_count"];
  if (!Array.isArray(runs) || runs.length > MAX_ITEMS || typeof total !== "number" || !Number.isInteger(total) || total < 0) return undefined;
  const names: string[] = [];
  for (const r of runs) {
    const name = rec(r)?.["name"];
    if (typeof name !== "string") return undefined;
    names.push(name);
  }
  return names;
}

/** `GET /installation/repositories`: the `full_name` of every repository the installation reaches. */
export function readInstallationRepos(body: unknown): string[] | undefined {
  const repos = rec(body)?.["repositories"];
  if (!Array.isArray(repos) || repos.length > MAX_ITEMS) return undefined;
  const out: string[] = [];
  for (const r of repos) {
    const name = rec(r)?.["full_name"];
    if (typeof name !== "string" || !REPO_RE.test(name)) return undefined;
    out.push(name);
  }
  return out;
}

/** `GET .../protection/required_status_checks`: the contexts branch protection requires. */
export function readProtectionContexts(body: unknown): string[] | undefined {
  const o = rec(body);
  const contexts = o?.["contexts"];
  const checks = o?.["checks"];
  const out: string[] = [];
  if (contexts !== undefined) {
    if (!Array.isArray(contexts) || contexts.length > MAX_ITEMS || contexts.some((c) => typeof c !== "string")) return undefined;
    out.push(...(contexts as string[]));
  }
  if (checks !== undefined) {
    if (!Array.isArray(checks) || checks.length > MAX_ITEMS) return undefined;
    for (const c of checks) {
      const ctx = rec(c)?.["context"];
      if (typeof ctx !== "string") return undefined;
      out.push(ctx);
    }
  }
  return o === undefined ? undefined : [...new Set(out)];
}

export type ContentEntry = { name: string; type: string };

/** `GET /repos/{o}/{r}/contents/{dir}`: one directory listing. */
export function readContentsList(body: unknown): ContentEntry[] | undefined {
  if (!Array.isArray(body) || body.length > MAX_ITEMS) return undefined;
  const out: ContentEntry[] = [];
  for (const e of body) {
    const o = rec(e);
    if (typeof o?.["name"] !== "string" || typeof o["type"] !== "string") return undefined;
    out.push({ name: o["name"], type: o["type"] });
  }
  return out;
}

/** `GET /repos/{o}/{r}/contents/{file}`: the bytes of a file. The caller limits the size. */
export function readContentsFile(body: unknown): Buffer | undefined {
  const o = rec(body);
  if (o?.["type"] !== "file" || o["encoding"] !== "base64" || typeof o["content"] !== "string") return undefined;
  const b64 = o["content"].replace(/\n/g, "");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) return undefined;
  return Buffer.from(b64, "base64");
}

export type TreeItem = { path: string; kind: "file" | "symlink" | "submodule"; oid: string };

/** `GET /repos/{o}/{r}/git/trees/{sha}?recursive=1`: the files of a commit. `truncated` means GitHub cut the list: the caller must not use it. */
export function readTree(body: unknown): { items: TreeItem[]; truncated: boolean } | undefined {
  const o = rec(body);
  const tree = o?.["tree"];
  if (!Array.isArray(tree) || typeof o?.["truncated"] !== "boolean") return undefined;
  const items: TreeItem[] = [];
  for (const e of tree) {
    const x = rec(e);
    if (typeof x?.["path"] !== "string" || x["path"].length > 4096 || typeof x["mode"] !== "string" || typeof x["type"] !== "string" || typeof x["sha"] !== "string" || !SHA_RE.test(x["sha"])) return undefined;
    if (x["type"] === "tree") continue;
    const kind = x["type"] === "commit" ? "submodule" : x["mode"] === "120000" ? "symlink" : "file";
    items.push({ path: x["path"], kind, oid: x["sha"] });
  }
  return { items, truncated: o["truncated"] };
}

/** `GET /repos/{o}/{r}/git/blobs/{sha}`: the bytes of a blob, refused over `maxBytes` before they are decoded. */
export function readBlob(body: unknown, maxBytes: number): Buffer | "too_large" | undefined {
  const o = rec(body);
  if (o?.["encoding"] !== "base64" || typeof o["content"] !== "string" || typeof o["size"] !== "number") return undefined;
  if (o["size"] > maxBytes || o["content"].length > Math.ceil((maxBytes * 4) / 3) + 1024) return "too_large";
  const b64 = o["content"].replace(/\n/g, "");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) return undefined;
  return Buffer.from(b64, "base64");
}
