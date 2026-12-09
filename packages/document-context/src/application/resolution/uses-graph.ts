/**
 * Static `uses` dependency graph validation and cycle detection.
 */

import { DocumentContextError } from '../../domain/model/errors'
import type { ProviderRegistration } from '../../domain/model/blueprint'
import type { TokenLike } from '../../domain/model/token'
import type { ApplicationRuntime } from '../context'
import type { SessionRuntime } from '../session'
import { chainFrom, lastSingleRegistration, tokenName } from './locator'
import { dispatchRequest } from './protocol-bridge'

/**
 * Check that every declared dependency of a blueprint can be resolved.
 *
 * A wrong declaration is an error, not a wait: the session refuses to initialize.
 *
 * @param runtime - The application runtime.
 * @param session - The session that declares the dependencies.
 * @throws A `DocumentContextError` with code `UNKNOWN_SERVICE` when a declared token cannot be
 * resolved.
 */
export function assertUsesResolvable(
    runtime: ApplicationRuntime,
    session: SessionRuntime<any>,
): void {
    for (const registration of session.blueprint.providers) {
        for (const used of registration.uses) {
            if (!isUsedResolvable(runtime, session, used)) {
                throw new DocumentContextError(
                    'UNKNOWN_SERVICE',
                    `The declared dependency "${tokenName(used)}" cannot be resolved.`,
                    { details: { token: tokenName(used) } },
                )
            }
        }
    }
}

function isUsedResolvable(
    runtime: ApplicationRuntime,
    session: SessionRuntime<any>,
    token: TokenLike,
): boolean {
    const own = lastSingleRegistration(session, token)
    if (own !== undefined) {
        const owned = runtime.singletons.resolveSingle(session, own)
        if (
            owned !== undefined &&
            (owned.session.status === 'active' || owned.session.status === 'starting')
        ) {
            return true
        }
    }
    const scope = runtime.ports.host.scope
    for (const host of chainFrom(session.adapterHost)) {
        const declared = scope
            .declarationsOf(host)
            .find((entry) => entry.token === token && !entry.multi)
        const ancestor = runtime.sessions.get(host)
        if (
            ancestor !== undefined &&
            (ancestor.status === 'active' || ancestor.status === 'starting')
        ) {
            const ancestorSingle = lastSingleRegistration(ancestor, token)
            if (ancestorSingle !== undefined) {
                const owned = runtime.singletons.resolveSingle(ancestor, ancestorSingle)
                if (
                    owned !== undefined &&
                    (owned.session.status === 'active' || owned.session.status === 'starting')
                ) {
                    return true
                }
            }
        }
        if (declared !== undefined && declared.owner !== runtime) {
            return true
        }
    }
    if (!scope.authoritative && typeof token === 'string') {
        return dispatchRequest(runtime, session.adapterHost, token, false).length > 0
    }
    return false
}

/**
 * Detect a cycle in the `uses` graph of a blueprint.
 *
 * @param providers - The provider registrations.
 * @returns `true` when the graph contains a cycle.
 */
export function detectUsesCycle(providers: readonly ProviderRegistration[]): boolean {
    const byToken = new Map<TokenLike, ProviderRegistration>()
    for (const registration of providers) {
        if (!registration.multi) {
            byToken.set(registration.token, registration)
        }
    }
    const visiting = new Set<TokenLike>()
    const visited = new Set<TokenLike>()
    const walk = (token: TokenLike): boolean => {
        if (visiting.has(token)) {
            return true
        }
        if (visited.has(token)) {
            return false
        }
        visiting.add(token)
        const registration = byToken.get(token)
        if (registration !== undefined) {
            for (const used of registration.uses) {
                if (byToken.has(used) && walk(used)) {
                    return true
                }
            }
        }
        visiting.delete(token)
        visited.add(token)
        return false
    }
    for (const token of byToken.keys()) {
        if (walk(token)) {
            return true
        }
    }
    return false
}
