# Luna 开发规则

## 测试

- 在任何改动发生后，只在用户要求你运行测试的情形下运行测试组件。
- 用户未要求时，只做必要的静态检查（例如 `node --check`），不要自动运行 `pnpm test`、`pnpm test:unit`、`node tools/check/run.mjs`、`node tools/check/audit.mjs` 等测试组件；测试交给用户执行。
