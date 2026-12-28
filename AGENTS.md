# Agent Guidelines

This repository is an npm workspace monorepo for VidDock (Chrome Manifest V3 extension, shared TypeScript packages, and native messaging companion host).

## Local Verification Commands

Before committing or opening a pull request, run the following checks from the repository root:

- **Security audit**: `npm audit --audit-level=high` (must exit with code `0` and report zero critical or high vulnerabilities, matching `.github/workflows/security.yml`).
- **Unit & integration tests**: `npm test` (runs `npm run build` via `pretest`, then Vitest `unit` and `integration` projects).
- **Coverage check**: `npm run test:coverage` (runs `unit` tests with V8 coverage and enforces the 80% thresholds in `vitest.config.ts`).
- **Formatting**: `npm run format:check` (or `npm run format` to auto-format with Prettier).
- **Linting**: `npm run lint`
- **Type checking**: `npm run typecheck`
- **Build**: `npm run build`

## Dependency & Security Conventions

- Keep `package-lock.json` in sync with `package.json` whenever dependencies or `overrides` change.
- Run `npm audit --audit-level=high` after any dependency update to confirm no critical or high advisories are introduced.
- Do not introduce telemetry, analytics, or external network calls outside direct media/CDN requests (see `SECURITY.md` and `PRIVACY.md`).
