import { defineConfig } from 'vite';
import webExtension from 'vite-plugin-web-extension';

// Build-time flag for the E2E test bridge (see src/content/index.ts). The bridge
// lets specs trigger record/stop via dispatchEvent on localhost; it MUST NOT
// ship in production builds or any localhost page could trigger silent capture.
// `bun run test:e2e` sets this; `bun run build` does not, so prod strips it.
const TEST_BRIDGE = process.env['VITE_TEST_BRIDGE'] === 'true';

export default defineConfig({
  root: 'src',
  define: {
    __TEST_BRIDGE__: JSON.stringify(TEST_BRIDGE),
  },
  plugins: [
    webExtension({
      browser: 'firefox',
      additionalInputs: ['app/index.html'],
      // It checks against a Chrome schema downloaded at build time, which rejects
      // valid Firefox keys. `bun run lint:ext` validates with Mozilla's own rules.
      skipManifestValidation: true,
    }),
  ],
  build: {
    outDir: '../dist',
    emptyOutDir: true,
  },
});
