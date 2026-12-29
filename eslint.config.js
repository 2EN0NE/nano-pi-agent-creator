import js from '@eslint/js';
import prettierConfig from 'eslint-config-prettier';

export default [
	{
		ignores: [
			'node_modules',
			'**/dist/**',
			'build',
			'.husky/**',
			'**/package-lock.json',
			'.pi/**',
			// 与 .gitignore 的「临时产物」边界对齐：跑完即弃的脚本不该让 npm run lint 变红
			// （否则临时调试脚本一落盘就 300+ 条 error，真正的代码问题被淹没）
			'tmp/**',
			'temp/**',
			'.scratch/**',
			// 上游快照（ADR-0170 D4）：豁免是登记过的，不是靠文件不被扫到。
			// 上游以其自带套件 + 运行时 e2e 验收；风格/日志约定只约束我们的接线层。
			'extensions/auto/pi-model-router/upstream/**',
		],
	},
	prettierConfig,
	{
		files: ['**/*.js', '**/*.mjs', '**/*.cjs'],
		languageOptions: {
			ecmaVersion: 'latest',
			sourceType: 'module',
			globals: {
				console: 'readonly',
				process: 'readonly',
				Buffer: 'readonly',
				fetch: 'readonly',
				AbortSignal: 'readonly',
				AbortController: 'readonly',
				TextDecoder: 'readonly',
				URL: 'readonly',
				URLSearchParams: 'readonly',
				setTimeout: 'readonly',
				clearTimeout: 'readonly',
				setInterval: 'readonly',
				clearInterval: 'readonly',
			},
		},
		rules: {
			...js.configs.recommended.rules,
			'no-empty': ['error', { allowEmptyCatch: true }],
		},
	},
	{
		files: ['**/scripts/**/*.js'],
		languageOptions: {
			globals: {
				setTimeout: 'readonly',
				clearTimeout: 'readonly',
				setInterval: 'readonly',
				clearInterval: 'readonly',
				document: 'readonly',
				window: 'readonly',
				navigator: 'readonly',
				console: 'readonly',
				process: 'readonly',
				Buffer: 'readonly',
				fetch: 'readonly',
				AbortSignal: 'readonly',
				AbortController: 'readonly',
				TextDecoder: 'readonly',
				URL: 'readonly',
				URLSearchParams: 'readonly',
			},
		},
	},
];
