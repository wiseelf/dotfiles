import { describe, expect, test } from 'claude-code/testing'
import { findSecret, findSecretCommand } from '../hooks/register'

// Fake values, built from parts so that this file does not hold a token shape.
const fake = {
  gitlab: 'glpat-' + 'A'.repeat(20),
  github: 'ghp_' + 'a1'.repeat(18),
  slack: 'xoxb-' + '1234567890-abc',
  aws: 'AKIA' + 'ABCDEFGHIJKLMNOP',
  anthropic: 'sk-ant-' + 'x'.repeat(24),
  privateKey: '-----BEGIN RSA ' + 'PRIVATE KEY-----',
}

describe('findSecret', () => {
  test('names each token shape and never returns the value', () => {
    expect(findSecret(`use ${fake.gitlab} here`)).toBe('GitLab token')
    expect(findSecret(fake.github)).toBe('GitHub token')
    expect(findSecret(fake.slack)).toBe('Slack token')
    expect(findSecret(`key=${fake.aws}`)).toBe('AWS access key')
    expect(findSecret(fake.anthropic)).toBe('Anthropic key')
    expect(findSecret(fake.privateKey)).toBe('private key')
  })

  test('passes normal prompts, commit SHAs and bare 32-character IDs', () => {
    expect(findSecret('merged, cleanup')).toBe(null)
    expect(findSecret('commit 4b044aa1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7')).toBe(null)
    expect(findSecret('abcdefghijklmnopqrstuvwxyzABCDEF')).toBe(null)
    expect(findSecret('read the token from ~/.config/bugsnag.token')).toBe(null)
  })
})

// A prompt typed at the terminal, as the engine raises it.
const typed = (text: string) => ({ text, wait: false, origin: { kind: 'composer' as const } })
const notice = (text: string) => ({ text, wait: false, origin: { kind: 'task-notification' as const } })

describe('prompt.submit', () => {
  test('drops a prompt with a token, with the shape name as the reason', async ($, on) => {
    on('prompt.submit', (_, e) => ({ text: e.text }))

    const result = await $.prompt.submit(typed(`deploy with ${fake.gitlab}`))

    expect(result.drop).toContain('GitLab token')
    expect(result.drop).not.toContain(fake.gitlab)
  })

  test('lets a background notice with a token shape enter, so the report is not lost', async ($, on) => {
    on('prompt.submit', (_, e) => ({ text: e.text }))

    const result = await $.prompt.submit(notice(`finding: ${fake.gitlab}`))

    expect(result.drop).toBe(undefined)
  })

  test('lets a normal prompt enter unchanged', async ($, on) => {
    on('prompt.submit', (_, e) => ({ text: e.text }))

    const result = await $.prompt.submit(typed('check pipeline'))

    expect(result.drop).toBe(undefined)
    expect(result.text).toBe('check pipeline')
  })
})

describe('findSecretCommand', () => {
  test('allows sops -d only into yq keys or a hash', () => {
    const allowed = [
      "sops -d secrets.yaml | yq '.secrets | keys'",
      "sops -d --extract '[\"secrets\"][\"K\"]' s.yaml | shasum",
      "sops --decrypt s.yaml | sha256sum && echo ok",
      "sops -d s.yaml 2>/dev/null | yq -o json '.secrets | keys'",
    ]
    for (const command of allowed) {
      expect([command, findSecretCommand(command)]).toEqual([command, null])
    }
  })

  test('denies sops -d to stdout or into another command', () => {
    const denied = [
      'sops -d s.yaml',
      'sops decrypt s.yaml',
      'cd x && sops -d s.yaml | yq .secrets',
      'sops -d s.yaml | grep KEY',
      'X=$(sops -d s.yaml)',
      "sops -d s.yaml | yq '.secrets.keys_old'",
      "sops -d s.yaml | yq '.secrets | keys, .secrets'",
      "sops -d s.yaml | yq '.secrets # | keys'",
      'sops -d s.yaml | shasum | cat; sops -d s.yaml | tee x | shasum',
      "sops -d s.yaml | yq '.secrets | keys' | cat",
      'env sops -d s.yaml',
      'command sops -d s.yaml',
      'sudo -E sops -d s.yaml',
      "bash -c 'sops -d s.yaml'",
      'eval sops -d s.yaml',
      'sudo -u root sops -d s.yaml',
      'xargs -I {} sops -d {} < list',
      'sops -d s.yaml | yq "\$(id) | keys"',
      "bash -c \"bash -c 'bash -c \\\"bash -c sops\\\"'\"",
    ]
    for (const command of denied) {
      expect([command, findSecretCommand(command)]).toEqual([command, 'sops-to-stdout'])
    }
  })

  test('denies sops -d to a file', () => {
    for (const command of ['sops -d s.yaml > /tmp/s.yaml', 'sops -d s.yaml >> out', 'sops -d s.yaml &> out', 'sops -d --output /tmp/s s.yaml']) {
      expect([command, findSecretCommand(command)]).toEqual([command, 'sops-to-file'])
    }
  })

  test('denies a bare pbpaste, and allows pbpaste into a command', () => {
    expect(findSecretCommand('pbpaste')).toBe('pbpaste-to-stdout')
    expect(findSecretCommand('echo a; pbpaste')).toBe('pbpaste-to-stdout')
    expect(findSecretCommand('pbpaste > /tmp/x')).toBe('pbpaste-to-stdout')
    expect(findSecretCommand('sudo -u me pbpaste')).toBe('pbpaste-to-stdout')
    expect(findSecretCommand("pbpaste | sops set --value-stdin s.yaml '[\"secrets\"][\"K\"]'")).toBe(null)
  })

  test('allows sops edit, sops set --value-stdin, sops exec-file, and other commands', () => {
    const allowed = [
      'sops edit s.yaml',
      "aws secretsmanager get-secret-value --secret-id x --query SecretString --output text | sops set --value-stdin s.yaml '[\"secrets\"][\"K\"]'",
      "sops exec-file s.yaml 'helm template app . -f {}' | yq 'select(.kind != \"Secret\")'",
      'sops -e -i s.yaml',
      'git log --grep sops',
      "rg 'sops -d' docs",
    ]
    for (const command of allowed) {
      expect([command, findSecretCommand(command)]).toEqual([command, null])
    }
  })
})

describe('findSecretCommand: quotes', () => {
  test('allows sops and pbpaste as text inside one quoted word', () => {
    const allowed = [
      'git commit -m "fix: deny a bare pbpaste in guard"',
      'echo "the guard denies a bare pbpaste here"',
      "gh pr create --body 'run sops -d s.yaml to see it'",
      "echo 'sops -d s.yaml'",
      'grep -r "sops -d" docs',
      "git tag -a v1 -m 'pbpaste is denied'",
    ]
    for (const command of allowed) {
      expect([command, findSecretCommand(command)]).toEqual([command, null])
    }
  })

  test('denies a quoted or escaped command word that the shell runs', () => {
    const denied: [string, string][] = [
      ['"pbpaste"', 'pbpaste-to-stdout'],
      ["'pbpaste'", 'pbpaste-to-stdout'],
      ['pb"paste"', 'pbpaste-to-stdout'],
      ['pb\\paste', 'pbpaste-to-stdout'],
      ["'sops' -d s.yaml", 'sops-to-stdout'],
      ['sops "-d" s.yaml', 'sops-to-stdout'],
      ['bash -c "pbpaste"', 'pbpaste-to-stdout'],
      ['eval "sops -d s.yaml"', 'sops-to-stdout'],
      ['ssh h "cd x && sops -d s.yaml"', 'sops-to-stdout'],
      ['dash -c "pbpaste"', 'pbpaste-to-stdout'],
      ["watch 'sops -d s.yaml'", 'sops-to-stdout'],
      ['sudo echo "x; pbpaste"', 'pbpaste-to-stdout'],
      ["bash -c 'pbpaste;:'", 'pbpaste-to-stdout'],
      ['eval "x=1;pbpaste"', 'pbpaste-to-stdout'],
      ["sh -c 'sops -d s.yaml&&:'", 'sops-to-stdout'],
      ["git -c alias.x='!pbpaste' x", 'pbpaste-to-stdout'],
      ["git -c alias.x='!sops -d s.yaml' x", 'sops-to-stdout'],
      ["gh alias set x --shell 'pbpaste;:'", 'pbpaste-to-stdout'],
      ["rg --pre 'sh -c \"pbpaste\"' x", 'pbpaste-to-stdout'],
      ['echo "$(pbpaste)"', 'pbpaste-to-stdout'],
      ['git commit -m "x `sops -d s.yaml`"', 'sops-to-stdout'],
      ['pbpaste>/tmp/f', 'pbpaste-to-stdout'],
      ["echo \\' \"$(pbpaste)\"", 'pbpaste-to-stdout'],
      ["echo \"it's $(pbpaste)\"", 'pbpaste-to-stdout'],
      ["echo $'\\'' \"$(pbpaste)\"", 'pbpaste-to-stdout'],
      ['echo "${ pbpaste; }"', 'pbpaste-to-stdout'],
      ['git commit -m "x ${ sops -d s.yaml; }"', 'sops-to-stdout'],
      // A backtick in single quotes does not run, but the check does not tell the quotes apart (fail-closed).
      ["git commit -m 'fix: deny a bare `pbpaste`'", 'pbpaste-to-stdout'],
      ["gh pr create --body 'run `sops -d s.yaml` to see it'", 'sops-to-stdout'],
    ]
    for (const [command, finding] of denied) {
      expect([command, findSecretCommand(command)]).toEqual([command, finding])
    }
  })
})

describe('tool.call Bash', () => {
  test('denies sops -d with the fix in the reason, and lets other commands run', async ($, on) => {
    on('tool.call', () => ({ result: 'ran' }))

    const denied = await $.tool.call({ tool: 'Bash', command: 'sops -d s.yaml' })
    const allowed = await $.tool.call({ tool: 'Bash', command: 'ls' })

    expect(denied.deny).toContain('do not show a decrypted secret')
    expect(allowed).toEqual({ result: 'ran' })
  })
})
