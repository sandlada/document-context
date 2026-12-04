import { afterEach, describe, expect, it } from 'vitest'
import { createContext, pipe } from '../../../src/domain/model/blueprint'
import { defineToken } from '../../../src/domain/model/token'
import { createApplication } from '../../../src/application/application'
import { provide } from '../../../src/application/api/provide'
import { createDomHostAdapter } from '../../../src/infrastructure/dom/host-adapter'

const themeToken = defineToken<string>('public')('app:theme')
const pluginToken = defineToken<string>('public')('app:plugin')

const created: Element[] = []

function element(tag = 'div'): Element {
    const node = document.createElement(tag)
    document.body.appendChild(node)
    created.push(node)
    return node
}

async function flush(): Promise<void> {
    for (let index = 0; index < 8; index += 1) {
        await Promise.resolve()
    }
}

afterEach(() => {
    for (const node of created.splice(0)) {
        node.remove()
    }
})

describe('dom late binding', () => {
    it('[PORT #3] Application 釋放時結束仍等候外部提供者的注入', async () => {
        const adapter = createDomHostAdapter()
        const app = createApplication({ host: adapter })
        const gate = Promise.withResolvers<string>()
        try {
            const host = element()
            const leaf = host.appendChild(element())
            host.addEventListener('context-request', (event) => {
                const { detail } = event as CustomEvent<{ callback(value: unknown): void }>
                detail.callback(gate.promise)
            })

            const injection = app.inject(themeToken, { wait: true })(leaf)
            app.release()

            await expect(injection).rejects.toMatchObject({ code: 'DISPOSED_SESSION' })
        } finally {
            gate.resolve('dark')
            app.release()
            adapter.release()
        }
    }, 750)

    it.each([false, true])('[SCOPE #12] 工廠尚未交付時元素斷線取消等待 (multi=%s)', async (multi) => {
        const adapter = createDomHostAdapter()
        const app = createApplication({ host: adapter })
        const gate = Promise.withResolvers<string>()
        try {
            const host = element()
            const leaf = element()
            host.appendChild(leaf)
            const started = Promise.withResolvers<void>()
            await app.mount(pipe(createContext({}), provide(themeToken, () => {
                started.resolve()
                return gate.promise
            }, { multi })))(host).ready

            const injection = multi ? app.injectAll(themeToken)(leaf) : app.inject(themeToken)(leaf)
            const rejected = expect(injection).rejects.toMatchObject({ code: 'UNCONNECTED_HOST' })
            await started.promise
            leaf.remove()

            await rejected
        } finally {
            gate.resolve('dark')
            app.release()
            adapter.release()
        }
    }, 750)

    it('[SCOPE #12] Session 換宿主後既有注入等待同樣沿新祖先解析', async () => {
        const adapter = createDomHostAdapter()
        const app = createApplication({ host: adapter })
        try {
            const original = element()
            const blueprint = createContext({})
            const options = { token: 'app:waiting-session' }
            const session = app.mount(blueprint, options)(original)
            await session.ready

            const result = Promise.withResolvers<unknown>()
            void app.inject(themeToken, { wait: true })(session).then(result.resolve, result.reject)
            const suspended = Promise.withResolvers<void>()
            session.lifecycle$.subscribe(({ type }) => {
                if (type === 'suspended') suspended.resolve()
            })
            original.remove()
            await suspended.promise

            const parent = element()
            const replacement = element()
            parent.appendChild(replacement)
            expect(app.mount(blueprint, options)(replacement)).toBe(session)
            await app.mount(pipe(blueprint, provide(themeToken, () => 'dark')))(parent).ready

            await expect(result.promise).resolves.toBe('dark')
        } finally {
            app.release()
            adapter.release()
        }
    }, 750)

    it('[SCOPE #12] 元素目標在提供者出現前保持 pending', async () => {
        const adapter = createDomHostAdapter()
        const app = createApplication({ host: adapter })
        const host = element('section')
        const leaf = element('span')
        host.appendChild(leaf)

        let settled = false
        const pending = app.inject(themeToken)(leaf).then((value) => {
            settled = true
            return value
        })
        pending.catch(() => {
            settled = true
        })
        await flush()

        expect(settled).toBe(false)

        const session = app.mount(
            pipe(createContext({}), provide(themeToken, () => 'dark')),
        )(host)
        await session.ready
        await flush()

        await expect(pending).resolves.toBe('dark')
    })

    it('[API #11] 元素目標的空多值永不結案', async () => {
        const adapter = createDomHostAdapter()
        const app = createApplication({ host: adapter })
        const host = element('section')
        const leaf = element('span')
        host.appendChild(leaf)

        const values: string[][] = []
        let completed = false
        const subscription = app.injectAll$(pluginToken)(leaf).subscribe({
            next: (value) => values.push(value),
            complete: () => {
                completed = true
            },
        })
        await flush()

        expect(values).toEqual([])
        expect(completed).toBe(false)

        subscription.unsubscribe()
    })

    it('[SCOPE #12] 元素搬到已有提供者下面時 pending 注入會完成', async () => {
        const adapter = createDomHostAdapter()
        const app = createApplication({ host: adapter })
        const providerHost = element('section')
        const stray = element('span')

        const session = app.mount(
            pipe(createContext({}), provide(themeToken, () => 'dark')),
        )(providerHost)
        await session.ready

        let settled = false
        const pending = app.inject(themeToken)(stray).finally(() => {
            settled = true
        })
        void pending.catch(() => undefined)
        await flush()
        expect(settled).toBe(false)

        providerHost.appendChild(stray)

        await expect(pending).resolves.toBe('dark')
    })

    it('[SCOPE #12] 斷線後再掛到提供者下，等待中的注入會完成', async () => {
        const adapter = createDomHostAdapter()
        const app = createApplication({ host: adapter })
        const providerHost = element('section')
        const stray = element('span')
        const session = app.mount(
            pipe(createContext({}), provide(themeToken, () => 'dark')),
        )(providerHost)
        await session.ready

        let settled = false
        const pending = app.inject(themeToken, { wait: true })(stray).finally(() => {
            settled = true
        })
        void pending.catch(() => undefined)
        await flush()
        expect(settled).toBe(false)

        stray.remove()
        await flush()
        expect(settled).toBe(false)

        providerHost.appendChild(stray)

        await expect(pending).resolves.toBe('dark')
    })
})
