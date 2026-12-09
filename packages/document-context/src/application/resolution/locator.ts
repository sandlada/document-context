/**
 * Provider location along the host ancestor chain.
 *
 * Locates single-value and multi-value provider registrations in local application sessions and
 * detects foreign declarations on the Context Protocol scope.
 */

import type { ProviderRegistration } from '../../domain/model/blueprint'
import type { Host } from '../../domain/model/session'
import type { TokenLike } from '../../domain/model/token'
import type { ApplicationRuntime } from '../context'
import type { SessionRuntime } from '../session'

const EMPTY_ANCESTORS: ReadonlySet<ProviderRegistration> = new Set()

/** A provider group of one host, used by `injectAll`. */
export interface MultiGroup {
    /** The session owning the registrations. */
    readonly session: SessionRuntime<any>
    /** The registrations in blueprint order. */
    readonly registrations: readonly ProviderRegistration[]
}

/** Where a single-value dependency was found. */
export type SingleLocation =
    | {
          readonly kind: 'local'
          readonly session: SessionRuntime<any>
          readonly matchedSession: SessionRuntime<any>
          readonly registration: ProviderRegistration
      }
    | { readonly kind: 'foreign' }
    | { readonly kind: 'none' }

/** Where a multi-value dependency was found. */
export type MultiLocation =
    | { readonly kind: 'local'; readonly groups: readonly MultiGroup[] }
    | { readonly kind: 'foreign' }
    | { readonly kind: 'none' }

/**
 * The display name of a token.
 *
 * @param token - The token.
 * @returns The public name, or the debug name of a private token.
 */
export function tokenName(token: TokenLike): string {
    return typeof token === 'string' ? token : token.name
}

/**
 * The composed ancestor chain of a host, nearest first.
 *
 * @param host - The host to start from.
 * @returns The chain, ending with the outermost host.
 */
export function chainFrom(host: Host): Host[] {
    const chain: Host[] = []
    const seen = new Set<Host>()
    let current: Host | null = host
    while (current !== null && !seen.has(current)) {
        seen.add(current)
        chain.push(current)
        current = current.parent
    }
    return chain
}

/**
 * The last single-value registration of a token in a blueprint.
 *
 * Later registrations override earlier ones. `multi: true` registrations are **not** single-value
 * registrations: they accumulate for `injectAll` and never answer a single-value `inject`.
 *
 * @param session - The session.
 * @param token - The token.
 * @returns The registration, or `undefined`.
 */
export function lastSingleRegistration(
    session: SessionRuntime<any>,
    token: TokenLike,
): ProviderRegistration | undefined {
    let found: ProviderRegistration | undefined
    for (const registration of session.blueprint.providers) {
        if (registration.token === token && !registration.multi) {
            found = registration
        }
    }
    return found
}

/**
 * Locate the nearest single-value provider of a token.
 *
 * @param runtime - The application runtime.
 * @param from - The host the resolution starts from.
 * @param token - The token to resolve.
 * @param origin - The session that started the resolution, if any.
 * @returns Where the provider was found.
 */
export function locateSingle(
    runtime: ApplicationRuntime,
    from: Host,
    token: TokenLike,
    origin: SessionRuntime<any> | null,
): SingleLocation {
    if (origin !== null) {
        const own = lastSingleRegistration(origin, token)
        if (own !== undefined) {
            const owned = runtime.singletons.resolveSingle(origin, own)
            if (
                owned !== undefined &&
                (owned.session.status === 'active' || owned.session === origin)
            ) {
                return {
                    kind: 'local',
                    session: owned.session,
                    matchedSession: origin,
                    registration: owned.registration,
                }
            }
        }
    }
    const scope = runtime.ports.host.scope
    for (const host of chainFrom(from)) {
        const declaration = scope
            .declarationsOf(host)
            .find((entry) => entry.token === token && !entry.multi)
        if (declaration === undefined) {
            continue
        }
        if (declaration.owner !== runtime) {
            return { kind: 'foreign' }
        }
        const session = runtime.sessions.get(host)
        if (session === undefined) {
            continue
        }
        if (session.status !== 'active' && session !== origin) {
            continue
        }
        const registration = lastSingleRegistration(session, token)
        if (registration === undefined) {
            continue
        }
        const owned = runtime.singletons.resolveSingle(session, registration)
        if (owned === undefined) {
            continue
        }
        if (owned.session.status !== 'active' && owned.session !== origin) {
            continue
        }
        return {
            kind: 'local',
            session: owned.session,
            matchedSession: session,
            registration: owned.registration,
        }
    }
    return { kind: 'none' }
}

/**
 * A single-value factory that has already started and has not finished.
 *
 * Element injection cannot see a session until it is `active`, but a factory that is already
 * running still has to be shared — or rejected, when the caller is that factory.
 *
 * @param runtime - The application runtime.
 * @param from - The host the resolution starts from.
 * @param token - The token to resolve.
 * @returns The in-flight registration, or `undefined`.
 */
export function findInFlightRegistration(
    runtime: ApplicationRuntime,
    from: Host,
    token: TokenLike,
): { session: SessionRuntime<any>; registration: ProviderRegistration } | undefined {
    for (const host of chainFrom(from)) {
        const session = runtime.sessions.get(host)
        if (session === undefined) {
            continue
        }
        const registration = lastSingleRegistration(session, token)
        if (registration === undefined || !session.resolving.has(registration)) {
            continue
        }
        return { session, registration }
    }
    return undefined
}

/**
 * Whether an in-flight factory may answer this caller.
 *
 * An `active` session shares its in-flight promise. A session that is still `starting` does not
 * answer an element injection; the exception is the factory calling back into itself, which is a
 * cycle and must be rejected instead of waiting.
 *
 * @param session - The session that owns the factory.
 * @param registration - The in-flight registration.
 * @param ancestors - Active provider registrations on the current call chain.
 * @returns `true` when the caller should join the in-flight promise.
 */
export function joinsInFlight(
    session: SessionRuntime<any>,
    registration: ProviderRegistration,
    ancestors: ReadonlySet<ProviderRegistration> = EMPTY_ANCESTORS,
): boolean {
    if (session.status === 'active') {
        return true
    }
    return ancestors.has(registration)
}

/**
 * Multi-value factories that have already started and have not finished.
 *
 * Groups stay in nearest-first order. A caller that is one of those factories is rejected when
 * the value is resolved; an outside caller shares the in-flight promises.
 *
 * @param runtime - The application runtime.
 * @param from - The host the resolution starts from.
 * @param token - The token to collect.
 * @returns The in-flight groups, nearest first.
 */
export function findInFlightMultiGroups(
    runtime: ApplicationRuntime,
    from: Host,
    token: TokenLike,
): MultiGroup[] {
    const groups: MultiGroup[] = []
    for (const host of chainFrom(from)) {
        const session = runtime.sessions.get(host)
        if (session === undefined) {
            continue
        }
        const registrations = session.blueprint.providers.filter(
            (registration) =>
                registration.token === token &&
                registration.multi &&
                session.resolving.has(registration) &&
                runtime.singletons.accepts(session, registration),
        )
        if (registrations.length === 0) {
            continue
        }
        groups.push({ session, registrations })
    }
    return groups
}

/**
 * Locate every multi-value provider of a token along the scope chain.
 *
 * @param runtime - The application runtime.
 * @param from - The host the resolution starts from.
 * @param token - The token to resolve.
 * @param origin - The session that started the resolution, if any.
 * @returns Where the providers were found.
 */
export function locateMulti(
    runtime: ApplicationRuntime,
    from: Host,
    token: TokenLike,
    origin: SessionRuntime<any> | null,
): MultiLocation {
    const groups: MultiGroup[] = []
    const scope = runtime.ports.host.scope
    for (const host of chainFrom(from)) {
        const declaration = scope
            .declarationsOf(host)
            .find((entry) => entry.token === token && entry.multi)
        if (declaration === undefined) {
            continue
        }
        if (declaration.owner !== runtime) {
            return { kind: 'foreign' }
        }
        const session = runtime.sessions.get(host)
        if (session === undefined) {
            continue
        }
        if (session.status !== 'active' && session !== origin) {
            continue
        }
        const registrations = session.blueprint.providers.filter(
            (registration) =>
                registration.token === token &&
                registration.multi &&
                runtime.singletons.accepts(session, registration),
        )
        if (registrations.length === 0) {
            continue
        }
        if (!groups.some((group) => group.session === session)) {
            groups.push({ session, registrations })
        }
    }
    if (groups.length > 0) {
        return { kind: 'local', groups }
    }
    return { kind: 'none' }
}

/**
 * Find the nearest `starting` ancestor provider for a token, stopping at any intervening declaration.
 *
 * @param runtime - The application runtime.
 * @param session - The session requesting the dependency.
 * @param token - The token to look up.
 * @returns The matching starting provider, or `undefined`.
 */
export function nearestStartingProvider(
    runtime: ApplicationRuntime,
    session: SessionRuntime<any>,
    token: TokenLike,
):
    | {
          session: SessionRuntime<any>
          matchedSession: SessionRuntime<any>
          registration: ProviderRegistration
      }
    | undefined {
    const scope = runtime.ports.host.scope
    for (const host of chainFrom(session.adapterHost)) {
        const current = runtime.sessions.get(host)
        if (current !== undefined && current !== session && current.status === 'starting') {
            const registration = lastSingleRegistration(current, token)
            if (registration !== undefined) {
                const owned = runtime.singletons.resolveSingle(current, registration)
                if (
                    owned !== undefined &&
                    (owned.session.status === 'starting' || owned.session.status === 'active')
                ) {
                    return {
                        session: owned.session,
                        matchedSession: current,
                        registration: owned.registration,
                    }
                }
            }
        }
        const declared = scope
            .declarationsOf(host)
            .some((entry) => entry.token === token && !entry.multi)
        if (declared) {
            return undefined
        }
    }
    return undefined
}

/**
 * Find the nearest non-disposed session along a host's ancestor chain.
 *
 * @param runtime - The application runtime.
 * @param host - The host to start from.
 * @returns The nearest session, or `null`.
 */
export function nearestSession(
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
