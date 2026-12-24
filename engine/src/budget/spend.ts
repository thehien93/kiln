/** Event types the budget reads. `run.cost` is the only record of money spent (one source, no second counter). */
export const COST_EVENT = "run.cost";
/** Written in the same transaction as the run: the most the run may spend. */
export const RESERVED_EVENT = "run.reserved";

/** Most runs one budget question reads. Past it the answer is "stop" (`spend_scan_limit`), never "enough budget". */
export const MAX_SPEND_RUNS = 5000;
