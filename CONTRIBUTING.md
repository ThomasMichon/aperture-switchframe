# Contributing to Aperture Switchframe

## Branch model

- **`dev`** is the default integration branch for all pull requests.
- **`main`** holds promoted, verified releases consumed by enrolled Switchframe installations. Do not push unverified changes directly to `main`.

## Validation before opening a pull request

Run the hygiene linter and qualification suites locally:

```bash
node tools/hygiene-lint.mjs
node runtime/test-pilot-runtime.mjs <absolute-temp-dir>
node runtime/test-v1-contracts.mjs <absolute-temp-dir>
```

## Public repository hygiene

Keep all code, documentation, tests, and fixtures organization-neutral and portable:
- No hardcoded local user paths, machine names, credentials, tokens, or private infrastructure references.
- Use RFC 5737 (`192.0.2.0/24`) and `example.org` / `example.invalid` placeholders in tests and examples.
