# Azure DevOps PR lifecycle: Phase 1 contracts

- verified_at: 2026-12-18
- recheck_trigger: Azure DevOps API/version, Azure CLI auth, or MCP tool changes; before enabling Hub Auto-Complete
- related_assets: `adapters/shared/adoPr.mjs`, `ado-pr.test.mjs`, `docs/azure-auth.md`

## Verified benchmarks

1. **Microsoft REST:** [PRs](https://learn.microsoft.com/en-us/rest/api/azure/devops/git/pull-requests?view=azure-devops-rest-7.1) use project-scoped Git GET/POST/PATCH. Read `status`, `isDraft`, `mergeStatus`, the three `lastMerge*Commit.commitId` values, `reviewers` and `autoCompleteSetBy`. Create with full source/target refs, title, description and draft state. Auto-Complete PATCH writes `autoCompleteSetBy.id` and `completionOptions`; no policy bypass or optional-policy exemptions.
2. **Microsoft REST:** [Threads](https://learn.microsoft.com/en-us/rest/api/azure/devops/git/pull-request-threads?view=azure-devops-rest-7.1) are listed under the PR. POST a reply to `threads/{id}/comments` with `parentCommentId`; PATCH `threads/{id}` to `fixed`. Skip `isDeleted` threads/comments and system-only discussions. `active`/`pending` are unresolved; `fixed`, `wontFix`, `closed`, and `byDesign` are resolved. No separate `reopened` enum; inspect current status on each read.
3. **Microsoft CLI/MCP:** Installed `az account get-access-token` and `az repos pr` help confirm CLI options; Microsoft documents the ADO Entra resource `499b84ac-1321-427f-aa17-267ca6975798`. `az devops login` is PAT auth, not used here. Microsoft SDK/CLI use organization `/_apis/connectionData` (`7.1-preview.1`) and `authenticatedUser.id`. [Pinned Microsoft MCP source](https://github.com/microsoft/azure-devops-mcp/blob/389e9756ecd3eecfe5fc6e2b2ae27b72aa8a2b54/src/tools/repositories.ts) defines `repo_pull_request_thread` with only `list` and `list_comments`; `repo_pull_request_thread_write` is separate and stays denied.

## Adopted guardrails

- [Policy evaluations](https://learn.microsoft.com/en-us/rest/api/azure/devops/policy/evaluations/list?view=azure-devops-rest-7.1) use `7.1-preview.1` and `vstfs:///CodeReview/CodeReviewId/{projectId}/{prId}`. Track blocking evaluations separately from [Builds 7.1](https://learn.microsoft.com/en-us/rest/api/azure/devops/build/builds/list?view=azure-devops-rest-7.1): request `repositoryId`, `repositoryType=TfsGit` and `queryOrder=queueTimeDescending`; accept only rows with the expected repository ID, ref and SHA. A merge-ref build represents the synthetic SHA; green builds do not imply policy approval.
- Scope the token to the bound host profile and Azure DevOps endpoint; bound requests, reject redirects, omit raw output and test mismatched repositories/SHAs. Reply before resolving and recount reopened/unknown status without treating truncated comment text as missing threads.

## Rejected / deferred

- No PAT upload, `az account set`, policy bypass or immediate-completion substitution. **UNVERIFIED:** Auto-Complete PATCH has no documented atomic SHA precondition or future SHA pin; checking the live PR narrows but cannot eliminate that race. No Hub dispatch is enabled in Phase 1.
- **UNVERIFIED:** live provider behavior and installed host MCP versions. After rollout, use a 10-minute `canary_observation` on an authorized disposable ADO PR on each adapter: read the matching PR/head/builds, stage a bound receipt, and read back a SHA reply and `fixed` thread; reopen and read again. Do not arm Auto-Complete on a real delivery PR.
