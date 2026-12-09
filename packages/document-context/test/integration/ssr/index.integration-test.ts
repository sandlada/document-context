import { describe, expect, it, vi } from 'vitest'
import { createContext, pipe } from '../../../src/domain/model/blueprint'
import { DocumentContextError } from '../../../src/domain/model/errors'
import { defineToken } from '../../../src/domain/model/token'
import { provide } from '../../../src/application/api/provide'
import { onDispose, onMount, onResume, onSuspend } from '../../../src/application/api/hooks'
import {
    createServerScheduler,
    createSsrApplication,
    createSsrHostAdapter,
    createSsrPort,
} from '../../../src/infrastructure/ssr/index'
import type { ServerHost } from '../../../src/domain/model/session'

const counterToken = defineToken<{ value: number }>('public')('app:counter')

function serverHost(): ServerHost {
    return { kind: 'server' }
}

describe('ssr application', () => {
    it('[ERR #6] 伺服器上的缺席依賴不會因 wait 保持 pending', async () => {
        const app = createSsrApplication()
        try {
            const session = app.mount(createContext({}))(serverHost())
            await session.ready

            await expect(app.inject(counterToken, { wait: true })(session)).rejects.toMatchObject({
                code: 'UNKNOWN_SERVICE',
            })
            await expect(app.injectAll(counterToken, { wait: true })(session)).resolves.toEqual([])
        } finally {
            app.release()
        }
    }, 750)

    it('[API #19] SSR 上不支援元素目標', async () => {
        const app = createSsrApplication()
        const session = app.mount(
            pipe(createContext({}), provide(counterToken, () => ({ value: 1 }))),
        )(serverHost())
        await session.ready

        // 型別上元素目標本來就不被接受；這裡繞過型別，驗證執行期的拒絕。
        const element = { nodeName: 'DIV' } as unknown as ServerHost

        await expect(app.inject(counterToken)(element)).rejects.toMatchObject({
            code: 'UNKNOWN_SERVICE',
        })
        await expect(app.injectAll(counterToken)(element)).rejects.toMatchObject({
            code: 'UNKNOWN_SERVICE',
        })
    })

    it('[API #19] SSR 上以 Session 為目標可以解析', async () => {
        const app = createSsrApplication()
        const session = app.mount(
            pipe(createContext({}), provide(counterToken, () => ({ value: 7 }))),
        )(serverHost())
        await session.ready

        await expect(app.inject(counterToken)(session)).resolves.toEqual({ value: 7 })
    })

    it('[LC #9] 伺服器不跑 onMount / onSuspend / onResume 但跑 onDispose', async () => {
        const app = createSsrApplication()
        const calls: string[] = []

        const session = app.mount(
            pipe(
                createContext({}),
                onMount(() => {
                    calls.push('mount')
                }),
                onSuspend(() => {
                    calls.push('suspend')
                }),
                onResume(() => {
                    calls.push('resume')
                }),
                onDispose(() => {
                    calls.push('dispose')
                }),
            ),
        )(serverHost())
        await session.ready

        expect(calls).toEqual([])

        app.dispose(session)

        expect(calls).toEqual(['dispose'])
    })

    it('[PORT #3] 每個請求各自一個 Application 且互不共享狀態', async () => {
        const first = createSsrApplication()
        const second = createSsrApplication()

        const firstSession = first.mount(
            pipe(
                createContext({ count: 0 }),
                provide(counterToken, () => ({ value: 1 }), { lifecycle: 'singleton' }),
            ),
        )(serverHost())
        const secondSession = second.mount(
            pipe(
                createContext({ count: 0 }),
                provide(counterToken, () => ({ value: 1 }), { lifecycle: 'singleton' }),
            ),
        )(serverHost())
        await firstSession.ready
        await secondSession.ready

        const firstValue = await first.inject(counterToken)(firstSession)
        const secondValue = await second.inject(counterToken)(secondSession)

        expect(firstValue).not.toBe(secondValue)
        expect(first.read((state: { count: number }) => state.count)(firstSession)).toBe(0)
        expect(second.read((state: { count: number }) => state.count)(secondSession)).toBe(0)
    })

    it('[RX #7] 釋放是冪等且釋放後沒有殘留', async () => {
        const app = createSsrApplication()
        const session = app.mount(pipe(createContext({})))(serverHost())
        await session.ready

        app.dispose(session)
        app.release()
        app.release()

        expect(session.status).toBe('disposed')
        expect(() => app.mount(pipe(createContext({})))(serverHost())).toThrowError(
            expect.objectContaining({ code: 'DISPOSED_SESSION' }),
        )
    })

    it('normalizes placeholder objects idempotently and rejects non-objects', () => {
        const adapter = createSsrHostAdapter()
        const placeholder = createSsrPort().createHost()

        const host = adapter.normalize(placeholder)
        expect(adapter.normalize(placeholder)).toBe(host)
        expect(host.kind).toBe('server')
        expect(host.isConnected).toBe(true)
        expect(host.parent).toBeNull()

        expect(() => host.native()).toThrowError(DocumentContextError)
        expect(() => host.native()).toThrowError(expect.objectContaining({ code: 'HOST_INVALID' }))
        expect(() => host.on('click', () => undefined)).toThrowError(
            expect.objectContaining({ code: 'HOST_INVALID' }),
        )

        for (const invalid of [null, undefined, 'server', 42]) {
            expect(() => adapter.normalize(invalid as unknown as ServerHost)).toThrowError(
                expect.objectContaining({ code: 'HOST_INVALID' }),
            )
        }
    })

    it('handles scope, connectivity, and token operations on server hosts', () => {
        const adapter = createSsrHostAdapter()
        const firstPlaceholder = createSsrPort().createHost()
        const secondPlaceholder = createSsrPort().createHost()
        const first = adapter.normalize(firstPlaceholder)
        const second = adapter.normalize(secondPlaceholder)

        expect(adapter.scope.authoritative).toBe(true)
        expect(adapter.scope.hostOf(null)).toBeNull()
        expect(adapter.scope.hostOf('not-an-object')).toBeNull()
        expect(adapter.scope.hostOf({ kind: 'element' })).toBeNull()
        expect(adapter.scope.hostOf(firstPlaceholder)).toBe(first)

        expect(adapter.scope.contains(first, first)).toBe(true)
        expect(adapter.scope.contains(first, second)).toBe(false)

        expect(adapter.scope.declarationsOf(first)).toEqual([])
        const entry = { token: counterToken, owner: {}, multi: false }
        adapter.scope.declare(first, [entry])
        expect(adapter.scope.declarationsOf(first)).toEqual([entry])
        adapter.scope.undeclare(first)
        expect(adapter.scope.declarationsOf(first)).toEqual([])

        const stopRequest = adapter.scope.onRequest(first, () => undefined)
        const stopProviderChange = adapter.scope.onProviderChange(() => undefined)
        adapter.scope.request(first, {
            context: 'app:counter',
            callback: () => undefined,
        })
        adapter.scope.announce(first, 'mount', null)
        stopRequest()
        stopProviderChange()

        expect(adapter.connectivity.isConnected(first)).toBe(true)
        const stopConnectivity = adapter.connectivity.subscribe(first, () => undefined)
        const stopStructure = adapter.connectivity.subscribeStructure(first, () => undefined)
        stopConnectivity()
        stopStructure()

        expect(adapter.tokens.read(first)).toBeNull()
        adapter.tokens.write(first, 'app:one')
        expect(adapter.tokens.read(first)).toBe('app:one')
        adapter.tokens.remove(first, 'app:other')
        expect(adapter.tokens.read(first)).toBe('app:one')
        adapter.tokens.remove(first, 'app:one')
        expect(adapter.tokens.read(first)).toBeNull()
    })

    it('supports execution and cancellation on server scheduler', async () => {
        vi.useFakeTimers()
        try {
            const scheduler = createServerScheduler()
            const ran: string[] = []

            scheduler.microtask(() => ran.push('micro-run'))
            const cancelMicro = scheduler.microtask(() => ran.push('micro-cancel'))
            cancelMicro()

            scheduler.frame(() => ran.push('frame-run'))
            const cancelFrame = scheduler.frame(() => ran.push('frame-cancel'))
            cancelFrame()

            scheduler.timeout(() => ran.push('timeout-run'), 10)
            const cancelTimeout = scheduler.timeout(() => ran.push('timeout-cancel'), 10)
            cancelTimeout()

            await Promise.resolve()
            vi.advanceTimersByTime(20)

            expect(ran).toEqual(['micro-run', 'frame-run', 'timeout-run'])
        } finally {
            vi.useRealTimers()
        }
    })
})
