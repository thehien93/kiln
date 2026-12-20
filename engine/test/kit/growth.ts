// L53: a growth test must not depend on the wall clock. The time is the CPU time of this process (user + system), which a
// busy machine does not stretch the way it stretches the wall clock, and the minimum of several runs, so one stall or one
// garbage collection does not decide. The test compares two input sizes: 8 times the input is about 8 times the CPU time
// for a linear scan, 64 times for a quadratic one.
export const cpuMs = (fn: () => void): number => {
  const before = process.cpuUsage();
  fn();
  const d = process.cpuUsage(before);
  return (d.user + d.system) / 1000;
};

/** The smallest CPU time, in ms, of `runs` runs. */
export function cpuBest(fn: () => void, runs = 5): number {
  let min = Infinity;
  for (let k = 0; k < runs; k++) min = Math.min(min, cpuMs(fn));
  return min;
}

/** CPU time of `large` over CPU time of `small` (a floor of 1 ms on the small one, so a very fast run is not divided by noise). */
export function growthRatio(small: () => void, large: () => void, runs = 5): number {
  small();
  large(); // warm up the JIT, so the first run is not the one that pays for it
  return cpuBest(large, runs) / Math.max(cpuBest(small, runs), 1);
}
