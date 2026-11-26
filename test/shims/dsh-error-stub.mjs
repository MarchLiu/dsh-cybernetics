// Minimal offline stub for `@deepseek-ai/dsh-error` (HarnessError base class).
// The running DSH profile install does not ship this package, so the repo's
// offline harness tests (node test/*.mjs) cannot resolve the dsh-llm import
// chain without it. This stub only supports the constructor shape used by
// dsh-llm / dsh-workflow: new HarnessError(message, code, { cause }).
export class HarnessError extends Error {
  code
  constructor(message, code, opts) {
    super(message, opts)
    this.name = 'HarnessError'
    this.code = code
  }
}
export function isHarnessError(value) {
  return value instanceof HarnessError
}
