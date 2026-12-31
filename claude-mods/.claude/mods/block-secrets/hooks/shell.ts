// Reads a Bash command line into pipelines of stages. It also reads the script in each command substitution.

export type Redirect = { fd: string; target: string; isDup: boolean; isInput: boolean }
export type Stage = { words: string[]; redirects: Redirect[] }
export type Pipeline = Stage[]

// Command forms that only show, search, or store quoted text: the first words of a stage. Any other command can run a quoted script (bash -c, ssh, watch, git -c alias).
const TEXT_COMMANDS: readonly (readonly string[])[] = [
  ['echo'], ['printf'], ['grep'], ['rg'],
  ['git', 'commit'], ['git', 'tag'], ['gh', 'pr'], ['gh', 'issue'], ['glab', 'mr'], ['glab', 'issue'],
]
// rg --pre runs a command on each file.
const RG_PRE = /^--pre\b/

/** True when the words start with one of the forms. A path before the command name is ignored. */
export function hasForm(words: readonly string[], forms: readonly (readonly string[])[]): boolean {
  const [first = '', ...rest] = words
  const plain = [first.replace(/^.*\//, ''), ...rest]
  return forms.some(form => form.every((w, i) => plain[i] === w))
}

export function isTextCommand(words: readonly string[]): boolean {
  const isRgPre = hasForm(words, [['rg']]) && words.some(w => RG_PRE.test(w))
  return !isRgPre && hasForm(words, TEXT_COMMANDS)
}

type Heredoc = { delimiter: string; isIndented: boolean; isQuoted: boolean; isScript: boolean }
type Lexer = {
  text: string
  i: number
  pipelines: Pipeline[]
  stages: Stage[]
  stage: Stage
  word: string | null
  redirect: Omit<Redirect, 'target'> | null
  heredocs: Heredoc[]
}

// Stands for the output of a command substitution in a word.
const SUBSTITUTED = '$_'
const REDIRECT = /^(?:&>>?|>>|>\||>&|>|<<<|<&|<>|<)/
const DOUBLE_QUOTE_ESCAPES = new Set(['"', '\\', '$', '\x60'])
const ANSI_ESCAPES: Record<string, string> = { n: '\n', t: '\t' }
// Commands that run a heredoc as a script.
const SCRIPT_READERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ssh'])

const newStage = (): Stage => ({ words: [], redirects: [] })
const newLexer = (text: string, i: number, pipelines: Pipeline[]): Lexer => ({
  text, i, pipelines, stages: [], stage: newStage(), word: null, redirect: null, heredocs: [],
})

/** The pipelines of a command line and of its command substitutions. Quotes, comments and heredoc text are removed. */
export function parseShell(text: string): Pipeline[] {
  const pipelines: Pipeline[] = []
  run(newLexer(text, 0, pipelines), null)
  return pipelines
}

function run(lx: Lexer, closer: ')' | null): void {
  let depth = 0
  while (lx.i < lx.text.length) {
    const c = lx.text[lx.i]
    if (closer !== null && c === closer && depth === 0) {
      lx.i += 1
      break
    }
    if (c === '(') depth += 1
    if (c === ')') depth -= 1
    step(lx)
  }
  endPipeline(lx)
}

function step(lx: Lexer): void {
  const c = lx.text[lx.i] ?? ''
  const pair = lx.text.slice(lx.i, lx.i + 2)
  if (pair === "$'") return readAnsiQuoted(lx)
  if (c === "'") return readSingleQuoted(lx)
  if (c === '"' || pair === '$"') {
    lx.i += c === '"' ? 1 : 2
    return readDoubleQuoted(lx, '"')
  }
  if (pair === '\\\n') return void (lx.i += 2)
  if (c === '\\') {
    append(lx, pair.slice(1))
    return void (lx.i += 2)
  }
  if (c === '#' && lx.word === null) return skipComment(lx)
  if (pair === '<(' || pair === '>(') return readSubstitution(lx)
  if (readExpansion(lx)) return
  if (pair === '<<' && lx.text[lx.i + 2] !== '<') return readHeredocStart(lx)
  const redirect = REDIRECT.exec(lx.text.slice(lx.i, lx.i + 3))?.[0]
  if (redirect !== undefined) return startRedirect(lx, redirect)
  readPlain(lx, c, pair)
}

function readPlain(lx: Lexer, c: string, pair: string): void {
  lx.i += pair === '&&' || pair === '||' || pair === '|&' ? 2 : 1
  if (pair === '&&' || pair === '||') return endPipeline(lx)
  if (c === '|') return endStage(lx)
  if (c === '\n') return endLine(lx)
  if (c === ';' || c === '&' || c === '(' || c === ')') return endPipeline(lx)
  if (/\s/.test(c)) return endWord(lx)
  append(lx, c)
}

function append(lx: Lexer, text: string): void {
  lx.word = (lx.word ?? '') + text
}

function endWord(lx: Lexer): void {
  if (lx.word === null) return
  if (lx.redirect === null) lx.stage.words.push(lx.word)
  else lx.stage.redirects.push({ ...lx.redirect, target: lx.word })
  lx.redirect = null
  lx.word = null
}

function endStage(lx: Lexer): void {
  endWord(lx)
  if (lx.stage.words.length > 0) lx.stages.push(lx.stage)
  lx.stage = newStage()
}

function endPipeline(lx: Lexer): void {
  endStage(lx)
  if (lx.stages.length > 0) lx.pipelines.push(lx.stages)
  lx.stages = []
}

function endLine(lx: Lexer): void {
  endWord(lx)
  // A line that ends with a pipe continues on the next line.
  if (lx.stage.words.length > 0 || lx.stages.length === 0) endPipeline(lx)
  const heredocs = lx.heredocs
  lx.heredocs = []
  for (const heredoc of heredocs) readHeredocBody(lx, heredoc)
}

function startRedirect(lx: Lexer, operator: string): void {
  const hasFd = lx.word !== null && /^\d+$/.test(lx.word)
  const fd = hasFd ? (lx.word ?? '') : '1'
  if (hasFd) lx.word = null
  endWord(lx)
  lx.i += operator.length
  lx.redirect = { fd, isDup: operator === '>&', isInput: operator.startsWith('<') }
}

function readSingleQuoted(lx: Lexer): void {
  const end = lx.text.indexOf("'", lx.i + 1)
  const stop = end === -1 ? lx.text.length : end
  append(lx, lx.text.slice(lx.i + 1, stop))
  lx.i = stop + 1
}

function readAnsiQuoted(lx: Lexer): void {
  append(lx, '')
  lx.i += 2
  while (lx.i < lx.text.length && lx.text[lx.i] !== "'") {
    const isEscape = lx.text[lx.i] === '\\'
    const c = lx.text[lx.i + (isEscape ? 1 : 0)] ?? ''
    append(lx, isEscape ? (ANSI_ESCAPES[c] ?? c) : c)
    lx.i += isEscape ? 2 : 1
  }
  lx.i += 1
}

/** Reads text with expansions up to the closing quote, or up to the end when there is no closing quote (a heredoc body). */
function readDoubleQuoted(lx: Lexer, closer: '"' | null): void {
  append(lx, '')
  while (lx.i < lx.text.length) {
    const c = lx.text[lx.i] ?? ''
    const nextChar = lx.text[lx.i + 1] ?? ''
    if (c === closer) {
      lx.i += 1
      return
    }
    if (c === '\\' && (nextChar === '\n' || DOUBLE_QUOTE_ESCAPES.has(nextChar))) {
      append(lx, nextChar === '\n' ? '' : nextChar)
      lx.i += 2
    } else if (!readExpansion(lx)) {
      append(lx, c)
      lx.i += 1
    }
  }
}

/** Reads $(…), a backtick script, or a parameter expansion. False when there is none at this position. */
function readExpansion(lx: Lexer): boolean {
  const pair = lx.text.slice(lx.i, lx.i + 2)
  if (pair === '$(') readSubstitution(lx)
  else if (pair === '\x24{') readParameter(lx)
  else if (pair[0] === '\x60') readBacktick(lx)
  else return false
  return true
}

function readSubstitution(lx: Lexer): void {
  append(lx, SUBSTITUTED)
  if (lx.text.startsWith('$((', lx.i)) {
    const end = lx.text.indexOf('))', lx.i)
    lx.i = end === -1 ? lx.text.length : end + 2
    return
  }
  const child = newLexer(lx.text, lx.i + 2, lx.pipelines)
  run(child, ')')
  lx.i = child.i
}

function readBacktick(lx: Lexer): void {
  let end = lx.i + 1
  while (end < lx.text.length && lx.text[end] !== '\x60') end += lx.text[end] === '\\' ? 2 : 1
  const script = lx.text.slice(lx.i + 1, end).replace(/\\([\\$\x60])/g, '$1')
  run(newLexer(script, 0, lx.pipelines), null)
  append(lx, SUBSTITUTED)
  lx.i = end + 1
}

function readParameter(lx: Lexer): void {
  let depth = 0
  let end = lx.i + 1
  for (; end < lx.text.length; end += 1) {
    if (lx.text[end] === '{') depth += 1
    if (lx.text[end] === '}') depth -= 1
    if (depth === 0) break
  }
  const content = lx.text.slice(lx.i + 2, end)
  const inner = newLexer(content, 0, lx.pipelines)
  // A space after the brace starts a command substitution that Bash runs in the same shell.
  if (/^[\s|]/.test(content)) run(inner, null)
  else readDoubleQuoted(inner, null)
  append(lx, lx.text.slice(lx.i, end + 1))
  lx.i = end + 1
}

function skipComment(lx: Lexer): void {
  const end = lx.text.indexOf('\n', lx.i)
  lx.i = end === -1 ? lx.text.length : end
}

function readHeredocStart(lx: Lexer): void {
  endWord(lx)
  const [all = '', dash = '', raw = ''] = /^<<(-?)[ \t]*([^\s;&|()<>]*)/.exec(lx.text.slice(lx.i)) ?? []
  lx.i += Math.max(all.length, 2)
  lx.heredocs.push({
    delimiter: raw.replace(/['"\\]/g, ''),
    isIndented: dash === '-',
    isQuoted: /['"\\]/.test(raw),
    isScript: lx.stage.words.some(w => SCRIPT_READERS.has(w.replace(/^.*\//, ''))),
  })
}

function readHeredocBody(lx: Lexer, heredoc: Heredoc): void {
  const lines: string[] = []
  while (lx.i < lx.text.length) {
    const end = lx.text.indexOf('\n', lx.i)
    const stop = end === -1 ? lx.text.length : end
    const line = lx.text.slice(lx.i, stop)
    lx.i = stop + 1
    if ((heredoc.isIndented ? line.replace(/^\t+/, '') : line) === heredoc.delimiter) break
    lines.push(line)
  }
  const body = newLexer(lines.join('\n'), 0, lx.pipelines)
  if (heredoc.isScript) run(body, null)
  else if (!heredoc.isQuoted) readDoubleQuoted(body, null)
}
