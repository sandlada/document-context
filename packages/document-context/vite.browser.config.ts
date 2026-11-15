import { build, defineConfig, type Plugin } from 'vite'

function crossBundlePlugin(): Plugin {
    let cachedBundle: string | null = null
    return {
        name: 'cross-bundle-test-bundles',
        configureServer(server) {
            server.middlewares.use(async (req, res, next) => {
                if (
                    req.url !== '/test/browser/bundle-a.mjs' &&
                    req.url !== '/test/browser/bundle-b.mjs'
                ) {
                    next()
                    return
                }
                if (cachedBundle === null) {
                    const result = await build({
                        configFile: false,
                        logLevel: 'silent',
                        build: {
                            write: false,
                            lib: {
                                entry: 'src/index.ts',
                                formats: ['es'],
                                fileName: () => 'bundle.mjs',
                            },
                        },
                    })
                    const first = Array.isArray(result) ? result[0] : result
                    const chunk =
                        first !== undefined && 'output' in first ? first.output[0] : undefined
                    if (chunk === undefined || chunk.type !== 'chunk') {
                        res.statusCode = 500
                        res.end('Failed to generate browser test bundle')
                        return
                    }
                    cachedBundle = chunk.code
                }
                res.statusCode = 200
                res.setHeader('Content-Type', 'application/javascript; charset=utf-8')
                res.end(cachedBundle)
            })
        },
    }
}

export default defineConfig({
    plugins: [crossBundlePlugin()],
    server: {
        host: '127.0.0.1',
        port: 5188,
        strictPort: true,
    },
})
