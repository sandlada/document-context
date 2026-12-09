# W3C Context Protocol

`@sandlada/document-context` uses the W3C Context Protocol event model for browser dependency resolution so independent bundles, Web Components, and micro-frontends interoperate over the DOM without sharing a module instance.

## Events & Payloads

The DOM transport (`infrastructure/dom`) dispatches and listens to three composed, bubbling, non-cancelable `CustomEvent`s:

| Event | Direction | `detail` shape |
| :--- | :--- | :--- |
| `context-request` | Consumer → Ancestors | `{ context: string, callback: (value: unknown) => void, multi?: boolean, resolved?: boolean }` |
| `context-mount` | Provider → Document | `{ context: string \| null }` |
| `context-dispose` | Provider → Document | `{ context: string \| null }` |

Because `bubbles: true` and `composed: true` are set on every event, requests cross Shadow DOM boundaries naturally.

## Nearest-Wins & Multi-Value Resolution

- **Single-value (`inject` / `inject$`):** When the nearest matching provider handles `context-request`, it sets `detail.resolved = true` and invokes `detail.callback(valueOrPromise)`. Outer providers see `detail.resolved === true` and skip, achieving nearest-wins without calling `stopPropagation()`.
- **Multi-value (`injectAll` / `injectAll$`):** Dispatches `context-request` with `multi: true`. Every matching `multi: true` provider along the ancestor chain invokes `detail.callback(valueOrPromise)` so the consumer collects all values in chain order. Single-value (`multi: false`) and multi-value (`multi: true`) registrations live in separate pools and never cross-answer.

## Cross-Bundle Resolution & Document Index

In the browser, `createDomScopeTransport` maintains a provider declaration map keyed on `document` via `Symbol.for('@sandlada/document-context/providers@1')`. Because the index lives on the `Document` rather than module state, multiple applications or bundles in the same document share visibility of registered hosts.

However, the DOM scope transport marks itself as `authoritative: false`: another bundle or third-party Web Component using the W3C Context Protocol might provide a token that is not in the local index. Therefore, when a local lookup misses, the resolver dispatches a `context-request` event on the bus before treating the token as missing.

## Asynchronous Providers & Pending Requests

- **Promise payloads:** When a provider's factory is asynchronous, `detail.callback` receives a `Promise` for the resolved value. Consumers await it transparently.
- **In-flight coalescing & retry:** Concurrent injections for a `scoped` or `singleton` token share the same in-flight promise. If the factory rejects, the failed entry is evicted so subsequent injections can retry.
- **Late binding (`wait`):** Element targets wait for a provider to appear via `context-mount` announcements. Browser `Session` targets reject immediately with `UNKNOWN_SERVICE` on a miss unless `{ wait: true }` is passed. Unsubscribing from `inject$` / `injectAll$` cancels the pending wait cleanly.

## Tracking Sessions on the DOM

To observe the nearest active session for any element:

- `sessionAt(element)` returns the nearest active `Session` (or `null`) synchronously.
- `session$(element)` returns an RxJS `Observable<Session | null>` that updates as sessions mount, suspend, or dispose along the element's ancestor chain.
