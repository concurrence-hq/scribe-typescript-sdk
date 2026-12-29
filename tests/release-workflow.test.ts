import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

// Structural guard for .github/workflows/release.yml: dependency code must never
// run in the job that can mint the npm trusted-publishing (OIDC) token.
const workflow = readFileSync(resolve(process.cwd(), '.github/workflows/release.yml'), 'utf8')
const [workflowLevel, jobsBlock = ''] = workflow.split('\njobs:\n')
const jobs = jobsBlock.split(/\n(?= {2}[a-z][\w-]*:\n)/)
const job = (name: string) => jobs.find(section => section.startsWith(`  ${name}:\n`)) ?? ''

describe('release workflow publish hardening', () => {
  it('has no long-lived npm token path', () => {
    expect(workflow).not.toMatch(/NPM_TOKEN|NODE_AUTH_TOKEN|_authToken/)
  })

  it('grants id-token: write only to the publish job', () => {
    expect(workflowLevel).not.toMatch(/^\s*id-token:/m)
    const credentialed = jobs.filter(section => /^ {6}id-token: write/m.test(section))
    expect(credentialed).toHaveLength(1)
    expect(credentialed[0]).toMatch(/^ {2}publish:\n/)
  })

  it('gates publish behind the npm-publish environment', () => {
    expect(job('publish')).toMatch(/^ {4}environment: npm-publish$/m)
  })

  it('runs no dependency code in the publish job', () => {
    const publish = job('publish')
    expect(publish).not.toMatch(/npm ci|npm install|npm run|actions\/checkout|cache:/)
    expect(publish).toContain('sha256sum -c -')
    for (const line of publish.match(/npm publish [^\n]*/g) ?? []) {
      expect(line).toContain('--ignore-scripts')
    }
  })

  it('installs with --ignore-scripts everywhere', () => {
    for (const install of workflow.match(/npm (?:ci|install)\b[^\n]*/g) ?? []) {
      expect(install).toContain('--ignore-scripts')
    }
  })

  it('SHA-pins every action', () => {
    for (const use of workflow.match(/uses: [^\n]+/g) ?? []) {
      expect(use).toMatch(/@[0-9a-f]{40} # v/)
    }
  })
})

// A step's block within a job: from its `- name:` line to the next step.
const step = (jobName: string, stepName: string) =>
  job(jobName)
    .split(/\n(?= {6}- name: )/)
    .find(section => section.trimStart().startsWith(`- name: ${stepName}\n`)) ?? ''

// The de-indented `run: |` script of a step.
const stepScript = (jobName: string, stepName: string) => {
  const [, body = ''] = step(jobName, stepName).split(/\n {8}run: \|\n/)
  return body
    .split('\n')
    .map(line => line.replace(/^ {10}/, ''))
    .join('\n')
}

// Runs the build job's "Validate release package" script with a stubbed `npm`
// whose `npm view` either finds the version (published) or returns E404.
const runValidate = (opts: { dryRun: boolean; published: boolean }) => {
  const dir = mkdtempSync(join(tmpdir(), 'release-validate-'))
  try {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ version: '1.2.3' }))
    const binDir = join(dir, 'bin')
    mkdirSync(binDir)
    writeFileSync(
      join(binDir, 'npm'),
      opts.published
        ? '#!/bin/sh\necho \'"1.2.3"\'\nexit 0\n'
        : '#!/bin/sh\necho "npm error code E404"\nexit 1\n'
    )
    chmodSync(join(binDir, 'npm'), 0o755)
    const outputFile = join(dir, 'github-output')
    writeFileSync(outputFile, '')
    const result = spawnSync(
      'bash',
      ['-e', '-c', stepScript('build', 'Validate release package')],
      {
        cwd: dir,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH ?? ''}`,
          VERSION: '1.2.3',
          DRY_RUN: String(opts.dryRun),
          GITHUB_OUTPUT: outputFile,
        },
      }
    )
    return { status: result.status, output: readFileSync(outputFile, 'utf8') }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe('release workflow dry run', () => {
  it('fails a real publish of an already-published version', () => {
    const result = runValidate({ dryRun: false, published: true })
    expect(result.status).not.toBe(0)
    expect(result.output).not.toContain('already_published=true')
  })

  it('only warns in dry-run mode and reports already_published=true', () => {
    const result = runValidate({ dryRun: true, published: true })
    expect(result.status).toBe(0)
    expect(result.output).toContain('already_published=true')
  })

  it('does not report already_published for an unpublished version', () => {
    for (const dryRun of [true, false]) {
      const result = runValidate({ dryRun, published: false })
      expect(result.status).toBe(0)
      expect(result.output).not.toContain('already_published')
    }
  })

  it('exposes already_published as a build job output', () => {
    expect(job('build')).toContain(
      'already_published: ${{ steps.validate.outputs.already_published }}'
    )
    expect(step('build', 'Validate release package')).toMatch(/^ {8}id: validate$/m)
  })

  it('skips only the dry-run publish step when the version already exists', () => {
    expect(step('publish', 'Dry-run publish (no upload)')).toContain(
      "if: inputs.dry_run == true && needs.build.outputs.already_published != 'true'"
    )
    // The real publish path is untouched by already_published.
    const real = step('publish', 'Publish to npm (trusted publishing / OIDC)')
    expect(real).toMatch(/^ {8}if: inputs\.dry_run != true$/m)
    expect(real).not.toContain('already_published')
  })

  it('still exercises the artifact path and records the skip in the summary', () => {
    for (const name of ['Download tarball', 'Verify tarball sha256', 'Publish Summary']) {
      expect(step('publish', name)).not.toMatch(/^ {8}if:/m)
    }
    expect(stepScript('publish', 'Publish Summary')).toContain(
      'DRY RUN: version ${VERSION} already on npm, publish step skipped'
    )
  })
})
