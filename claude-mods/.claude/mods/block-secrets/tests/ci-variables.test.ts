import { describe, expect, test } from 'claude-code/testing'
import { findCiVariableCommand } from '../hooks/ci-variables'

const LIST = 'glab api projects/1/variables'
const CURL = 'curl -s -H "PRIVATE-TOKEN: $T" "https://gitlab.example.com/api/v4/projects/1/variables"'

const expectAll = (commands: readonly string[], finding: string | null) => {
  for (const command of commands) {
    expect([command, findCiVariableCommand(command)]).toEqual([command, finding])
  }
}

describe('findCiVariableCommand: sources', () => {
  test('denies an API read that shows the values', () => {
    expectAll(
      [
        LIST,
        'glab api "projects/group%2Fsub%2Fapp/variables?per_page=100&page=2"',
        'glab api projects/:fullpath/variables --paginate',
        'glab api /projects/1/variables/KEY',
        'glab api "projects/1/variables/KEY?filter[environment_scope]=prod"',
        'glab api groups/my%2Fgroup/variables',
        'glab api "projects/${ID:?}/variables"',
        'glab api "projects/${ID#x}/variables/KEY"',
        'glab api "${P:-projects/1/variables}"',
        'glab api "projects/1/variables${Q:-?per_page=100}"',
        'curl -s "${API:?}/projects/1/variables"',
        'glab api admin/ci/variables',
        'glab api projects/1/pipelines/9/variables',
        'glab api projects/1/pipeline_schedules/3/variables/KEY',
        'glab api --hostname gitlab.example.com -H "A: b" projects/1/variables',
        'glab api -X GET projects/1/variables',
        'glab api projects/$(echo a/b | jq -rR @uri)/variables',
        'glab api "projects/$(echo a/b | jq -rR @uri)/variables"',
        'cd /x && glab api "projects/$ID/variables" 2>/dev/null',
        'for p in 1 2; do glab api "projects/$p/variables"; done',
        'GITLAB_HOST=x sudo -E glab api projects/1/variables',
        LIST + ' >&2 | jq length',
        CURL,
        'curl --request GET \\\n  --header "PRIVATE-TOKEN: $T" \\\n  --url "https://gitlab.example.com/api/v4/groups/1/variables"',
        'curl -s "$API/projects/1/variables"',
        'curl -sSfL https://gitlab.example.com/api/v4/admin/ci/variables/KEY',
      ],
      'ci-values-to-stdout',
    )
  })

  test('denies the read commands of glab variable when they show values', () => {
    expectAll(
      [
        'glab variable get KEY',
        'glab var get KEY',
        'glab variable get -g grp KEY',
        'glab -R o/r variable get KEY',
        'glab variable -R o/r get KEY',
        'glab variable get KEY --output json',
        'glab variable export',
        'glab variable export --output env',
        'glab variable export --format env | jq .key',
        'glab variable export -F export | grep KEY',
        'glab variable list -F json',
        'glab variable list --output=json',
        'glab variable ls -Fjson',
        'echo "$(glab variable get KEY)"',
        'X=$(glab variable get KEY)',
        'export X="$(glab variable get KEY)"',
      ],
      'ci-values-to-stdout',
    )
  })

  test('allows calls that show no value', () => {
    expectAll(
      [
        'glab variable list',
        'glab variable list --group g --per-page 100',
        'glab variable list -F text',
        'glab variable set KEY "$V"',
        'printf %s "$V" | glab variable set KEY --masked',
        'glab variable update KEY < /dev/stdin',
        'glab variable delete KEY',
        'glab variable get --help',
        'glab variable get KEY > /dev/null 2>&1 && echo set',
        'if glab variable get KEY &>/dev/null; then echo set; fi',
        'glab variable get KEY | shasum -a 256',
        'glab variable get KEY | wc -c',
        'glab variable get KEY | grep -q .',
        'glab variable get KEY | sops set --value-stdin s.yaml \'["secrets"]["K"]\'',
        'glab variable get KEY | glab variable set KEY -g grp',
        'glab variable export --output json | jq -r ".[].key"',
        "glab variable list -F json --jq '.[].key'",
        "glab variable get KEY -F json | jq 'del(.value)'",
        'glab api projects/1/issues',
        'glab api projects/1/repository/files/ci%2Fvariables',
        'glab api projects/1 | jq .variables',
        'curl -s https://docs.gitlab.com/ci/variables/',
        'curl -s https://gitlab.com/gitlab-org/gitlab/-/raw/master/doc/ci/variables/_index.md',
      ],
      null,
    )
  })

  test('denies values to a file, also before a jq', () => {
    expectAll(
      [
        LIST + ' > /tmp/v.json',
        LIST + ' >> v.json',
        LIST + ' > v.json && jq ".[].key" v.json',
        LIST + ' &> v.json',
        LIST + ' >| v.json',
        LIST + " | jq '.' > v.json",
        LIST + " | tee v.json | jq '.[].key'",
        CURL + ' -o v.json',
        CURL + ' -sSo v.json',
        CURL + ' --output=v.json',
        'curl -sO https://gitlab.example.com/api/v4/projects/1/variables',
        'glab variable export > .env',
      ],
      'ci-values-to-file',
    )
  })

  test('denies GLAB_DEBUG_HTTP, which prints each body to stderr', () => {
    expectAll(
      [
        'GLAB_DEBUG_HTTP=1 ' + LIST + " | jq '.[].key'",
        'export GLAB_DEBUG_HTTP=true; glab variable set KEY "$V"',
        `GLAB_DEBUG_HTTP=1 bash -c "glab api projects/1/variables | jq '.[].key'"`,
      ],
      'ci-debug-http',
    )
    expectAll(['GLAB_DEBUG_HTTP=0 ' + LIST + " | jq '.[].key'", 'GLAB_DEBUG_HTTP=1 glab api user'], null)
  })
})

describe('findCiVariableCommand: writes', () => {
  test('denies a write that shows the value: POST and PUT return it, and DELETE of a schedule variable', () => {
    expectAll(
      [
        'glab api -X POST projects/1/variables -f key=K -f "value=$V"',
        'glab api projects/1/variables -f key=K -f "value=$V"',
        'glab api --method PUT projects/1/variables/K -f "value=$V"',
        'glab api --method=PUT projects/1/variables/K --input body.json',
        'glab api -XPUT groups/1/variables/K -F protected=true',
        'glab api -X DELETE projects/1/pipeline_schedules/3/variables/K',
        CURL + ' -X POST --form key=K --form "value=<f"',
        CURL + ' -sX PUT --data "value=$V"',
      ],
      'ci-values-to-stdout',
    )
  })

  test('allows a write that shows no value', () => {
    expectAll(
      [
        'glab api -X DELETE projects/1/variables/K',
        'glab api --method delete "groups/1/variables/K?filter[environment_scope]=prod"',
        'glab api -X PUT projects/1/variables/K -f "value=$V" > /dev/null',
        'glab api -X PUT projects/1/variables/K -f "value=$V" --silent',
        "glab api -X POST projects/1/variables -f key=K -f \"value=$V\" | jq 'del(.value)'",
        "glab api -X POST projects/1/variables -f key=K -f \"value=$V\" --jq '.key'",
        CURL + ' --request DELETE',
        CURL + ' -X PUT --data "value=$V" -o /dev/null -w "%{http_code}"',
        CURL + ' -X PUT --data "value=$V" | jq -r .key',
        CURL + ' --head',
      ],
      null,
    )
  })
})

/** Filters that do not show a value. The mod must not deny them. */
const SAFE_FILTERS = [
  'map(del(.value))',
  'del(.[].value)',
  'del(.value)',
  'del(.value, .description)',
  'del(.description, .value)',
  'del(.[] | .value)',
  '.[] | del(.value)',
  '[.[] | del(.value)]',
  'map(del(.value)) | sort_by(.key) | .[0:3]',
  'map(del(.value)) | to_entries',
  '.[] | select(.key == "A") | del(.value)',
  'map(select(.key | test("a|b"; "i")) | del(.value))',
  'sort_by(.key) | map(del(.value))',
  '.[].key',
  '.[] | .key',
  '.[]|.key',
  '.[]?.key',
  '.[0].key',
  '.[:3] | .[].key',
  '.key',
  '[.[].key]',
  '[.[].key] | sort | .[]',
  '[.[].key] | join(", ")',
  'map(.key)',
  'map(.key) | sort',
  'length',
  '. | length',
  '.[] | keys',
  '.[0] | keys',
  '.[] | .key, .masked',
  'map({key, masked, protected})',
  '[.[] | {key, masked}]',
  'map({key: .key, scope: .environment_scope})',
  '.[] | {key, environment_scope, "raw": .raw}',
  '.[] | "\\(.key) \\(.environment_scope)"',
  '.[] | "\\(.key)\\t\\(.masked)"',
  '.[] | [.key, .environment_scope, .masked] | @tsv',
  '.[] | [.key, .masked] | @csv',
  '.[] | [.key, .environment_scope] | join(" ")',
  '.[] | select(.key == "A") | .key',
  '.[] | select(.key == "A") | {key, masked}',
  '.[] | select(.key | test("aws|gcp"; "i")) | {key, masked}',
  '.[] | select(.key|startswith("A")) | .key',
  '.[] | select(.masked == false and (.protected | not)) | .key',
  '.[] | select(.masked) | .key',
  '.[] | select(.value == "") | .key',
  '.[] | select(.value != null and .value != "") | .key',
  '.[] | select((.value | length) > 8) | .key',
  '.[] | select(.value | test("^https")) | .key',
  'map(select(.masked | not)) | length',
  'unique_by(.key) | map(.key)',
  'sort_by(.key)[] | .key',
  '.[][] | .key',
]

/** Filters that show a value, or that the check does not know. */
const UNSAFE_FILTERS = [
  'map(.value = "***")',
  '.[] | {key, len: (.value | length)}',
  '.[].key // empty',
  '.[] | .key + " " + .environment_scope',
  'with_entries(select(.key != "value"))',
  'walk(if type == "object" then del(.value) else . end)',
  '.[] | select(.value == "abc") | .key',
  '.[] | select(tostring | test("x")) | .key',
  '.[] | .key | input',
  '.[] | .key | $ENV',
  '.[] | "\\(.)"',
  '.[] | [.key, .] | @tsv',
  '.[] | {key, all: .}',
  'add | map(.key)',
  'sort_by(.value) | map(.key)',
  '.[] | select(.key == "\\(.value | error)") | .key',
  '.',
  '.[]',
  '.value',
  '.[].value',
  '.[] | .value',
  '.[]|{key,value}',
  '.[] | {key, v: .value}',
  '.[] | {key: .value} | .key',
  '.[] | "\\(.key)=\\(.value)"',
  '.[] | .key + "=" + .value',
  '.[] | [.key, .value] | @tsv',
  '.[] | select(.key == "A")',
  '.[] | select(.key == "A") | .value',
  '.[] | .["value"]',
  '.[] | ."value"',
  // A JSON escape can spell the field name.
  '.[] | .["val\\' + 'u0075e"]',
  '.[] | .["val" + "ue"]',
  '.[] | .value[0:4]',
  '.[] | .value | @base64',
  '.[] | .key, .value',
  '.[] | {key, value: (.value | .[0:3])}',
  'del(.value?)',
  'del(.[0].value)',
  'del(.key)',
  'map(del(.description))',
  'map(del(.value)), .',
  'del(.value) // .',
  'to_entries',
  'map([.key, .value]) | flatten',
  'map({(.value): 1}) | add | keys',
  'from_entries',
  'from_entries | keys',
  '.. | strings',
  '.[] | .value as $key | .key, $key',
  'if type == "array" then map(.key) else . end',
  '.[] | tostring',
  'map(.value |= .[0:4])',
  'map(.key = .value) | map(.key)',
  'map(.value | debug | length)',
  '.[] | .value | tonumber | type',
  '.[] | .value | error',
  '.[] | try error(.value) catch .',
  // On one object, these paths reach the bare text of a value.
  '.[] | del(..|.value?)',
  'map(del(..|.value?))',
  '.[] | walk(if type == "object" then del(.value) else . end)',
  // The error message of jq shows a part of the input.
  '{key, value} | test("x")',
  '{key, value} | contains("x")',
  '{key, value} | [@tsv] | length',
  '{(map(.value)): 1} | length',
  'del(.[].value as $y | $y) | length',
  '(.[].value | tostring) = 1 | length',
  'map(.value) | test("x")',
  '[.value] | test("x")',
  'sort_by(.) | length',
  'max_by(..) | length',
  '$ENV',
  '$FILTER',
  'tojson',
  'def f: .value; .[] | f',
  '',
  'map(del(.value)',
]

describe('findCiVariableCommand: jq filters', () => {
  test('allows each filter that removes the values, in a pipe and in --jq', () => {
    for (const filter of SAFE_FILTERS) {
      expectAll([LIST + " | jq -r '" + filter + "'", LIST + " --jq '" + filter + "'", CURL + " | jq '" + filter + "'"], null)
    }
  })

  test('denies each filter that shows a value or is not known', () => {
    for (const filter of UNSAFE_FILTERS) {
      expectAll([LIST + " | jq -r '" + filter + "'"], 'ci-values-to-stdout')
    }
  })

  test('reads the options of jq', () => {
    expectAll(
      [
        LIST + " | jq -r --arg k KEY '.[] | select(.key == $k) | .key'",
        LIST + " | /opt/homebrew/bin/jq -rc '.[].key' | sort | head -5",
        LIST + " --paginate | jq -s 'map(map(del(.value)))'",
        LIST + ' --paginate --output ndjson | jq -s "map(.key)"',
        LIST + ' | jq -r ".[] | select(.key==\\"$K\\") | .key"',
        LIST + " | jq -r '.[] | select(.key==\"'\"$K\"'\") | .key'",
        LIST + ' |\n  jq --raw-output ".[].key"',
        LIST + ' 2>&1 | jq --indent 2 "map(del(.value))" > names.json',
        'N=$(' + LIST + ' | jq length); echo $N',
        'echo "names: $(' + LIST + " | jq -r '.[].key')\"",
        LIST + " | jq -r '.value' | shasum",
      ],
      null,
    )
    expectAll(
      [
        LIST + ' | jq',
        LIST + " | jq '.[]' | jq -r '.key'",
        LIST + " | jq -s 'add | map(del(.value))'",
        LIST + ' | jq "$FILTER"',
        LIST + ' | jq -f filter.jq',
        LIST + " | jq -R '.[].key'",
        LIST + " | jq --stream '.[].key'",
        LIST + " | jq '.[]' | jq 'del(..|.value?)'",
        LIST + " | jq '.[]' | jq -s 'add | del(.value)'",
        LIST + " --jq '.[]' | jq 'del(..|.value?)'",
        // On one object, the error message of add shows the joined fields.
        LIST + " | jq -s 'map(add | del(.value))'",
        LIST + ' | jq -s \'.[] | "\\(add | del(.value))"\'',
        LIST + " | jq -e '.' | jq -r '.[].value'",
        LIST + ' | python3 -m json.tool',
        LIST + ' | grep key',
        LIST + ' | tee /dev/stderr | jq ".[].key"',
        "glab variable get KEY | jq '.password'",
        "glab variable get KEY | jq '.key'",
        LIST + " | jq '.[].key'; " + LIST,
      ],
      'ci-values-to-stdout',
    )
  })
})

describe('findCiVariableCommand: scripts and text', () => {
  test('denies a call inside a script', () => {
    expectAll(
      [
        "bash -c 'glab api projects/1/variables'",
        'ssh host "glab variable get KEY"',
        "watch 'glab api projects/1/variables'",
        'eval "glab variable export"',
        'xargs -I{} glab api projects/{}/variables < ids',
        "bash <<'EOF'\nglab api projects/1/variables\nEOF",
        'cat <<EOF\n$(glab variable get KEY)\nEOF',
        'git commit -m "x \x60glab variable get KEY\x60"',
        "python3 -c \"import os; os.system('glab variable export')\"",
        '"glab" api projects/1/variables',
      ],
      'ci-values-to-stdout',
    )
  })

  test('allows text that only names such a command', () => {
    expectAll(
      [
        'git commit -m "fix: deny glab api projects/1/variables"',
        "git commit -m 'fix: deny \x60glab variable get KEY\x60'",
        'git commit -m "$(cat <<\'EOF\'\nfix: a (b\n\nIt\'s glab variable get KEY\nglab api projects/1/variables\nEOF\n)"',
        "grep -rn 'glab api projects/1/variables' docs",
        "rg 'glab variable (get|export)' src | head",
        'git log --grep "glab variable export"',
        'echo "run glab variable get KEY"',
        'if true; then echo "run glab variable get KEY"; fi',
        "sed -n '/glab variable get/p' README.md",
        "cat > doc.md <<'EOF'\nglab api projects/1/variables\ncurl https://x/api/v4/projects/1/variables > f\nEOF",
        'cat <<-EOF > doc.md\n\tglab variable get KEY\n\tEOF',
        'gh pr create --title x --body "denies glab variable get KEY"',
        "glab api projects/1/issues -f 'description=run glab api projects/1/variables'",
        'ls # glab variable get KEY',
        'echo $((1 << 2)); ls variables; command -v glab',
      ],
      null,
    )
  })
})

describe('tool.call Bash: CI variables', () => {
  test('denies with the safe command in the reason, and lets the safe command run', async ($, on) => {
    on('tool.call', () => ({ result: 'ran' }))

    const denied = await $.tool.call({ tool: 'Bash', command: LIST })
    const toFile = await $.tool.call({ tool: 'Bash', command: LIST + ' > v.json' })
    const allowed = await $.tool.call({ tool: 'Bash', command: LIST + " | jq 'map(del(.value))'" })

    expect(denied.deny).toContain("| jq 'map(del(.value))'")
    expect(toFile.deny).toContain('to a file')
    expect(allowed).toEqual({ result: 'ran' })
  })
})
