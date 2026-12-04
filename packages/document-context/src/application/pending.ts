/**
 * Pending injections.
 *
 * An injection on an element waits until a provider shows up. The request is registered here so
 * that it can be retried whenever the environment changes, and so that it can be ended when the
 * target disconnects or its session is disposed.
 */

import { DocumentContextError } from '../domain/model/errors'
import type { ProviderRegistration } from '../domain/model/blueprint'
import type { Host } from '../domain/model/session'
import type { TokenLike } from '../domain/model/token'
import type { ApplicationRuntime, InjectDirection, PendingRequest } from './context'
import type { SessionRuntime } from './session'
import { watchInjectionConnection } from './injection-target'
import { resolveCapturedMultiGroups } from './multi-resolve'
import {
    chainFrom,
    collectInterleavedMultiGroups,
    dispatchRequest,
    locateSingle,
    probeForeignBeforeLocal,
    resolveProviderValue,
    type MultiGroup,
} from './resolver'

type AttemptTarget =
    | {
          readonly kind: 'local-single'
          readonly session: SessionRuntime<any>
          readonly registration: ProviderRegistration
      }
    | { readonly kind: 'local-multi'; readonly groups: readonly MultiGroup[] }
    | { readonly kind: 'foreign' }

interface InFlightAttempt {
    id: number
    target: AttemptTarget | null
}

export interface TrackedPendingRequest extends PendingRequest {
    readonly attempt: InFlightAttempt
}

/** The options of a pending request. */
export interface PendingRequestOptions {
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
    /** Called when the request resolves. */
    readonly onResolve: (values: unknown[]) => void
    /** Called when the request fails. */
    readonly onReject: (error: unknown) => void
}

/**
 * Create a pending request and register it on the application.
 *
 * @param runtime - The application runtime.
 * @param options - The request options.
 * @returns The pending request.
 * @throws A `DocumentContextError` with code `PENDING_LIMIT_EXCEEDED` when the application limit is
 * reached.
 */
export function createPendingRequest(
    runtime: ApplicationRuntime,
    options: PendingRequestOptions,
): TrackedPendingRequest {
    if (runtime.releaseSignal.aborted) {
        throw runtime.releaseSignal.reason
    }
    if (runtime.pending.size >= runtime.limits.maxPendingInjections) {
        throw new DocumentContextError(
            'PENDING_LIMIT_EXCEEDED',
            'The application reached its limit of pending injections.',
            { details: { limit: runtime.limits.maxPendingInjections } },
        )
    }
    const { connectivity } = runtime.ports.host
    let unsubscribe: (() => void) | null = null
    let detachOrigin: (() => void) | null = null
    const request: TrackedPendingRequest = {
        token: options.token,
        multi: options.multi,
        direction: options.direction,
        get host(): Host {
            return options.origin?.adapterHost ?? options.host
        },
        origin: options.origin,
        wait: options.wait,
        attempt: { id: 0, target: null },
        settled: false,
        resolve(values: unknown[]): void {
            if (request.settled) {
                return
            }
            request.settled = true
            release()
            options.onResolve(values)
        },
        reject(error: unknown): void {
            if (request.settled) {
                return
            }
            request.settled = true
            release()
            options.onReject(error)
        },
        release(): void {
            request.settled = true
            release()
        },
    }
    const release = (): void => {
        resetAttempt(request.attempt)
        unsubscribe?.()
        unsubscribe = null
        stopStructure()
        stopSessions()
        detachOwner()
        runtime.pending.delete(request)
    }
    let watchedOwner: SessionRuntime<any> | null = null
    const detachOwner = (): void => {
        detachOrigin?.()
        detachOrigin = null
        watchedOwner = null
    }
    const watchOwnerAbort = (owner: SessionRuntime<any>): void => {
        detachOwner()
        watchedOwner = owner
        const onOwnerDisposed = (): void => {
            if (request.settled) {
                return
            }
            // The element may have moved before this session aborted. The wait belongs to the
            // session that currently contains the target, not the one it started under.
            if (
                options.origin === null &&
                !chainFrom(options.host).includes(owner.adapterHost)
            ) {
                bindNearestOwner()
                schedulePendingRetry(runtime)
                return
            }
            const reason = owner.abortSignal.reason
            request.reject(
                reason instanceof DocumentContextError
                    ? reason
                    : new DocumentContextError(
                          'DISPOSED_SESSION',
                          'The session was disposed before the injection could finish.',
                      ),
            )
        }
        if (owner.abortSignal.aborted) {
            onOwnerDisposed()
        } else {
            owner.abortSignal.addEventListener('abort', onOwnerDisposed, { once: true })
            detachOrigin = () => {
                owner.abortSignal.removeEventListener('abort', onOwnerDisposed)
            }
        }
    }
    const bindNearestOwner = (): void => {
        if (options.origin !== null || request.settled) {
            return
        }
        const owner = nearestSession(runtime, options.host)
        if (owner === watchedOwner) {
            return
        }
        if (owner === null) {
            detachOwner()
            return
        }
        watchOwnerAbort(owner)
    }
    const structureStops: (() => void)[] = []
    let structureHost = request.host
    const stopStructure = (): void => {
        for (const stop of structureStops.splice(0)) {
            stop()
        }
    }
    const watchStructure = (): void => {
        stopStructure()
        if (request.settled) {
            return
        }
        structureHost = request.host
        for (const host of chainFrom(structureHost)) {
            structureStops.push(
                connectivity.subscribeStructure(host, () => {
                    if (request.settled) {
                        return
                    }
                    watchStructure()
                    bindNearestOwner()
                    schedulePendingRetry(runtime)
                }),
            )
        }
    }
    const stopSessions = runtime.onSessionsChanged(() => {
        if (request.host !== structureHost) {
            resetAttempt(request.attempt)
            watchStructure()
            schedulePendingRetry(runtime)
        }
        bindNearestOwner()
    })
    watchStructure()
    runtime.pending.add(request)
    if (options.origin !== null) {
        watchOwnerAbort(options.origin)
    } else {
        bindNearestOwner()
        unsubscribe = watchInjectionConnection(runtime, request.host, {
            wait: options.wait,
            connected: () => {
                bindNearestOwner()
                schedulePendingRetry(runtime)
            },
            reject: (error) => request.reject(error),
        })
    }
    return request
}

/**
 * Schedule a batched wake-up of the pending requests.
 *
 * The wake-up runs on the scheduler so that tests stay deterministic.
 *
 * @param runtime - The application runtime.
 */
export function schedulePendingRetry(runtime: ApplicationRuntime): void {
    runtime.ports.host.scheduler.microtask(() => {
        retryPendingRequests(runtime)
    })
}

/**
 * Retry every pending request of an application.
 *
 * @param runtime - The application runtime.
 */
export function retryPendingRequests(runtime: ApplicationRuntime): void {
    for (const request of [...runtime.pending]) {
        retryPendingRequest(runtime, request)
    }
}

function sameMultiGroups(a: readonly MultiGroup[], b: readonly MultiGroup[]): boolean {
    if (a.length !== b.length) {
        return false
    }
    for (let groupIndex = 0; groupIndex < a.length; groupIndex += 1) {
        const left = a[groupIndex]
        const right = b[groupIndex]
        if (left === undefined || right === undefined || left.session !== right.session) {
            return false
        }
        if (left.registrations.length !== right.registrations.length) {
            return false
        }
        for (let regIndex = 0; regIndex < left.registrations.length; regIndex += 1) {
            if (left.registrations[regIndex] !== right.registrations[regIndex]) {
                return false
            }
        }
    }
    return true
}

function resetAttempt(attempt: InFlightAttempt): void {
    attempt.id += 1
    attempt.target = null
}

function runAttempt<T>(
    request: PendingRequest,
    attempt: InFlightAttempt,
    target: AttemptTarget,
    promise: Promise<T>,
    toValues: (value: T) => unknown[],
): void {
    attempt.id += 1
    const attemptId = attempt.id
    attempt.target = target
    void promise.then(
        (value) => {
            if (request.settled || attempt.id !== attemptId) {
                return
            }
            request.resolve(toValues(value))
        },
        (error: unknown) => {
            if (request.settled || attempt.id !== attemptId) {
                return
            }
            resetAttempt(attempt)
            request.reject(error)
        },
    )
}

/**
 * Retry a single pending request.
 *
 * @param runtime - The application runtime.
 * @param request - The request.
 */
export function retryPendingRequest(runtime: ApplicationRuntime, request: TrackedPendingRequest): void {
    if (request.settled) {
        return
    }
    const { attempt } = request
    if (request.multi) {
        const groups = collectInterleavedMultiGroups(
            runtime,
            request.host,
            request.token,
            request.origin,
            false,
        )
        if (groups.length > 0) {
            const localOnly = groups.every(
                (group): group is Extract<typeof group, { readonly kind: 'local' }> =>
                    group.kind === 'local',
            )
            if (localOnly) {
                const localGroups: MultiGroup[] = groups.map((group) => ({
                    session: group.session,
                    registrations: group.registrations,
                }))
                if (
                    attempt.target?.kind === 'local-multi' &&
                    sameMultiGroups(attempt.target.groups, localGroups)
                ) {
                    return
                }
                runAttempt(
                    request,
                    attempt,
                    { kind: 'local-multi', groups: localGroups },
                    resolveCapturedMultiGroups(runtime, groups, request.direction),
                    (values) => values,
                )
                return
            }
            if (attempt.target?.kind === 'foreign') {
                return
            }
            runAttempt(
                request,
                attempt,
                { kind: 'foreign' },
                resolveCapturedMultiGroups(runtime, groups, request.direction),
                (values) => values,
            )
            return
        }
        resetAttempt(attempt)
        return
    }
    const location = locateSingle(runtime, request.host, request.token, request.origin)
    if (location.kind === 'local') {
        if (
            !runtime.ports.host.scope.authoritative &&
            location.matchedSession.adapterHost !== request.host
        ) {
            const probe = probeForeignBeforeLocal(
                runtime,
                request.host,
                location.matchedSession,
                request.token,
            )
            if (probe.answered) {
                if (attempt.target?.kind !== 'foreign') {
                    runAttempt(
                        request,
                        attempt,
                        { kind: 'foreign' },
                        Promise.resolve(probe.value),
                        (value) => [value],
                    )
                }
                return
            }
        }
        if (
            attempt.target?.kind === 'local-single' &&
            attempt.target.session === location.session &&
            attempt.target.registration === location.registration
        ) {
            return
        }
        runAttempt(
            request,
            attempt,
            {
                kind: 'local-single',
                session: location.session,
                registration: location.registration,
            },
            resolveProviderValue(runtime, location.session, location.registration),
            (value) => [value],
        )
        return
    }
    if (location.kind === 'foreign' || !runtime.ports.host.scope.authoritative) {
        if (attempt.target?.kind === 'foreign') {
            return
        }
        const values = dispatchRequest(runtime, request.host, request.token, false)
        if (values.length > 0) {
            runAttempt(
                request,
                attempt,
                { kind: 'foreign' },
                Promise.resolve(values[0]),
                (value) => [value],
            )
            return
        }
    }
    resetAttempt(attempt)
}

function nearestSession(
    runtime: ApplicationRuntime,
    host: Host,
): SessionRuntime<any> | null {
    for (const candidate of chainFrom(host)) {
        const session = runtime.sessions.get(candidate)
        if (session !== undefined && !session.isDisposed) {
            return session
        }
    }
    return null
}
