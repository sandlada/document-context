import type { ProviderRegistration } from '../../domain/model/blueprint'
import type { TokenLike } from '../../domain/model/token'

/** Keeps one shared promise per cached provider for the session that owns it. */
export class ProviderCache {
    private readonly values = new Map<TokenLike | ProviderRegistration, Promise<unknown>>()

    resolve(registration: ProviderRegistration, create: () => Promise<unknown>): Promise<unknown> {
        const key = registration.multi ? registration : registration.token
        const existing = this.values.get(key)
        if (existing !== undefined) {
            return existing
        }
        const shared = create()
        this.values.set(key, shared)
        void shared.catch(() => {
            if (this.values.get(key) === shared) {
                this.values.delete(key)
            }
        })
        return shared
    }

    clear(): void {
        this.values.clear()
    }
}
