/**
 * `inject` / `inject$` — resolve a single dependency (internal).
 *
 * Nearest-wins along the scope chain; only the **single-value** pool (`multi: false` providers).
 * No `AbortSignal` or `timeoutMs`. Unsubscribing `inject$` cancels without `errors$`.
 *
 * @see Application.inject
 * @see Application.inject$
 */

import { Observable } from 'rxjs'
import { DocumentContextError } from '../../domain/model/errors'
import { isSession, type Host, type LateTarget } from '../../domain/model/session'
import type { TokenLike } from '../../domain/model/token'
import { assertResolvableToken } from '../../domain/model/token'
import type { ApplicationRuntime } from '../context'
import type { SessionRuntime } from '../session'
import { assertOwnedSession } from '../application/isolation'
import { createPendingRequest, retryPendingRequest } from '../pending'
import { followInjectionTarget } from '../injection-target'
import { resolveSingleCandidate } from '../resolution/factory-runner'
import { findInFlightRegistration, joinsInFlight, locateSingle } from '../resolution/locator'
import { dispatchRequest } from '../resolution/protocol-bridge'
import { completeOnUnsubscribe } from './complete-on-unsubscribe'

/** Options for `inject` / `inject$`. */
export interface InjectOptions {
    /**
     * Wait for a provider to appear.
     *
     * Element targets wait for providers. Set `true` to keep waiting after a confirmed disconnect.
     * Browser session targets reject `UNKNOWN_SERVICE` on a miss unless `wait` is `true`.
     * SSR session targets reject on a miss regardless of this option.
     */
    readonly wait?: boolean
}

/** An injection that can be cancelled. */
export interface CancellableInjection {
    /** The promise that settles with the resolved value. */
    readonly promise: Promise<unknown>
    /** Cancel the injection. The pending request is released. */
    cancel(): void
}

/**
 * Start an injection.
 *
 * @param runtime - The application runtime.
 * @param token - The token to resolve.
 * @param options - The injection options.
 * @param target - The injection target: an element or a session.
 * @returns The cancellable injection.
 */
export function beginInjection<TTarget = unknown>(
    runtime: ApplicationRuntime,
    token: TokenLike,
    options: InjectOptions | undefined,
    target: LateTarget<TTarget>,
): CancellableInjection {
    assertResolvableToken(token)
    const wait = options?.wait ?? false
    let origin: SessionRuntime<any> | null = null
    let host: Host

    if (isSession(target)) {
        origin = assertOwnedSession(runtime, target)
        if (origin.isDisposed) {
            return rejected(
                new DocumentContextError(
                    'DISPOSED_SESSION',
                    'The session was disposed and cannot resolve dependencies.',
                ),
            )
        }
        host = origin.adapterHost
    } else {
        const resolved = runtime.ports.host.scope.hostOf(target)
        if (resolved === null) {
            if (runtime.ports.ssr !== undefined) {
                // On the server an injection can only target a session; there are no elements.
                return rejected(
                    new DocumentContextError(
                        'UNKNOWN_SERVICE',
                        'The server resolves dependencies from a session, not from an element.',
                    ),
                )
            }
            return rejected(
                new DocumentContextError(
                    'HOST_INVALID',
                    'The injection target is not a supported element.',
                ),
            )
        }
        host = resolved
    }

    const lifetime = { host, origin, wait }
    const location = locateSingle(runtime, host, token, origin)
    if (location.kind === 'local') {
        return followInjectionTarget(runtime, lifetime,
            resolveSingleCandidate(
                runtime,
                host,
                location.session,
                location.matchedSession,
                location.registration,
                token,
            ),
        )
    }
    const inFlight = findInFlightRegistration(runtime, host, token)
    if (inFlight !== undefined && joinsInFlight(inFlight.session, inFlight.registration)) {
        return followInjectionTarget(runtime, lifetime,
            resolveSingleCandidate(
                runtime,
                host,
                inFlight.session,
                inFlight.session,
                inFlight.registration,
                token,
            ),
        )
    }
    if (location.kind === 'foreign' || !runtime.ports.host.scope.authoritative) {
        // The provider may live in another application or another bundle: ask the event bus.
        const values = dispatchRequest(runtime, host, token, false)
        if (values.length > 0) {
            // `undefined` is a value. An empty list is the only "nobody answered" result.
            return followInjectionTarget(runtime, lifetime, Promise.resolve(values[0]))
        }
    }
    if (origin !== null && (!wait || host.kind === 'server')) {
        return rejected(
            new DocumentContextError(
                'UNKNOWN_SERVICE',
                `No provider for "${label(token)}" was found.`,
                { details: { token: label(token) } },
            ),
        )
    }

    let resolveFn: ((value: unknown) => void) | null = null
    let rejectFn: ((error: unknown) => void) | null = null
    const promise = new Promise<unknown>((resolve, reject) => {
        resolveFn = resolve
        rejectFn = reject
    })
    let pending: ReturnType<typeof createPendingRequest>
    try {
        pending = createPendingRequest(runtime, {
            token,
            multi: false,
            direction: 'from-bottom-to-top',
            host,
            origin,
            wait,
            onResolve: (values) => resolveFn?.(values[0]),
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

/**
 * @see Application.inject
 */
export function injectToken<T, TTarget = unknown>(
    runtime: ApplicationRuntime,
    token: TokenLike<T>,
    options: InjectOptions | undefined,
    target: LateTarget<TTarget>,
): Promise<T> {
    return beginInjection(runtime, token, options, target).promise as Promise<T>
}

/**
 * Cold stream: one emission then `complete()`, or `error` on failure. Unsubscribe = cancel (not an error).
 *
 * @see Application.inject$
 */
export function injectToken$<T, TTarget = unknown>(
    runtime: ApplicationRuntime,
    token: TokenLike<T>,
    options: InjectOptions | undefined,
    target: LateTarget<TTarget>,
): Observable<T> {
    return new Observable<T>((subscriber) => {
        const injection = beginInjection(runtime, token, options, target)
        const gate = completeOnUnsubscribe(subscriber)
        injection.promise.then(
            (value) => {
                if (gate.isFinished() || subscriber.closed) {
                    return
                }
                gate.markFinished()
                subscriber.next(value as T)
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

function rejected(error: DocumentContextError): CancellableInjection {
    return {
        promise: Promise.reject(error),
        cancel: () => undefined,
    }
}

function label(token: TokenLike): string {
    return typeof token === 'string' ? token : token.name
}
