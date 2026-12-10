# Contributing Guide

Thanks for wanting to contribute! This project is dual-licensed (**AGPL-3.0** for the open-source community, with a separate [Commercial License](./LICENSE-COMMERCIAL.md) available from InsightFlo), so contributions need a Contributor License Agreement before they can be merged.

We really appreciate both small fixes and thoughtful larger changes.

## Contributor License Agreement (required)

Read [CLA.md](./CLA.md) (v1.0). After opening your first pull request, **post the following exact line as a comment on the pull request** (do not prefill it in the PR description):

```text
I have read the CLA Document and I hereby sign the CLA.
```

A pull request from an unsigned contributor cannot be merged until the `CLA / signature` commit status passes. The CLA keeps copyright with you while granting InsightFlo the right to distribute your work under AGPL-3.0 **and** under a commercial license — without it, the dual-license model would not be possible. Once signed, your signature is recorded on the `cla-signatures` branch and covers subsequent pull requests to this repository. For corporate/entity contributions, email [inflo@insightflo.si](mailto:inflo@insightflo.si) with `[CCLA]` in the subject line.

## Two Paths to Get Your Pull Request Accepted

### Path 1: Small, Focused Changes (Fastest way to get merged)

- Pick **one** clear thing to fix/improve
- Touch the **smallest possible number of files**
- Make sure the change is very targeted and easy to review
- All automated checks pass (including Greptile comments)
- No new lint/test failures

These almost always get merged quickly when they're clean.

### Path 2: Bigger or Impactful Changes

- **First** talk about it in Discord → #dev channel  
  → Describe what you're trying to solve  
  → Share rough ideas / approach
- Once there's rough agreement, build it
- In your PR include:
  - Before / After screenshots (or short video if UI/behavior change)
  - Clear description of what & why
  - Proof it works (manual testing notes)
  - All tests passing
  - All Greptile + other PR comments addressed

PRs that follow this path are **much** more likely to be accepted, even when they're large.

## General Rules (both paths)

- Write clear commit messages
- Keep PR title + description meaningful
- One PR = one logical change (unless it's a small related group)
- Run tests locally first (see [doc/DEVELOPING.md](./doc/DEVELOPING.md) for local setup and verification commands)
- Respect licensing: third-party code or assets must be compatible with AGPL-3.0 and recorded in [THIRD_PARTY_LICENSES.md](./THIRD_PARTY_LICENSES.md) with their original notice (and [NOTICE](./NOTICE) where applicable)
- Report security issues privately to [inflo@insightflo.si](mailto:inflo@insightflo.si) instead of opening a public issue
- Be kind in discussions 😄

## Writing a Good PR message

Please include a "thinking path" at the top of your PR message that explains from the top of the project down to what you fixed. E.g.:

### Thinking Path Example 1:

> - Paperwork orchestrates AI agents for zero-human companies
> - There are many types of adapters for each LLM model provider
> - But LLM's have a context limit and not all agents can automatically compact their context
> - So we need to have an adapter-specific configuration for which adapters can and cannot automatically compact their context
> - This pull request adds per-adapter configuration of compaction, either auto or Paperwork-managed
> - That way we can get optimal performance from any adapter/provider in Paperwork

### Thinking Path Example 2:

> - Paperwork orchestrates AI agents for zero-human companies
> - But humans want to watch the agents and oversee their work
> - Human users also operate in teams and so they need their own logins, profiles, views etc.
> - So we have a multi-user system for humans
> - But humans want to be able to update their own profile picture and avatar
> - But the avatar upload form wasn't saving the avatar to the file storage system
> - So this PR fixes the avatar upload form to use the file storage service
> - The benefit is we don't have a one-off file storage for just one aspect of the system, which would cause confusion and extra configuration

Then have the rest of your normal PR message after the Thinking Path.

This should include details about what you did, why you did it, why it matters & the benefits, how we can verify it works, and any risks.

Please include screenshots if possible if you have a visible change. (use something like the [agent-browser skill](https://github.com/vercel-labs/agent-browser/blob/main/skills/agent-browser/SKILL.md) or similar to take screenshots). Ideally, you include before and after screenshots.

Questions? Just ask in #dev — we're happy to help.

Happy hacking!
