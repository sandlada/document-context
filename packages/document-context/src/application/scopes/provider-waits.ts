import { DocumentContextError } from '../../domain/model/errors'
import type { TokenLike } from '../../domain/model/token'

/** One provider's outstanding waits, with a count for concurrent requests to the same dependency. */
export interface ProviderWait {
    readonly token: TokenLike
    readonly dependencies: Map<ProviderWait, number>
}

function reaches(start: ProviderWait, target: ProviderWait): boolean {
    const unchecked = [start]
    const seen = new Set<ProviderWait>()
    for (const provider of unchecked) {
        if (provider === target) return true
        if (!seen.has(provider)) {
            seen.add(provider)
            for (const dependency of provider.dependencies.keys()) {
                unchecked.push(dependency)
            }
        }
    }
    return false
}

/** Track a dependency until it settles, rejecting a wait that would close a cycle. */
export async function waitForProvider<T>(
    source: ProviderWait,
    target: ProviderWait,
    resolve: () => Promise<T>,
): Promise<T> {
    if (reaches(target, source)) {
        const token = typeof target.token === 'string' ? target.token : target.token.name
        throw new DocumentContextError('CIRCULAR_DEPENDENCY', `Circular dependency detected for token "${token}".`, {
            details: { token },
        })
    }
    source.dependencies.set(target, (source.dependencies.get(target) ?? 0) + 1)
    try {
        return await resolve()
    } finally {
        const count = source.dependencies.get(target) ?? 0
        if (count <= 1) {
            source.dependencies.delete(target)
        } else {
            source.dependencies.set(target, count - 1)
        }
    }
}
