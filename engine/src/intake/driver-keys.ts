import { createHash } from "node:crypto";

/** One key for "this text judged by this model": the answer is reused for it and for nothing else. */
export const readinessAnswerKey = (contentHash: string, model: string): string => createHash("sha256").update(JSON.stringify([contentHash, model])).digest("hex");
