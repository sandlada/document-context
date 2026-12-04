/**
 * Session and host vocabulary.
 *
 * The {@link Host} is the stable facade a session is bound to. It survives suspension and
 * resuscitation: after a keyed session resumes on a different element, `session.host` is still the
 * same object, but `native()` points at the new element.
 */

import type { Observable } from 'rxjs'
import type { DocumentContextError } from './errors'
import type { LifecycleEvent, SessionStatus } from './lifecycle'

/** Marker used to recognise a session without relying on `instanceof` across bundles. */
export const sessionBrand: unique symbol = Symbol('document-context.session')

/** Where a host lives. */
export type HostKind = 'element' | 'server'

/**
 * A DOM-like event delivered through {@link Host.on}.
 *
 * The domain layer never touches DOM globals, so the event shape is described structurally.
 */
export interface HostEvent {
    readonly type: string
    readonly target: unknown
    readonly currentTarget: unknown
    readonly defaultPrevented: boolean
    readonly detail?: unknown
    readonly [key: string]: unknown
}

/** Listener signature for {@link Host.on}. */
export type HostEventListener = (event: HostEvent) => void

/** Options accepted by {@link Host.on}. */
export interface HostListenerOptions {
    readonly signal?: AbortSignal
}

/**
 * The external face of the node a session is bound to.
 *
 * @typeParam TNative - The underlying platform object (`Element` in the browser).
 */
export interface Host<TNative = unknown> {
    /** Whether this host lives in an element-capable environment. */
    readonly kind: HostKind
    /** Whether the host is currently attached to its environment. */
    readonly isConnected: boolean
    /** The composed ancestor host, or `null` at the end of the chain. */
    readonly parent: Host | null
    /**
     * The underlying platform object (always dereferenced; E-3).
     *
     * Does not throw during suspension solely because the node was detached. Server hosts have no
     * native object.
     *
     * @throws When the host does not expose a native object (server hosts).
     */
    native(): TNative
    /**
     * Register a DOM listener on the current native object.
     *
     * @param type - The event type.
     * @param listener - The listener.
     * @param options - Listener options, including an optional `signal`.
     * @returns A function that removes the listener.
     */
    on(type: string, listener: HostEventListener, options?: HostListenerOptions): () => void
}

/**
 * A non-DOM placeholder host used by SSR.
 *
 * Always connected until the request disposes the session. No parent chain, events, or `native()`.
 * `inject` targets must be the {@link Session} handle (element targets → `UNKNOWN_SERVICE`).
 */
export interface ServerHost {
    readonly kind: 'server'
}

/** Everything `mount` accepts as its final argument in the browser. */
export type MountTarget = Element | ServerHost

/**
 * Everything `inject` accepts as its final argument.
 *
 * **Element** — walks the composed ancestor chain; waits for providers by default.
 * **Session** — resolves only within that session's blueprint and active ancestors; rejects
 * immediately with `UNKNOWN_SERVICE` unless `wait: true` is set for a browser session.
 *
 * @typeParam TTarget - The raw element type of the host adapter.
 */
export type LateTarget<TTarget = Element> = TTarget | Session<any, any>

/**
 * The synchronous handle returned by `mount`.
 *
 * Exists immediately with `status: 'starting'`. `ready` settles when initialization succeeds or
 * fails. Keyed sessions may fulfill `ready` while `suspended` (init disconnect). Verbs on this
 * session must use the same `Application` instance that mounted it (`FOREIGN_SESSION` otherwise).
 *
 * @typeParam S - The state shape.
 * @typeParam THost - The host flavour exposed by the owning adapter.
 */
export interface Session<S, THost extends Host = Host> {
    /**
     * Stable host facade (same object after suspend/resume).
     *
     * `native()` on the current element after resuscitation.
     */
    readonly host: THost
    /** Keyed identity from `mount` options, or `null` for anonymous sessions (disconnect → dispose). */
    readonly token: string | null
    /** Current lifecycle phase. See {@link SessionStatus}. */
    readonly status: SessionStatus
    /**
     * Initialization completion.
     *
     * Rejects on fatal init (`onMount`, eager, `UNCONNECTED_HOST` for anonymous, `signal` abort).
     * Resolves when keyed init ends suspended without running `onMount`.
     */
    readonly ready: Promise<void>
    /**
     * Hot snapshot stream (RX #5).
     *
     * Replays current snapshot on subscribe; pushes synchronously after successful `update` (reference
     * equality dedupes). Still pushes while `suspended`. Completes on `disposed`.
     */
    readonly state$: Observable<S>
    /**
     * Hot non-fatal error stream.
     *
     * `SINGLETON_CONFLICT`, `HOOK_ERROR`, etc. Does not replay full history; buffers during init.
     * Completes after dispose cleanup settles.
     */
    readonly errors$: Observable<DocumentContextError>
    /**
     * Hot lifecycle event stream (RX #6).
     *
     * Replays backing event for current status on subscribe. Completes on `disposed`.
     */
    readonly lifecycle$: Observable<LifecycleEvent>
    /** Aborted when the session is disposed. Safe for `fetch` and internal abort-bounded work. */
    readonly abortSignal: AbortSignal
    /**
     * Dispose the session and wait for the asynchronous cleanup to settle.
     *
     * @returns A promise that resolves when every cleanup settled.
     */
    [Symbol.asyncDispose](): Promise<void>
}

/**
 * Whether the given value is a session handle.
 *
 * @param value - The value to test.
 * @returns `true` when `value` carries the session brand.
 */
export function isSession(value: unknown): value is Session<any, any> {
    return (
        typeof value === 'object' &&
        value !== null &&
        sessionBrand in (value as Record<symbol, unknown>)
    )
}
