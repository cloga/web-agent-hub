'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { validateWorkspaceQueries, selectAskWorkspaceRoutes } = require('../src/lib/askWorkspaceRouting');

const workspace = (hostId, workspaceId, repo, supportsScope = true) => ({
  hostId, supportsScope, workspace: { workspaceId, git: { repo }, path: `/synthetic/${workspaceId}` },
});
const query = (projectRepo, workspaceId = '') => ({ projectRepo, workspaceId, paths: ['src'], question: `Read ${projectRepo}` });

test('scoped routes include only individually requested authorized repositories and no host paths', () => {
  const catalog = [workspace('a', 'one', 'org/one'), workspace('a', 'two', 'org/two'), workspace('b', 'other', 'org/other')];
  const single = selectAskWorkspaceRoutes([query('org/one')], catalog);
  assert.deepEqual([...single.scopes.keys()], ['a']);
  const multiple = selectAskWorkspaceRoutes([query('org/one'), query('org/two')], catalog);
  assert.deepEqual(multiple.scopes.get('a').map((scope) => scope.projectRepo), ['org/one', 'org/two']);
  assert.doesNotMatch(JSON.stringify([...multiple.scopes]), /synthetic|org\/other/);
  assert.equal(selectAskWorkspaceRoutes([query('org/hidden')], catalog).code, 'ASK_WORKSPACE_UNAVAILABLE');
});

test('ambiguous, stale, unsupported or out-of-range scopes do not fall back', () => {
  const catalog = [workspace('a', 'one', 'org/shared'), workspace('b', 'two', 'other/shared'), workspace('b', 'old', 'org/old', false)];
  assert.equal(selectAskWorkspaceRoutes([query('shared')], catalog).code, 'ASK_WORKSPACE_AMBIGUOUS');
  assert.equal(selectAskWorkspaceRoutes([query('shared', 'two')], catalog).scopes.get('b')[0].projectRepo, 'other/shared');
  assert.equal(selectAskWorkspaceRoutes([query('org/shared', 'two')], catalog).code, 'ASK_WORKSPACE_UNAVAILABLE');
  assert.equal(selectAskWorkspaceRoutes([query('org/shared', 'expired')], catalog).code, 'ASK_WORKSPACE_UNAVAILABLE');
  assert.equal(selectAskWorkspaceRoutes([query('org/old')], catalog).code, 'ASK_WORKSPACE_SCOPE_UNSUPPORTED');
  assert.equal(validateWorkspaceQueries({ workspaceQueries: [{ ...query('org/shared'), paths: ['src/../other'] }] }).ok, false);
  assert.equal(validateWorkspaceQueries({ requiredMcp: 'github-mcp-server', workspaceQueries: [query('org/shared')] }).ok, false);
});
