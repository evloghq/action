import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const root = fileURLToPath(new URL('../', import.meta.url))
const directory = await mkdtemp(join(tmpdir(), 'evlog-action-integration-'))
const batches = []
const server = createServer(async (request, response) => {
  let body = ''
  for await (const chunk of request) body += chunk
  batches.push(...JSON.parse(body).events)
  response.writeHead(204).end()
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const endpoint = `http://127.0.0.1:${server.address().port}/ingest`

try {
  for (const [name, override, expected] of [
    ['enabled', {}, { exit: 0 }],
    ['gate', { INPUT_GATE: 'true' }, { exit: 1, code: 'GATE_FAILED', line: '::error title=evlog::gate failed (GATE_FAILED): score ' }],
    ['crash', { INPUT_VERSION: '0.0.1' }, { exit: 1, code: 'ACTION_EXECUTION_FAILED', stage: 'cli', line: '::error title=evlog::action failed (ACTION_EXECUTION_FAILED, stage cli): ' }],
    ['input', { INPUT_TELEMETRY: 'false', EVLOG_TELEMETRY: '1' }, { exit: 0, none: true }],
    ['env', { EVLOG_TELEMETRY: '0' }, { exit: 0, none: true }],
    ['dnt', { DO_NOT_TRACK: '1', EVLOG_TELEMETRY: '1' }, { exit: 0, none: true }],
  ]) {
    batches.length = 0
    const env = {
      ...process.env,
      npm_config_min_release_age: '0',
      INPUT_VERSION: '0.8.0',
      INPUT_WORKING_DIRECTORY: 'test/fixtures/nuxt-app',
      INPUT_BASELINE: 'none',
      INPUT_ANNOTATIONS: 'false',
      INPUT_COMMENT: 'false',
      INPUT_SUMMARY: 'false',
      INPUT_GATE: 'false',
      INPUT_MIN_SCORE: '100',
      INPUT_TELEMETRY: 'true',
      GITHUB_WORKSPACE: root,
      GITHUB_ACTION: 'integration-test',
      GITHUB_ACTION_REF: 'test',
      GITHUB_EVENT_NAME: 'push',
      GITHUB_ACTIONS: 'true',
      CI: 'true',
      XDG_CONFIG_HOME: join(directory, name),
      DO_NOT_TRACK: '0',
      EVLOG_TELEMETRY: '1',
      EVLOG_TELEMETRY_ENDPOINT: endpoint,
      ...override,
    }
    delete env.GITHUB_EVENT_PATH
    delete env.GITHUB_STEP_SUMMARY
    delete env.GITHUB_OUTPUT
    const run = await exec(process.execPath, [join(root, 'src/main.mjs')], { cwd: root, env, timeout: 90_000 })
      .then(({ stdout }) => ({ exit: 0, stdout }), error => ({ exit: error.code, stdout: error.stdout }))
    assert.equal(run.exit, expected.exit, `${name} exit code`)
    const errors = run.stdout.split('\n').filter(line => line.startsWith('::error'))
    if (expected.line) {
      assert.equal(errors.length, 1, `${name} must explain the failure in one line`)
      assert.ok(errors[0].startsWith(expected.line), errors[0])
    } else {
      assert.equal(errors.length, 0, `${name} must not print an error`)
    }
    if (expected.none) {
      assert.equal(batches.length, 0, `${name} must disable both layers`)
      console.log(`${name}: no action or CLI events`)
      continue
    }
    const action = batches.filter(event => event.tool.name === 'evlog-action')
    assert.equal(action.length, 1)
    assert.equal(action[0].flags.minScore, 100)
    if (expected.code) {
      assert.equal(action[0].outcome, 'error')
      assert.equal(action[0].errorCode, expected.code)
    } else {
      assert.equal(action[0].outcome, 'success')
      assert.equal(action[0].errorCode, undefined)
    }
    if (expected.stage) {
      assert.equal(action[0].custom.errorStage, expected.stage)
      assert.equal(action[0].custom.score, undefined)
      console.log(`${name}: exit ${run.exit}; ${expected.code} at ${expected.stage}; ${errors[0]}`)
      continue
    }
    assert.equal(action[0].custom.errorStage, undefined)
    assert.ok(batches.some(event => event.tool.name === 'evlog-cli'), 'CLI scans must emit their own telemetry')
    assert.equal(action[0].custom.gatePassed, false)
    assert.equal(typeof action[0].custom.score, 'number')
    assert.ok(action[0].custom.score < 100)
    assert.equal(action[0].custom.packages, 1)
    assert.equal(action[0].custom.entryPoints, 4)
    assert.equal(action[0].custom.checkOutcome, 'disabled')
    assert.equal(action[0].custom.commentOutcome, 'disabled')
    console.log(`${name}: exit ${run.exit}; ${expected.code ?? 'success'}; score ${action[0].custom.score} under min-score ${action[0].flags.minScore}${errors[0] ? `; ${errors[0]}` : ''}`)
  }
} finally {
  await new Promise(resolve => server.close(resolve))
  await rm(directory, { recursive: true, force: true })
}
