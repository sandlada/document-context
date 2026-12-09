/**
 * Retry scheduling and in-flight attempt state machine for pending injections.
 */

import type { ProviderRegistration } from '../domain/model/blueprint'
import type { ApplicationRuntime, PendingRequest } from './context'
import type { SessionRuntime } from './session'
import { resolveCapturedMultiGroups } from './multi-resolve'
import { resolveProviderValue } from './resolution/factory-runner'
import { locateSingle, type MultiGroup } from './resolution/locator'
import {
    collectInterleavedMultiGroups,
    dispatchRequest,
    probeForeignBeforeLocal,
} from './resolution/protocol-bridge'

type AttemptTarget =
    | {
          readonly kind: 'local-single'
          readonly session: SessionRuntime<any>
          readonly registration: ProviderRegistration
      }
    | { readonly kind: 'local-multi'; readonly groups: readonly MultiGroup[] }
    | { readonly kind: 'foreign' }

/** Tracks the current resolution attempt of a pending request. */
export interface InFlightAttempt {
    id: number
    target: AttemptTarget | null
}

/** A pending injection request augmented with its in-flight attempt state. */
export interface TrackedPendingRequest extends PendingRequest {
    readonly attempt: InFlightAttempt
}

/**
 * Invalidate any in-flight attempt on a pending request.
 *
 * @param attempt - The attempt state to reset.
 */
export function resetAttempt(attempt: InFlightAttempt): void {
    attempt.id += 1
    attempt.target = null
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

/**
 * Retry a single pending request.
 *
 * @param runtime - The application runtime.
 * @param request - The request.
 */
export function retryPendingRequest(
    runtime: ApplicationRuntime,
    request: TrackedPendingRequest,
): void {
    if (request.settled) {
        return
    }
    if (request.multi) {
        retryMultiRequest(runtime, request)
    } else {
        retrySingleRequest(runtime, request)
    }
}

function retryMultiRequest(runtime: ApplicationRuntime, request: TrackedPendingRequest): void {
    const { attempt } = request
    const groups = collectInterleavedMultiGroups(
        runtime,
        request.host,
        request.token,
        request.origin,
        false,
    )
    if (groups.length === 0) {
        resetAttempt(attempt)
        return
    }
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
}

function retrySingleRequest(runtime: ApplicationRuntime, request: TrackedPendingRequest): void {
    const { attempt } = request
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
