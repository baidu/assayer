// 只跑本仓自己的测试:third_party/ 是被迭代的目标仓(自带 vitest 用例、依赖它自己的环境),
// 混进来会让 `pnpm test` 直接红一大片(实测 364 个文件失败),掩盖本仓真实回归。
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['packages/**/*.{test,spec}.ts'],
    exclude: ['**/node_modules/**', '**/dist/**', 'third_party/**', 'archive/**'],
    setupFiles: ['./vitest.setup.ts'],
  },
});
