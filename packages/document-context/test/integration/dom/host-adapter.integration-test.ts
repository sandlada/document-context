import { afterEach, describe, expect, it, vi } from 'vitest'
import { createContext, pipe } from '../../../src/domain/model/blueprint'
import { DocumentContextError } from '../../../src/domain/model/errors'
import type { Host } from '../../../src/domain/model/session'
import { createApplication } from '../../../src/application/application'
import { onAdopt } from '../../../src/application/api/hooks'
import {
    createBrowserScheduler,
    createDomHostAdapter,
    KEYED_IDENTITY_ATTRIBUTE,
} from '../../../src/infrastructure/dom/host-adapter'

const created: Element[] = []

function element(tag = 'div'): Element {
    const node = document.createElement(tag)
    document.body.appendChild(node)
    created.push(node)
    return node
}

afterEach(() => {
    for (const node of created.splice(0)) {
        node.remove()
    }
})

describe('dom host adapter', () => {
    it('[API #14] 未連線元素拋 UNCONNECTED_HOST', () => {
        const adapter = createDomHostAdapter()
        const app = createApplication({ host: adapter })
        const detached = document.createElement('div')

        try {
            app.mount({ state: {}, providers: [], hooks: [] })(detached)
            expect.unreachable('mount should have thrown')
        } catch (error) {
            expect((error as DocumentContextError).code).toBe('UNCONNECTED_HOST')
        }
    })

    it('[API #14] 非元素拋 HOST_INVALID', () => {
        const adapter = createDomHostAdapter()
        const app = createApplication({ host: adapter })

        try {
            app.mount({ state: {}, providers: [], hooks: [] })(
                document.createTextNode('text') as unknown as Element,
            )
            expect.unreachable('mount should have thrown')
        } catch (error) {
            expect((error as DocumentContextError).code).toBe('HOST_INVALID')
        }
    })

    it('[SCOPE #11] keyed 身分寫回宿主並在銷毀時移除', async () => {
        const adapter = createDomHostAdapter()
        const app = createApplication({ host: adapter })
        const host = element()

        const session = app.mount({ state: {}, providers: [], hooks: [] }, { token: 'app:keyed' })(
            host,
        )
        await session.ready

        expect(host.getAttribute(KEYED_IDENTITY_ATTRIBUTE)).toBe('app:keyed')

        app.dispose(session)

        expect(host.getAttribute(KEYED_IDENTITY_ATTRIBUTE)).toBeNull()
    })

    it('[SCOPE #11] 非法 key 名以 TOKEN_INVALID 拒絕', () => {
        const adapter = createDomHostAdapter()
        const app = createApplication({ host: adapter })
        const host = element()
        host.setAttribute(KEYED_IDENTITY_ATTRIBUTE, 'not-a-valid-key')

        try {
            app.mount({ state: {}, providers: [], hooks: [] })(host)
            expect.unreachable('mount should have thrown')
        } catch (error) {
            expect((error as DocumentContextError).code).toBe('TOKEN_INVALID')
        }
    })

    it('[SCOPE #11] 寫入非法 key 名以 TOKEN_INVALID 拒絕', () => {
        const adapter = createDomHostAdapter()
        const host = adapter.hostOf(element())
        expect(() => adapter.tokens.write(host, 'not-a-valid-key')).toThrowError(DocumentContextError)
        try {
            adapter.tokens.write(host, 'not-a-valid-key')
        } catch (error) {
            expect((error as DocumentContextError).code).toBe('TOKEN_INVALID')
        }
        expect(host.element.getAttribute(KEYED_IDENTITY_ATTRIBUTE)).toBeNull()
    })

    it('[SCOPE #2] 作用域鏈不跨 Document 邊界', () => {
        const adapter = createDomHostAdapter()
        const other = document.implementation.createHTMLDocument('other')
        const foreign = other.createElement('div')
        other.body.appendChild(foreign)

        const local = element()
        expect(adapter.scope.contains(adapter.hostOf(local), adapter.hostOf(foreign))).toBe(false)
    })

    it('[SCOPE #11] 銷毀時不移除屬於其他 token 的 key', async () => {
        const adapter = createDomHostAdapter()
        const app = createApplication({ host: adapter })
        const host = element()

        const session = app.mount({ state: {}, providers: [], hooks: [] }, { token: 'app:mine' })(
            host,
        )
        await session.ready
        host.setAttribute(KEYED_IDENTITY_ATTRIBUTE, 'app:other')

        app.dispose(session)

        expect(host.getAttribute(KEYED_IDENTITY_ATTRIBUTE)).toBe('app:other')
    })

    it('[LC #4] 同一回合 adoptNode 再插入新文件仍保持 active', async () => {
        const adapter = createDomHostAdapter()
        const app = createApplication({ host: adapter })
        let adopted = 0
        const host = element('div')
        const session = app.mount(
            pipe(
                createContext({}),
                onAdopt(() => {
                    adopted += 1
                }),
            ),
        )(host)
        await session.ready

        const other = document.implementation.createHTMLDocument('other')
        other.adoptNode(host)
        other.body.appendChild(host)
        for (let index = 0; index < 8; index += 1) {
            await Promise.resolve()
        }

        expect(host.isConnected).toBe(true)
        expect(session.status).toBe('active')
        expect(adopted).toBe(1)
    })

    it('exposes DomHost properties, parent chain, native element, and event listeners with AbortSignal', () => {
        const adapter = createDomHostAdapter()
        const parentEl = element('section')
        const childEl = document.createElement('span')
        parentEl.appendChild(childEl)

        const parentHost = adapter.hostOf(parentEl)
        const childHost = adapter.hostOf(childEl)
        expect(adapter.hostOf(childEl)).toBe(childHost)
        expect(childHost.native()).toBe(childEl)
        expect(childHost.isConnected).toBe(true)
        expect(childHost.parent).toBe(parentHost)

        const detachedEl = document.createElement('div')
        const detachedHost = adapter.hostOf(detachedEl)
        expect(detachedHost.isConnected).toBe(false)
        expect(detachedHost.parent).toBeNull()

        let plainCalls = 0
        const stopPlain = childHost.on('custom-plain', () => {
            plainCalls += 1
        })
        childEl.dispatchEvent(new CustomEvent('custom-plain'))
        stopPlain()
        childEl.dispatchEvent(new CustomEvent('custom-plain'))
        expect(plainCalls).toBe(1)

        const controller = new AbortController()
        let signalCalls = 0
        childHost.on(
            'custom-signal',
            () => {
                signalCalls += 1
            },
            { signal: controller.signal },
        )
        childEl.dispatchEvent(new CustomEvent('custom-signal'))
        controller.abort()
        childEl.dispatchEvent(new CustomEvent('custom-signal'))
        expect(signalCalls).toBe(1)

        adapter.release()
    })

    it('handles non-DOM hosts gracefully in connectivity and tokens ports', () => {
        const adapter = createDomHostAdapter()
        const foreignHost: Host = {
            kind: 'server',
            isConnected: true,
            parent: null,
            native: () => null,
            on: () => () => undefined,
        }

        expect(adapter.connectivity.ownerOf?.(foreignHost)).toBeUndefined()
        expect(adapter.connectivity.isConnected(foreignHost)).toBe(true)

        const stopConn = adapter.connectivity.subscribe(foreignHost, () => undefined)
        const stopStruct = adapter.connectivity.subscribeStructure(foreignHost, () => undefined)
        stopConn()
        stopStruct()

        const domEl = element('div')
        const domHost = adapter.hostOf(domEl)
        expect(adapter.connectivity.ownerOf?.(domHost)).toBe(document)
        expect(adapter.connectivity.isConnected(domHost)).toBe(true)

        expect(adapter.tokens.read(foreignHost)).toBeNull()
        adapter.tokens.write(foreignHost, 'app:valid')
        adapter.tokens.remove(foreignHost, 'app:valid')

        adapter.release()
    })

    it('throws HOST_INVALID when document is unavailable', () => {
        vi.stubGlobal('document', undefined)
        try {
            expect(() => createDomHostAdapter()).toThrowError(
                expect.objectContaining({ code: 'HOST_INVALID' }),
            )
        } finally {
            vi.unstubAllGlobals()
        }
    })

    it('supports browser scheduler microtask, timeout, rAF frame, and microtask fallback frame', async () => {
        vi.useFakeTimers()
        try {
            const scheduler = createBrowserScheduler()
            const ran: string[] = []

            scheduler.microtask(() => ran.push('micro-run'))
            const cancelMicro = scheduler.microtask(() => ran.push('micro-cancel'))
            cancelMicro()

            scheduler.timeout(() => ran.push('timeout-run'), 10)
            const cancelTimeout = scheduler.timeout(() => ran.push('timeout-cancel'), 10)
            cancelTimeout()

            scheduler.frame(() => ran.push('raf-run'))
            const cancelRaf = scheduler.frame(() => ran.push('raf-cancel'))
            cancelRaf()

            await Promise.resolve()
            vi.advanceTimersByTime(30)

            expect(ran).toContain('micro-run')
            expect(ran).toContain('timeout-run')
            expect(ran).toContain('raf-run')
            expect(ran).not.toContain('micro-cancel')
            expect(ran).not.toContain('timeout-cancel')
            expect(ran).not.toContain('raf-cancel')
        } finally {
            vi.useRealTimers()
        }

        vi.stubGlobal('requestAnimationFrame', undefined)
        try {
            const fallbackScheduler = createBrowserScheduler()
            const fallbackRan: string[] = []
            fallbackScheduler.frame(() => fallbackRan.push('fallback-run'))
            const cancelFallback = fallbackScheduler.frame(() => fallbackRan.push('fallback-cancel'))
            cancelFallback()

            await Promise.resolve()
            expect(fallbackRan).toEqual(['fallback-run'])
        } finally {
            vi.unstubAllGlobals()
        }
    })
})
