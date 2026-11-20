/**
 * `update` — replace the state of a session (internal).
 *
 * Whole-snapshot replacement (keys not in the return value are removed). Updater must be synchronous;
 * throws propagate and leave state unchanged. Returns `false` on `disposed` (no throw).
 * `starting` updates queue after seed, before eager; `suspended` still pushes `state$`.
 *
 * @see Application.update
 */

import type { Session } from '../../domain/model/session'
import type { ApplicationRuntime } from '../context'
import { assertOwnedSession } from '../application/isolation'

/** A synchronous state replacement: the next snapshot, or a function that returns it. */
export type StateUpdate<S> = S | ((state: S) => S)

/** @see Application.update */
export function updateState<S = any>(
    runtime: ApplicationRuntime,
    session: Session<S, any>,
    update: StateUpdate<S>,
): boolean {
    const owned = assertOwnedSession(runtime, session)
    return owned.update((state) =>
        typeof update === 'function' ? (update as (state: S) => S)(state) : update,
    )
}
