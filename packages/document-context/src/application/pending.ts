/**
 * Pending injections.
 *
 * An injection on an element waits until a provider shows up. The request is registered here so
 * that it can be retried whenever the environment changes, and so that it can be ended when the
 * target disconnects or its session is disposed.
 */

import { DocumentContextError } from '../domain/model/errors'
import type { Host } from '../domain/model/session'
import type { TokenLike } from '../domain/model/token'
import type { ApplicationRuntime, InjectDirection } from './context'
import type { SessionRuntime } from './session'
import { watchInjectionConnection } from './injection-target'
import { chainFrom, nearestSession } from './resolution/locator'
import {
    resetAttempt,
    schedulePendingRetry,
    type TrackedPendingRequest,
} from './pending-retry'

export {
    retryPendingRequest,
    retryPendingRequests,
    schedulePendingRetry,
    type TrackedPendingRequest,
} from './pending-retry'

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
