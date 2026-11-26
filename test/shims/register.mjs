// Registration entry for the offline test shim: redirects the (unshippable in
// this environment) `@deepseek-ai/dsh-error` specifier to the repo-local stub.
// Usage: node --import ./test/shims/register.mjs test/<some>.mjs
import { register } from 'node:module'
import { pathToFileURL } from 'node:url'

register(new URL('./resolve-shim.mjs', import.meta.url))
void pathToFileURL
