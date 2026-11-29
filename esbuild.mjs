import * as esbuild from 'esbuild';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

const isWatch = process.argv.includes('--watch');

const copyStylesPlugin = {
  name: 'copy-webview-styles',
  setup(build) {
    build.onEnd(async (result) => {
      if (result.errors.length > 0) {
        return;
      }
      const src = path.resolve('src/webview/player/styles.css');
      const destDir = path.resolve('dist/webview');
      const dest = path.join(destDir, 'styles.css');
      await fs.mkdir(destDir, { recursive: true });
      await fs.copyFile(src, dest);
    });
  }
};

async function main() {
  const extensionCtx = await esbuild.context({
    entryPoints: ['src/extension.ts'],
    outfile: 'dist/extension.js',
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['vscode'],
    sourcemap: true,
    target: 'node18',
    logLevel: 'info'
  });

  const coreCtx = await esbuild.context({
    entryPoints: ['src/core/index.ts'],
    outfile: 'dist/core.mjs',
    bundle: true,
    platform: 'node',
    format: 'esm',
    sourcemap: true,
    target: 'node18',
    logLevel: 'info'
  });

  const webviewCtx = await esbuild.context({
    entryPoints: ['src/webview/player/main.ts'],
    outfile: 'dist/webview/player.js',
    bundle: true,
    platform: 'browser',
    format: 'iife',
    sourcemap: true,
    target: 'es2022',
    logLevel: 'info',
    plugins: [copyStylesPlugin]
  });

  if (isWatch) {
    await Promise.all([extensionCtx.watch(), coreCtx.watch(), webviewCtx.watch()]);
    console.log('[esbuild] Watching for changes...');
  } else {
    await Promise.all([extensionCtx.rebuild(), coreCtx.rebuild(), webviewCtx.rebuild()]);
    await Promise.all([extensionCtx.dispose(), coreCtx.dispose(), webviewCtx.dispose()]);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
