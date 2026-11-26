// Resolve hook: map `@deepseek-ai/dsh-error` to the repo-local offline stub.
const STUB = new URL('./dsh-error-stub.mjs', import.meta.url).href

export function resolve(specifier, context, next) {
  if (specifier === '@deepseek-ai/dsh-error') return { url: STUB, shortCircuit: true }
  return next(specifier, context)
}
