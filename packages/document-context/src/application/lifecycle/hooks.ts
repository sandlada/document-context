/**
 * Hook execution.
 *
 * `onMount`, `onSuspend`, `onResume` and `onAdopt` run in FIFO order; `onDispose` runs in LIFO
 * order. A hook that returns a function registers a cleanup callback; a hook that returns a promise
 * is awaited and its resolved value is **not** treated as a cleanup callback.
 */

import { DocumentContextError } from '../../domain/model/errors'
import type { HookFn, HookType } from '../../domain/model/blueprint'
import type { SessionRuntime } from '../session'

/**
 * Run every hook of a type in FIFO order.
 *
 * `onMount` is the only fatal hook: when it fails, `ready` rejects and the session is disposed.
 * Every other hook reports its failure to `errors$` and lets the remaining hooks run.
 *
 * @param session - The session.
 * @param type - The hook type.
 * @returns A promise that settles when every hook settled.
 */
export async function runHooks(session: SessionRuntime<any>, type: HookType): Promise<void> {
    const fatal = type === 'mount'
    const allowCleanup = type === 'mount'
    for (const hook of session.blueprint.hooks) {
        if (session.isDisposed || (fatal && session.status !== 'starting')) {
            return
        }
        if (hook.type !== type) {
            continue
        }
        await invokeHook(session, hook.hook, fatal, allowCleanup)
    }
}

/**
 * Run every hook of a type in FIFO order.
 *
 * Synchronous hooks finish before this returns. A returned promise settles before the next hook
 * starts. Its resolved value is not a cleanup. A rejection is reported as `HOOK_ERROR` and the
 * remaining hooks still run. `onMount` does not use this path: a mount failure rejects `ready`.
 *
 * @param session - The session.
 * @param type - The hook type.
 * @returns A promise when a hook returned one. `undefined` when every hook has already finished.
 */
export function settleHooks(
    session: SessionRuntime<any>,
    type: HookType,
): Promise<void> | undefined {
    const hooks = session.blueprint.hooks.filter((hook) => hook.type === type)
    const runFrom = (index: number): Promise<void> | undefined => {
        for (let cursor = index; cursor < hooks.length; cursor += 1) {
            if (session.isDisposed) {
                return undefined
            }
            const hook = hooks[cursor]
            if (hook === undefined) {
                continue
            }
            let result: ReturnType<HookFn>
            try {
                result = hook.hook(session)
            } catch (error) {
                session.reportError(
                    new DocumentContextError('HOOK_ERROR', 'Hook failed.', {
                        details: { cause: error },
                    }),
                )
                continue
            }
            if (typeof result === 'function') {
                if (type === 'mount') {
                    session.cleanups.push(result)
                }
                continue
            }
            if (typeof result?.then === 'function') {
                return Promise.resolve(result).then(
                    () => (session.isDisposed ? undefined : runFrom(cursor + 1) ?? undefined),
                    (error: unknown) => {
                        session.reportError(
                            new DocumentContextError('HOOK_ERROR', 'Hook failed.', {
                                details: { cause: error },
                            }),
                        )
                        return session.isDisposed ? undefined : runFrom(cursor + 1) ?? undefined
                    },
                )
            }
        }
        return undefined
    }
    return runFrom(0)
}

/**
 * Run every `onDispose` hook in LIFO order.
 *
 * Promises returned by the hooks are collected on the session instead of being awaited, so that
 * `dispose` stays synchronous. A function return runs immediately as a cleanup. A promise's resolved
 * value is not a cleanup.
 *
 * @param session - The session.
 */
export function runDisposeHooks(session: SessionRuntime<any>): void {
    const hooks = session.blueprint.hooks.filter((hook) => hook.type === 'dispose')
    for (const hook of [...hooks].reverse()) {
        try {
            const result = hook.hook(session)
            if (typeof result === 'function') {
                try {
                    result()
                } catch (error) {
                    session.reportError(
                        new DocumentContextError('HOOK_ERROR', 'Dispose cleanup failed.', {
                            details: { cause: error },
                        }),
                    )
                }
            } else if (typeof result?.then === 'function') {
                session.pendingCleanups.push(
                    reportRejectedHook(session, Promise.resolve(result), 'Dispose hook failed.'),
                )
            }
        } catch (error) {
            session.reportError(
                new DocumentContextError('HOOK_ERROR', 'Dispose hook failed.', {
                    details: { cause: error },
                }),
            )
        }
    }
}

/**
 * Run the cleanup callbacks collected from `onMount` hooks, in LIFO order.
 *
 * @param session - The session.
 */
export function runCleanups(session: SessionRuntime<any>): void {
    for (const cleanup of [...session.cleanups].reverse()) {
        try {
            cleanup()
        } catch (error) {
            session.reportError(
                new DocumentContextError('HOOK_ERROR', 'Cleanup failed.', {
                    details: { cause: error },
                }),
            )
        }
    }
    session.cleanups.length = 0
}

function reportRejectedHook(
    session: SessionRuntime<any>,
    result: Promise<unknown>,
    message: string,
): Promise<unknown> {
    return result.then(
        () => undefined,
        (error: unknown) => {
            session.reportError(
                new DocumentContextError('HOOK_ERROR', message, {
                    details: { cause: error },
                }),
            )
        },
    )
}

async function invokeHook(
    session: SessionRuntime<any>,
    hook: HookFn,
    fatal = false,
    allowCleanup = true,
): Promise<void> {
    try {
        const result = hook(session)
        if (typeof result === 'function') {
            if (allowCleanup) {
                session.cleanups.push(result)
            }
        } else if (typeof result?.then === 'function') {
            await result
        }
    } catch (error) {
        if (fatal) {
            throw error
        }
        session.reportError(
            new DocumentContextError('HOOK_ERROR', 'Hook failed.', {
                details: { cause: error },
            }),
        )
    }
}
