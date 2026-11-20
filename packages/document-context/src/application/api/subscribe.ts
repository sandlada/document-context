/**
 * `subscribe$` — subscribe to {@link Session.state$} with a callback (internal).
 *
 * Unsubscribes when the session disposes; no `takeUntil` wrapper needed.
 *
 * @see Application.subscribe$
 */

import type { Subscription } from 'rxjs'
import type { Session } from '../../domain/model/session'
import type { ApplicationRuntime } from '../context'
import { assertOwnedSession } from '../application/isolation'

/** @see Application.subscribe$ */
export function subscribeState<S>(
    runtime: ApplicationRuntime,
    session: Session<S, any>,
    listener: (state: S) => void,
): Subscription {
    const owned = assertOwnedSession(runtime, session)
    return owned.state$.subscribe(listener)
}
