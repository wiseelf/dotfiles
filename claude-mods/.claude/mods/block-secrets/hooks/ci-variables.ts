// Finds a Bash command that shows the values of GitLab CI variables, or that writes them to a file.

import { isSafeFilter } from './jq-filter'
import { hasForm, isTextCommand, parseShell, type Pipeline, type Redirect, type Stage } from './shell'

export const CI_VARIABLE_REASONS = {
  'ci-values-to-stdout':
    "do not show the values of GitLab CI variables. Remove them with jq: glab api <path>/variables | jq 'map(del(.value))'. For one variable, use jq 'del(.value)'. For the names only, use jq -r '.[].key', or glab variable list. The API also returns the value after a POST or a PUT: add > /dev/null, or | jq 'del(.value)'.",
  'ci-values-to-file':
    "do not write the values of GitLab CI variables to a file. Remove them first: glab api <path>/variables | jq 'map(del(.value))' > <file>.",
  'ci-debug-http':
    "do not set GLAB_DEBUG_HTTP for a call on GitLab CI variables: it prints the values and the token to stderr. Run the call without it: glab api <path>/variables | jq 'map(del(.value))'.",
} as const

export type CiVariableFinding = keyof typeof CI_VARIABLE_REASONS

// A command without these words skips the check.
const CALL_WORD = /\b(?:glab|curl)\b/
const VARIABLE_WORD = /\bvar(?:iable)?s?\b/
const DEBUG_HTTP = /\bGLAB_DEBUG_HTTP=['"]?(?!['"]?(?:0|false)\b)[^\s'";]/
const MAX_SCRIPT_DEPTH = 3
// Commands that hold quoted text or a filter, not a script. The check still reads the command itself.
const DATA_COMMANDS: readonly (readonly string[])[] = [
  ['jq'], ['yq'], ['sed'], ['gsed'], ['curl'], ['git', 'log'], ['git', 'grep'], ['gh', 'api'], ['gh', 'release'],
  ['glab', 'api'], ['glab', 'release'], ['glab', 'variable'],
]
const SCRIPT_CHARS = /[\s;&|()<>\x60]/
const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'while', 'until', 'do', '!', '{', 'time'])
const ASSIGNMENT = /^[A-Za-z_]\w*=/

// ---- Options ----

type Options = { positional: string[]; values: [name: string, value: string][] }

const GLAB_VALUED = new Set([
  'F', 'H', 'X', 'f', 'g', 'R', 's', 'p', 'P', 'field', 'form', 'header', 'hostname', 'input', 'jq', 'method', 'output', 'format',
  'placeholder', 'raw-field', 'group', 'repo', 'scope', 'page', 'per-page',
])
const CURL_VALUED = new Set([
  ...'AbcCdDeEFHKmoPQrTuUwxXyYz', 'request', 'header', 'url', 'data', 'data-raw', 'data-binary', 'data-ascii', 'data-urlencode', 'json',
  'form', 'form-string', 'output', 'output-dir', 'user', 'user-agent', 'write-out', 'max-time', 'connect-timeout', 'retry', 'retry-delay',
  'retry-max-time', 'config', 'cacert', 'cert', 'key', 'proxy', 'cookie', 'cookie-jar', 'dump-header', 'range', 'resolve', 'referer',
  'upload-file', 'oauth2-bearer', 'limit-rate', 'trace', 'trace-ascii', 'stderr',
])

/** The options of a command, with their values. An option without a value has the value ''. */
function readOptions(args: readonly string[], valued: ReadonlySet<string>): Options {
  const positional: string[] = []
  const values: Options['values'] = []
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? ''
    if (!arg.startsWith('-') || arg === '-') {
      positional.push(arg)
    } else if (arg.startsWith('--')) {
      const [, name = '', value] = /^--([^=]*)(?:=([^]*))?$/.exec(arg) ?? []
      values.push([name, value ?? (valued.has(name) ? (args[++i] ?? '') : '')])
    } else {
      const at = [...arg].findIndex((c, j) => j > 0 && valued.has(c))
      const flags = at === -1 ? arg.slice(1) : arg.slice(1, at)
      values.push(...[...flags].map((c): [string, string] => [c, '']))
      if (at !== -1) values.push([arg[at] ?? '', arg.slice(at + 1).replace(/^=/, '') || (args[++i] ?? '')])
    }
  }
  return { positional, values }
}

const optionValue = (options: Options, ...names: string[]): string | undefined =>
  options.values.filter(([name]) => names.includes(name)).at(-1)?.[1]
const hasOption = (options: Options, ...names: string[]): boolean => {
  const value = optionValue(options, ...names)
  return value !== undefined && value !== 'false'
}

// ---- Sources: the calls that return a value ----

// What a stage writes. none: no value. json: the API response. text: all other output with a value.
type Data = 'none' | 'json' | 'text'
type Result = { data: Data } | { finding: CiVariableFinding }
// null: the call shows no value.
type Source = Result | null

const VARIABLES_PATH = /(?:^|\/)variables(?:\/[^/]*)?\/?$/
// curl can read each site, so its URL must be a GitLab API URL, or start with a shell variable.
const GITLAB_API_URL = /\/api\/v\d+\/|^\$/

// An expansion can hold ? or # (${ID:?}), or a part of the path (${P:-a/variables}). So the check reads the URL with and without it.
const isVariablesPath = (url: string): boolean =>
  [url.replace(/[{}]/g, ''), ...['$_', ''].map(text => url.replace(/\$\{[^}]*\}/g, () => text))].some(u => VARIABLES_PATH.test(u.replace(/[?#].*$/, '')))

/** GitLab returns the value after POST and PUT. DELETE returns no body, but for a pipeline schedule it returns the variable. */
const returnsNothing = (method: string | undefined, url: string): boolean =>
  method?.toUpperCase() === 'DELETE' && !url.includes('pipeline_schedules/')

/** The output of jq. On text that is not the API response, a field name can be a part of a value. */
const filtered = (data: Data, filter: string): Result => ({ data: data === 'json' && isSafeFilter(filter) ? 'none' : 'text' })

const withJqOption = (data: Data, options: Options): Result => {
  const filter = optionValue(options, 'jq')
  return filter === undefined ? { data } : filtered(data, filter)
}

function glabSource(args: readonly string[]): Source {
  const options = readOptions(args, GLAB_VALUED)
  const [command, target = ''] = options.positional
  if (hasOption(options, 'help', 'h')) return null
  if (command === 'api') {
    if (!isVariablesPath(target) || returnsNothing(optionValue(options, 'X', 'method'), target)) return null
    return hasOption(options, 'silent') ? null : withJqOption('json', options)
  }
  if (command !== 'variable' && command !== 'var') return null
  const format = optionValue(options, 'F', 'output', 'format')
  // The text table of list has no column for the value.
  if (target === 'list' || target === 'ls') return format === 'json' ? withJqOption('json', options) : null
  if (target === 'get') return withJqOption(format === 'json' ? 'json' : 'text', options)
  if (target === 'export' || target === 'ex') return withJqOption((format ?? 'json') === 'json' ? 'json' : 'text', options)
  return null
}

function curlSource(args: readonly string[]): Source {
  const options = readOptions(args, CURL_VALUED)
  const urls = [...options.positional, ...options.values.filter(([name]) => name === 'url').map(([, value]) => value)]
  const url = urls.find(u => GITLAB_API_URL.test(u) && isVariablesPath(u))
  if (url === undefined) return null
  if (hasOption(options, 'trace', 'trace-ascii')) return { finding: 'ci-values-to-file' }
  if (hasOption(options, 'I', 'head') || returnsNothing(optionValue(options, 'X', 'request'), url)) return null
  if (hasOption(options, 'O', 'remote-name')) return { finding: 'ci-values-to-file' }
  const output = optionValue(options, 'o', 'output')
  if (output === undefined || output === '-') return { data: 'json' }
  if (output === '/dev/null') return null
  return { finding: output.startsWith('/dev/') ? 'ci-values-to-stdout' : 'ci-values-to-file' }
}

// The command name in a word: the text after the last / (a path), = (an option), or ! (a git alias).
const commandName = (word: string): string => word.replace(/^[^]*[/=!]/, '')

/** The call in a stage. Any word can be the command, so wrappers (sudo -u x, env, xargs) do not hide it. */
function stageSource(words: readonly string[]): Source {
  for (const [i, word] of words.entries()) {
    const name = commandName(word)
    const source = name === 'glab' ? glabSource(words.slice(i + 1)) : name === 'curl' ? curlSource(words.slice(i + 1)) : null
    if (source !== null) return source
  }
  return null
}

// ---- Sinks: the stages after the call ----

const HASHES = new Set(['shasum', 'sha256sum', 'sha1sum', 'md5', 'md5sum'])
const JQ_FLAGS = /^-[acCejMnrsS]+$/
const JQ_LONG_FLAGS = new Set([
  '--ascii-output', '--compact-output', '--color-output', '--exit-status', '--join-output', '--monochrome-output', '--null-input',
  '--raw-output', '--raw-output0', '--slurp', '--sort-keys', '--tab', '--unbuffered',
])
const JQ_VARIABLES = new Set(['--arg', '--argjson'])

/** The filter of a jq command. Null when jq has an option that the check does not know, for example -f <file> or -R. */
function jqFilter(args: readonly string[]): string | null {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? ''
    if (JQ_VARIABLES.has(arg)) i += 2
    else if (arg === '--indent') i += 1
    else if (!arg.startsWith('-')) return arg
    else if (!JQ_FLAGS.test(arg) && !JQ_LONG_FLAGS.has(arg)) return null
  }
  return null
}

/** True for a command that reads stdin and shows no part of it: a hash, a count, or a command that stores a secret. */
function isSilentSink(name: string, args: readonly string[]): boolean {
  if (HASHES.has(name)) return args.length === 0 || (args.length === 2 && args[0] === '-a')
  if (name === 'wc') return args.every(a => /^-[clmw]+$/.test(a))
  if (name === 'grep') return args.some(a => /^-[EFivwx]*[qc][EFivwx]*$/.test(a) || a === '--quiet' || a === '--count')
  if (name === 'sops') return args[0] === 'set' && args.includes('--value-stdin')
  return name === 'glab' && hasForm(args, [['variable', 'set'], ['variable', 'update']])
}

function sinkResult(words: readonly string[], input: Data): Result {
  const [command = '', ...args] = words
  const name = commandName(command)
  if (name === 'jq') return filtered(input, jqFilter(args) ?? '.')
  if (isSilentSink(name, args)) return { data: 'none' }
  const isTeeToFile = name === 'tee' && args.some(a => !a.startsWith('-') && !a.startsWith('/dev/'))
  return { finding: isTeeToFile ? 'ci-values-to-file' : 'ci-values-to-stdout' }
}

/** Where a redirect sends stdout. 'pipe' is the usual place: the next stage, or the terminal. */
function stdoutPlace(redirects: readonly Redirect[]): 'pipe' | 'nowhere' | 'terminal' | 'file' {
  const last = redirects.filter(r => !r.isInput && r.fd === '1').at(-1)
  if (last === undefined || (last.isDup && last.target === '1')) return 'pipe'
  if (last.target === '/dev/null' || (last.isDup && last.target === '-')) return 'nowhere'
  return (last.isDup && /^\d+$/.test(last.target)) || last.target.startsWith('/dev/') ? 'terminal' : 'file'
}

/** Follows the values from the call through the next stages. */
function flowFinding(source: Data, first: Stage, rest: readonly Stage[]): CiVariableFinding | null {
  let data = source
  let stage = first
  for (const next of [...rest, null]) {
    if (data === 'none') return null
    const place = stdoutPlace(stage.redirects)
    if (place === 'nowhere') return null
    if (place === 'file') return 'ci-values-to-file'
    if (place === 'terminal' || next === null) return 'ci-values-to-stdout'
    const result = sinkResult(commandWords(next.words), data)
    if ('finding' in result) return result.finding
    data = result.data
    stage = next
  }
  return null
}

// ---- Command line ----

/** The words of a stage without the keywords and assignments before the command. */
function commandWords(words: readonly string[]): readonly string[] {
  const start = words.findIndex(w => !KEYWORDS.has(w) && !ASSIGNMENT.test(w))
  return start === -1 ? [] : words.slice(start)
}

function pipelineFinding(stages: Pipeline, isDebug: boolean, depth: number): CiVariableFinding | null {
  for (const [i, stage] of stages.entries()) {
    const words = commandWords(stage.words)
    if (isTextCommand(words)) continue
    if (isDebug && isVariablesCall(words)) return 'ci-debug-http'
    const source = stageSource(words)
    if (source !== null && 'finding' in source) return source.finding
    const finding = source === null ? null : flowFinding(source.data, stage, stages.slice(i + 1))
    if (finding !== null) return finding
    if (hasForm(words, DATA_COMMANDS)) continue
    for (const script of stage.words.filter(w => SCRIPT_CHARS.test(w))) {
      const nested = findCiVariableCommand(script, depth + 1, isDebug)
      if (nested !== null) return nested
    }
  }
  return null
}

/** True for each glab call on CI variables, also a write. */
function isVariablesCall(words: readonly string[]): boolean {
  const at = words.findIndex(w => commandName(w) === 'glab')
  if (at === -1) return false
  const [command, target = ''] = readOptions(words.slice(at + 1), GLAB_VALUED).positional
  return command === 'variable' || command === 'var' || (command === 'api' && isVariablesPath(target))
}

/** The first rule that a Bash command breaks with GitLab CI variables, or null. */
export function findCiVariableCommand(command: string, depth = 0, isOuterDebug = false): CiVariableFinding | null {
  const plain = command.replace(/['"\\]/g, '')
  if (!CALL_WORD.test(plain) || !VARIABLE_WORD.test(plain)) return null
  // Too deep to read: deny, because the script can hold a call.
  if (depth > MAX_SCRIPT_DEPTH) return 'ci-values-to-stdout'
  const isDebug = isOuterDebug || DEBUG_HTTP.test(command)
  for (const stages of parseShell(command)) {
    const finding = pipelineFinding(stages, isDebug, depth)
    if (finding !== null) return finding
  }
  return null
}
