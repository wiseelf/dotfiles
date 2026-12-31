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

## GitLab CI variables

The same hook denies a command that shows the values of CI variables, or that writes them to a file. The reason gives the safe command.

| Call | Shows a value |
|---|---|
| `glab api` or `curl` on a `…/variables` or `…/variables/<key>` path (project, group, admin, pipeline, pipeline schedule) | Yes, for GET, POST and PUT |
| `DELETE` on such a path | Only for a pipeline schedule: the API returns the deleted variable |
| `glab variable get`, `glab variable export`, `glab variable list -F json` | Yes |
| `glab variable list` (text), `set`, `update`, `delete` | No |

A call that shows a value is allowed only in these cases:

- The next stage is `jq`, or the call has `--jq`, and the filter removes the values.
- The output goes to `/dev/null` (also `curl -o /dev/null` and `glab api --silent`).
- The next stage shows no part of its input: `shasum`, `md5`, `wc`, `grep -q`, `grep -c`, `sops set --value-stdin`, `glab variable set`, `glab variable update`.

The check knows two shapes of a jq filter (`hooks/jq-filter.ts`). It denies each other filter, also a safe one.

1. The filter removes the value first: `map(del(.value))`, `.[] | del(.value)`, `del(.[].value)`, or a `del()` list with `.value`. All later steps are allowed, except `input`, `inputs`, `env`, and `$ENV`.
2. The filter shows named fields only: `.[].key`, `.[] | {key, masked}`, `.[] | [.key, .masked] | @tsv`, `.[] | "\(.key) \(.masked)"`, `length`, `keys`.

These steps can come first: `.[]`, `.[0]`, `select(…)`, `sort_by(.key)`, `unique_by(.key)`, `reverse`. In `select(…)`, a check of `.value` can only be `length`, `test("…")`, or a comparison with `null` or `""`.

`GLAB_DEBUG_HTTP=1` with a call on CI variables is denied, because it prints each body to stderr.

The check reads `$(…)`, backticks, `bash -c`, `ssh`, and a heredoc for a shell. It ignores comments, other heredoc text, and the quoted text of the commands in `TEXT_COMMANDS` and `DATA_COMMANDS`. The commands of a REPL script go through the Bash hook.

Limits:

- These safe forms are denied: `X=$(glab variable get K)`, `{ …; } | jq`, `ssh host '…' | jq`, a `python3` filter, `with_entries(…)`, `map(.value = "***")`, `jq -s 'add | …'`, and two `jq` stages when the first one is not safe.
- These calls are not seen: a path that is fully in a shell variable, GraphQL (`ciVariables`), `GET …/pipeline_schedules/<id>` (it returns the variables), and other HTTP clients.
- The check stops accidents, not an attacker. It does not see a script that goes to a shell on stdin (`echo '…' | bash`, `bash <<< '…'`), or a call inside or after shell arithmetic (`$((…))`, `((…<<…))`).
- A `curl` URL counts only when it has `/api/v<n>/` or starts with a shell variable.

## Add a shape

Add an entry to `SECRET_PATTERNS` in `hooks/register.ts`, and add a test to `tests/block-secrets.test.ts`. Build the fake value from parts, so that the test file holds no token shape.

## Check

```bash
claude plugin validate .
claude plugin test .
```
