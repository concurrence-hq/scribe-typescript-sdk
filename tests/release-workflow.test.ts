import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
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
