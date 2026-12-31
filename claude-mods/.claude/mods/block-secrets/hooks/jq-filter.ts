// Finds whether a jq filter hides the values of CI variables. It knows a few safe shapes only, and each other filter is not safe.
// Shape 1 removes the value first: map(del(.value)). Shape 2 shows named fields only: .[] | {key, masked}.

// The start of the output of a filter. raw: the API response, or a part of it, with the values.
type Output = 'removed' | 'fields' | 'raw' | 'unknown'
type Filter = { text: string; strings: readonly string[] }

const STRING = /"(?:\\.|[^"\\])*"/g
// In the text of a Filter, a string is its number in quotes. An empty string stays "".
const STR = '"\\d*"'
const NAME = '(?!value\\b)[A-Za-z_]\\w*'
const INDEX = '\\[(?:-?\\d*(?::-?\\d*)?)\\]\\??'
const COMPARE = '(?:==|!=|<=?|>=?)'

const REMOVE_PATHS = new Set(['.value', '.[].value', '.[]|.value'])
const FIELD = new RegExp('^(?:\\.(?:' + INDEX + ')+)?\\.' + NAME + '\\??$')
const FIELD_IN_STRING = new RegExp('\\\\\\(\\s*\\.' + NAME + '\\s*\\)', 'g')
const OBJECT_ENTRY = new RegExp('^(?:' + NAME + '|(?:\\w+|' + STR + '):(.+))$')
// These steps keep the values. A filter can have them before the safe step.
const KEEP_STEP = new RegExp('^(?:\\.|\\.(?:' + INDEX + ')+|reverse|(?:sort_by|unique_by)\\(\\.' + NAME + '\\)(?:\\[\\])?)$')

const TEST = '(?:test|startswith|endswith|contains)\\(' + STR + '(?:;' + STR + ')?\\)'
const LITERAL = '(?:' + STR + '|\\d+|true|false|null|\\$(?!ENV\\b)\\w+)'
// The checks that select() can do on a field, and the few that it can do on the value.
const FIELD_CHECK = '\\.' + NAME + '(?:\\|(?:not|length|' + TEST + '|IN\\(' + STR + '(?:,' + STR + ')*\\)))?(?:' + COMPARE + LITERAL + ')?'
const VALUE_CHECK = '\\.value(?:' + COMPARE + '(?:null\\b|"")|\\|test\\(' + STR + '(?:;' + STR + ')?\\)|\\|length' + COMPARE + '\\d+)|\\(\\.value\\|length\\)' + COMPARE + '\\d+'
const CHECKS = new RegExp(VALUE_CHECK + '|' + FIELD_CHECK, 'g')
const ONLY_CHECKS = /^(?:T|and|or|not|[|() ])+$/

// These words read the input again, or the environment.
const NEW_INPUT = /\binputs?\b|\benv\b|\$ENV\b/
const VALUE_WORDS = /\b(?:value|to_entries|tostring|tojson|debug|stderr|error|getpath)\b|\.\.|@json|@text/

/** True when the output of the filter holds no value. */
export function isSafeFilter(filter: string): boolean {
  const strings: string[] = []
  const masked = filter.replace(STRING, string => {
    if (string === '""') return string
    strings.push(string)
    return '"' + (strings.length - 1) + '"'
  })
  const text = masked.replace(/(?<!\w)\s+|\s+(?!\w)/g, '')
  // An update (|=) gives the full object. It is not a pipe.
  if (text.includes('|=')) return false
  const output = readSteps({ text, strings })
  return output === 'removed' || output === 'fields'
}

function readSteps(filter: Filter): Output {
  const steps = split(filter.text, '|')
  for (const [i, text] of steps.entries()) {
    const output = readStep({ ...filter, text })
    if (output === 'raw') continue
    const later = steps.slice(i + 1).join('|').replace(/"(\d+)"/g, (_, n) => filter.strings[Number(n)] ?? '')
    const isLaterSafe = !NEW_INPUT.test(later) && (output === 'removed' || !VALUE_WORDS.test(later))
    return isLaterSafe ? output : 'unknown'
  }
  return steps.length > 0 ? 'raw' : 'unknown'
}

function readStep(step: Filter): Output {
  const deleted = /^del\((.*)\)$/.exec(step.text)?.[1]
  if (deleted !== undefined) return isValueRemoved(deleted) ? 'removed' : 'unknown'
  if (areFields(step)) return 'fields'
  const inner = /^(?:map\((.*)\)|\[(.*)\])$/.exec(step.text)
  if (inner !== null) return readSteps({ ...step, text: inner[1] ?? inner[2] ?? '' })
  const condition = /^select\((.*)\)$/.exec(step.text)?.[1]
  const isKept = condition === undefined ? KEEP_STEP.test(step.text) : isSafeCondition({ ...step, text: condition })
  return isKept ? 'raw' : 'unknown'
}

/** True for a del() list of plain paths that includes the value. */
function isValueRemoved(list: string): boolean {
  const paths = split(list, ',')
  return paths.some(p => REMOVE_PATHS.has(p)) && paths.every(p => REMOVE_PATHS.has(p) || FIELD.test(p))
}

function isSafeCondition({ text, strings }: Filter): boolean {
  const hasExpression = [...text.matchAll(/"(\d+)"/g)].some(([, n]) => strings[Number(n)]?.includes('\\('))
  return !hasExpression && ONLY_CHECKS.test(text.replace(CHECKS, 'T'))
}

/** True for a list of named fields: .key, "\(.key)", {key, scope: .environment_scope}, [.key, .masked], length, keys. */
function areFields(filter: Filter): boolean {
  const items = split(filter.text, ',')
  return items.length > 0 && items.every(text => isField({ ...filter, text }))
}

function isField(item: Filter): boolean {
  const { text, strings } = item
  if (text === 'length' || text === 'keys' || text === '""' || FIELD.test(text)) return true
  const string = /^"(\d+)"$/.exec(text)?.[1]
  if (string !== undefined) return isFieldString(strings[Number(string)] ?? '')
  if (/^\[.*\]$/.test(text)) return areFields({ ...item, text: text.slice(1, -1) })
  if (!/^\{.*\}$/.test(text)) return false
  const entries = split(text.slice(1, -1), ',').map(entry => OBJECT_ENTRY.exec(entry))
  return entries.length > 0 && entries.every(e => e !== null && (e[1] === undefined || isField({ ...item, text: e[1] })))
}

const isFieldString = (string: string): boolean => !string.replace(FIELD_IN_STRING, '').includes('\\(')

/** The parts between the separators outside brackets. Empty when the brackets do not match. */
function split(text: string, separator: string): string[] {
  const parts = ['']
  let depth = 0
  for (const c of text) {
    if ('([{'.includes(c)) depth += 1
    if (')]}'.includes(c)) depth -= 1
    if (depth < 0) return []
    if (c === separator && depth === 0) parts.push('')
    else parts.push((parts.pop() ?? '') + c)
  }
  return depth === 0 ? parts : []
}
