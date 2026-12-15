import { defineConfig, type Plugin } from 'vite';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * 离线：打包时生成 sw.js，预先缓存游戏需要的所有文件（首页、游戏页、JS/CSS、关卡数据、图标）。
 * 测试页（perf / samples）不缓存。文件一变，缓存名跟着变，旧缓存在新版本激活时删掉。
 */
function offline(): Plugin {
  const PUBLIC = ['levels.json', 'manifest.webmanifest', 'icons/icon-180.png', 'icons/icon-192.png', 'icons/icon-512.png'];
  return {
    name: 'pixelbot-offline',
    apply: 'build',
    generateBundle(_opts, bundle) {
      const hash = createHash('sha1');
      // HTML 在本插件之后才写进 bundle，所以页面单独列出来；它们引用的 JS 文件名带哈希，已经算进版本号
      const pages = ['index.html', 'game.html'];
      for (const f of pages) hash.update(readFileSync(resolve(import.meta.dirname, f)));
      const files = Object.keys(bundle).filter((f) => !f.endsWith('.html') && !f.endsWith('.map') && !/^assets\/(perf|samples)-/.test(f)).sort();
      for (const f of files) {
        const item = bundle[f];
        hash.update(f);
        hash.update(item.type === 'chunk' ? item.code : typeof item.source === 'string' ? item.source : Buffer.from(item.source));
      }
      for (const f of PUBLIC) hash.update(readFileSync(resolve(import.meta.dirname, 'public', f)));
      const version = hash.digest('hex').slice(0, 10);
      const urls = ['./', ...pages.map((f) => `./${f}`), ...files.map((f) => `./${f}`), ...PUBLIC.map((f) => `./${f}`)];
      const source = readFileSync(resolve(import.meta.dirname, 'src/sw-template.js'), 'utf8')
        .replace('__VERSION__', version)
        .replace('__URLS__', JSON.stringify(urls));
      this.emitFile({ type: 'asset', fileName: 'sw.js', source });
    },
  };
}

export default defineConfig({
  // 相对路径：放在 GitHub Pages 的子目录（/仓库名/）下也能用
  base: './',
  server: { host: true },
  plugins: [offline()],
  build: {
    rolldownOptions: {
      input: {
        main: resolve(import.meta.dirname, 'index.html'),
        perf: resolve(import.meta.dirname, 'perf.html'),
        samples: resolve(import.meta.dirname, 'samples.html'),
        game: resolve(import.meta.dirname, 'game.html'),
      },
    },
  },
});
