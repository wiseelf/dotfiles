# Security Guidelines

## Mandatory Security Checks

Before ANY commit:
- [ ] SQL injection prevention (parameterized queries)
- [ ] Authentication/authorization verified
- [ ] Error messages don't leak sensitive data

## Secret Management

- NEVER hardcode secrets in source code
- ALWAYS use environment variables or a secret manager
- Validate that required secrets are present at startup
- Rotate any secrets that may have been exposed

## sops

Never show a decrypted value. Never write plaintext to disk. Use only these forms:

- To edit by hand: open a Rex tab with `sops edit <file>` for the user. Do not read that pane.
- To set a value: `pbpaste | sops set --value-stdin <file> '["secrets"]["KEY"]'`. You can also pipe `aws secretsmanager get-secret-value … --output text` into `sops set --value-stdin`.
- To list the keys: `sops -d <file> | yq '.secrets | keys'`.
- To compare values: `sops -d --extract '["secrets"]["K"]' <file> | shasum`.
- To render Helm: `sops exec-file <file> 'helm template … -f {}'`. Do not print the rendered secrets.

## Security Response Protocol

If security issue found:
1. STOP immediately
2. Fix CRITICAL issues before continuing
3. Rotate any exposed secrets
4. Review entire codebase for similar issues
