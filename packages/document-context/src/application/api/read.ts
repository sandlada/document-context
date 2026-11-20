/**
 * `read` — synchronous snapshot projection (internal).
 *
 * Not reactive; not lazy. Works in `starting`, `active`, `suspended`; on `disposed` returns the last
 * snapshot. Same snapshot contract as `state$` (E-2).
 *
 * @see Application.read
 */

import type { Session } from '../../domain/model/session'
import type { ApplicationRuntime } from '../context'
import { assertOwnedSession } from '../application/isolation'

/** @see Application.read */
export function readState<S = any, R = any>(
    runtime: ApplicationRuntime,
    session: Session<S, any>,
    selector: (state: S) => R,
): R {
    const owned = assertOwnedSession(runtime, session)
    return selector(owned.snapshot())
}
