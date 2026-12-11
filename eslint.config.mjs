import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['**/node_modules', '**/dist', '**/coverage', '**/.aws-sam'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  // k6 scripts run in k6's own runtime, which provides these globals.
  { files: ['load/**/*.js'], languageOptions: { globals: { __ENV: 'readonly', __VU: 'readonly', __ITER: 'readonly' } } },
  { files: ['**/*.js', '**/*.mjs'], languageOptions: { globals: { console: 'readonly', module: 'writable', URL: 'readonly', process: 'readonly' } } },
);
