# @sandlada/document-context

![npm version](https://img.shields.io/npm/v/@sandlada/document-context?label=NPM%20Version&labelColor=%23223625&color=%23a0fab0)
![GitHub License](https://img.shields.io/github/license/sandlada/document-context?label=License&labelColor=%23223625&color=%23a0fab0)

Function-first IoC and reactive state anchored to **physical DOM hosts**: a **two-phase** blueprint → `mount` model, **data-last verbs**, and a **ports composition root**. Full documentation lives at [document-context.sandlada.com](https://document-context.sandlada.com/).

> **Status — `0.0.2-20261105.a`**
>
> The implementation, TypeScript types, TSDoc, and test suite are the single source of truth; historical design notes live in [`docs/archive/0.0.2`](https://github.com/sandlada/document-context/blob/main/docs/archive/0.0.2/README.md). The test suite covers the domain, application, and infrastructure layers with Vitest and exercises browser-specific behavior with Playwright.

---

## What it is

A DOM subtree is one piece of state and one dependency table.

- **State belongs to the session** that owns it; a child node never reads another session's state.
- **Dependencies resolve upward** along the host's ancestor chain; the nearest provider wins.
- **Sessions live and die with their host**: removing a node suspends or disposes the session instead of leaving an orphaned subscription behind.

RxJS carries state, errors and lifecycle as streams (required peer dependency). One-shot waits use Promises. Reading "the value right now" uses a synchronous `read`, because the state stream already carries a current value.

## Design principles

| # | Principle |
| :--- | :--- |
| 1 | **Data-last** — `operation(config)(target)`; the value being operated on is always the last argument. |
| 2 | **Phase 1 is computable** — a blueprint is data. The dependency graph, eager set and hook list can be derived without touching the DOM or running a factory. |
| 3 | **One mount, one provide** — no `mountSync` / `provideSync` split; laziness is an option, not a function name. |
| 4 | **Deterministic** — equal public token names are equal tokens; registration order decides overrides; in-flight promises coalesce. |
| 5 | **Disconnect is defined** — one microtask re-parent check before disposal; anonymous sessions dispose, keyed sessions suspend and can be resurrected within a TTL. |
| 6 | **DOM writes are the caller's** — the library provides state and lifecycle, not a projection DSL. |
| 7 | **Tokens are strings** — a public token's runtime identity is `namespace:name`, so separate bundles and `<script>` tags interoperate without a shared import. |

Full rationale: [Core Concepts](https://document-context.sandlada.com/core-concepts/) (and historical notes in [`docs/archive/0.0.2/00-overview.md`](https://github.com/sandlada/document-context/blob/main/docs/archive/0.0.2/00-overview.md)).

## API at a glance

```ts
import {
    createContext,
    defineToken,
    inject,
    mount,
    pipe,
    provide,
    read,
    subscribe$,
    update,
} from '@sandlada/document-context'

const countToken = defineToken<{ inc(): void }>('public')('app:count')

// Phase 1 — pure blueprint, no DOM, no I/O
const blueprint = pipe(
    createContext({ count: 0 }),
    provide(countToken, ({ session }) => ({
        inc: () => update((state) => ({ ...state, count: state.count + 1 }))(session),
    })),
)

// Phase 2 — mount boundary
const host = document.querySelector('#app')
if (host === null) throw new Error('missing #app')

const session = mount(blueprint)(host)   // synchronous handle
await session.ready                       // initialization finished

subscribe$((state) => {
    host.textContent = String(state.count)
})(session)
```

| Purpose | API |
| :--- | :--- |
| Seed | `createContext(initial)` |
| Compose | `pipe(blueprint, ...operators)` |
| Public token | `defineToken<T>(visibility?)(name)` |
| Register a dependency | `provide(token, factory, options?)` |
| Hooks | `onMount` / `onDispose` / `onSuspend` / `onResume` / `onAdopt` |
| Mount | `mount(blueprint, options?)(host)` → `Session` |
| Readiness | `session.ready` |
| Resolve a dependency | `inject<T>` / `inject$<T>` / `injectAll<T>` / `injectAll$<T>` |
| Read / write state | `read(selector)(session)` / `update(updater)(session)` |
| Observe state | `subscribe$(listener)(session)` |
| Track the nearest session | `sessionAt(element)` / `session$(element)` |
| Dispose | `dispose(session)` / `await session[Symbol.asyncDispose]()` |
| Composition root | `createApplication(options?)` (root) / `createApplication(ports)` (`./application`) |

Normative API reference: [document-context.sandlada.com/api](https://document-context.sandlada.com/api/) (and historical notes in [`docs/archive/0.0.2/01-api.md`](https://github.com/sandlada/document-context/blob/main/docs/archive/0.0.2/01-api.md)).

### Keyed recovery and provider lifetimes

- To resume a suspended session, mount with the same `token` on a connected host in the same Document within the TTL. A connected host holds that token throughout recovery. If initialization was interrupted, recovery waits for eager providers before running any skipped `onMount` hooks and then `onResume`.
- Scoped values survive suspension. A singleton belongs to the earliest live registration in the application. Local resolution and Context Protocol responses use the same instance. When its session is disposed, the next registration takes ownership and provides its own value.
- Concurrent injections share a scoped or singleton factory result. After a factory rejects, the next injection can retry.
- Use `uses` with `use(token)` for dependencies known when building the blueprint. For a token selected at runtime, use the `inject(token)` function passed to the factory. It tracks cycles through asynchronous callbacks within the application.

## Installation

```bash
npm install @sandlada/document-context rxjs
```

RxJS is a **required peer dependency** (`^7.8.0 || ^8.0.0`).

## Package subpaths

The export map is fixed; there is **no** `./infrastructure/storage` in this generation — persistence is out of scope.

| Import | Use |
| :--- | :--- |
| `@sandlada/document-context` | Default wired API + pre-wired `createApplication(options?)` & default accessors |
| `@sandlada/document-context/application` | Pure-port `createApplication(ports)` + Application types |
| `@sandlada/document-context/domain` | Ports, models, tokens |
| `@sandlada/document-context/infrastructure/dom` | DOM adapters (`createDomHostAdapter`) |
| `@sandlada/document-context/infrastructure/ssr` | SSR helpers (`createSsrApplication`) |

See [`docs/archive/0.0.2/11-composition.md`](https://github.com/sandlada/document-context/blob/main/docs/archive/0.0.2/11-composition.md) §11.4.

### SSR

```ts
import { createSsrApplication } from '@sandlada/document-context/infrastructure/ssr'

// one application per request
const app = createSsrApplication()
const session = app.mount(blueprint)({ kind: 'server' })
await session.ready
const state = app.read((value) => value)(session)
app.dispose(session)
app.release()
```

The server never runs `onMount` / `onSuspend` / `onResume`, and an injection can only target a `Session` — there are no elements on the server.

## Implementation notes

Behaviour that the design corpus leaves to the implementation phase, decided here and covered by tests:

| Topic | Decision |
| :--- | :--- |
| Single vs. multi registrations | Two separate pools. `multi: true` registrations are collected by `injectAll` only; they never answer a single-value `inject` ([01-api.md](https://github.com/sandlada/document-context/blob/main/docs/archive/0.0.2/01-api.md) §1.4). |
| `detail.callback` argument | The value, or a **Promise** of it when the provider's factory is asynchronous. Consumers use `await` ([10-events.md](https://github.com/sandlada/document-context/blob/main/docs/archive/0.0.2/10-events.md) §10.1.4). |
| Cross-bundle resolution | The scope transport declares whether it is *authoritative*. The DOM transport is not — a token another bundle provides is invisible to the local index, so a miss asks the Context Protocol bus before becoming final ([14-ports.md](https://github.com/sandlada/document-context/blob/main/docs/archive/0.0.2/14-ports.md) §14.4). |
| Provider index | Lives on the **document**, not on the module, so two applications in one document see each other's providers and it disappears with the document. |
| Initialization order | One microtask yield before the eager factories, so `update` calls made right after `mount` land in the seed state. Every real time behaviour still goes through the scheduler port. |
| Root entry in Node | The default application is created lazily; the DOM adapter reads no DOM global at module evaluation time and throws an explicit `DocumentContextError` when the environment has no document ([16-packaging.md](https://github.com/sandlada/document-context/blob/main/docs/archive/0.0.2/16-packaging.md) §16.3.3). |

## Monorepo layout

| Path | Role |
| :--- | :--- |
| [`packages/document-context`](https://github.com/sandlada/document-context/tree/main/packages/document-context) | Canonical package (`@sandlada/document-context`) |
| [`packages/site`](https://github.com/sandlada/document-context/tree/main/packages/site) | Starlight documentation site and interactive demos ([document-context.sandlada.com](https://document-context.sandlada.com/)) |
| [`docs`](https://github.com/sandlada/document-context/tree/main/docs) | Narrative guides (`core-concepts`, `lifecycles`, `w3c-protocol`) synced to the documentation site |
| [`docs/archive/0.0.2`](https://github.com/sandlada/document-context/tree/main/docs/archive/0.0.2) | Historical design corpus archive |

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md) for development workflows, project commands, and verification steps.

## License

MIT — see [LICENSE](./LICENSE).
