/**
 * Provider factory execution, caching/coalescing, and ancestor cycle detection.
 */

import { DocumentContextError } from '../../domain/model/errors'
import type { FactoryTools, ProviderRegistration } from '../../domain/model/blueprint'
import type { Host } from '../../domain/model/session'
import { assertResolvableToken, type TokenLike } from '../../domain/model/token'
import type { ApplicationRuntime } from '../context'
import type { SessionRuntime } from '../session'
import { waitForProvider, type ProviderWait } from '../scopes/provider-waits'
import {
    lastSingleRegistration,
    locateSingle,
    nearestStartingProvider,
    tokenName,
} from './locator'
import { dispatchRequest, probeForeignBeforeLocal } from './protocol-bridge'

const EMPTY_ANCESTORS: ReadonlySet<ProviderRegistration> = new Set()

/**
 * Resolve a single-value local candidate, letting any nearer external DOM listener answer first.
 *
 * @param runtime - The application runtime.
 * @param from - The host the request originates from.
 * @param session - The session that will produce the local value.
 * @param matchedSession - The session on `from`'s ancestor chain where the token was declared.
 * @param registration - The local provider registration.
 * @param token - The requested token.
 * @param requestedBy - The provider waiting on this dependency, when applicable.
 * @param ancestors - Active provider registrations on the current call chain.
 * @returns The resolved value.
 */
export function resolveSingleCandidate(
    runtime: ApplicationRuntime,
    from: Host,
    session: SessionRuntime<any>,
    matchedSession: SessionRuntime<any>,
    registration: ProviderRegistration,
    token: TokenLike,
    requestedBy?: ProviderWait,
    ancestors: ReadonlySet<ProviderRegistration> = EMPTY_ANCESTORS,
): Promise<unknown> {
    if (matchedSession.adapterHost !== from) {
        const probe = probeForeignBeforeLocal(runtime, from, matchedSession, token)
        if (probe.answered) {
            return Promise.resolve(probe.value)
        }
    }
    return resolveProviderValue(runtime, session, registration, requestedBy, ancestors)
}

function followSessionAbort(
    session: SessionRuntime<any>,
    promise: Promise<unknown>,
): Promise<unknown> {
    if (session.abortSignal.aborted) {
        return Promise.reject(disposalError(session))
    }
    return new Promise((resolve, reject) => {
        let settled = false
        const finish = (settle: () => void): void => {
            if (settled) {
                return
            }
            settled = true
            session.abortSignal.removeEventListener('abort', onAbort)
            settle()
        }
        const onAbort = (): void => {
            finish(() => {
                reject(disposalError(session))
            })
        }
        session.abortSignal.addEventListener('abort', onAbort, { once: true })
        promise.then(
            (value) => {
                finish(() => {
                    resolve(value)
                })
            },
            (error: unknown) => {
                finish(() => {
                    reject(error)
                })
            },
        )
    })
}

function disposalError(session: SessionRuntime<any>): DocumentContextError {
    const reason = session.abortSignal.reason
    if (reason instanceof DocumentContextError) {
        return reason
    }
    return new DocumentContextError(
        'DISPOSED_SESSION',
        'The session was disposed before the injection could finish.',
    )
}

/**
 * Resolve the value of a provider registration, honouring its lifecycle.
 *
 * The returned promise follows the session's abort boundary. Disposing the session rejects an
 * in-flight wait with `DISPOSED_SESSION`. Unsubscribing one caller does not cancel the factory.
 *
 * @param runtime - The application runtime.
 * @param session - The session the registration belongs to.
 * @param registration - The registration.
 * @param requestedBy - The provider waiting on this dependency, when applicable.
 * @param ancestors - Active provider registrations on the current call chain.
 * @returns The value.
 */
export function resolveProviderValue(
    runtime: ApplicationRuntime,
    session: SessionRuntime<any>,
    registration: ProviderRegistration,
    requestedBy?: ProviderWait,
    ancestors: ReadonlySet<ProviderRegistration> = EMPTY_ANCESTORS,
): Promise<unknown> {
    if (session.abortSignal.aborted) {
        return Promise.reject(disposalError(session))
    }
    const resolve = (): Promise<unknown> =>
        followSessionAbort(
            session,
            produceProviderValue(runtime, session, registration, ancestors),
        )
    return requestedBy === undefined
        ? resolve()
        : waitForProvider(requestedBy, session.providerWait(registration), resolve)
}

async function produceProviderValue(
    runtime: ApplicationRuntime,
    session: SessionRuntime<any>,
    registration: ProviderRegistration,
    ancestors: ReadonlySet<ProviderRegistration>,
): Promise<unknown> {
    if (registration.lifecycle === 'transient' || registration.lifecycle === 'prototype') {
        return runFactory(runtime, session, registration, ancestors)
    }
    if (session.resolving.has(registration) && ancestors.has(registration)) {
        throw new DocumentContextError(
            'CIRCULAR_DEPENDENCY',
            `Circular dependency detected for token "${tokenName(registration.token)}".`,
            { details: { token: tokenName(registration.token) } },
        )
    }
    return session.providerCache.resolve(registration, () =>
        runFactory(runtime, session, registration, ancestors),
    )
}

async function resolveDeclaredUses(
    runtime: ApplicationRuntime,
    session: SessionRuntime<any>,
    registration: ProviderRegistration,
    ancestors: ReadonlySet<ProviderRegistration>,
): Promise<ReadonlyMap<TokenLike, unknown>> {
    try {
        const resolved = new Map<TokenLike, unknown>()
        for (const used of registration.uses) {
            resolved.set(
                used,
                await resolveUsedValue(
                    runtime,
                    session,
                    used,
                    session.providerWait(registration),
                    ancestors,
                ),
            )
        }
        session.usedValues.set(registration, resolved)
        return resolved
    } finally {
        session.pendingUses.delete(registration)
    }
}

async function runFactory(
    runtime: ApplicationRuntime,
    session: SessionRuntime<any>,
    registration: ProviderRegistration,
    ancestors: ReadonlySet<ProviderRegistration>,
): Promise<unknown> {
    const token = registration.token
    if (session.resolving.has(registration)) {
        const overlappingFactory =
            (registration.lifecycle === 'transient' || registration.lifecycle === 'prototype') &&
            !ancestors.has(registration)
        if (!overlappingFactory) {
            throw new DocumentContextError(
                'CIRCULAR_DEPENDENCY',
                `Circular dependency detected for token "${tokenName(token)}".`,
                { details: { token: tokenName(token) } },
            )
        }
    }
    const nextAncestors = new Set(ancestors)
    nextAncestors.add(registration)
    session.resolving.add(registration)
    session.resolvingDepth.set(registration, (session.resolvingDepth.get(registration) ?? 0) + 1)
    let running = true
    try {
        const cached = session.usedValues.get(registration)
        let resolved: Map<TokenLike, unknown>
        if (cached !== undefined) {
            resolved = new Map(cached)
        } else if (registration.uses.length === 0) {
            resolved = new Map()
        } else {
            let inflight = session.pendingUses.get(registration)
            if (inflight === undefined) {
                inflight = resolveDeclaredUses(runtime, session, registration, nextAncestors)
                session.pendingUses.set(registration, inflight)
            }
            resolved = new Map(await inflight)
        }
        const tools: FactoryTools = {
            session,
            inject: async <U>(requested: TokenLike<U>): Promise<U> => {
                assertResolvableToken(requested)
                if (session.abortSignal.aborted) {
                    throw disposalError(session)
                }
                const source = running ? session.providerWait(registration) : undefined
                return (await followSessionAbort(
                    session,
                    resolveUsedValue(runtime, session, requested, source, nextAncestors),
                )) as U
            },
            use: <U>(requested: TokenLike<U>): U => {
                if (!resolved.has(requested)) {
                    throw new DocumentContextError(
                        'UNKNOWN_SERVICE',
                        `Token "${tokenName(requested)}" was not declared in "uses".`,
                        { details: { token: tokenName(requested) } },
                    )
                }
                return resolved.get(requested) as U
            },
        }
        return await registration.factory(tools)
    } finally {
        running = false
        const depth = (session.resolvingDepth.get(registration) ?? 1) - 1
        if (depth <= 0) {
            session.resolvingDepth.delete(registration)
            session.resolving.delete(registration)
        } else {
            session.resolvingDepth.set(registration, depth)
        }
    }
}

/**
 * Resolve a dependency declared through `uses`.
 *
 * A provider on an ancestor that is still `starting` is part of the declared graph. `uses` waits
 * for that factory instead of failing `UNKNOWN_SERVICE`. Element `inject` still waits until the
 * provider is `active`.
 *
 * @param runtime - The application runtime.
 * @param session - The session that declares the dependency.
 * @param token - The declared token.
 * @param requestedBy - The provider waiting on this dependency, when applicable.
 * @param ancestors - Active provider registrations on the current call chain.
 * @returns The value.
 * @throws A `DocumentContextError` with code `UNKNOWN_SERVICE` when the token cannot be resolved.
 */
export async function resolveUsedValue(
    runtime: ApplicationRuntime,
    session: SessionRuntime<any>,
    token: TokenLike,
    requestedBy?: ProviderWait,
    ancestors: ReadonlySet<ProviderRegistration> = EMPTY_ANCESTORS,
): Promise<unknown> {
    const own = lastSingleRegistration(session, token)
    if (own !== undefined) {
        const owned = runtime.singletons.resolveSingle(session, own)
        if (owned !== undefined) {
            return resolveProviderValue(
                runtime,
                owned.session,
                owned.registration,
                requestedBy,
                ancestors,
            )
        }
    }
    const starting = nearestStartingProvider(runtime, session, token)
    if (starting !== undefined) {
        return resolveSingleCandidate(
            runtime,
            session.adapterHost,
            starting.session,
            starting.matchedSession,
            starting.registration,
            token,
            requestedBy,
            ancestors,
        )
    }
    const location = locateSingle(runtime, session.adapterHost, token, session)
    if (location.kind === 'local') {
        return resolveSingleCandidate(
            runtime,
            session.adapterHost,
            location.session,
            location.matchedSession,
            location.registration,
            token,
            requestedBy,
            ancestors,
        )
    }
    if (location.kind === 'foreign' || !runtime.ports.host.scope.authoritative) {
        const values = dispatchRequest(runtime, session.adapterHost, token, false)
        if (values.length > 0) {
            return await values[0]
        }
    }
    throw new DocumentContextError(
        'UNKNOWN_SERVICE',
        `Cannot resolve token "${tokenName(token)}".`,
        { details: { token: tokenName(token) } },
    )
}
