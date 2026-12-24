import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, URL } from 'node:url'
import type { Plugin } from 'vite'

// データと API は別プロセス(python -m wu serve、ポート 8000)が配信する。
// 開発時は vite の proxy で同一オリジンにまとめる。別のポートなら WU_SERVER で指す。
const server = process.env.WU_SERVER ?? 'http://127.0.0.1:8000'

// 共有したときの見出しと画像。画像の場所は絶対 URL でなければならないので、公開する
// 場所が決まってから SITE_URL(末尾は /)を渡してビルドする。
const site = process.env.SITE_URL

function shareCard(): Plugin {
  return {
    name: 'share-card',
    transformIndexHtml: html => {
      const pick = (re: RegExp): string => re.exec(html)?.[1] ?? ''
      const tags: Record<string, string> = {
        'og:type': 'website',
        'og:site_name': 'wikiuniverse',
        'og:locale': 'ja_JP',
        'og:title': pick(/<title>(.*?)<\/title>/),
        'og:description': pick(/name="description" content="(.*?)"/),
        ...(site && { 'og:url': site, 'og:image': new URL('share.jpg', site).href, 'og:image:width': '1200', 'og:image:height': '630' }),
      }
      return [
        ...Object.entries(tags).map(([property, content]) => ({ tag: 'meta', attrs: { property, content }, injectTo: 'head' as const })),
        { tag: 'meta', attrs: { name: 'twitter:card', content: site ? 'summary_large_image' : 'summary' }, injectTo: 'head' as const },
      ]
    },
  }
}

/** 組み込んだパッケージの著作権表示を third-party.txt にまとめる。 */
function thirdParty(): Plugin {
  return {
    name: 'third-party',
    apply: 'build',
    generateBundle(_options, bundle) {
      const roots = new Set<string>()
      for (const file of Object.values(bundle)) {
        if (file.type !== 'chunk') continue
        for (const id of file.moduleIds) {
          const m = /^.*\/node_modules\/(?:@[^/]+\/)?[^/]+/.exec(id.replace(/\\/g, '/').replace(/^\0/, ''))
          if (m) roots.add(m[0])
        }
      }
      const parts = [...roots].sort().map(root => {
        const { name, version, license } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as Record<string, string>
        const file = ['LICENSE', 'LICENSE.md', 'license', 'LICENSE.txt'].map(f => join(root, f)).find(f => existsSync(f))
        if (!file) this.error(`${name} の著作権表示が見つかりません`)
        return `${name} ${version} (${license})\n\n${readFileSync(file, 'utf8').trim()}\n`
      })
      this.emitFile({ type: 'asset', fileName: 'third-party.txt', source: parts.join(`\n${'-'.repeat(72)}\n\n`) })
    },
  }
}

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    shareCard(),
    thirdParty(),
  ],

  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },

  server: {
    proxy: {
      '/atlas': { target: server },
      '/api': { target: server },
    },
  },
})
