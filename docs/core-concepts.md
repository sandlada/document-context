# Core Concepts

`@sandlada/document-context` is a function-first IoC container and reactive state library anchored to physical DOM nodes. Instead of maintaining a separate virtual component tree, the DOM hierarchy itself defines scope boundaries and dependency resolution.

## Two-Phase Architecture

Every context interaction is split into two distinct phases:

1. **Phase 1 — Pure Blueprints:** Blueprints are immutable data structures describing initial state, provider registrations, and lifecycle hooks. Composing a blueprint never touches the DOM, runs a factory, or registers a listener.
2. **Phase 2 — Mount Boundary & Runtime Verbs:** Calling `mount(blueprint, options?)(host)` binds the blueprint to a physical host (an `Element` in the browser, or a `ServerHost` in SSR) and returns a `Session` handle synchronously.

```ts
import {
    createContext,
    defineToken,
    mount,
    pipe,
    provide,
    read,
    subscribe$,
    update,
} from '@sandlada/document-context'

interface CounterState {
    readonly count: number
}

interface CounterService {
    increment(): void
}

const counterToken = defineToken<CounterService>('public')('app:counter-box')

// Phase 1: Pure blueprint (zero DOM, zero I/O)
const blueprint = pipe(
    createContext<CounterState>({ count: 0 }),
    provide(counterToken, ({ session }) => ({
        increment: () => update<CounterState>((s) => ({ count: s.count + 1 }))(session),
    })),
)

// Phase 2: Mount boundary (synchronous Session handle)
const host = document.getElementById('app')!
const session = mount(blueprint)(host)
await session.ready

subscribe$<CounterState>((state) => {
    host.textContent = `Count: ${state.count}`
})(session)

update<CounterState>((s) => ({ count: s.count + 1 }))(session)
const current = read<CounterState, number>((s) => s.count)(session)
```

## Data-Last Curried Verbs

All blueprint operators and runtime verbs use data-last currying (`operation(config)(target)`), making composition with `pipe(...)` and reuse across targets straightforward:

- **Blueprint operators:** `createContext(initialState)`, `provide(token, factory, options?)`, `merge(...blueprints)`, `onMount(hook)`, `onDispose(hook)`, `onSuspend(hook)`, `onResume(hook)`, `onAdopt(hook)`.
- **Session state verbs:** `read(selector)(session)`, `update(updater)(session)`, `subscribe$(listener)(session)`.
- **Dependency resolution verbs:** `inject(token, options?)(target)`, `inject$(token, options?)(target)`, `injectAll(token, options?)(target)`, `injectAll$(token, options?)(target)`.
- **Lifecycle verbs:** `mount(blueprint, options?)(host)`, `dispose(session)`, `sessionAt(element)`, `session$(element)`.

## Tokens: Public vs. Private

Tokens identify dependencies in the container:

- **Public tokens (`defineToken<T>('public')('namespace:name')` or `defineToken<T>()('namespace:name')`):** At runtime, a public token is a plain `namespace:name` string (validated against `^[A-Za-z0-9][A-Za-z0-9._-]*:[A-Za-z0-9][A-Za-z0-9._-]*$`). Invalid names throw `DocumentContextError` with code `TOKEN_INVALID`. Because public tokens are strings, separate bundles and `<script>` tags interoperate without sharing a module import.
- **Private tokens (`defineToken<T>('private')('app:secret')`):** Identity is an object reference inside a single realm and module graph. Private tokens cannot cross bundle boundaries and cannot be used as a keyed session identity in `mount`.

You can also augment `ServiceRegistry` to give bare-string injections full TypeScript types:

```ts
declare module '@sandlada/document-context' {
    interface ServiceRegistry {
        'app:name': string
    }
}
```

## Provider Lifecycles & Pools

`provide(token, factory, options?)` accepts `ProvideOptions`:

- **`lifecycle`:**
  - `'scoped'` (default): one cached instance per session.
  - `'singleton'`: one instance per `Application`. The earliest live registration owns it; when that session disposes, the next registration takes ownership. Duplicate registrations emit `SINGLETON_CONFLICT` on `errors$` (non-fatal).
  - `'transient'` / `'prototype'`: creates a fresh instance on every injection.
- **`eager`:** When `true`, runs the factory during session initialization (`session.ready` waits for it; failure rejects `ready` and disposes the session).
- **`multi`:** Routes the registration into the multi-value pool collected by `injectAll` / `injectAll$` only. Single-value `inject` never resolves `multi: true` registrations.
- **`uses`:** Declares tokens to resolve before the factory runs, readable synchronously via `use(token)` in `FactoryTools`. For dynamic runtime dependencies, use the `inject(token)` helper in `FactoryTools`, which tracks cycles across asynchronous callbacks (`CIRCULAR_DEPENDENCY`).

## Layered Architecture

The package is organized into strict architectural layers:

- **`domain` (`@sandlada/document-context/domain`):** Pure models, errors, tokens, and port contracts — zero DOM access and zero I/O.
- **`application` (`@sandlada/document-context/application`):** Pure-port `createApplication(ports)`, blueprint operators, session runtime, and resolution state machines.
- **`infrastructure/dom` (`@sandlada/document-context/infrastructure/dom`):** DOM host adapter, centralized `MutationObserver`, and W3C Context Protocol transport.
- **`infrastructure/ssr` (`@sandlada/document-context/infrastructure/ssr`):** Per-request `createSsrApplication()` and `ServerHost` for server environments without DOM globals.
