import type { Register } from 'claude-code'

// Only prefix-anchored shapes. A bare 32-character match (for example a Fastly token) also matches commit SHAs and IDs.
export const SECRET_PATTERNS: readonly { name: string; pattern: RegExp }[] = [
  { name: 'GitLab token', pattern: /glpat-[A-Za-z0-9_-]{20,}/ },
  { name: 'GitHub token', pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,})/ },
  { name: 'Slack token', pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,}/ },
  { name: 'AWS access key', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { name: 'Anthropic key', pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}/ },
  { name: 'OpenAI key', pattern: /\bsk-(?:proj-)?[A-Za-z0-9_-]{40,}/ },
  { name: 'private key', pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
]

/** The name of the first token shape in the text, or null. Never returns the value. */
export function findSecret(text: string): string | null {
  return SECRET_PATTERNS.find(({ pattern }) => pattern.test(text))?.name ?? null
}

// ---- Bash: sops and pbpaste must not show or store a plaintext secret ----

// A command without one of these words skips the check.
const SECRET_CMD_WORD = /\b(?:sops|pbpaste)\b/
// Separators of the stages in a command line. `|` alone joins two stages of one pipeline.
const LIST_SEPARATORS = new Set([';', '\n', '`', '(', ')'])
// The last stage after `sops -d`, when it shows no value: only the key names, or a hash.
const SAFE_DECRYPT_SINKS: readonly RegExp[] = [
  /^yq(?:\s+-o\s*=?\s*\w+)?\s+'[^',#]*\|\s*keys\s*'$/,
  /^(?:shasum|sha256sum|sha1sum|md5|md5sum)(?:\s+-a\s+\d+)?$/,
]
// Command forms that only show, search, or store quoted text: the first words of a stage. The check does not read their quoted words again. Any other command can run a quoted script (bash -c, ssh, watch, git -c alias), so the check reads each quoted word again.
const TEXT_COMMANDS: readonly (readonly string[])[] = [
  ['echo'], ['printf'], ['grep'], ['rg'],
  ['git', 'commit'], ['git', 'tag'], ['gh', 'pr'], ['gh', 'issue'], ['glab', 'mr'], ['glab', 'issue'],
]
// rg --pre runs a command on each file.
const RG_PRE = /^--pre\b/
const MAX_SCRIPT_DEPTH = 3

export const SECRET_CMD_REASONS = {
  'sops-to-file':
    'do not write a decrypted secret to a file. Use sops exec-file <file> \'<command> {}\', or sops set --value-stdin to change a value.',
  'sops-to-stdout':
    "do not show a decrypted secret. List the keys with sops -d <file> | yq '.secrets | keys'. Compare a value with sops -d --extract '[\"secrets\"][\"K\"]' <file> | shasum. To edit, open sops edit <file> in a Rex tab for the person.",
  'pbpaste-to-stdout':
    'do not show the clipboard: it can hold a secret. Pipe it into the command that needs it, for example pbpaste | sops set --value-stdin <file> <key>.',
} as const

export type SecretCmdFinding = keyof typeof SECRET_CMD_REASONS

/** The pipelines of a command line. Each pipeline is a list of stages. Quotes stay in the text of a stage. */
export function splitPipelines(text: string): string[][] {
  const pipelines: string[][] = []
  let stages: string[] = []
  let stage = ''
  let quote: string | null = null
  const endStage = () => {
    stages = [...stages, stage.trim()]
    stage = ''
  }
  const endPipeline = () => {
    endStage()
    pipelines.push(stages.filter(s => s !== ''))
    stages = []
  }
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i] ?? ''
    if (quote !== null) {
      if (c === quote) quote = null
      stage += c
      continue
    }
    const pair = text.slice(i, i + 2)
    if (c === "'" || c === '"') {
      quote = c
      stage += c
    } else if (pair === '&&' || pair === '||') {
      endPipeline()
      i += 1
    } else if (c === '|') {
      endStage()
    } else if (c === '$' && text[i + 1] === '(') {
      endPipeline()
      i += 1
    } else if (LIST_SEPARATORS.has(c) || (c === '&' && text[i + 1] !== '>' && text[i - 1] !== '>')) {
      endPipeline()
    } else {
      stage += c
    }
  }
  endPipeline()
  return pipelines.filter(p => p.length > 0)
}

// Characters that a backslash escapes inside double quotes.
const DOUBLE_QUOTE_ESCAPES = new Set(['"', '\\', '$', '`'])

/** The words of a stage, as the shell reads them: split on whitespace outside quotes, then remove the quotes and backslashes. */
function words(stage: string): string[] {
  const result: string[] = []
  let word = ''
  let inWord = false
  let quote: string | null = null
  for (let i = 0; i < stage.length; i += 1) {
    const c = stage[i] ?? ''
    const nextChar = stage[i + 1] ?? ''
    if (quote === "'") {
      if (c === "'") quote = null
      else word += c
    } else if (quote === '"') {
      if (c === '"') quote = null
      else if (c === '\\' && DOUBLE_QUOTE_ESCAPES.has(nextChar)) word += stage[++i]
      else word += c
    } else if (/\s/.test(c)) {
      if (inWord) result.push(word)
      word = ''
      inWord = false
    } else {
      inWord = true
      if (c === "'" || c === '"') quote = c
      else if (c === '\\') word += stage[++i] ?? ''
      // `$'…'` and `$"…"` are quotes too: drop the `$`.
      else if (!(c === '$' && (nextChar === "'" || nextChar === '"'))) word += c
    }
  }
  if (inWord) result.push(word)
  return result
}

// The command name in a word: the text before a redirect (`pbpaste>f`), after the last `/` (a path), `=` (an option or assignment), or `!` (a git alias).
const commandName = (word: string): string => word.replace(/[<>].*$/, '').replace(/^.*[/=!]/, '')

// True when a word of the stage (see `words`) is one of the names. Text inside quotes is part of a word, so "a pbpaste b" is not pbpaste. Any position counts, so wrappers (sudo -u x, env, xargs) do not hide the command.
const hasWord = (stage: string, names: ReadonlySet<string>): boolean =>
  words(stage).some(w => names.has(commandName(w)))
const SOPS = new Set(['sops'])
const PBPASTE = new Set(['pbpaste'])

// Characters that make a word a script: whitespace or a shell separator. A word without them is a command word, and pipelineFinding reads it.
const SCRIPT_CHARS = /[\s;&|()<>`]/
// The words of a stage that can be a script, such as the script of bash -c. A word equal to the stage gives no progress, so it is not read again.
const scriptWords = (stage: string): string[] => words(stage).filter(w => SCRIPT_CHARS.test(w) && w !== stage)
// A command substitution runs also in the text of a TEXT_COMMANDS stage, for example echo "$(pbpaste)".
const SUBSTITUTION = /\$\(|`/

/** The text of a stage outside single quotes. A substitution in single quotes does not run. */
function outsideSingleQuotes(stage: string): string {
  let text = ''
  let quote: string | null = null
  for (let i = 0; i < stage.length; i += 1) {
    const c = stage[i] ?? ''
    if (quote === "'") {
      if (c === "'") quote = null
      continue
    }
    if (c === '\\') {
      text += c + (stage[i + 1] ?? '')
      i += 1
    } else if (c === quote) quote = null
    else if (quote === null && (c === "'" || c === '"')) quote = c
    if (c !== '\\') text += c
  }
  return text
}

// The script words of a TEXT_COMMANDS stage: only the words with a command substitution, if one runs.
const textScriptWords = (stage: string): string[] =>
  SUBSTITUTION.test(outsideSingleQuotes(stage)) ? scriptWords(stage).filter(w => SUBSTITUTION.test(w)) : []
// A redirect of stdout to a file: `>`, `>>`, `1>`, `&>`. Not `2>` and not `>&2`.
const writesFile = (stage: string): boolean => /(?:^|[^0-9>&])(?:[1&])?>>?(?!&)/.test(stage.replace(/'[^']*'|"[^"]*"/g, "''"))

function isTextCommand(stage: string): boolean {
  const [first = '', ...rest] = words(stage)
  const stageWords = [first.replace(/^.*\//, ''), ...rest]
  if (stageWords[0] === 'rg' && rest.some(w => RG_PRE.test(w))) return false
  return TEXT_COMMANDS.some(form => form.every((w, i) => stageWords[i] === w))
}

function isSopsDecrypt(stage: string): boolean {
  if (!hasWord(stage, SOPS)) return false
  const args = words(stage)
  return args.some(a => a === '-d' || a === '--decrypt' || a === 'decrypt')
}

function pipelineFinding(stages: string[]): SecretCmdFinding | null {
  for (const [index, stage] of stages.entries()) {
    const nextStage = stages[index + 1]
    if (isSopsDecrypt(stage)) {
      if (writesFile(stage) || /\s--output\b/.test(stage)) return 'sops-to-file'
      const isLastSink = index + 2 === stages.length && nextStage !== undefined
      if (!isLastSink || !SAFE_DECRYPT_SINKS.some(p => p.test(nextStage))) return 'sops-to-stdout'
    }
    if (hasWord(stage, PBPASTE) && (nextStage === undefined || writesFile(stage))) return 'pbpaste-to-stdout'
  }
  return null
}

/** The first rule that a Bash command breaks with sops or pbpaste, or null. */
export function findSecretCommand(command: string, depth = 0): SecretCmdFinding | null {
  if (!SECRET_CMD_WORD.test(command.replace(/['"\\]/g, ''))) return null
  for (const stages of splitPipelines(command)) {
    const finding = pipelineFinding(stages) ?? scriptFinding(stages, depth)
    if (finding !== null) return finding
  }
  return null
}

// A finding in a quoted script: the script words of each stage. For a TEXT_COMMANDS stage, only the words with a command substitution.
function scriptFinding(stages: string[], depth: number): SecretCmdFinding | null {
  // Too deep to read: deny, because the script holds sops or pbpaste.
  if (depth >= MAX_SCRIPT_DEPTH) return 'sops-to-stdout'
  for (const stage of stages) {
    const scripts = isTextCommand(stage) ? textScriptWords(stage) : scriptWords(stage)
    for (const script of scripts) {
      const finding = findSecretCommand(script, depth + 1)
      if (finding !== null) return finding
    }
  }
  return null
}

// Only the person's own prompts. A background notice or a peer message can quote a token shape, and dropping it loses the report.
const USER_ORIGINS = new Set(['composer', 'bridge', 'sdk'])

export const register: Register = on => {
  on('prompt.submit', ($, e, next) => {
    const found = USER_ORIGINS.has(e.origin.kind) ? findSecret(e.text) : null
    if (found === null) {
      return next(e)
    }
    return {
      drop: `${$.plugin.name}: the prompt contains a ${found}. Put the token in a file, refer to the file path, and rotate the token.`,
    }
  }).catch(($, e, next) =>
    next.called ? next(e) : { drop: `${$.plugin.name}: the guard failed, so the prompt was not sent.` },
  )

  on('tool.call', { tool: 'Bash' }, ($, e, next) => {
    const finding = findSecretCommand(String(e.command ?? ''))
    if (finding === null) return next(e)
    return { deny: `${$.plugin.name}: ${SECRET_CMD_REASONS[finding]}` }
  }).catch(($, e, next) =>
    next.called ? next(e) : { deny: `${$.plugin.name}: the guard failed, so the command did not run.` },
  )
}
