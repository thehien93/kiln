// `npm rebuild <names>` selects packages by the NAME THEY HAVE IN node_modules, which an alias (`"alpha": "npm:beta@1"`, or
// `"alpha": "file:./vendor/beta"`) lets a head choose: the scripts of an UNLISTED package would then run. This wrapper refuses that
// before npm starts: every entry named like a listed package, in any node_modules of the checkout, must be a package whose own
// package.json says that name. pnpm selects by the real name and needs no wrapper (probed, rebuild-forms.test.ts).
// Usage: node kiln-rebuild-guard.mjs <checkout> npm rebuild <name>...   Exit 87: refused (the reason is on stderr); else npm's own exit code.
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { listNames } from "./kiln-walk.mjs";

const MAX_ENTRIES = 300000;
const MAX_JSON_BYTES = 1024 * 1024;
const [checkout, ...command] = process.argv.slice(2);
const listed = new Set(command.slice(2));
const refuse = (why) => { process.stderr.write(`rebuild refused: ${why}\n`); process.exit(87); };

function packageName(dir) {
  try {
    if (statSync(join(dir, "package.json")).size > MAX_JSON_BYTES) return undefined;
    const name = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).name;
    return typeof name === "string" ? name : undefined;
  } catch { return undefined; }
}

const isDir = (p) => { try { return lstatSync(p).isDirectory(); } catch { return false; } };
const real = (p) => { try { return realpathSync(p); } catch { return undefined; } };

function check() {
  const root = real(checkout);
  const seen = new Set();
  const queue = [join(root, "node_modules")];
  let entries = 0;
  while (queue.length > 0) {
    const nm = queue.pop();
    const at = real(nm);
    if (at === undefined || seen.has(at) || !at.startsWith(`${root}/`) || !statSync(at).isDirectory()) continue;
    seen.add(at);
    let names;
    try { names = listNames(at, MAX_ENTRIES); } catch { refuse(`${nm} has too many entries to check`); }
    for (const raw of names) {
      const name = raw.toString("utf8");
      const children = name.startsWith("@") && isDir(join(at, name)) ? listNames(join(at, name), MAX_ENTRIES).map((c) => `${name}/${c.toString("utf8")}`) : [name];
      for (const child of children) {
        if (++entries > MAX_ENTRIES) refuse("node_modules has too many entries to check");
        const dir = join(at, child);
        if (listed.has(child) && packageName(dir) !== child) refuse(`${JSON.stringify(child)} in node_modules is ${JSON.stringify(packageName(dir) ?? "not a package")}, an alias of another package under a listed name`);
        const target = real(dir);
        if (target !== undefined && target.startsWith(`${root}/`) && isDir(target)) queue.push(join(target, "node_modules"));
      }
    }
  }
}

check();
const child = spawn(command[0], command.slice(1), { stdio: "inherit", cwd: checkout });
child.on("exit", (code, signal) => process.exit(code ?? (signal === null ? 1 : 128)));
