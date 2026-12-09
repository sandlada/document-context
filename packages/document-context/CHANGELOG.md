# Changelog

All notable changes to `@sandlada/document-context` are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Calendar Versioning](https://calver.org/) and [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

> **Line layout**
>
> - `0.0.2-20261105.a` — the next generation (formerly developed with provisional 0.1.0 tags prior to public release). Design corpus: [`docs/archive/0.0.2`](../../docs/archive/0.0.2/README.md).
> - `0.0.1-20261008.a` — the historical release line. Snapshot in [`packages/site`](../../packages/site).

## [Unreleased]

## [0.1.0] - 2026-12-09

Production-readiness release featuring explicit ancestor cycle detection via `tools.inject` without `Error.stack`, `limits` Fail-Fast validation, ES2022 `Error.cause` support, modularized `resolution/` and `lifecycle/` architecture, a Code > Docs pipeline, and 3-engine Playwright & CI/CD release gates.

### Added

- Provider factories receive `inject(token)` for runtime-selected single-value dependencies. It detects dependency cycles across asynchronous callbacks within the owning application.

### Removed

- Removed the internal `CacheSlot` type from `./application`. The session that owns the provider manages its cache.

### Fixed

- Lifecycle hooks await promises returned from another JavaScript realm, preserving hook order and the `ready` or `errors$` failure channel.
- `inject$` and `injectAll$` close the subscription when synchronous validation fails.
- A connected host retains its keyed token while recovering. Mounting that token on a second connected host throws `KEYED_CONFLICT`.
- Remounting from a `suspended` notification resumes the original session and cancels that suspension's TTL. Remounting from inside `onSuspend` waits for the suspend hooks before running `onResume`.
- Reusing a blueprint on several hosts yields only the first live `multi` singleton registration. When a singleton owner is disposed, the earliest remaining registration takes ownership.
- A confirmed disconnect during `starting` suspends a keyed session and fulfils `ready` immediately. Recovery waits for eager providers before running skipped mount hooks. Recovery from another Document throws `KEYED_CONFLICT`.
- Waiting Session injections follow the replacement host after keyed recovery. Element injections continue to observe disconnects while a selected provider is still preparing its value.
- Context Protocol responses use the same winning singleton as local resolution. Synchronous disposal during an activation callback prevents an announcement or provider listener for the disposed session.
- SSR resolves missing dependencies immediately even with `wait: true`. Single-value injection rejects with `UNKNOWN_SERVICE`, and multi-value injection resolves to an empty array.
- Mount cancellation preserves `signal.reason`, including an explicit `null`. The public injection overloads retain branded token types even when the caller supplies a type argument.
- Subscribing to `lifecycle$` after the session is disposed still delivers the `disposed` event, including its `reason`, and then completes.
- A `context-request` answer of `undefined` counts as the nearest provider's value. It is no longer treated as "nobody answered".
- Mounting a keyed session again on the same host after it was suspended resumes that session. It no longer throws `KEYED_CONFLICT`.
- An element `inject` or `injectAll` does not join a factory that is still running on a `starting` session. It waits until that session is `active`. A factory that injects itself still fails with `CIRCULAR_DEPENDENCY`.
- A session stays visible to `inject` while its `onSuspend` promise is still running. Providers are withdrawn only when the status actually becomes `suspended`.
- `errors$` drops its initialization buffer when the session leaves `starting`. A subscriber that attaches only after `ready` sees later errors, not the ones from initialization.
- Moving a keyed session that is still `starting` rebinds the host without declaring providers or dispatching `context-mount`. Those publish when the session becomes `active`.
- Keyed resuscitation no longer re-runs `onMount` after it already ran on the first `active` transition; skipped `onMount` hooks still run once on the first resume, then only `onResume` on later resumes.
- Resuming a keyed session rebinds connectivity watching to the new host so later disconnects suspend correctly.
- `onSuspend` is not invoked when a session moves from `starting` straight to `suspended` during initialization.
- Pending injections that wait on a `Session` target are rejected with `DISPOSED_SESSION` when that session is disposed.
- Resuming a keyed session moves its identity onto the new host and removes it from the previous host.
- `injectAll` on a browser session target with `{ wait: true }` stays pending until a multi provider appears.
- A later singleton registration no longer wins at resolution time: injection uses the first registrant's factory.
- Cross-bundle `injectAll` reverses host groups only, so registrations on one host keep their blueprint order.
- Public `provide` / `inject` / `injectAll` and keyed-identity writes reject names that are not `namespace:name` with `TOKEN_INVALID`. Private tokens skip that check.
- A cross-host keyed conflict is rejected before `onConflict: 'replace'` disposes the session already on the target host. Replacing a host with a suspended token resumes that session instead of leaving the previous one mounted.
- `merge` deep-copies untouched nested plain objects, so mutating the result does not change the base.
- The public entry points reject `Sync` / `Async` export names. Fake hosts can report adoption, and a fake adapter can mount an SSR placeholder through `SsrPort`.
- Releasing an application rejects still-pending element injections with `DISPOSED_SESSION` instead of leaving their promises pending. The second `release()` stays a no-op.
- Disposing the session that owns a singleton drops that slot, so a later registration can create a new instance instead of receiving the disposed one.
- Releasing a DOM host adapter removes its `context-mount` document listener, so a released adapter no longer wakes pending injections.
- An error pushed while `errors$` is draining its initialization buffer is delivered to that first subscriber instead of being dropped.
- A `state$` or `lifecycle$` event raised from the callback that receives the current snapshot or backed status is delivered to that subscriber instead of being dropped.
- `session$` subscribes to session changes before it emits the current value, so disposing that session inside the first callback still delivers `null`.
- `session$` also follows host connectivity, so it emits `null` as soon as the host is disconnected, before the session is suspended.
- `copyState` and `merge` keep a `Object.create(null)` prototype instead of turning the copy into a normal object.
- `copyState` skips `__proto__`, `constructor`, and `prototype`, the same keys `merge` refuses to copy.
- Declared `uses` of a transient or prototype factory are created once per registration. Injecting that dependency directly still runs its factory every time.
- A later `multi` singleton registration is left out of `injectAll` and does not run its factory. The session still receives `SINGLETON_CONFLICT`.
- A suspended singleton owner does not answer `inject`. After it resumes, callers receive the original instance.
- A function returned from `onDispose` runs as a cleanup. A promise returned from `onDispose` is still waited on, and its resolved value is not a cleanup.
- A single-value `context-request` sets `detail.resolved` after `callback`. If `callback` throws, farther providers can still answer.
- `onAdopt` runs only while the session is `active`. A suspended session ignores adoption and keeps its `suspended` lifecycle event.
- A skipped `onMount` that returns a promise finishes before `onResume` and activation. If that promise rejects, the session is disposed and does not become `active`.
- If the new host disconnects while that promise is still pending, the session stays suspended and can be resumed later.
- The fake host honors `AbortSignal` on `host.on`: an already aborted signal adds no listener, and a later abort removes it.
- `attach` reports adoption through `onAdopt` only. A host that stays connected does not also emit `onConnect`.
- `setDefaultApplication` releases the previous default application and the DOM adapter this module created for it.
- Unsubscribing `inject$` or `injectAll$` completes the stream and does not send an error or write `errors$`.
- Moving a connected element inside the document updates `session$` to the new nearest session without treating the move as a disconnect.
- A pending element `inject` resolves when that element is moved under an already active provider, instead of waiting for a new mount.
- A rejected promise from `onDispose`, `onSuspend`, or `onResume` is reported on `errors$` as `HOOK_ERROR`. The resolved value is still not used as a cleanup.
- A dynamic `inject` that circles back to a factory already waiting on that call is rejected with `CIRCULAR_DEPENDENCY` instead of deadlocking. Joining an in-flight factory from outside it still shares the same promise.
- A second `transient` or `prototype` injection starts another factory while the first is still running, instead of rejecting `CIRCULAR_DEPENDENCY`. `scoped` and `singleton` injections still share the in-flight promise.
- An in-flight `inject` rejects with `DISPOSED_SESSION` when its session is disposed. Unsubscribing one caller still leaves the shared factory running.
- `suspensionTtlMs: 0` disposes a keyed session on a confirmed disconnect, with reason `disconnect`, and does not enter `suspended` or run `onSuspend`. A pinned session still suspends.
- A pending element `inject` rejects with `DISPOSED_SESSION` when the session that owns that element is disposed, even if the element stays connected.
- `update` accepts the next snapshot directly, as well as a function. Keys omitted from that snapshot are removed.
- A `uses` dependency provided by an ancestor that is still `starting` waits for that factory. It is not rejected as `UNKNOWN_SERVICE`.
- Overlapping `transient` or `prototype` injections share one in-flight `uses` resolution, so each declared dependency is still created once per registration.
- Aborting `MountOptions.signal` while a session is still `starting` stops initialization. `onMount` and eager factories do not run after the session has been disposed.
- Skipped `onMount` hooks replayed on resume stay in registration order. The next hook waits until the previous hook's promise settles. `onResume` runs after that.
- `onMount` or an eager factory that throws a non-`Error` rejects `ready` with that thrown value. `HOOK_ERROR` stays reserved for the other hooks.
- A later single-value `provide` of the same token replaces earlier single-value registrations in that blueprint. The overridden factory does not run, including when it was `eager`.
- A pending element injection follows the element when it moves. Disposing the session it left no longer rejects the wait; disposing the session that now contains the element does.
- `onSuspend` and `onResume` wait for a returned promise before the next hook and before the status change. A rejection is `HOOK_ERROR` and the transition still completes. Synchronous hooks still change status immediately.
- `inject$` and `injectAll$` forward a factory failure unchanged. A thrown string or `Error` is no longer rewritten as `UNKNOWN_SERVICE`.
- An element injection that was still waiting does the same when the factory later throws. The rejection stays the thrown value.
- A keyed token can be mounted again while `onSuspend` promises are still running. That mount resumes the same session after those promises settle, instead of raising `KEYED_CONFLICT`.
- A subscriber that emits another `state$`, `lifecycle$`, or `errors$` value from inside a callback no longer reorders that value ahead of the current one for subscribers who have not received it yet.
- A pending element injection that survives a disconnect with `wait: true` resolves after the element is connected again under a provider. A parent change is reported even when connectivity changes in the same check.
- If the new host disconnects before a keyed resume finishes, the session becomes `suspended` once. `onSuspend` does not run a second time for that same departure.
- An element `inject` or `injectAll` that starts while the element is disconnected waits one microtask before `UNCONNECTED_HOST`. Reconnecting under a provider during that check still resolves.
- Once a session is `disposed`, later `onSuspend`, `onResume`, `onAdopt`, and `onMount` hooks do not run. A thrown hook still lets the remaining hooks of that kind run.
- A `multi` singleton that already owns a token keeps the later single-value singleton from running its factory. Single-value `inject` does not receive that later value.
- That later registration also does not answer `context-request`, so a DOM lookup cannot run its factory either.
- An eager singleton that lost the claim does not run during initialization either. `ready` still fulfills.
- A `uses` dependency does not run that losing factory either. Initialization rejects `UNKNOWN_SERVICE` before the factory starts.
- Completing `state$`, `lifecycle$`, or `errors$` from inside a subscriber no longer drops that emission for subscribers who have not received it yet. They get the current value, then completion.
- Skipped `onMount` hooks replayed on resume also stop once the session is `disposed`. Later mount hooks do not run after `onDispose`.
- A keyed token whose host is disconnected, before that disconnect is confirmed, can be mounted on another connected host. That keeps the same session instead of raising `KEYED_CONFLICT`, and the stale recheck does not suspend it.
- That move also carries the provider declarations to the new host, announces `context-mount`, and wakes pending element injections in this application and in other bundles sharing the document.
- Moving onto a connected host clears a disconnect that was already recorded during `starting`, so initialization still enters `active`.

### Changed

- Multi-value injection ordering helpers are shared between `injectAll` and the pending retry path (`multi-resolve.ts`).

## [0.0.2-20261105.a] - Next generation implementation

The initial release of the next-generation architecture (`0.0.2-20261105.a`):
`domain` → `application` → `infrastructure`, single composition root, and three vitest projects (unit / integration / e2e) covering every invariant of the design corpus.

### Added

- Two-phase model: `createContext` / `pipe` build an immutable, side-effect-free **blueprint**; `mount(blueprint, options?)(host)` returns a `Session` **synchronously**, and `session.ready` reports initialization completion.
- Data-last verbs: every operator and runtime verb has the shape `operation(config)(target)`.
- Dependency injection with declared dependencies (`uses` / `use`), lazy by default, `eager` opt-in, and three caching lifecycles (`scoped` / `singleton` / `transient`).
- Late binding: `inject` / `inject$` / `injectAll` / `injectAll$` resolve along the physical DOM ancestor chain and may run before the provider mounts.
- Keyed sessions: a keyed session suspends when its host disconnects and can be resurrected on a new host within a TTL, preserving state.
- Cross-bundle resolution over the W3C Context Protocol: `context-request` / `context-mount` / `context-dispose` DOM events, with string identities so separate bundles need no shared import.
- Composition root: `createApplication({ host, ssr? })` assembles the runtime shell; `domain` ← `application` ← `infrastructure` layering is enforced.
- SSR: the same verbs run against a `serverHost`; state stays in memory and HTML is written by the caller.
- Reactive surface: `state$`, `errors$`, `lifecycle$` and `session$` as RxJS observables; `rxjs` is a required peer dependency.
- Layered implementation: `src/domain` (models + ports, zero DOM), `src/application` (composition root, session runtime, scope lifecycles, streams, Phase 2 verbs), `src/infrastructure/dom` (host adapter, centralized observer, Context Protocol bus) and `src/infrastructure/ssr` (placeholder host, per-request application).
- Application-level limits: 32 suspended sessions, 1024 pending injections, and idempotent `release()`.
- Public error code `FOREIGN_SESSION`: operating on a session through an application that does not own it is rejected instead of silently doing nothing.

### Changed

- **BREAKING**: `mount` is synchronous. The legacy `await mount(blueprint)(host)` becomes `const session = mount(blueprint)(host)` followed by `await session.ready`.
- **BREAKING**: `update` **replaces** the whole state. The legacy shallow-merge semantics are gone; use the pure `merge(base, patch)` helper for deep merging.
- **BREAKING**: the `*Sync` tier (`mountSync`, `injectSync`, `selectSync`, `provideSync`, `injectAllSync`) is removed. There is exactly one mount path and one provide path.
- **BREAKING**: `provide` accepts a factory returning a value **or** a `Promise`; laziness is expressed with options instead of separate function names.
- **BREAKING**: `defineToken<T>(visibility?)(name)` replaces `defineToken` / `definePrivateToken`. A public token's runtime identity is the `namespace:name` string, so separate bundles resolve the same token without sharing a module instance.
- **BREAKING**: `multi: true` registrations and single-value registrations are separate pools. `injectAll` collects the multi pool; a single-value `inject` never resolves a multi registration.
- **BREAKING**: `detail.callback` may receive a **Promise** when the provider's factory is asynchronous. Consumers await the value.

### Removed

- `persist`, `serialize`, `hydrate` and any built-in storage or payload codec. State lives in session memory; persistence and hydration are the caller's job.
- The built-in DOM projection layer. Map state to the DOM with `state$` and your own code.
- `definePrivateToken`.

## [0.0.1-20261008.a] - Historical release

The initial release line (`0.0.1-20261008.a`). Archived snapshot preserved in `packages/site/src/content/docs/0.0.1-20261008.a/`.

[Unreleased]: https://github.com/sandlada/document-context/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/sandlada/document-context/compare/v0.0.2-20261105.a...v0.1.0
[0.0.2-20261105.a]: https://github.com/sandlada/document-context/compare/v0.0.1-20261008.a...v0.0.2-20261105.a
[0.0.1-20261008.a]: https://github.com/sandlada/document-context/releases/tag/v0.0.1-20261008.a
