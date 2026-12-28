# AGENTS.md

## Local Verification Commands

Run these commands from the repository root to match the CI `validate` workflow:

```bash
npm run format:check
npm run lint
npm run typecheck
npm run build
npm test
npm run test:coverage
npm run verify:version
```

### Command Notes

- `npm run format:check`: Verifies Prettier formatting across the repository (including `AGENTS.md`). Run `npm run format` to auto-format.
- `npm run lint`: Runs ESLint across all workspaces.
- `npm run typecheck`: Runs TypeScript type checking (`tsc -p tsconfig.json --noEmit`).
- `npm run build`: Builds both the native host (`dist/host/viddock-host.mjs`) and the Chrome extension (`apps/extension/dist/`).
- `npm test`: Runs unit and integration test suites via Vitest.
- `npm run test:coverage`: Runs unit tests with v8 coverage and enforces the 80% thresholds (statements, branches, functions, lines) configured in `vitest.config.ts`. Coverage output in `coverage/` is ignored by Git and Prettier.
- `npm run verify:version`: Verifies that `package.json`, `apps/extension/dist/manifest.json`, and the `dist/host/viddock-host.mjs` `hello` reply all report the same version. Must be run after `npm run build` (or `npm run package`).
- `npm run verify`: Runs the full verification pipeline used by release workflows (`format:check`, `lint`, `typecheck`, `test`, `test:coverage`, `build`, browser/E2E checks, and `verify:version`).
