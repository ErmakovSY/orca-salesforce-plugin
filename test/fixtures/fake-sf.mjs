#!/usr/bin/env node
// Stand-in for the Salesforce CLI in tests: records each call and prints canned JSON.
import fs from 'node:fs'
import path from 'node:path'

const args = process.argv.slice(2)
fs.appendFileSync(process.env.FAKE_SF_LOG, `${JSON.stringify({ args, cwd: process.cwd() })}\n`)
const cmd = args.filter((a) => !a.startsWith('-')).slice(0, 3).join(' ')
const flag = (name) => {
  const values = []
  args.forEach((a, i) => a === name && values.push(args[i + 1]))
  return values
}
const out = (status, result, extra = {}) => {
  process.stdout.write('A notice the CLI prints before JSON.\n')
  process.stdout.write(JSON.stringify({ status, result, warnings: [], ...extra }, null, 2))
  process.exitCode = status
}

if (cmd.startsWith('org list auth')) {
  out(0, [
    { username: 'me@prod.com', alias: 'prod', orgId: '00D000000000001AAA', instanceUrl: 'https://p.my.salesforce.com', isDevHub: true, isExpired: 'unknown' },
    { username: 'me@scratch.com', alias: 'old,scr', orgId: '00D000000000002AAA', isScratchOrg: true, isExpired: true },
    { username: 'me@sb.com', alias: '', orgId: '00D000000000003AAA', isSandbox: true, isExpired: 'unknown' }
  ])
} else if (cmd.startsWith('org list')) {
  out(0, {
    nonScratchOrgs: [{ username: 'me@prod.com', connectedStatus: 'Connected' }, { username: 'me@sb.com', connectedStatus: 'RefreshTokenAuthError' }],
    devHubs: [{ username: 'me@prod.com', connectedStatus: 'Connected' }],
    scratchOrgs: [{ username: 'me@scratch.com', status: 'Expired', expirationDate: '2026-12-01' }],
    sandboxes: [],
    other: []
  })
} else if (cmd.startsWith('config get')) {
  const value = process.env.FAKE_SF_DEFAULT ?? 'prod'
  out(0, [value ? { name: 'target-org', value, location: 'Local', success: true } : { name: 'target-org', success: true }])
} else if (cmd.startsWith('config set') || cmd.startsWith('org logout') || cmd.startsWith('org open')) {
  out(0, { ok: true })
} else if (cmd.startsWith('org login web')) {
  setTimeout(() => out(0, { username: 'new@org.com', orgId: '00D9' }), 50)
} else if (cmd.startsWith('project generate manifest')) {
  const dir = flag('--output-dir')[0]
  fs.writeFileSync(
    path.join(dir, 'destructiveChangesPost.xml'),
    '<?xml version="1.0"?><Package><types><members>A</members><name>ApexClass</name></types><version>62.0</version></Package>'
  )
  out(0, { path: path.join(dir, 'destructiveChangesPost.xml') })
} else if (cmd.startsWith('project deploy start')) {
  process.stderr.write('Deploying v62.0 metadata to me@prod.com\n')
  if (flag('--source-dir').some((p) => p.includes('Broken'))) {
    out(1, {
      status: 'Failed',
      success: false,
      files: [{ fullName: 'Broken', type: 'ApexClass', state: 'Failed', filePath: 'force-app/main/default/classes/Broken.cls', error: 'Unexpected token (1:8)', lineNumber: 1, columnNumber: 8 }],
      details: {}
    }, { name: 'FailedDeployError', message: 'Deploy failed.' })
  } else {
    out(0, { status: 'Succeeded', success: true, numberComponentsDeployed: 1, files: [{ fullName: 'A', type: 'ApexClass', state: 'Changed', filePath: 'force-app/main/default/classes/A.cls' }] })
  }
} else {
  out(1, null, { name: 'UnknownCommand', message: `Unknown command ${cmd}` })
}
