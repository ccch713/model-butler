import { defineConfig } from 'tsdown'

const PLUGIN_ID = '@deepddw/model-butler'

const DSH_CLIENT_EXTERNALS = [
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-client-modules',
  '@deepseek-ai/dsh-client-runtime',
  '@deepseek-ai/dsh-client-runtime/client',
  '@deepseek-ai/dsh-client-connection',
  '@deepseek-ai/dsh-client-locale',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-attachment',
  '@deepseek-ai/dsh-client-schema-form',
]

const BANNER = `window.__ModuleLoader__.load({
	id: ${JSON.stringify(PLUGIN_ID)},
	factory: (require) => {
	var module = { exports: {} };
	var exports = module.exports;`

const FOOTER = `
	return module.exports;
	}
});`

export default defineConfig([
  {
    entry: { client: 'src/client/index.ts' },
    outDir: 'lib',
    format: 'cjs',
    platform: 'browser',
    target: 'es2020',
    clean: true,
    sourcemap: true,
    deps: { neverBundle: DSH_CLIENT_EXTERNALS },
    banner: { js: BANNER },
    footer: { js: FOOTER },
    dts: false,
    treeshake: false,
    outExtensions: () => ({ js: '.js' }),
  },
])
