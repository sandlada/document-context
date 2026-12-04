/**
 * The port-driven application runtime.
 *
 * An `Application` owns its session indexes, suspension pool, singleton registry,
 * pending injections, and every Phase 2 verb. **Isolation boundary** — no mutable session state at
 * module scope. Verbs on a {@link Session} must use the same instance that mounted it
 * (`FOREIGN_SESSION` otherwise). {@link Application.release} is idempotent and disposes all sessions.
 */

import type { Observable, Subscription } from 'rxjs'
import { DocumentContextError } from '../domain/model/errors'
import type { Blueprint } from '../domain/model/blueprint'
import type { Host, LateTarget, MountTarget, Session } from '../domain/model/session'
import type { RegisteredService, TokenLike, UnbrandedTokenName } from '../domain/model/token'
import type {
    ApplicationLimits,
    ApplicationPorts,
    MultiCaptureState,
    SingleProbeState,
} from './context'
import type { ContextRequestDetail } from '../domain/ports/scope-transport'
import type { SessionRuntime } from './session'
import { mountSession, type MountOptions } from './api/mount'
import { injectToken, injectToken$, type InjectOptions } from './api/inject'
import {
    injectAllTokens,
    injectAllTokens$,
    type InjectAllOptions,
} from './api/inject-all'
import { updateState, type StateUpdate } from './api/update'
import { readState } from './api/read'
import { disposeSession } from './api/dispose'
import { subscribeState } from './api/subscribe'
import { sessionAt, sessionStream } from './api/session-stream'
import { assertOwnedSession } from './application/isolation'
import { buildPorts, type ApplicationOptions } from './application/ports-contract'
import { scheduleRecheck } from './scheduling'
import { handleConfirmedDisconnect } from './lifecycle/disconnect'
import { Suspensions } from './lifecycle/suspensions'
import { SingletonRegistry } from './scopes/singletons'
import { schedulePendingRetry, type TrackedPendingRequest } from './pending'

/**
 * User-side connectivity callbacks for {@link Application.attach}.
 *
 * Forwards facts the connectivity port already observes — does not replace the port. In-document
 * reparenting changes nearest session via `session$` without firing connect/disconnect here.
 */
export interface AttachConfig<TOwner = any> {
    /** Host became connected (not fired for in-document reparenting). */
    readonly onConnect?: () => void
    /** Host became disconnected. */
    readonly onDisconnect?: () => void
    /** Host adopted into another document / owner while staying connected. */
    readonly onAdopt?: (owner: TOwner) => void
}

/** The handle returned by {@link Application.attach}. */
export interface AttachHandle {
    /** Stop forwarding connectivity facts. */
    detach(): void
}

/**
 * A wired application: Phase 2 verbs bound to one runtime shell (`verb(config)(target)`).
 */
export interface Application<THost extends Host = Host, TTarget = unknown> {
    /** Ports this instance was built with (host adapter + optional SSR). */
    readonly ports: ApplicationPorts
    /** Caps such as {@link ApplicationLimits.maxPendingInjections}. */
    readonly limits: ApplicationLimits
    /**
     * Mount a blueprint. Returns the session **synchronously**; use {@link Session.ready} for init.
     *
     * Browser targets must be connected or `UNCONNECTED_HOST` is thrown. See {@link MountOptions}.
     *
     * @param blueprint - The blueprint to mount.
     * @param options - Keyed identity, TTL, conflict handling, starting abort.
     * @returns `(target) => session`.
     * @throws {@link DocumentContextError} for invalid options, an invalid or disconnected host,
     *   an invalid token, or a keyed conflict.
     */
    mount<S>(
        blueprint: Blueprint<S>,
        options?: MountOptions,
    ): (target: TTarget) => Session<S, THost>
    /**
     * Resolve one dependency (**nearest-wins**, single-value pool only; ignores `multi: true`).
     *
     * Element targets wait by default; session targets reject unless `wait: true`. No `signal` /
     * `timeoutMs`. Disposed session → `DISPOSED_SESSION`.
     *
     * @param token - Token or `namespace:name` string.
     * @param options - {@link InjectOptions}.
     * @returns `(target) => Promise<T>`.
     */
    inject<T>(token: TokenLike<T>, options?: InjectOptions): (target: LateTarget<TTarget>) => Promise<T>
    /**
     * Resolve a single dependency.
     *
     * @param token - The token name.
     * @param options - The injection options.
     * @returns A function that takes the injection target.
     */
    inject<K extends string>(
        token: K & UnbrandedTokenName,
        options?: InjectOptions,
    ): (target: LateTarget<TTarget>) => Promise<RegisteredService<K>>
    /**
     * Resolve a single dependency.
     *
     * @param token - The token name.
     * @param options - The injection options.
     * @returns A function that takes the injection target.
     */
    inject<T>(token: TokenLike<T> | UnbrandedTokenName, options?: InjectOptions): (target: LateTarget<TTarget>) => Promise<T>
    /**
     * Same resolution as {@link inject}, as a cold stream: one `next`, then `complete`. Unsubscribe
     * cancels (not an error).
     *
     * @param token - Token or string.
     * @param options - {@link InjectOptions}.
     * @returns `(target) => Observable<T>`.
     */
    inject$<T>(token: TokenLike<T>, options?: InjectOptions): (target: LateTarget<TTarget>) => Observable<T>
    /**
     * Resolve a single dependency as a stream.
     *
     * @param token - The token name.
     * @param options - The injection options.
     * @returns A function that takes the injection target.
     */
    inject$<K extends string>(
        token: K & UnbrandedTokenName,
        options?: InjectOptions,
    ): (target: LateTarget<TTarget>) => Observable<RegisteredService<K>>
    /**
     * Resolve a single dependency as a stream.
     *
     * @param token - The token name.
     * @param options - The injection options.
     * @returns A function that takes the injection target.
     */
    inject$<T>(token: TokenLike<T> | UnbrandedTokenName, options?: InjectOptions): (target: LateTarget<TTarget>) => Observable<T>
    /**
     * Collect every `multi: true` provider along the scope chain (never used by single-value `inject`).
     *
     * @param token - Token or string.
     * @param options - {@link InjectAllOptions} including `direction`.
     * @returns `(target) => Promise<T[]>`.
     */
    injectAll<T>(
        token: TokenLike<T>,
        options?: InjectAllOptions,
    ): (target: LateTarget<TTarget>) => Promise<T[]>
    /**
     * Collect every multi-value provider of a token.
     *
     * @param token - The token name.
     * @param options - The injection options.
     * @returns A function that takes the injection target.
     */
    injectAll<K extends string>(
        token: K & UnbrandedTokenName,
        options?: InjectAllOptions,
    ): (target: LateTarget<TTarget>) => Promise<RegisteredService<K>[]>
    /**
     * Collect every multi-value provider of a token.
     *
     * @param token - The token name.
     * @param options - The injection options.
     * @returns A function that takes the injection target.
     */
    injectAll<T>(token: TokenLike<T> | UnbrandedTokenName, options?: InjectAllOptions): (target: LateTarget<TTarget>) => Promise<T[]>
    /**
     * Same as {@link injectAll} as a cold one-shot stream. Unsubscribe cancels.
     *
     * @param token - Token or string.
     * @param options - {@link InjectAllOptions}.
     * @returns `(target) => Observable<T[]>`.
     */
    injectAll$<T>(
        token: TokenLike<T>,
        options?: InjectAllOptions,
    ): (target: LateTarget<TTarget>) => Observable<T[]>
    /**
     * Collect every multi-value provider of a token as a stream.
     *
     * @param token - The token name.
     * @param options - The injection options.
     * @returns A function that takes the injection target.
     */
    injectAll$<K extends string>(
        token: K & UnbrandedTokenName,
        options?: InjectAllOptions,
    ): (target: LateTarget<TTarget>) => Observable<RegisteredService<K>[]>
    /**
     * Collect every multi-value provider of a token as a stream.
     *
     * @param token - The token name.
     * @param options - The injection options.
     * @returns A function that takes the injection target.
     */
    injectAll$<T>(
        token: TokenLike<T> | UnbrandedTokenName,
        options?: InjectAllOptions,
    ): (target: LateTarget<TTarget>) => Observable<T[]>
    /**
     * Synchronous projection of the current snapshot (not live). Last snapshot when `disposed`.
     *
     * Annotate the selector parameter when `S` is not obvious — it is not inferred from the callback.
     *
     * @param selector - `(state) => projection`.
     * @returns `(session) => R`.
     */
    read<S = any, R = any>(selector: (state: S) => R): (session: Session<S, any>) => R
    /**
     * Replace the whole snapshot synchronously. Keys omitted in the return value are removed.
     *
     * Updater must not return a Promise. Throws leave state unchanged; `disposed` → `false`.
     *
     * @param updater - Next snapshot or synchronous `(state) => snapshot`.
     * @returns `(session) => boolean` — `false` when already disposed.
     */
    update<S = any>(updater: StateUpdate<S>): (session: Session<S, any>) => boolean
    /**
     * Subscribe to hot {@link Session.state$}. Ends when the session disposes.
     *
     * @param listener - Called for each snapshot (including the first).
     * @returns `(session) => Subscription`.
     */
    subscribe$<S>(listener: (state: S) => void): (session: Session<S, any>) => Subscription
    /**
     * Nearest **active**, connected session along the composed ancestor chain, or `null`.
     *
     * Hidden while `starting`. Same object reference after keyed resume (`===` stable).
     *
     * @param target - Element (or adapter target).
     * @returns Session or `null`.
     */
    sessionAt(target: TTarget): Session<any, THost> | null
    /**
     * Cold stream of the nearest active session (emit on subscribe + on changes). Follows in-document
     * moves without treating them as disconnect.
     *
     * @param target - Element (or adapter target).
     * @returns Observable of session or `null`.
     */
    session$(target: TTarget): Observable<Session<any, THost> | null>
    /**
     * Destroy a session synchronously. Further `update` returns `false`; `inject` rejects.
     *
     * @param session - Must belong to this application.
     */
    dispose(session: Session<any, any>): void
    /**
     * Attach user callbacks to connectivity facts for an existing session ({@link AttachConfig}).
     *
     * @param config - Connect / disconnect / adopt hooks.
     * @returns `(session) => handle` with `detach()`.
     */
    attach(config: AttachConfig): (session: Session<any, any>) => AttachHandle
    /**
     * Tear down this application: dispose all sessions, clear pending injections, detach transport.
     *
     * Idempotent. Required at end of SSR request handling after `dispose(session)`.
     */
    release(): void
}

class ApplicationImpl<THost extends Host, TTarget> implements Application<THost, TTarget> {
    readonly ports: ApplicationPorts
    readonly limits: ApplicationLimits
    readonly sessions = new Map<Host, SessionRuntime<any>>()
    readonly suspensions = new Suspensions()
    readonly singletons = new SingletonRegistry()
    readonly pending = new Set<TrackedPendingRequest>()
    readonly activeSingleProbes = new Map<ContextRequestDetail, SingleProbeState>()
    readonly activeMultiCaptures = new Map<ContextRequestDetail, MultiCaptureState>()
    released = false

    private readonly keyedSessions = new Map<string, SessionRuntime>()
    private readonly sessionListeners = new Set<() => void>()
    private readonly detachProviderChange: () => void
    private readonly releaseController = new AbortController()

    constructor(options: ApplicationOptions<THost, TTarget>) {
        const { ports, limits } = buildPorts(options)
        this.ports = ports
        this.limits = limits
        this.detachProviderChange = ports.host.scope.onProviderChange(() => {
            schedulePendingRetry(this)
        })
    }

    get releaseSignal(): AbortSignal {
        return this.releaseController.signal
    }

    registerSession(session: SessionRuntime<any>): void {
        this.sessions.set(session.adapterHost, session)
        if (session.token !== null) {
            this.keyedSessions.set(session.token, session)
        }
        this.notifySessionsChanged()
    }

    sessionByKey(token: string): SessionRuntime | undefined {
        return this.keyedSessions.get(token)
    }

    rebindSession(session: SessionRuntime, host: Host): void {
        this.sessions.delete(session.adapterHost)
        session.rebind(host)
        this.sessions.set(host, session)
    }

    unregisterSession(session: SessionRuntime<any>): void {
        if (this.sessions.get(session.adapterHost) === session) {
            this.sessions.delete(session.adapterHost)
        }
        if (session.token !== null && this.keyedSessions.get(session.token) === session) {
            this.keyedSessions.delete(session.token)
        }
        this.notifySessionsChanged()
    }

    notifySessionsChanged(): void {
        for (const listener of [...this.sessionListeners]) {
            listener()
        }
    }

    onSessionsChanged(listener: () => void): () => void {
        this.sessionListeners.add(listener)
        return () => {
            this.sessionListeners.delete(listener)
        }
    }

    mount<S>(blueprint: Blueprint<S>, options?: MountOptions): (target: TTarget) => Session<S, THost> {
        return (target: TTarget): Session<S, THost> =>
            mountSession(this, blueprint, options, target) as unknown as Session<S, THost>
    }

    inject<T>(token: TokenLike<T>, options?: InjectOptions): (target: LateTarget<TTarget>) => Promise<T>
    inject<K extends string>(
        token: K & UnbrandedTokenName,
        options?: InjectOptions,
    ): (target: LateTarget<TTarget>) => Promise<RegisteredService<K>>
    inject<T>(token: TokenLike<T> | UnbrandedTokenName, options?: InjectOptions): (target: LateTarget<TTarget>) => Promise<T>
    inject(
        token: TokenLike<any> | string,
        options?: InjectOptions,
    ): (target: LateTarget<TTarget>) => Promise<any> {
        return (target: LateTarget<TTarget>) =>
            injectToken(this, token as TokenLike<any>, options, target)
    }

    inject$<T>(token: TokenLike<T>, options?: InjectOptions): (target: LateTarget<TTarget>) => Observable<T>
    inject$<K extends string>(
        token: K & UnbrandedTokenName,
        options?: InjectOptions,
    ): (target: LateTarget<TTarget>) => Observable<RegisteredService<K>>
    inject$<T>(token: TokenLike<T> | UnbrandedTokenName, options?: InjectOptions): (target: LateTarget<TTarget>) => Observable<T>
    inject$(
        token: TokenLike<any> | string,
        options?: InjectOptions,
    ): (target: LateTarget<TTarget>) => Observable<any> {
        return (target: LateTarget<TTarget>) => injectToken$(this, token as TokenLike<any>, options, target)
    }

    injectAll<T>(
        token: TokenLike<T>,
        options?: InjectAllOptions,
    ): (target: LateTarget<TTarget>) => Promise<T[]>
    injectAll<K extends string>(
        token: K & UnbrandedTokenName,
        options?: InjectAllOptions,
    ): (target: LateTarget<TTarget>) => Promise<RegisteredService<K>[]>
    injectAll<T>(token: TokenLike<T> | UnbrandedTokenName, options?: InjectAllOptions): (target: LateTarget<TTarget>) => Promise<T[]>
    injectAll(
        token: TokenLike<any> | string,
        options?: InjectAllOptions,
    ): (target: LateTarget<TTarget>) => Promise<any[]> {
        return (target: LateTarget<TTarget>) =>
            injectAllTokens(this, token as TokenLike<any>, options, target)
    }

    injectAll$<T>(
        token: TokenLike<T>,
        options?: InjectAllOptions,
    ): (target: LateTarget<TTarget>) => Observable<T[]>
    injectAll$<K extends string>(
        token: K & UnbrandedTokenName,
        options?: InjectAllOptions,
    ): (target: LateTarget<TTarget>) => Observable<RegisteredService<K>[]>
    injectAll$<T>(
        token: TokenLike<T> | UnbrandedTokenName,
        options?: InjectAllOptions,
    ): (target: LateTarget<TTarget>) => Observable<T[]>
    injectAll$(
        token: TokenLike<any> | string,
        options?: InjectAllOptions,
    ): (target: LateTarget<TTarget>) => Observable<any[]> {
        return (target: LateTarget<TTarget>) =>
            injectAllTokens$(this, token as TokenLike<any>, options, target)
    }

    read<S = any, R = any>(selector: (state: S) => R): (session: Session<S, any>) => R {
        return (session: Session<S, any>) => readState(this, session, selector)
    }

    update<S = any>(update: StateUpdate<S>): (session: Session<S, any>) => boolean {
        return (session: Session<S, any>) => updateState(this, session, update)
    }

    subscribe$<S>(listener: (state: S) => void): (session: Session<S, any>) => Subscription {
        return (session: Session<S, any>) => subscribeState(this, session, listener)
    }

    sessionAt(target: TTarget): Session<any, THost> | null {
        return sessionAt(this, target) as Session<any, THost> | null
    }

    session$(target: TTarget): Observable<Session<any, THost> | null> {
        return sessionStream(this, target) as Observable<Session<any, THost> | null>
    }

    dispose(session: Session<any, any>): void {
        disposeSession(this, session)
    }

    attach(config: AttachConfig): (session: Session<any, any>) => AttachHandle {
        return (session: Session<any, any>): AttachHandle => {
            const owned = assertOwnedSession(this, session)
            if (owned.isDisposed || owned.abortController.signal.aborted) {
                return {
                    detach: () => undefined,
                }
            }
            const { connectivity } = this.ports.host
            let detached = false
            const unsubscribe = connectivity.subscribe(owned.adapterHost, (connected, adoptedDoc) => {
                if (detached) {
                    return
                }
                if (adoptedDoc !== undefined) {
                    config.onAdopt?.(adoptedDoc)
                    if (!connected) {
                        config.onDisconnect?.()
                    }
                    return
                }
                if (connected) {
                    config.onConnect?.()
                } else {
                    config.onDisconnect?.()
                }
            })
            const detach = (): void => {
                if (detached) {
                    return
                }
                detached = true
                owned.abortController.signal.removeEventListener('abort', detach)
                unsubscribe()
            }
            owned.abortController.signal.addEventListener('abort', detach, { once: true })
            return {
                detach,
            }
        }
    }

    release(): void {
        if (this.released) {
            return
        }
        this.released = true
        const reason = new DocumentContextError(
            'DISPOSED_SESSION',
            'The application was released before the injection could finish.',
        )
        this.releaseController.abort(reason)
        for (const session of [...this.sessions.values()]) {
            session.dispose('explicit')
        }
        for (const request of [...this.pending]) {
            request.reject(reason)
        }
        this.sessions.clear()
        this.keyedSessions.clear()
        this.pending.clear()
        this.sessionListeners.clear()
        this.detachProviderChange()
    }
}

/**
 * Wire ports into an isolated application (zero DOM unless the host adapter touches it).
 *
 * Prefer `@sandlada/document-context/infrastructure/dom` or `.../ssr` factories, or the root entry
 * {@link createApplication} for a pre-wired browser stack.
 *
 * @example
 * ```ts
 * import { createContext } from '@sandlada/document-context'
 * import { createApplication } from '@sandlada/document-context/application'
 * import { createDomHostAdapter } from '@sandlada/document-context/infrastructure/dom'
 *
 * // Create custom isolated application instance
 * const app = createApplication({ host: createDomHostAdapter() })
 *
 * const blueprint = createContext({ isolated: true })
 * const host = document.getElementById('sandbox-root')!
 * const session = app.mount(blueprint)(host)
 * await session.ready
 *
 * const isIsolated = app.read((s: { isolated: boolean }) => s.isolated)(session)
 * console.log(isIsolated) // true
 * ```
 *
 * @param options - The host adapter, the optional SSR port and optional limits.
 * @returns The application.
 */
export function createApplication<THost extends Host = Host, TTarget = unknown>(
    options: ApplicationOptions<THost, TTarget>,
): Application<THost, TTarget> {
    return new ApplicationImpl<THost, TTarget>(options)
}
