import { fileURLToPath } from 'node:url';
import { configDefaults, defineConfig } from 'vitest/config';

const r = (p: string) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      '@kerno/core': r('./packages/core/src/index.ts'),
      '@kerno/db': r('./packages/db/src/index.ts'),
      '@kerno/bus': r('./packages/bus/src/index.ts'),
      '@kerno/mcp': r('./packages/mcp/src/index.ts'),
      '@kerno/export': r('./packages/export/src/index.ts'),
      '@kerno/acl': r('./packages/acl/src/index.ts'),
      '@kerno/iam': r('./packages/iam/src/index.ts'),
      '@kerno/audit': r('./packages/audit/src/index.ts'),
      '@kerno/kv': r('./packages/kv/src/index.ts'),
      '@kerno/mail': r('./packages/mail/src/index.ts'),
    },
  },
  test: {
    globalSetup: ['tests/helpers/global-setup.ts'],
    testTimeout: 60_000,
    hookTimeout: 120_000,
    pool: 'forks',
    // Qualité (axe WCAG 2.2 sur chaque page, Lighthouse) : plus lente, lancée par `pnpm test:quality`.
    exclude: process.env.KERNO_QUALITY
      ? configDefaults.exclude
      : [...configDefaults.exclude, 'tests/quality/**'],
    coverage: { provider: 'v8', include: ['packages/*/src/**', 'apps/*/src/**'] },
  },
});
