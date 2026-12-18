'use strict';

const { randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { normalizeRepo, projectError, validateProjectId } = require('./projects');

function projectPartition(memberId) {
  if (typeof memberId !== 'string' || !memberId || memberId.length > 128) {
    throw projectError(400, 'INVALID_PROJECT_OWNER', 'Invalid Project owner.');
  }
  return `project:${Buffer.from(memberId, 'utf8').toString('base64url')}`;
}

function checkedProject(memberId, rowKey, project) {
  if (project?.ownerMemberId !== memberId || project.projectId !== rowKey) {
    throw projectError(403, 'PROJECT_OWNER_MISMATCH', 'Project owner or identity does not match.');
  }
  return project;
}

function validateWrite(memberId, project, projects, { expected, rejectActiveRepoDuplicate } = {}) {
  checkedProject(memberId, validateProjectId(project?.projectId), project);
  const siblings = projects.filter((item) => item.projectId !== project.projectId);
  const current = projects.find((item) => item.projectId === project.projectId) || null;
  assertUnchanged(current, expected);
  if (rejectActiveRepoDuplicate && !project.archived) {
    const repo = normalizeRepo(project.primaryRepo);
    const duplicate = siblings.find((item) => !item.archived && normalizeRepo(item.primaryRepo) === repo);
    if (duplicate) {
      throw Object.assign(projectError(409, 'PROJECT_PRIMARY_REPO_EXISTS', 'An active Project already uses this primary repository.'), {
        existingProject: duplicate,
      });
    }
  }
  if (siblings.some((item) => item.slug === project.slug)) {
    throw projectError(409, 'PROJECT_SLUG_EXISTS', 'This Project slug is already in use.');
  }
  if (project.coordinatorSessionId && siblings.some((item) => item.coordinatorSessionId === project.coordinatorSessionId)) {
    throw projectError(409, 'PROJECT_SESSION_BOUND', 'This session is already bound to another Project.');
  }
}

function assertUnchanged(current, expected) {
  if (expected !== undefined && !isDeepStrictEqual(current, expected)) {
    throw projectError(409, 'PROJECT_CHANGED', 'The Project changed. Refresh and retry.');
  }
}

function sortProjects(projects) {
  return projects.sort((a, b) => Number(a.archived) - Number(b.archived)
    || a.slug.localeCompare(b.slug) || a.projectId.localeCompare(b.projectId));
}

async function getRow(store, partitionKey, rowKey, abortSignal) {
  try {
    return await store.sessionsTable.getEntity(partitionKey, rowKey, { abortSignal });
  } catch (error) {
    if (error.statusCode === 404) return null;
    throw error;
  }
}

async function listAzureProjects(store, memberId, { readOnly = false, abortSignal } = {}) {
  abortSignal?.throwIfAborted();
  const partition = projectPartition(memberId);
  if (!readOnly) await store._ensureInit();
  const projects = [];
  for await (const row of store.sessionsTable.listEntities({
    queryOptions: { filter: `PartitionKey eq '${partition}' and RowKey ge 'proj_'` },
    abortSignal,
  })) {
    projects.push(checkedProject(memberId, row.rowKey, JSON.parse(row.payloadJson)));
  }
  abortSignal?.throwIfAborted();
  return sortProjects(projects);
}

async function getAzureProject(store, memberId, projectId, { readOnly = false, abortSignal } = {}) {
  abortSignal?.throwIfAborted();
  const partition = projectPartition(memberId);
  const rowKey = validateProjectId(projectId);
  if (!readOnly) await store._ensureInit();
  const row = await getRow(store, partition, rowKey, abortSignal);
  abortSignal?.throwIfAborted();
  return row ? checkedProject(memberId, projectId, JSON.parse(row.payloadJson)) : null;
}

async function writeAzureProject(store, memberId, plan) {
  const partitionKey = projectPartition(memberId);
  await store._ensureInit();
  for (let attempt = 0; attempt < 8; attempt++) {
    const guard = await getRow(store, partitionKey, 'guard');
    const action = await plan(partitionKey);
    if (!action) return false;
    if (guard && (!guard.etag || guard.etag === '*')) throw new Error('Project write requires a storage ETag.');
    const fence = { partitionKey, rowKey: 'guard', revision: randomUUID() };
    try {
      // The guard covers uniqueness checks along with the project mutation.
      await store.sessionsTable.submitTransaction([
        guard ? ['update', fence, 'Replace', { etag: guard.etag }] : ['create', fence],
        action,
      ]);
      return true;
    } catch (error) {
      if (error.statusCode !== 409 && error.statusCode !== 412 && error.statusCode !== 404) throw error;
    }
  }
  throw projectError(409, 'PROJECT_CHANGED', 'The Project changed. Refresh and retry.');
}

async function saveAzureProject(store, memberId, project, options) {
  await writeAzureProject(store, memberId, async (partitionKey) => {
    validateWrite(memberId, project, await listAzureProjects(store, memberId), options);
    return ['upsert', { partitionKey, rowKey: project.projectId, payloadJson: JSON.stringify(project) }, 'Replace'];
  });
  return structuredClone(project);
}

function deleteAzureProject(store, memberId, projectId, { expected } = {}) {
  validateProjectId(projectId);
  return writeAzureProject(store, memberId, async (partitionKey) => {
    const current = await getAzureProject(store, memberId, projectId);
    assertUnchanged(current, expected);
    return current ? ['delete', { partitionKey, rowKey: projectId }] : null;
  });
}

module.exports = {
  projectPartition, sortProjects, validateWrite, assertUnchanged,
  listAzureProjects, getAzureProject, saveAzureProject, deleteAzureProject,
};
