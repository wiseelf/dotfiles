# Tools

- Change files with the Edit and Write tools. Do not edit files with `python3 - <<EOF` scripts.
- In the REPL, change files with `edit()` and `write()`. Read a file before you use the Write tool on it.
- Use a new file name for each file that you generate. If the file exists, read it before you write to it.
- In the REPL, await each command that a script starts, or give the command a `.timeout()`.
- If a file is a symbolic link, resolve it with `realpath <file>`, then edit the target.
- If a Python tool or package is missing, use `uvx <tool>` (for example `uvx ruff`) or `uv run --with <pkg> python ...`. Do not run `pip install`.
- Run a tool that is not a project dependency with `uvx <tool>`, not `uv run <tool>`.
- macOS `sed` is BSD `sed`. If you must use `sed`, use `gsed` for GNU syntax.
- For YAML in Python, run `uv run --with pyyaml python ...`. The system Python has no PyYAML.
- To join or filter YAML maps, convert the file to JSON first: `yq -o json file.yaml | jq ...`.
- Use absolute paths in commands.
- Put each URL, glob, and `%` format string in quotes. zsh stops with an error on `?`, `*`, and `%` that have no quotes.
- Do not use `sleep` to wait for an event. Use a watch command (`glab ci status --live`, `gh pr checks --watch`, `kubectl wait`), Monitor, or a command with `.timeout()`.
- This rule also applies to `sleep()` in the REPL. Use `.timeout()` on the command, or Monitor. `rule-guard` denies a `sleep()` of more than 5000 ms.
- For a search or read task, use the `researcher` agent or `Explore`. They run on a smaller model. Keep `general-purpose` for tasks that change files.
