import { chmod, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { openSlot } from "../workspace/index.ts";
import type { Slot } from "../workspace/index.ts";

// A docker that keeps state in a directory: containers in c/, volumes in v/. `rm` and `volume rm` act on it like the real
// ones (a missing name is "No such ..."), and a file `fail-<name>` makes the removal of that name fail.
const STATEFUL = (dir: string): string => `#!/bin/sh
D=${dir}
echo "$@" >> $D/calls.txt
case "$1" in
  rm) k=c; n=$4;;
  volume) k=v; n=$4;;
  *) exit 1;;
esac
if [ -e "$D/fail-$n" ]; then echo "removal refused" >&2; exit 1; fi
if [ -e "$D/$k/$n" ]; then rm "$D/$k/$n"; exit 0; fi
echo "Error: No such $([ $k = c ] && echo container || echo volume): $n" >&2
exit 1
`;
export const BOX = "kiln.w1.s1.eval";
export const VOL = "kiln.w1.s1.eval-work";

export type World = { dir: string; slot: Slot; state: () => Promise<string[]>; calls: () => Promise<string[]>; put: (kind: "c" | "v", name: string) => Promise<void>; refuse: (name: string) => Promise<void>; events: string[] };
let worlds = 0;
/** A fresh world in a new directory under `parent`: a slot whose docker is the stateful fake. */
export async function world(parent: string): Promise<World> {
  const dir = join(parent, `world${worlds++}`);
  await mkdir(join(dir, "c"), { recursive: true });
  await mkdir(join(dir, "v"));
  const bin = join(dir, "docker");
  await writeFile(bin, STATEFUL(dir));
  await chmod(bin, 0o755);
  const w: World = {
    dir, slot: { ...openSlot("w1", "s1", { bin }), graderPorts: { app: 18081 } }, events: [],
    state: async () => [...(await readdir(join(dir, "c"))).map((n) => `container ${n}`), ...(await readdir(join(dir, "v"))).map((n) => `volume ${n}`)].sort(),
    calls: async () => (await readFile(join(dir, "calls.txt"), "utf8").catch(() => "")).split("\n").filter(Boolean),
    put: async (kind, name) => { await writeFile(join(dir, kind, name), ""); },
    refuse: async (name) => { await writeFile(join(dir, `fail-${name}`), ""); },
  };
  return w;
}

