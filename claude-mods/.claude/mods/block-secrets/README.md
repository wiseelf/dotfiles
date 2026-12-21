# block-secrets

A `prompt.submit` hook. It drops a prompt from the person (typed, Remote Control, or `claude -p`) that contains a known token shape, before the prompt enters the session. The reason names the token shape. It never shows the value.

Shapes: GitLab, GitHub, Slack, AWS access key, Anthropic, OpenAI, private key. Only prefix-anchored shapes are in the list, because a bare 32-character match also matches commit SHAs.

If the hook fails, the `.catch` drops the prompt (fail-closed).

The prompt can still be in `~/.claude/history.jsonl`. Rotate a token that you pasted.

## sops and pbpaste

A `tool.call` hook on Bash denies a command that shows a secret or writes it to disk. The reason gives the allowed form.

- `sops -d` (or `sops decrypt`) is allowed only when the last stage is `yq '<path> | keys'` (single quotes only) or a hash (`shasum`, `sha256sum`).
- `sops -d … >` a file and `sops -d --output` are denied.
- A `pbpaste` at the end of a pipeline, or with a redirect to a file, is denied.
- The check reads the words of a stage as the shell does: it removes quotes and backslashes, and joins the parts of a word. So `pb"paste"` is `pbpaste`, but `echo "a pbpaste b"` is allowed.
- The check finds `sops` and `pbpaste` at any word of a stage, so wrappers (`sudo -u x`, `env`, `xargs`) do not hide them. It reads each quoted part of a stage again as a script, so `bash -c`, `ssh`, and `watch` do not hide the command. It denies a script nested more than 3 levels. Only the quoted text of `echo`, `printf`, `grep`, `rg` (without `--pre`), `git commit`, `git tag`, `gh pr`, `gh issue`, `glab mr`, and `glab issue` is not read again (`TEXT_COMMANDS`).
- The command name in a word is the text before a redirect, and after the last `/`, `=`, or `!`. So `pbpaste>f` and `git -c alias.x='!pbpaste' x` are denied.
- For `TEXT_COMMANDS`, a word with a `$` or a backtick is read again as a script, also in single quotes. So `echo "$(pbpaste)"` and `git commit -m 'a `pbpaste` b'` are denied. Put text with a backtick or a `$` in a file: `git commit -F <file>`, `gh pr create --body-file <file>`.
- `sops edit`, `sops set --value-stdin`, and `sops exec-file` are allowed.

## Add a shape

Add an entry to `SECRET_PATTERNS` in `hooks/register.ts`, and add a test to `tests/block-secrets.test.ts`. Build the fake value from parts, so that the test file holds no token shape.

## Check

```bash
claude plugin validate .
claude plugin test .
```
