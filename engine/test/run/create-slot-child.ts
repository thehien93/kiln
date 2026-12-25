import { createSlot } from "../../src/workspace/index.ts";

// Test child: makes a slot with a database in its own process, so that the test can kill the process in the middle of the create.
const opts = JSON.parse(process.argv[2] ?? "{}") as Parameters<typeof createSlot>[0];
await createSlot(opts);
