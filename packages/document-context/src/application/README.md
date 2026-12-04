# Application Layer

The `application` layer coordinates Phase 2 verbs, session runtimes, dependency injection resolution, and lifecycle state machines.

The root entry at `src/index.ts` wires the default adapters. `createApplication` in this layer accepts domain ports and owns the runtime for one application.

## Invariants

1. **Port dependence only**: interacts with the outside world exclusively through domain ports (`HostAdapter`, `ScopeTransportPort`, `SchedulerPort`, `SsrPort`).
2. **No infrastructure imports**: must never import from `../infrastructure`.
3. **Data-last currying**: verbs take configuration first and session or target last (`operation(config)(target)`).
4. **Zero-leak lifecycle**: manages abort boundaries, unsubscribes cleanly upon disposal, and bounds suspended sessions by TTL and capacity limits.

## Key Exports

- **Application factory**: `createApplication`, `Application`, `ApplicationOptions`, `ApplicationLimits`, `ApplicationPorts`.
- **Phase 2 Verbs**:
  - `mountSession`, `MountOptions`
  - `provide`, `ProvideOptions`
  - `injectToken`, `injectToken$`, `beginInjection`, `InjectOptions`
  - `injectAllTokens`, `injectAllTokens$`, `beginInjectAll`, `InjectAllOptions`
  - `readState`, `updateState`, `subscribeState`, `disposeSession`
  - `sessionAt`, `sessionStream`
  - `onMount`, `onDispose`, `onSuspend`, `onResume`, `onAdopt`
  - `merge`
- **Isolation & Contracts**: `assertOwnedSession`, `isOwnedSession`, `buildPorts`.

## Runtime ownership

- The application indexes live sessions by host and keyed identity. The lifecycle module rebinds a session while it retains that identity.
- Each session tracks its current suspend or resume attempt. The suspension pool owns TTL cancellation and eviction order for timed sessions. Pinned sessions stay in the live index until disposal.
- The singleton registry orders live registrations by token. The owning session caches its scoped and singleton factory results. Resolution walks the scope chain and delegates ownership and cache decisions to those modules.
