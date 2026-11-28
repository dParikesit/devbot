import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { parseGatewayToml } from '../src/gateway/config.ts';

const token = randomBytes(32).toString('base64url');
const toml = (instanceSettings = '', repoSettings = '') => `
appId = 42
botLogin = "my-devbot[bot]"
[instances.openchamber]
token = "${token}"
model = "test/model"
agent = "devbot-builder"
${instanceSettings}
[repo.Orion.Rocket]
remote = "Orion/Rocket"
local = "/lan/rocket"
instance = "openchamber"
id = 45
installation = 123
label = "devbot"
${repoSettings}
`;

test('older gateway TOML defaults to an uncapped worker and five turns per repo', () => {
  const config = parseGatewayToml(toml());
  assert.equal(config.instances.get('openchamber')!.maxConcurrentTurns, undefined);
  assert.equal(config.repositories[0].maxConcurrentTurns, 5);
});

test('instance and repo turn limits are independent and preserve the worker snapshot and route', () => {
  const original = parseGatewayToml(toml());
  const instanceLimit = 'maxConcurrentTurns = 1';
  const repoLimit = 'maxConcurrentTurns = 9';

  const cappedInstance = parseGatewayToml(toml(instanceLimit));
  assert.equal(cappedInstance.instances.get('openchamber')!.maxConcurrentTurns, 1);
  assert.equal(cappedInstance.repositories[0].maxConcurrentTurns, 5);

  const cappedRepo = parseGatewayToml(toml('', repoLimit));
  assert.equal(cappedRepo.instances.get('openchamber')!.maxConcurrentTurns, undefined);
  assert.equal(cappedRepo.repositories[0].maxConcurrentTurns, 9);

  for (const config of [cappedInstance, cappedRepo]) {
    assert.deepEqual(config.instances.get('openchamber')!.snapshot, original.instances.get('openchamber')!.snapshot);
    assert.equal(config.repositories[0].route, original.repositories[0].route);
  }
});

test('both gateway turn limits accept only positive safe integers', () => {
  const max = `maxConcurrentTurns = ${Number.MAX_SAFE_INTEGER}`;
  const config = parseGatewayToml(toml(max, max));
  assert.equal(config.instances.get('openchamber')!.maxConcurrentTurns, Number.MAX_SAFE_INTEGER);
  assert.equal(config.repositories[0].maxConcurrentTurns, Number.MAX_SAFE_INTEGER);

  const invalid = { message: 'invalid gateway TOML or instance token file' };
  for (const value of ['0', '-1', '1.5', '"2"', 'true', '9007199254740992']) {
    const setting = `maxConcurrentTurns = ${value}`;
    assert.throws(() => parseGatewayToml(toml(setting)), invalid, `instance limit: ${value}`);
    assert.throws(() => parseGatewayToml(toml('', setting)), invalid, `repo limit: ${value}`);
  }
});
