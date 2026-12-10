// 禁止跨 package import 内部实现:每个 package 只允许 import @assayer/shared。
import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import { importX } from 'eslint-plugin-import-x';
import { createTypeScriptImportResolver } from 'eslint-import-resolver-typescript';

export default tseslint.config(
  // third_party/ 是被迭代的目标仓(自带规范与 4000+ 既有告警),不在本仓 lint 范围内。
  { ignores: ['**/dist/**', '**/node_modules/**', 'archive/**', '**/*.cjs'] },
  {
    files: ['**/*.ts'],
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    plugins: { 'import-x': importX },
    settings: { 'import-x/resolver-next': [createTypeScriptImportResolver()] },
    // 保持 ESLint 8 时的默认行为:不报未使用的 disable 注释,catch 参数不算未使用变量。
    linterOptions: { reportUnusedDisableDirectives: 'off' },
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { caughtErrors: 'none', argsIgnorePattern: '^_', ignoreRestSiblings: true }],
      'import-x/no-restricted-paths': ['error', {
        zones: [
          {
            target: './packages/report-console',
            from: './packages',
            except: ['./report-console', './shared'],
          },
        ],
      }],
    },
  },
);
