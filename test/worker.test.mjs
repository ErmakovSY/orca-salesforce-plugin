import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import activate from '../worker/main.mjs'
import { loginUrl, normalizeAuths, parseEnvelope, summarizeDeploy } from '../worker/sf.mjs'

const PROD = '00D000000000001AAA'
const fakeSf = fileURLToPath(new URL('./fixtures/fake-sf.mjs', import.meta.url))

let seq = 0

function setup() {
  delete process.env.FAKE_SF_DEFAULT
  const id = `ws${++seq}`
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sfd-worker-'))
  fs.writeFileSync(path.join(root, 'sfdx-project.json'), JSON.stringify({ packageDirectories: [{ path: 'force-app' }] }))
  const classes = path.join(root, 'force-app/main/default/classes')
  fs.mkdirSync(classes, { recursive: true })
  fs.writeFileSync(path.join(classes, 'A.cls'), 'public class A {}')
  fs.writeFileSync(path.join(classes, 'Broken.cls'), 'public class {')
  const log = path.join(root, 'sf-calls.log')
  process.env.FAKE_SF_LOG = log
  const handlers = new Map()
  const posts = []
  const hostCalls = []
  const orca = {
    panels: {
      handle: (name, fn) => handlers.set(name, fn),
      post: (name, data) => posts.push({ name, data: structuredClone(data) })
    },
    host: {
      call: async (method, params) => {
        hostCalls.push({ method, params })
        if (method === 'workspace.readContext') return { workspaceId: id, displayName: 'demo', branch: 'main', terminals: [] }
        if (method === 'workspace.list') return { workspaces: [{ id, kind: 'folder', name: 'demo', path: root, branch: null, hostId: 'local' }] }
        if (method === 'settings.get') return { settings: { sfPath: fakeSf } }
        return {}
      }
    }
  }
  activate(orca)
  const call = async (name, input = {}) => {
    const reply = await handlers.get(name)(input, {})
    if (!reply.ok) {
      const error = new Error(reply.error.message)
      error.kind = reply.error.kind
      throw error
    }
    return reply.value
  }
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [])
  const waitJob = async () => {
    for (let i = 0; i < 200; i++) {
      const { job } = await call('sfd.job')
      if (job && job.state !== 'running') return job
      await new Promise((r) => setTimeout(r, 25))
    }
    throw new Error('job did not finish')
  }
  return { root, call, calls, posts, hostCalls, waitJob }
}

test('lists orgs with the default first and status merged separately', async () => {
  const { call } = setup()
  const { orgs } = await call('sfd.orgs')
  assert.deepEqual(orgs.map((o) => [o.username, o.alias, o.kind, o.isDefault, o.expired]), [
    ['me@prod.com', 'prod', 'devhub', true, false],
    ['me@sb.com', null, 'sandbox', false, false],
    ['me@scratch.com', 'old', 'scratch', false, true]
  ])
  const { status } = await call('sfd.orgStatus')
  assert.equal(status['me@prod.com'].connected, 'Connected')
  assert.equal(status['me@sb.com'].connected, 'RefreshTokenAuthError')
  assert.equal(status['me@scratch.com'].scratchStatus, 'Expired')
})

test('sets the default org in the project and forgets an org', async () => {
  const { call, calls, root } = setup()
  await call('sfd.setDefault', { username: 'me@sb.com' })
  await call('sfd.forget', { username: 'me@scratch.com' })
  const made = calls()
  assert.deepEqual(made[0].args, ['config', 'set', 'target-org=me@sb.com', '--json'])
  assert.equal(fs.realpathSync(made[0].cwd), fs.realpathSync(root))
  assert.deepEqual(made[1].args, ['org', 'logout', '--target-org', 'me@scratch.com', '--no-prompt', '--json'])
  await assert.rejects(call('sfd.forget', { username: 'a b' }), /Invalid org username/)
})

test('deploys the selected folders as source dirs, dropping covered items', async () => {
  const { call, calls, waitJob, posts } = setup()
  await call('sfd.deploy', {
    paths: ['force-app/main/default/classes', 'force-app/main/default/classes/A.cls'],
    org: 'me@prod.com', orgId: PROD
  })
  const job = await waitJob()
  assert.equal(job.state, 'succeeded')
  assert.equal(job.result.deploy.successCount, 1)
  const deployCall = calls().find((c) => c.args[0] === 'project')
  assert.ok(calls().some((c) => c.args.join(' ') === 'org list auth --json'), 'target is re-read before deploying')
  assert.deepEqual(deployCall.args, ['project', 'deploy', 'start', '--target-org', 'me@prod.com', '--wait', '60', '--source-dir', 'force-app/main/default/classes', '--json'])
  assert.ok(job.log.some((line) => line.includes('Deploying')))
  assert.ok(posts.some((p) => p.name === 'sfd.job' && p.data.job.state === 'succeeded'))
})

test('reports deploy failures with file and line', async () => {
  const { call, waitJob } = setup()
  await call('sfd.deploy', { paths: ['force-app/main/default/classes/Broken.cls'], org: 'me@prod.com', orgId: PROD, ignoreConflicts: true })
  const job = await waitJob()
  assert.equal(job.state, 'failed')
  assert.equal(job.error.message, 'Deploy failed.')
  assert.deepEqual(job.result.deploy.failures[0], {
    fullName: 'Broken', type: 'ApexClass', state: 'Failed', filePath: 'force-app/main/default/classes/Broken.cls', error: 'Unexpected token (1:8)', line: 1, column: 8
  })
})

test('deletes from the org with a destructive manifest and keeps local files', async () => {
  const { call, calls, waitJob, root } = setup()
  await call('sfd.deleteFromOrg', { paths: ['force-app/main/default/classes/A.cls'], org: 'me@prod.com', orgId: PROD })
  const job = await waitJob()
  assert.equal(job.state, 'succeeded', job.error?.message)
  assert.deepEqual(job.result.deleted, [{ type: 'ApexClass', fullName: 'A' }])
  const made = calls().filter((c) => c.args[0] === 'project')
  assert.deepEqual(made[0].args.slice(0, 5), ['project', 'generate', 'manifest', '--type', 'post'])
  const deploy = made[1].args
  assert.equal(deploy[deploy.indexOf('--manifest') + 1].endsWith('package.xml'), true)
  assert.equal(deploy[deploy.indexOf('--post-destructive-changes') + 1].endsWith('destructiveChangesPost.xml'), true)
  assert.ok(fs.existsSync(path.join(root, 'force-app/main/default/classes/A.cls')))
})

test('logs in through the browser and sets the new org as default', async () => {
  const { call, calls, waitJob } = setup()
  await call('sfd.login', { alias: 'new', type: 'sandbox', setDefault: true })
  const job = await waitJob()
  assert.equal(job.state, 'succeeded')
  const made = calls()
  assert.deepEqual(made[0].args, ['org', 'login', 'web', '--instance-url', 'https://test.salesforce.com', '--alias', 'new', '--json'])
  assert.deepEqual(made[1].args, ['config', 'set', 'target-org=new', '--json'])
})

test('refuses paths outside the project and missing files', async () => {
  const { call } = setup()
  await assert.rejects(call('sfd.deploy', { paths: ['../x'], org: 'me@prod.com', orgId: PROD }), /outside the project/)
  await assert.rejects(call('sfd.deploy', { paths: ['force-app/nope.cls'], org: 'me@prod.com', orgId: PROD }), /does not exist locally/)
  await assert.rejects(call('sfd.login', { alias: 'bad alias', type: 'production' }), /alias/)
})

test('one job at a time', async () => {
  const { call, waitJob } = setup()
  await call('sfd.login', { type: 'production' })
  await assert.rejects(call('sfd.deploy', { paths: ['force-app'], org: 'me@prod.com', orgId: PROD }), /Wait for/)
  await waitJob()
})

test('helpers', () => {
  assert.deepEqual(parseEnvelope('Warning: something\n{\n "status": 0,\n "result": 1\n}'), { status: 0, result: 1 })
  assert.equal(parseEnvelope('no json'), null)
  assert.equal(loginUrl('custom', 'https://acme.my.salesforce.com/some/path'), 'https://acme.my.salesforce.com')
  assert.throws(() => loginUrl('custom', 'http://acme.com'))
  assert.equal(normalizeAuths([{ username: 'a', alias: 'x,y' }], 'y')[0].isDefault, true)
  const summary = summarizeDeploy({ status: 'Failed', files: [], details: { componentFailures: { fullName: 'C', componentType: 'ApexClass', problem: 'Missing dependency', fileName: 'classes/C.cls' } } })
  assert.equal(summary.failures[0].error, 'Missing dependency')
})

test('refuses to deploy when the project default is another org', async () => {
  const { call, calls } = setup()
  process.env.FAKE_SF_DEFAULT = 'me@sb.com'
  await assert.rejects(call('sfd.deploy', { paths: ['force-app'], org: 'me@prod.com', orgId: PROD }), /default org changed to me@sb.com/)
  await assert.rejects(call('sfd.deleteFromOrg', { paths: ['force-app'], org: 'me@prod.com', orgId: PROD }), /default org changed/)
  process.env.FAKE_SF_DEFAULT = ''
  await assert.rejects(call('sfd.deploy', { paths: ['force-app'], org: 'me@prod.com', orgId: PROD }), /no default org/)
  assert.ok(!calls().some((c) => c.args[0] === 'project'), 'no project command ran')
})

test('refuses a wrong org id, a missing org id, an unknown or expired org', async () => {
  const { call, calls } = setup()
  await assert.rejects(call('sfd.deploy', { paths: ['force-app'], org: 'me@prod.com', orgId: '00D000000000009AAA' }), /belongs to another org/)
  await assert.rejects(call('sfd.deploy', { paths: ['force-app'], org: 'me@prod.com' }), /org id/)
  await assert.rejects(call('sfd.deploy', { paths: ['force-app'], org: 'ghost@x.com', orgId: PROD }), /no longer authorized/)
  process.env.FAKE_SF_DEFAULT = 'scr'
  await assert.rejects(
    call('sfd.deploy', { paths: ['force-app'], org: 'me@scratch.com', orgId: '00D000000000002AAA' }),
    /expired scratch org/
  )
  assert.ok(!calls().some((c) => c.args[0] === 'project'), 'no project command ran')
})

test('a default set by alias resolves to its username, and the command names the username', async () => {
  const { call, calls, waitJob } = setup()
  process.env.FAKE_SF_DEFAULT = 'prod'
  await call('sfd.deploy', { paths: ['force-app/main/default/classes/A.cls'], org: 'me@prod.com', orgId: '00D000000000001' })
  const job = await waitJob()
  assert.equal(job.state, 'succeeded')
  assert.equal(job.target.username, 'me@prod.com')
  const args = calls().find((c) => c.args[0] === 'project').args
  assert.equal(args.filter((a) => a === '--target-org').length, 1)
  assert.equal(args[args.indexOf('--target-org') + 1], 'me@prod.com')
})
