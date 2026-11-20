/**
 * `provide` — the blueprint operator that registers a dependency.
 *
 * Pure Phase 1: returns a new blueprint and never runs the factory or touches the DOM.
 *
 * **Single-value vs multi pools.** Registrations with `multi: false` (default) participate in
 * nearest-wins single-value `inject`. Registrations with `multi: true` are collected only by
 * `injectAll` / `injectAll$`; single-value `inject` never resolves them.
 *
 * A later single-value registration of the same token replaces earlier single-value registrations.
 * `multi: true` registrations accumulate in declaration order.
 */

import type {
    Blueprint,
    BlueprintOperator,
    Factory,
    ProviderLifecycle,
    ProviderRegistration,
} from '../../domain/model/blueprint'
import type { TokenLike } from '../../domain/model/token'
import { assertResolvableToken } from '../../domain/model/token'

export interface ProvideOptions {
    /**
     * Caching behaviour of the provided value.
     *
     * - `scoped` (default): one instance per session.
     * - `singleton`: one instance per `Application`; the first registration wins. A duplicate
     *   registration emits `SINGLETON_CONFLICT` on `errors$` (non-fatal).
     * - `transient` / `prototype`: a new instance on every injection (same semantics).
     */
    readonly lifecycle?: ProviderLifecycle
    /**
     * Run the factory during initialization instead of on the first injection.
     *
     * Factory failure during init rejects `ready` and disposes the session.
     */
    readonly eager?: boolean
    /**
     * Route this registration into the multi-value pool for `injectAll` / `injectAll$` only.
     *
     * Does not change single-value `inject` resolution.
     */
    readonly multi?: boolean
    /**
     * Tokens created before this factory runs.
     *
     * May list public or private tokens. Unresolvable `uses` entries make `ready` reject with
     * `UNKNOWN_SERVICE`.
     */
    readonly uses?: readonly TokenLike<any>[]
}

/**
 * Register a dependency on a blueprint.
 *
 * @example
 * ```ts
 * import { createContext, defineToken, pipe, provide, mount, inject } from '@sandlada/document-context'
 *
 * interface LoggerService {
 *     log(msg: string): void
 * }
 * const loggerToken = defineToken<LoggerService>('public')('app:logger')
 *
 * // Register scoped dependency with access to session tools
 * const blueprint = pipe(
 *     createContext({ count: 0 }),
 *     provide(
 *         loggerToken,
 *         ({ session }) => ({
 *             log: (msg) => console.log(`[Session ${session.status}]: ${msg}`),
 *         }),
 *         { lifecycle: 'scoped' },
 *     ),
 * )
 *
 * const host = document.getElementById('app-root')!
 * const session = mount(blueprint)(host)
 * await session.ready
 *
 * const logger = await inject(loggerToken)(host)
 * logger.log('Service initialized successfully')
 * ```
 *
 * @param token - The token to answer to.
 * @param factory - The factory creating the value. May return a promise.
 * @param options - Lifecycle, eagerness, multiplicity and declared dependencies.
 * @returns A blueprint operator.
 */
export function provide<T>(
    token: TokenLike<T>,
    factory: Factory<T>,
    options?: ProvideOptions,
): BlueprintOperator<any> {
    assertResolvableToken(token)
    for (const used of options?.uses ?? []) {
        assertResolvableToken(used)
    }
    const registration: ProviderRegistration = {
        token: token as TokenLike,
        factory: factory as Factory<unknown>,
        lifecycle: options?.lifecycle ?? 'scoped',
        eager: options?.eager ?? false,
        multi: options?.multi ?? false,
        uses: options?.uses ? [...options.uses] : [],
        order: -1,
    }
    return (blueprint: Blueprint<any>): Blueprint<any> => {
        const ordered: ProviderRegistration = { ...registration, order: blueprint.providers.length }
        const kept = registration.multi
            ? blueprint.providers
            : blueprint.providers.filter(
                  (existing) => existing.multi || existing.token !== registration.token,
              )
        return Object.freeze({
            state: blueprint.state,
            providers: Object.freeze([...kept, ordered]),
            hooks: blueprint.hooks,
        })
    }
}
