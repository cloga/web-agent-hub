# Tier-1 pre-merge base sync

- verified_at: 2026-12-16
- recheck_trigger: GitHub changes compare limits, `update-branch` semantics, or required PR CI changes.
- related_assets: `githubIssueEvidence.js`, `superMasterVerifier.js`, `workOrderMergeReconciliation.js`, shared `premerge.mjs`, unified premerge tests.

**Contract references.** GitHub's [pull request REST API](https://docs.github.com/en/rest/pulls/pulls#update-a-pull-request-branch) documents `expected_head_sha`, asynchronous `202`, and `422` for a stale head. The [compare endpoint](https://docs.github.com/en/rest/commits/commits#compare-two-commits) caps files at 300 and only includes files on the first page. [Git trees](https://docs.github.com/en/rest/git/trees#get-a-tree) expose blob IDs, modes, and truncation. The host checks the HTTP status via [`gh api --include`](https://cli.github.com/manual/gh_api) and reads the PR back; a response alone does not establish a branch update.

**Adopted.** Hub checks current and originally reviewed paths (both rename endpoints) against complete, bounded base drift before reusing a PASS. A same-head CLEAN PR keeps its existing CI; only compatible hosts can update a BEHIND non-L3 PR. A second squash command requires the exact parent pair, a tree equal to the reviewed tree plus the disjoint base delta, and all required CI jobs for the resulting head. The original Critic verdict is unchanged. Persisted state limits each review to one branch sync, two base-race retries and a 30-minute CI wait; newer bases are checked again before any new host command. Hub releases no merge command on incomplete proof, and a human approval never moves between head SHAs.

**Rejected.** Local rebase (rewrites history and touches a checkout); trusting a host receipt or merge parents alone (neither proves unchanged PR code); bypassing GitHub policy or treating old-head CI as proof for a new head.

**Live branch binding.** On [PR #362](https://github.com/cloga/web-agent-hub/pull/362), REST `base.sha` and GraphQL `baseRefOid` still reported `5fd63375` after `main` reached `33d6abbd`. Use the PR metadata for the target branch name and GitHub's [exact ref lookup](https://docs.github.com/en/rest/git/refs#get-a-reference) for its live tip. If the tip cannot be confirmed, do not merge or sync.

**L3 verdict binding (2026-12-17).** Hub can record an isolated PASS before owner approval when the target and merge base are unchanged and complete evidence proves no file overlap as the base advances. It still waits for approval on the reviewed head, rechecks drift at merge, and never auto-syncs an L3 branch. Verification-base reads defer without consuming an attempt if less than 4 seconds would be available after reserving half the sweep; the scheduled sweep can resume them. Five eligible read failures exhaust the verification retry budget, independently of the two branch-sync base-race retries.
