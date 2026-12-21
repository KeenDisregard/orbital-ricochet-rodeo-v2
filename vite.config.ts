import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'

const OFFLINE_CSP =
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; worker-src 'self' blob:; object-src 'none'; base-uri 'self';"

function orrOfflineCspPlugin(): Plugin {
    return {
        name: 'orr-offline-csp',
        apply: 'build',
        transformIndexHtml() {
            return [
                {
                    tag: 'meta',
                    attrs: {
                        'http-equiv': 'Content-Security-Policy',
                        content: OFFLINE_CSP,
                    },
                    injectTo: 'head-prepend',
                },
            ]
        },
    }
}

// https://vitejs.dev/config/
export default defineConfig({
    plugins: [react(), orrOfflineCspPlugin()],
    server: {
        host: '127.0.0.1',
        open: false,
    },
    preview: {
        host: '127.0.0.1',
    },
})
