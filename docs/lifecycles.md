# Lifecycles & Keyed Sessions

Every session created by `mount(blueprint, options?)(host)` has a deterministic lifecycle tied to its host and tracked through `session.status` and the hot `session.lifecycle$` stream.

## Session States

A `Session` transitions through four statuses (`SessionStatus`):

| Status | Description |
| :--- | :--- |
| `'starting'` | Initialization is in progress (`eager` providers and `onMount` hooks). `update` calls queue after the seed state and before eager providers run. |
| `'active'` | Host is connected (or is an SSR `ServerHost`). Hooks, streams, and Context Protocol responses are active. |
| `'suspended'` | A keyed session whose host disconnected and is waiting for resuscitation within its TTL. `update` and `state$` remain operational. |
| `'disposed'` | Terminal state. `update` is a no-op returning `false`, `inject` rejects with `DISPOSED_SESSION`, and `lifecycle$` completes. |

When a session enters `'disposed'`, the `disposed` lifecycle event carries a `DisposalReason`: `'explicit'`, `'disconnect'`, `'ttl'`, `'cap'`, or `'conflict'`.

## Disconnect Detection & Reparenting

In the browser, moving an element inside the document (reparenting) temporarily detaches and re-attaches it. A centralized `MutationObserver` per document schedules a microtask re-check before treating a removal as a disconnect:

- If the host is reconnected to the same document in the microtask, the session stays `'active'` (and `onAdopt` hooks fire if its parent/owner changed).
- If the host remains disconnected, the disconnect is confirmed:
  - **Anonymous sessions** (no `token` option) dispose immediately with reason `'disconnect'`.
  - **Keyed sessions** (`mount(blueprint, { token: 'app:counter-box' })`) transition to `'suspended'`.

## Keyed Suspension & Resuscitation

Keyed sessions preserve their state and scoped provider instances across DOM removals:

```ts
const session = mount(blueprint, {
    token: 'app:counter-box',
    suspensionTtlMs: 5000, // default 5000ms; 0 disposes immediately
    retention: 'default',  // 'pinned' required when suspensionTtlMs is Infinity
    onConflict: 'throw',   // 'throw' | 'replace' | 'reset' on same-host conflicts
})(host)
```

- **TTL & Cap:** A suspended session lives up to `suspensionTtlMs` (default `5000` ms) and is subject to the application's suspended-session cap unless `retention: 'pinned'` is set.
- **Resuscitation:** Mounting a blueprint with the same `token` on a connected host in the same document within the TTL restores the suspended session, updates its host's underlying `native()` element, and fires `onResume` hooks.
- **Interrupted Init:** If a keyed session disconnects while still `'starting'`, `onMount` is deferred until the first `onResume`, which runs any skipped `onMount` hooks before `onResume`.

## Lifecycle Hooks

Hooks are registered in Phase 1 as pure blueprint operators:

| Hook | Order | When it runs | Cleanup / Async |
| :--- | :--- | :--- | :--- |
| `onMount` | FIFO | First time the session becomes `'active'`. | Returned function runs LIFO at disposal before `onDispose`. Returned promise blocks `session.ready`; rejection disposes the session. |
| `onSuspend` | FIFO | Transition from `'active'` to `'suspended'`. | Function returns ignored. Errors emit `HOOK_ERROR` on `errors$`. |
| `onResume` | FIFO | Transition from `'suspended'` to `'active'`. | Function returns ignored. Errors emit `HOOK_ERROR` on `errors$`. |
| `onAdopt` | FIFO | Host is reparented/adopted without disposing. | Function returns ignored. Errors emit `HOOK_ERROR` on `errors$`. |
| `onDispose` | LIFO | Session enters `'disposed'`. | Returned promise is awaited by `session[Symbol.asyncDispose]()`. Errors emit `HOOK_ERROR` on `errors$`. |

> **SSR note:** Server hosts (`createSsrApplication()`) never run `onMount`, `onSuspend`, or `onResume`.

## Explicit Disposal

Dispose a session manually with `dispose(session)` or using Explicit Resource Management:

```ts
await using session = mount(blueprint)(host)
```

`session[Symbol.asyncDispose]()` disposes the session and awaits any promises returned by `onDispose` hooks.
