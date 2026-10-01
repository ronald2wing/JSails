import { jsails } from '@jsails/dev';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vite';

/**
 * The build of the docs site, as every JSails app is built: `jsails()` compiles
 * the pages and the content pipeline to `dist/` and bundles the browser entry
 * (`client/main.tsx`) into content-hashed files under `public/assets/`, which
 * the layout links through `context.clientAssets()` and the static export
 * copies into `out/`.
 */
export default defineConfig({ plugins: [jsails(), tailwindcss()] });
