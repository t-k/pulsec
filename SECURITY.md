# Security Policy

## Supported Versions

Security fixes are released on the latest minor version line of `pulsec` and the `@pulsec/*` package family.

| Version | Supported |
| ------- | --------- |
| `0.12.x` | Yes |
| `< 0.12.0` | No — please upgrade to the latest `0.12.x` release |

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Instead, report vulnerabilities privately through [GitHub Security Advisories](https://github.com/t-k/pulsec/security/advisories/new) on this repository.

Please include:
- A minimal reproduction (TypeScript/JavaScript/CSS/JSON input, CLI flags, or API call)
- The affected package(s) and version(s)
- The environment (OS, architecture, Node.js version, or browser/WASM runtime)
- Expected vs. actual behavior and potential security impact

We aim to acknowledge reports within 72 hours and provide a remediation timeline once the issue is reproduced.

## Scope

Security-relevant issues in `pulsec` include:
- Memory safety bugs (buffer overflows, out-of-bounds reads/writes, use-after-free, integer overflows) in the native C11 compiler, bundler, minifier, analyzer, CSS engine, `pulsec-check-c`, or `@pulsec/wasm`
- Path traversal or arbitrary file read/write in `@pulsec/bundler`, `@pulsec/css`, `@pulsec/lsp`, or CLI entrypoints
- Code injection or broken scoping in emitted JS/CSS/source maps when processing untrusted inputs
- Supply-chain, packaging, or OIDC provenance issues in published npm tarballs
- Gaps or soundness defects in the formal verification pipeline (`VERIFICATION.md`)
