import { expect, test } from '@playwright/test'
import type * as DC from '../../src/index'

test.describe('[PW-7] Real Two-Bundle Interop (Symbol.for Contract)', () => {
    test.beforeEach(async ({ page }) => {
        await page.goto('/test/browser/index.html')
        await page.waitForFunction(
            () => (window as unknown as { __DC_READY__?: boolean }).__DC_READY__ === true,
        )
    })

    test('[SCOPE #6] two independently bundled copies share Symbol.for registries and keep private tokens isolated', async ({
        page,
    }) => {
        const result = await page.evaluate(async () => {
            const [bundleA, bundleB] = (await Promise.all([
                import('/test/browser/bundle-a.mjs' as string),
                import('/test/browser/bundle-b.mjs' as string),
            ])) as [typeof DC, typeof DC]

            // Ensure these are two genuinely separate module instances
            const sameModule = bundleA.createContext === bundleB.createContext

            const outer = document.createElement('section')
            const mid = document.createElement('div')
            const inner = document.createElement('span')
            outer.appendChild(mid)
            mid.appendChild(inner)
            document.body.appendChild(outer)

            try {
                const singleTokenA = bundleA.defineToken<string>('public')('xb:single')
                const singleTokenB = bundleB.defineToken<string>('public')('xb:single')

                const multiTokenA = bundleA.defineToken<string>('public')('xb:multi')
                const multiTokenB = bundleB.defineToken<string>('public')('xb:multi')

                const derivedTokenB = bundleB.defineToken<string>('public')('xb:derived')

                const privateA = bundleA.defineToken<string>('private')('xb:secret')
                const privateB = bundleB.defineToken<string>('private')('xb:secret')

                // Outer in Bundle A: provides multi [a1, a2], single 'from-a', and privateA
                const outerSession = bundleA.mount(
                    bundleA.pipe(
                        bundleA.createContext({}),
                        bundleA.provide(singleTokenA, () => 'from-a'),
                        bundleA.provide(multiTokenA, () => 'a1', { multi: true }),
                        bundleA.provide(multiTokenA, () => 'a2', { multi: true }),
                        bundleA.provide(privateA, () => 'secret-a'),
                    ),
                )(outer)
                await outerSession.ready

                // Mid in Bundle B: provides multi [b1, b2] and uses singleTokenB via DOM transport
                const midSession = bundleB.mount(
                    bundleB.pipe(
                        bundleB.createContext({}),
                        bundleB.provide(multiTokenB, () => 'b1', { multi: true }),
                        bundleB.provide(multiTokenB, () => 'b2', { multi: true }),
                        bundleB.provide(
                            derivedTokenB,
                            ({ use }) => `used:${use(singleTokenB)}`,
                            { uses: [singleTokenB] },
                        ),
                    ),
                )(mid)
                await midSession.ready

                const injectedSingle = await bundleB.inject(singleTokenB)(inner)
                const injectedDerived = await bundleB.inject(derivedTokenB)(inner)
                const bottomToTop = await bundleA.injectAll(multiTokenA, {
                    direction: 'from-bottom-to-top',
                })(inner)
                const topToBottom = await bundleA.injectAll(multiTokenA, {
                    direction: 'from-top-to-bottom',
                })(inner)

                // Private token from Bundle A must not leak to Bundle B
                const crossPrivateError = await bundleB
                    .inject(privateB)(midSession)
                    .then(() => null)
                    .catch((error: { code?: string }) => error.code ?? 'error')

                bundleB.dispose(midSession)
                bundleA.dispose(outerSession)

                return {
                    sameModule,
                    injectedSingle,
                    injectedDerived,
                    bottomToTop,
                    topToBottom,
                    crossPrivateError,
                }
            } finally {
                outer.remove()
            }
        })

        expect(result.sameModule).toBe(false)
        expect(result.injectedSingle).toBe('from-a')
        expect(result.injectedDerived).toBe('used:from-a')
        expect(result.bottomToTop).toEqual(['b1', 'b2', 'a1', 'a2'])
        expect(result.topToBottom).toEqual(['a1', 'a2', 'b1', 'b2'])
        expect(result.crossPrivateError).toBe('UNKNOWN_SERVICE')
    })
})
