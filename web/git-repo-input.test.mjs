import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import groupChat from '../api/src/lib/groupChat.js';
import githubAuth from '../api/src/lib/githubAuth.js';
import azureAuth from '../api/src/lib/azureAuth.js';
import { normalizeGitRepoInput } from '../adapters/shared/gitRepo.mjs';

const window = {};
vm.runInNewContext(readFileSync(new URL('./git-repo-input.js', import.meta.url), 'utf8'), { window, URL });
const web = window.HubGitRepoInput;

test('Web and API agree on GitHub repository identity and preserve clone transport', () => {
  for (const [address, clone] of [
    ['Acme/Hub', 'https://github.com/Acme/Hub.git'],
    ['https://github.com/Acme/Hub', 'https://github.com/Acme/Hub.git'],
    ['https://github.com/Acme/Hub.git/', 'https://github.com/Acme/Hub.git'],
    ['git@github.com:Acme/Hub.git', 'git@github.com:Acme/Hub.git'],
    ['ssh://git@github.com/Acme/Hub', 'ssh://git@github.com/Acme/Hub.git'],
  ]) {
    const api = groupChat.normalizeGitRepoSpec(address);
    assert.deepEqual(api, { repo: 'acme/hub', url: clone }, address);
    assert.deepEqual({ ...web.normalize(address) }, api, address);
    assert.equal(normalizeGitRepoInput(api.url).repo, api.repo, address);
    assert.equal(web.normalizeGithub(address), api.repo, address);
    assert.equal(githubAuth.normalizeRepo(address), api.repo, address);
    assert.equal(azureAuth.normalizeRepo(address), api.repo, address);
  }
});

test('Web and API reject unsafe addresses and keep wildcard and provider scopes separate', () => {
  for (const address of [
    'https://user:fixture@github.com/acme/hub', 'https://user@github.com/acme/hub',
    'ssh://git:fixture@github.com/acme/hub', 'https://github.com/acme/../acme/hub',
    'https://github.com/acme/%2e%2e/acme/hub', 'https://github.com/acme//hub',
    'https://github.com/acme/hub/issues/1', 'https://github.com/acme/hub?', 'https://github.com/acme/hub#',
    'https://github.com/acme/hub\n', '\tacme/hub', 'https://github.com/acme/*',
    'http://github.com/acme/hub', 'ssh://other@github.com/acme/hub',
  ]) {
    assert.ok(web.normalize(address)?.error, address);
    assert.throws(() => groupChat.normalizeGitRepoSpec(address), undefined, address);
    assert.equal(githubAuth.normalizeRepo(address, true), '', address);
  }
  assert.equal(web.normalizeGithub('Acme/*', true), 'acme/*');
  assert.equal(githubAuth.normalizeRepo('Acme/*', true), 'acme/*');
  assert.equal(web.normalizeGithub('Acme/*'), '');
  assert.equal(githubAuth.normalizeRepo('Acme/*'), '');
  for (const [address, repo] of [
    ['https://github.com.example/acme/hub', 'github.com.example/acme/hub'],
    ['https://dev.azure.com/Acme/My%20Project/_git/Hub.git/', 'dev.azure.com/acme/my%20project/hub'],
  ]) {
    assert.equal(web.normalize(address)?.repo, repo);
    assert.equal(groupChat.normalizeGitRepoSpec(address)?.repo, repo);
    assert.equal(web.normalizeGithub(address), '');
    assert.equal(githubAuth.normalizeRepo(address), '');
  }
});

test('Extracts the case-preserving display name from validated Git repository addresses', () => {
  for (const [address, name] of [
    ['cloga/Trinity-Alpha', 'Trinity-Alpha'],
    ['https://github.com/cloga/Trinity-Alpha', 'Trinity-Alpha'],
    ['git@github.com:cloga/Trinity-Alpha.git', 'Trinity-Alpha'],
    ['ssh://git@github.com/cloga/Trinity-Alpha.GIT/', 'Trinity-Alpha'],
    ['https://dev.azure.com/org/O365%20Core/_git/FlightReview', 'FlightReview'],
    ['https://org.visualstudio.com/DefaultCollection/Proj/_git/Review%20Portal.git/', 'Review Portal'],
    ['git@ssh.dev.azure.com:v3/org/proj/FlightReview', 'FlightReview'],
    ['ssh://org@vs-ssh.visualstudio.com/v3/org/proj/Review%20Portal', 'Review Portal'],
    ['dev.azure.com/org/proj/Review%20Portal', 'Review Portal'],
    ['https://gitlab.example.com/team/My-Repo.git', 'My-Repo'],
    ['ssh://git@git.example.com:2222/team/My-Repo.git', 'My-Repo'],
    [`cloga/${'A'.repeat(100)}.git`, 'A'.repeat(80)],
  ]) {
    assert.ok(web.normalize(address)?.repo, address);
    assert.equal(web.extractRepoName(address), name, address);
  }
});

test('Does not extract a display name from empty, incomplete, or invalid addresses', () => {
  for (const address of [
    '', 'owner', 'owner/', 'cloga/*', 'https://github.com/cloga',
    'https://github.com/cloga/Trinity-Alpha/issues',
    'https://dev.azure.com/org/proj/_git/%ZZ',
    'git@ssh.dev.azure.com:v3/org/proj', 'https://gitlab.example.com/team/',
  ]) {
    assert.ok(!web.normalize(address)?.repo, address);
    assert.equal(web.extractRepoName(address), '', address);
  }
});
