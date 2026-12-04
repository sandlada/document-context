/**
 * Internal contracts shared by the application runtime.
 *
 * Everything in this module is internal: the public surface lives in `src/application/api`.
 */

import type { HostAdapter } from '../domain/ports/host'
import type { ContextRequestDetail } from '../domain/ports/scope-transport'
import type { SsrPort } from '../domain/ports/ssr'
import type { Host } from '../domain/model/session'
import type { TokenLike } from '../domain/model/token'
import type { ProviderRegistration } from '../domain/model/blueprint'
import type { SessionRuntime } from './session'
import type { Suspensions } from './lifecycle/suspensions'
import type { SingletonRegistry } from './scopes/singletons'
import type { TrackedPendingRequest } from './pending'

/** The ports a composition root hands to `createApplication`. */
export interface ApplicationPorts {
    /** The host adapter: connectivity, scheduling, scope transport and keyed identity. */
    readonly host: HostAdapter
    /** Optional SSR support for placeholder hosts. */
    readonly ssr?: SsrPort
}

/**
 * Per-{@link Application} resource caps (PORT #4).
 *
 * Configurable via `createApplication({ limits: { … } })` or root {@link DomApplicationOptions.limits}.
 */
export interface ApplicationLimits {
    /**
     * Maximum keyed sessions in `suspended` at once. Default `32`.
     *
     * Further suspensions dispose the oldest suspended session (`disposed` reason `cap`).
     */
    readonly maxSuspendedSessions: number
    /**
     * Maximum concurrent pending `inject` / `injectAll` waits in this application. Default `1024`.
     *
     * Additional waits reject with `PENDING_LIMIT_EXCEEDED` (not written to `errors$`).
     */
    readonly maxPendingInjections: number
}

/** The default application limits. */
export const DEFAULT_LIMITS: ApplicationLimits = Object.freeze({
    maxSuspendedSessions: 32,
    maxPendingInjections: 1024,
})

/** The direction `injectAll` walks the scope chain in. */
export type InjectDirection = 'from-bottom-to-top' | 'from-top-to-bottom'

/** A pending injection request. */
export interface PendingRequest {
    /** The requested token. */
    readonly token: TokenLike
    /** Whether the request collects every provider. */
    readonly multi: boolean
    /** The direction used to order multi results. */
    readonly direction: InjectDirection
    /** The host the request originates from. */
    readonly host: Host
    /** The session that owns the request, when the target was a session. */
    readonly origin: SessionRuntime<any> | null
    /** Whether the request survives a disconnect of the target. */
    readonly wait: boolean
    /** Whether the request already settled. */
    settled: boolean
    /** Resolve the request with the collected values. */
    resolve(values: unknown[]): void
    /** Reject the request. Factory failures are forwarded unchanged. */
    reject(error: unknown): void
    /** Release every resource the request holds. */
    release(): void
}

/** Probe state for checking whether an external W3C provider sits nearer than a local one. */
export interface SingleProbeState {
    /** Nearest local session along the host chain where probing must stop. */
    readonly stopAt: SessionRuntime<any>
    /** Set to `true` once bubbling reaches `stopAt`. */
    reachedLocal: boolean
}

/** One source group captured during interleaved multi-provider bubbling. */
export type MultiCaptureGroup =
    | {
          readonly kind: 'local'
          readonly session: SessionRuntime<any>
          readonly registrations: readonly ProviderRegistration[]
      }
    | {
          readonly kind: 'foreign'
          readonly source: unknown
          readonly values: unknown[]
      }

/** Capture state for collecting multi-provider groups in DOM bubbling order. */
export interface MultiCaptureState {
    /** Ordered groups recorded as the context request bubbles. */
    readonly groups: MultiCaptureGroup[]
    /** Local sessions already recorded during bubbling. */
    readonly visitedLocalSessions: Set<SessionRuntime<any>>
    /** Foreign response groups keyed by transport `source`. */
    readonly foreignBySource: Map<unknown, Extract<MultiCaptureGroup, { readonly kind: 'foreign' }>>
}

/** Shared state and services for one application instance. */
export interface ApplicationRuntime {
    /** The ports this application was built with. */
    readonly ports: ApplicationPorts
    /** The application level limits. */
    readonly limits: ApplicationLimits
    /** Sessions by host. */
    readonly sessions: ReadonlyMap<Host, SessionRuntime>
    /** Find the live owner of a keyed identity, including an in-flight transition. */
    sessionByKey(token: string): SessionRuntime | undefined
    /** Suspended session timers and capacity. */
    readonly suspensions: Suspensions
    /** The live singleton registrations in application registration order. */
    readonly singletons: SingletonRegistry
    /** Pending injection requests. */
    readonly pending: Set<TrackedPendingRequest>
    /** In-flight single-value probes keyed by request detail. */
    readonly activeSingleProbes: Map<ContextRequestDetail, SingleProbeState>
    /** In-flight multi-value captures keyed by request detail. */
    readonly activeMultiCaptures: Map<ContextRequestDetail, MultiCaptureState>
    /** Whether the application was released. */
    readonly released: boolean
    /** Aborts element injections owned by this application when it is released. */
    readonly releaseSignal: AbortSignal
    /** Register a session under its host and keyed identity. */
    registerSession(session: SessionRuntime<any>): void
    /** Move a session's host binding while retaining its keyed identity. */
    rebindSession(session: SessionRuntime, host: Host): void
    /** Drop this session's host and keyed bindings. */
    unregisterSession(session: SessionRuntime<any>): void
    /** Notify observers that the set of sessions changed. */
    notifySessionsChanged(): void
    /** Observe session set changes. */
    onSessionsChanged(listener: () => void): () => void
}
