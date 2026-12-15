// Disposable code task. The repository in this fixture has one reproducible
// defect. Code is fixed by replacement and the observer replays boundary cases.
export const oldDuration = (start: number, end: number) => end - start
export const duration = (start: number, end: number) => (end - start + 1440) % 1440
export const checks = [
  [1400, 15, 55],
  [30, 90, 60],
  [0, 0, 0],
  [1439, 0, 1],
]
export function localPatch() {
  const reproduced = checks.some(([a, b, out]) => oldDuration(a, b) !== out)
  const repaired = checks.every(([a, b, out]) => duration(a, b) === out)
  if (!reproduced || !repaired) throw Error("Reproduction check failed")
  return [
    "// Disposable fixture · meeting duration across local midnight",
    "export const duration = " + duration.toString(),
    ...checks.map(
      ([a, b, out]) => "if (duration(" + a + "," + b + ") !== " + out + ") throw Error('duration')",
    ),
  ].join("\n")
}
