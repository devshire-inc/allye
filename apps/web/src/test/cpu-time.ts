type CpuUsage = { user: number; system: number };
// Node 23.9 and later; newer than the installed @types/node.
const { threadCpuUsage } = process as { threadCpuUsage?: () => CpuUsage };

/**
 * CPU time the test's own thread has used, in milliseconds. For tests that bound how much work the code does: wall-clock
 * time also counts what other programs on the machine use, and the CPU time of the whole process also counts Node's
 * helper threads (memory clean-up, compilation), which grow with what earlier files left in a reused process.
 */
export function cpuNow(): number {
  const { user, system } = threadCpuUsage ? threadCpuUsage.call(process) : process.cpuUsage();
  return (user + system) / 1000;
}
