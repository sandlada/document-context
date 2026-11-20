/**
 * Session status and lifecycle event vocabulary.
 *
 * `mount` returns the handle synchronously; `status` and `lifecycle$` track progression.
 * While `starting`, `sessionAt` / `session$` do not surface the session.
 */

/**
 * The four states a session can be in.
 *
 * - `starting` — init in progress; `update` queues after seed, before eager providers.
 * - `active` — connected (or SSR placeholder); hooks and streams active.
 * - `suspended` — keyed session waiting for resuscitation within TTL; `update` and `state$` still work.
 * - `disposed` — terminal; `update` returns `false`, `inject` rejects `DISPOSED_SESSION`.
 */
export type SessionStatus = 'starting' | 'active' | 'suspended' | 'disposed'

/**
 * Why a session reached `disposed`.
 *
 * - `explicit` — `dispose()` or Application `release()`.
 * - `disconnect` — anonymous session confirmed disconnect.
 * - `ttl` — keyed session suspension expired.
 * - `cap` — global suspended-session cap exceeded.
 * - `conflict` — identity conflict resolution disposed the previous session.
 */
export type DisposalReason = 'explicit' | 'disconnect' | 'ttl' | 'cap' | 'conflict'

/** Event names on the hot {@link Session.lifecycle$} stream (not emitted during `starting`). */
export type LifecycleEventType = 'active' | 'suspended' | 'resumed' | 'adopted' | 'disposed'

/**
 * A lifecycle event delivered on `lifecycle$`.
 *
 * Hot stream: subscribers receive the current backing event on subscribe. Completes when the session
 * is `disposed`. Only `disposed` carries a {@link DisposalReason}.
 */
export type LifecycleEvent =
    | { readonly type: 'active' }
    | { readonly type: 'suspended' }
    | { readonly type: 'resumed' }
    | { readonly type: 'adopted' }
    | { readonly type: 'disposed'; readonly reason: DisposalReason }

/** The lifecycle event that represents a given status, or `null` for `starting`. */
export function lifecycleEventForStatus(status: SessionStatus): LifecycleEvent | null {
    switch (status) {
        case 'starting':
            return null
        case 'active':
            return { type: 'active' }
        case 'suspended':
            return { type: 'suspended' }
        case 'disposed':
            return { type: 'disposed', reason: 'explicit' }
    }
}
