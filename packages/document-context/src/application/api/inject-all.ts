/**
 * `injectAll` / `injectAll$` — collect multi-value providers (internal).
 *
 * Only `multi: true` registrations. Default order: `from-bottom-to-top` (nearest first).
 *
 * @see Application.injectAll
 * @see Application.injectAll$
 */

import { Observable } from 'rxjs'
import { DocumentContextError } from '../../domain/model/errors'
import { isSession, type Host, type LateTarget } from '../../domain/model/session'
import type { TokenLike } from '../../domain/model/token'
import { assertResolvableToken } from '../../domain/model/token'
import type { ApplicationRuntime, InjectDirection } from '../context'
import type { SessionRuntime } from '../session'
import { assertOwnedSession } from '../application/isolation'
import { createPendingRequest, retryPendingRequest } from '../pending'
import { followInjectionTarget } from '../injection-target'
import { resolveCapturedMultiGroups } from '../multi-resolve'
import { collectInterleavedMultiGroups } from '../resolution/protocol-bridge'
import { completeOnUnsubscribe } from './complete-on-unsubscribe'

/** Options for `injectAll` / `injectAll$`. */
export interface InjectAllOptions {
    /** Same wait semantics as {@link InjectOptions.wait}. */
    readonly wait?: boolean
    /**
     * Scope-chain ordering for collected values.
     *
     * - `from-bottom-to-top` (default) — nearest → farthest.
     * - `from-top-to-bottom` — farthest → nearest.
     */
    readonly direction?: InjectDirection
}

/**
 * Start a multi-value injection.
 *
 * @param runtime - The application runtime.
 * @param token - The token to collect.
 * @param options - The injection options.
 * @param target - The injection target.
 * @returns The promise with the collected values.
 */
export function beginInjectAll<TTarget = unknown>(
    runtime: ApplicationRuntime,
    token: TokenLike,
    options: InjectAllOptions | undefined,
    target: LateTarget<TTarget>,
): { promise: Promise<unknown[]>; cancel: () => void } {
    assertResolvableToken(token)
    const wait = options?.wait ?? false
    const direction = options?.direction ?? 'from-bottom-to-top'
    let origin: SessionRuntime<any> | null = null
    let host: Host

    if (isSession(target)) {
        origin = assertOwnedSession(runtime, target)
        if (origin.isDisposed) {
            return {
                promise: Promise.reject(
                    new DocumentContextError(
                        'DISPOSED_SESSION',
                        'The session was disposed and cannot resolve dependencies.',
                    ),
                ),
                cancel: () => undefined,
            }
        }
        host = origin.adapterHost
    } else {
        const resolved = runtime.ports.host.scope.hostOf(target)
        if (resolved === null) {
            const error = runtime.ports.ssr === undefined
                ? new DocumentContextError(
                    'HOST_INVALID',
                    'The injection target is not a supported element.',
                )
                : new DocumentContextError(
                    'UNKNOWN_SERVICE',
                    'The server resolves dependencies from a session, not from an element.',
                )
            return {
                promise: Promise.reject(error),
                cancel: () => undefined,
            }
        }
        host = resolved
    }

    const groups = collectInterleavedMultiGroups(runtime, host, token, origin, true)
    if (groups.length > 0) {
        return followInjectionTarget(runtime, { host, origin, wait },
            resolveCapturedMultiGroups(runtime, groups, direction),
        )
    }
    if (origin !== null && (!wait || host.kind === 'server')) {
        // A session target never grows new registrations: an empty result is final
        // unless a browser caller asked to wait for a provider that may appear later.
        return {
            promise: Promise.resolve([]),
            cancel: () => undefined,
        }
    }

    let resolveFn: ((value: unknown[]) => void) | null = null
    let rejectFn: ((error: unknown) => void) | null = null
    const promise = new Promise<unknown[]>((resolve, reject) => {
        resolveFn = resolve
        rejectFn = reject
    })
    let pending: ReturnType<typeof createPendingRequest>
    try {
        pending = createPendingRequest(runtime, {
            token,
            multi: true,
            direction,
            host,
            origin,
            wait,
            onResolve: (values) => resolveFn?.(values),
            onReject: (error) => rejectFn?.(error),
        })
    } catch (error) {
        return {
            promise: Promise.reject(error),
            cancel: () => undefined,
        }
    }
    retryPendingRequest(runtime, pending)
    return {
        promise,
        cancel: () => {
            pending.release()
        },
    }
}

/** @see Application.injectAll */
export function injectAllTokens<T, TTarget = unknown>(
    runtime: ApplicationRuntime,
    token: TokenLike<T>,
    options: InjectAllOptions | undefined,
    target: LateTarget<TTarget>,
): Promise<T[]> {
    return beginInjectAll(runtime, token, options, target).promise as Promise<T[]>
}

/**
 * @see Application.injectAll$
 *
 * Emits once then completes when at least one multi provider exists (session targets may complete
 * empty). Element targets with `wait` default may stay pending until providers appear.
 */
export function injectAllTokens$<T, TTarget = unknown>(
    runtime: ApplicationRuntime,
    token: TokenLike<T>,
    options: InjectAllOptions | undefined,
    target: LateTarget<TTarget>,
): Observable<T[]> {
    return new Observable<T[]>((subscriber) => {
        const injection = beginInjectAll(runtime, token, options, target)
        const gate = completeOnUnsubscribe(subscriber)
        injection.promise.then(
            (values) => {
                if (gate.isFinished() || subscriber.closed) {
                    return
                }
                gate.markFinished()
                subscriber.next(values as T[])
                subscriber.complete()
            },
            (error: unknown) => {
                if (gate.isFinished() || subscriber.closed) {
                    return
                }
                gate.markFinished()
                subscriber.error(error)
            },
        )
        return () => {
            gate.markFinished()
            injection.cancel()
        }
    })
}

