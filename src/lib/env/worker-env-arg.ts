/**
 * The value of `--worker-env`. The flag parser reports an empty value (`--worker-env ""`, which an
 * unset shell variable produces) as not given, and a push without it would go to every default
 * environment and GitHub. So when the command line names the flag and the parser returned nothing,
 * the value is `''`, which `assertWorkerEnvName` refuses.
 */
export function workerEnvArg(
  parsed: string | undefined,
  argv: readonly string[] = process.argv,
): string | undefined {
  if (parsed !== undefined) return parsed
  const end = argv.indexOf('--')
  const own = end < 0 ? argv.slice(2) : argv.slice(2, end)
  return own.some((a) => a === '--worker-env' || a.startsWith('--worker-env=')) ? '' : undefined
}
