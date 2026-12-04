import type { ProviderRegistration } from '../../domain/model/blueprint'
import type { TokenLike } from '../../domain/model/token'
import type { SessionRuntime } from '../session'

interface ProviderBinding {
    readonly session: SessionRuntime
    readonly registration: ProviderRegistration
}

/** One ordered set of live registrations per singleton token in an application. */
export class SingletonRegistry {
    private readonly bindings = new Map<TokenLike, Map<SessionRuntime, ProviderBinding>>()

    add(session: SessionRuntime, registration: ProviderRegistration): boolean {
        let candidates = this.bindings.get(registration.token)
        if (candidates === undefined) {
            candidates = new Map()
            this.bindings.set(registration.token, candidates)
        }
        const wins = candidates.size === 0
        if (!candidates.has(session)) {
            candidates.set(session, { session, registration })
        }
        return wins
    }

    accepts(session: SessionRuntime, registration: ProviderRegistration): boolean {
        if (registration.lifecycle !== 'singleton') {
            return true
        }
        const winner = this.winner(registration.token)
        return winner?.session === session && winner.registration === registration
    }

    resolveSingle(session: SessionRuntime, registration: ProviderRegistration): ProviderBinding | undefined {
        if (registration.lifecycle !== 'singleton') {
            return { session, registration }
        }
        const winner = this.winner(registration.token)
        return winner?.registration.multi === false ? winner : undefined
    }

    remove(session: SessionRuntime): void {
        for (const registration of session.blueprint.providers) {
            if (registration.lifecycle !== 'singleton') {
                continue
            }
            const candidates = this.bindings.get(registration.token)
            candidates?.delete(session)
            if (candidates?.size === 0) {
                this.bindings.delete(registration.token)
            }
        }
    }

    private winner(token: TokenLike): ProviderBinding | undefined {
        return this.bindings.get(token)?.values().next().value
    }
}
