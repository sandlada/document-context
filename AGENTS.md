# AGENTS.md

Engineering rules for `@sandlada/document-context`.

## Engineering principles

- **TDD and black-box tests.** Red → Green → Refactor. Write a failing test before changing behavior. Derive expectations from the specification or documented usage. Never copy actual output into assertions or weaken assertions to make a test pass.
- **Data Clumps and Primitive Obsession.** Group values that travel together into a record. Validate domain values at their boundary and use a named type when it carries an invariant.
- **Shotgun Surgery and single responsibility.** Keep each behavior in the module that owns it. Move logic that repeatedly reaches into another module’s data to the module responsible for that data. Split modules that accumulate unrelated responsibilities.
- **Control flow.** Prefer guard clauses or direct lookups when they simplify nested branches.
- **Single source of truth and legal states.** Define tokens and contracts in one canonical place. Use discriminated unions for mutually exclusive states instead of independent optional fields.
- **Module boundaries.** Keep feature models local to their context. Translate external data at adapter boundaries before passing it into core logic.
- **Fail fast within the public contract.** Throw or reject with an explicit `Error` when a precondition fails, as specified. Avoid swallowing errors or substituting defaults for invalid state. Preserve documented no-ops and error codes.
- **Compatibility.** Follow the documented host contracts in adapters. Keep retired APIs removed and avoid adding polyfills or compatibility aliases.
- **Version control.** Stage only files in scope. Push only on explicit request.
- **Versioning.** Use the `x.y.z-yyyymmdd.alphabet` format, where `alphabet` (`a`, `b`, `c`, `d`, ...) denotes same-day iterations for the same version and date (for example `0.0.1-20270101.a`, `0.0.1-20270101.b`, `0.0.1-20270101.c`), always starting with `a`.

## Document Context

- **Design.** Code, types, TSDoc, and tests are the single source of truth; documentation is derived from code semantics (historical design notes live in [docs/archive/0.0.2](./docs/archive/0.0.2/README.md)).
- **Layers.** `domain` has zero DOM access and imports neither `application` nor `infrastructure`. `application` uses domain ports and never imports infrastructure. Wire adapters at the single [composition root](./packages/document-context/src/index.ts).
- **API.** Keep the public surface function-first and use data-last currying for runtime verbs and blueprint operators. Phase 1 is pure. In Phase 2, `mount(blueprint, options?)(host)` returns a `Session` synchronously and `session.ready` reports initialization. Resolve dependencies through DOM ancestry. Expose documented RxJS types and streams, keeping internal operators private and leaving DOM updates to callers.
- **Lifecycle.** On DOM disconnect, check for reparenting in a microtask before deciding whether to dispose or suspend. Keyed sessions suspend with a TTL. Disposed sessions keep `update` as a no-op and report `DISPOSED_SESSION` for resolution where specified. Coalesce in-flight providers, evict rejected entries for retry, and bind internal subscriptions to abort signals. See [lifecycle](./docs/archive/0.0.2/02-lifecycle.md) and [async providers](./docs/archive/0.0.2/04-promise-lazy.md).
- **Test pyramid.** Use Node Vitest for co-located `src/**/*.unit-test.ts` files, happy-dom Vitest for `test/integration` and `test/e2e`, and Playwright in `test/browser` for real-browser behavior such as closed shadow roots and cross-iframe adoption.
- **Source and docs.** Follow the existing strict TypeScript settings and use four spaces, single quotes, LF, and no trailing semicolons (no linter/prettier). Public implementation signatures need TSDoc with applicable `@param`, `@returns`, and `@throws` tags and a runnable package-entry `@example`. Mark reserved fields explicitly. Edit the canonical docs and [MIT license](./packages/document-context/LICENSE) under `packages/document-context`. Leave root symlinks and committed `build/` artifacts untouched.

### Verification before merge

Run these from the repository root, including after API comment-only changes.

```sh
pnpm run typecheck
pnpm run typecheck:build
pnpm run typecheck:test
pnpm test
pnpm run build
```
