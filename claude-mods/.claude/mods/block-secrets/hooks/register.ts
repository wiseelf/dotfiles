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
// A stage after `sops -d` that shows no value: the key names, or a hash.
const SAFE_DECRYPT_SINKS: readonly RegExp[] = [/^yq\b.*\bkeys\b/, /^(?:shasum|sha256sum|sha1sum|md5|md5sum)\b/]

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

const words = (stage: string): string[] => stage.split(/\s+/).filter(w => w !== '')
// The first word that is not an environment assignment or sudo.
const commandName = (stage: string): string =>
  (words(stage).find(w => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w) && w !== 'sudo') ?? '').replace(/^.*\//, '')
// A redirect of stdout to a file: `>`, `>>`, `1>`, `&>`. Not `2>` and not `>&2`.
const writesFile = (stage: string): boolean => /(?:^|[^0-9>&])(?:[1&])?>>?(?!&)/.test(stage.replace(/'[^']*'|"[^"]*"/g, "''"))

function isSopsDecrypt(stage: string): boolean {
  if (commandName(stage) !== 'sops') return false
  const args = words(stage)
  return args.some(a => a === '-d' || a === '--decrypt' || a === 'decrypt')
}

function pipelineFinding(stages: string[]): SecretCmdFinding | null {
  for (const [index, stage] of stages.entries()) {
    const nextStage = stages[index + 1]
    if (isSopsDecrypt(stage)) {
      if (writesFile(stage) || /\s--output\b/.test(stage)) return 'sops-to-file'
      if (nextStage === undefined || !SAFE_DECRYPT_SINKS.some(p => p.test(nextStage))) return 'sops-to-stdout'
    }
    if (commandName(stage) === 'pbpaste' && nextStage === undefined) return 'pbpaste-to-stdout'
  }
  return null
}

/** The first rule that a Bash command breaks with sops or pbpaste, or null. */
export function findSecretCommand(command: string): SecretCmdFinding | null {
  if (!SECRET_CMD_WORD.test(command)) return null
  for (const stages of splitPipelines(command)) {
    const finding = pipelineFinding(stages)
    if (finding !== null) return finding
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
