import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vitest'
import { createContext, pipe, type HookFn } from '../../domain/model/blueprint'
import { onAdopt, onDispose, onMount, onResume, onSuspend } from '../api/hooks'
import { createTestApplication } from '../testing/fakes'

describe('hook execution', () => {
    it('[LC #8] onMount FIFO / onDispose LIFO', async () => {
        const order: string[] = []
        const blueprint = pipe(
            createContext({ count: 0 }),
            onMount(() => {
                order.push('mount-1')
            }),
            onMount(() => {
                order.push('mount-2')
            }),
            onDispose(() => {
                order.push('dispose-1')
            }),
            onDispose(() => {
                order.push('dispose-2')
            }),
        )
        const { app, adapter } = createTestApplication()
        const session = app.mount(blueprint)(adapter.createHost())

        await session.ready
        expect(order).toEqual(['mount-1', 'mount-2'])

        app.dispose(session)
        expect(order).toEqual(['mount-1', 'mount-2', 'dispose-2', 'dispose-1'])
    })

    it('[LC #8] onDispose 回傳的函式會執行', async () => {
        const order: string[] = []
        const blueprint = pipe(
            createContext({ count: 0 }),
            onDispose(() => {
                order.push('dispose')
                return () => {
                    order.push('cleanup')
                }
            }),
        )
        const { app, adapter } = createTestApplication()
        const session = app.mount(blueprint)(adapter.createHost())
        await session.ready

        app.dispose(session)

        expect(order).toEqual(['dispose', 'cleanup'])
    })

    it('[LC #9][ERR #9] onDispose 的 Promise 拒絕進入 errors$', async () => {
        const { app, adapter } = createTestApplication()
        const session = app.mount(
            pipe(
                createContext({ count: 0 }),
                onDispose(() => Promise.reject(new Error('dispose failed'))),
            ),
        )(adapter.createHost())
        await session.ready

        const codes: string[] = []
        session.errors$.subscribe((error) => codes.push(error.code))
        app.dispose(session)
        await Promise.resolve()
        await Promise.resolve()

        expect(session.status).toBe('disposed')
        expect(codes).toContain('HOOK_ERROR')
    })

    it('[LC #9] 非同步銷毀等待另一個 realm 的 Promise 並回報拒絕', async () => {
        const { app, adapter } = createTestApplication()
        const failure = new Error('cross-realm dispose failed')
        let rejectHook!: (reason: Error) => void
        const result: Promise<void> = runInNewContext(
            'new Promise((resolve, reject) => capture(reject))',
            { capture: (reject: typeof rejectHook) => { rejectHook = reject } },
        )
        void result.catch(() => undefined)
        const session = app.mount(
            pipe(createContext({}), onDispose(() => result)),
        )(adapter.createHost())
        await session.ready

        const codes: string[] = []
        session.errors$.subscribe({
            next: (error) => codes.push(error.code),
            complete: () => codes.push('complete'),
        })
        const disposed = session[Symbol.asyncDispose]()
        expect(codes).toEqual([])
        rejectHook(failure)
        await disposed

        expect(codes).toEqual(['HOOK_ERROR', 'complete'])
    })

    it('[LC #8] 清理函式排在 onDispose 之前且不因暫停執行', async () => {
        const order: string[] = []
        const blueprint = pipe(
            createContext({ count: 0 }),
            onMount(() => {
                order.push('mount')
                return () => {
                    order.push('cleanup')
                }
            }),
            onSuspend(() => {
                order.push('suspend')
            }),
            onDispose(() => {
                order.push('dispose')
            }),
        )
        const { app, adapter } = createTestApplication()
        const host = adapter.createHost()
        const session = app.mount(blueprint, { token: 'app:cleanup' })(host)
        await session.ready

        adapter.setConnected(host, false)
        await adapter.clock.flushMicrotasks()

        expect(order).toEqual(['mount', 'suspend'])

        app.dispose(session)
        expect(order).toEqual(['mount', 'suspend', 'cleanup', 'dispose'])
    })

    it('[LC #9] onMount 失敗使 ready 拒絕且會話 disposed', async () => {
        const blueprint = pipe(
            createContext({ count: 0 }),
            onMount(() => {
                throw new Error('mount failed')
            }),
        )
        const { app, adapter } = createTestApplication()
        const session = app.mount(blueprint)(adapter.createHost())

        await expect(session.ready).rejects.toThrow('mount failed')
        expect(session.status).toBe('disposed')
    })

    it('[LC #9] onMount 從另一個 realm 回傳的 Promise 拒絕使 ready 失敗', async () => {
        const { app, adapter } = createTestApplication()
        const failure = new Error('cross-realm mount failed')
        const result: Promise<void> = runInNewContext('Promise.reject(failure)', { failure })
        // Keep the rejected promise handled even if the hook runner ignores it.
        void result.catch(() => undefined)
        const session = app.mount(
            pipe(createContext({}), onMount(() => result)),
        )(adapter.createHost())

        await expect(session.ready).rejects.toBe(failure)
        expect(session.status).toBe('disposed')
    })

    it('[LC #9] onMount 拋出的非 Error 原樣拒絕 ready', async () => {
        const { app, adapter } = createTestApplication()
        const session = app.mount(
            pipe(
                createContext({ count: 0 }),
                onMount(() => {
                    throw 'mount failed'
                }),
            ),
        )(adapter.createHost())

        await expect(session.ready).rejects.toBe('mount failed')
        expect(session.status).toBe('disposed')
    })

    it('[LC #9] onSuspend 失敗只進 errors$ 且其餘鉤子繼續', async () => {
        const order: string[] = []
        const blueprint = pipe(
            createContext({ count: 0 }),
            onSuspend(() => {
                throw new Error('suspend failed')
            }),
            onSuspend(() => {
                order.push('second-suspend')
            }),
        )
        const { app, adapter } = createTestApplication()
        const host = adapter.createHost()
        const session = app.mount(blueprint, { token: 'app:hook-error' })(host)
        await session.ready

        const codes: string[] = []
        session.errors$.subscribe((error) => codes.push(error.code))

        adapter.setConnected(host, false)
        await adapter.clock.flushMicrotasks()

        expect(codes).toContain('HOOK_ERROR')
        expect(order).toEqual(['second-suspend'])
    })

    it.each([
        { hook: onSuspend, trigger: 'disconnect' },
        { hook: onAdopt, trigger: 'adopt' },
    ] as const)('[LC #8] $trigger 等待另一個 realm 的 Promise 後才執行下一個鉤子', async ({ hook, trigger }) => {
        const { app, adapter } = createTestApplication()
        const host = adapter.createHost()
        const order: string[] = []
        let finish!: () => void
        let secondRan!: () => void
        const completed = new Promise<void>((resolve) => { secondRan = resolve })
        const result: Promise<void> = runInNewContext(
            'new Promise((resolve) => capture(resolve))',
            { capture: (resolve: () => void) => { finish = resolve } },
        )
        const session = app.mount(
            pipe(
                createContext({}),
                hook(() => {
                    order.push('first')
                    return result
                }),
                hook(() => {
                    order.push('second')
                    secondRan()
                }),
            ),
            { token: 'app:cross-realm-hook' },
        )(host)
        await session.ready

        if (trigger === 'disconnect') {
            adapter.setConnected(host, false)
        } else {
            adapter.adopt(host, {})
        }
        await adapter.clock.flushMicrotasks()
        expect(order).toEqual(['first'])

        finish()
        await completed
        expect(order).toEqual(['first', 'second'])
    })

    it('[LC #8] 會話已 disposed 後不再跑後續 onSuspend', async () => {
        const order: string[] = []
        const { app, adapter } = createTestApplication()
        const host = adapter.createHost()
        const session = app.mount(
            pipe(
                createContext({ count: 0 }),
                onSuspend((current) => {
                    order.push('suspend')
                    app.dispose(current)
                }),
                onSuspend(() => {
                    order.push('suspend-again')
                }),
                onDispose(() => {
                    order.push('dispose')
                }),
            ),
            { token: 'app:suspend-dispose' },
        )(host)
        await session.ready

        adapter.setConnected(host, false)
        await adapter.clock.flushMicrotasks()

        expect(order).toEqual(['suspend', 'dispose'])
        expect(session.status).toBe('disposed')
    })

    it('[LC #8] onSuspend / onResume / onAdopt 回傳的函式不註冊為 cleanup', async () => {
        let nonMountCleanups = 0
        const spuriousCleanup = (): (() => void) => {
            return () => {
                nonMountCleanups += 1
            }
        }
        const blueprint = pipe(
            createContext({ count: 0 }),
            onSuspend(spuriousCleanup as unknown as HookFn),
            onResume(spuriousCleanup as unknown as HookFn),
            onAdopt(spuriousCleanup as unknown as HookFn),
        )

        const { app, adapter } = createTestApplication()
        const host = adapter.createHost()
        const session = app.mount(blueprint, { token: 'app:no-spurious-cleanup' })(host)
        await session.ready

        for (let cycle = 0; cycle < 3; cycle += 1) {
            adapter.setConnected(host, false)
            await adapter.clock.flushMicrotasks()
            expect(session.status).toBe('suspended')

            adapter.setConnected(host, true)
            app.mount(blueprint, { token: 'app:no-spurious-cleanup' })(host)
            await Promise.resolve()
            expect(session.status).toBe('active')
        }

        host.setParent(adapter.createHost())
        await Promise.resolve()

        app.dispose(session)
        expect(nonMountCleanups).toBe(0)
    })
})
