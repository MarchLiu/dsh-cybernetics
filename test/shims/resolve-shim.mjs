// Resolve hook: map `@deepseek-ai/dsh-error` (imported by host packages that
// live under the DSH profile, whose own node_modules lacks it) to this repo's
// devDependency. Falls back to the offline stub if the devDependency is absent.
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
const REAL = new URL('../../node_modules/@deepseek-ai/dsh-error/lib/index.js', import.meta.url)
const STUB = new URL('./dsh-error-stub.mjs', import.meta.url)
const TARGET = (existsSync(fileURLToPath(REAL)) ? REAL : STUB).href

export function resolve(specifier, context, next) {
  if (specifier === '@deepseek-ai/dsh-error') return { url: TARGET, shortCircuit: true }
  return next(specifier, context)
}
