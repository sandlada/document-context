import type { SchedulerPort } from '../../domain/ports/scheduler'
import type { SessionRuntime } from '../session'

/** Retention applies only to sessions with a keyed identity. */
export interface KeyedSession {
    readonly token: string
    readonly retention: { readonly kind: 'pinned' } | { readonly kind: 'timed'; readonly ttlMs: number }
}

/** Owns the timers and eviction order of one application's unpinned suspensions. */
export class Suspensions {
    private readonly timers = new Map<SessionRuntime, () => void>()

    park(session: SessionRuntime, scheduler: SchedulerPort, ttlMs: number): void {
        this.timers.set(session, scheduler.timeout(() => session.dispose('ttl'), ttlMs))
    }

    remove(session: SessionRuntime): void {
        const cancel = this.timers.get(session)
        this.timers.delete(session)
        cancel?.()
    }

    enforceLimit(limit: number): void {
        for (const oldest of this.timers.keys()) {
            if (this.timers.size <= limit) {
                return
            }
            oldest.dispose('cap')
        }
    }
}
