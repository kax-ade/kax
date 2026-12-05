# Security policy

CADRE is a control plane for coding agents: the daemon can start agents, run shell commands and
read files on the machine it runs on, and the relay carries end-to-end encrypted traffic between
people and machines. A flaw in any of that can hand someone else your machine, so we treat
security reports as the highest-priority work in the project.

## Reporting a vulnerability

**Please do not post vulnerability details in a public forum, public release tracker, or fork.**

This source repository is private on GitHub's free plan, where GitHub private vulnerability
reporting (`/security/advisories/new`) is not available, and no public security email is published
(#753). To report a vulnerability:

- **Collaborators with access to this repository:** contact the repository maintainer (`@tc-imba`)
  via internal organization channels, or open a details-free issue here asking `@tc-imba` to follow
  up through a direct channel. Do not post live credentials or exploit payloads in an issue.
- **External reporters (release users):** open a details-free issue on
  [DASHUIBOJI/gear-cadre-releases](https://github.com/DASHUIBOJI/gear-cadre-releases/issues) asking
  `@tc-imba` to establish a direct contact channel, and wait for that channel before sharing
  technical details.

A useful report says:

- which component is affected: the `cadre` CLI / daemon (`crates/`), the desktop app
  (`packages/client`), the relay or account API (`services/api`), the browser build
  (`packages/web`), or the end-to-end crypto (`crates/cadre-crypto`, `packages/crypto`);
- the version (`cadre --version`, or the desktop app's About box) and operating system;
- what an attacker needs to start with (a local account on the machine, a web page the victim
  visits, a relay account, a share on the machine, network position, ...) and what they end up
  with;
- steps to reproduce, or a proof of concept. Please keep the proof of concept minimal and
  against your own machines and accounts.

## What happens next

| step | target |
|---|---|
| We acknowledge your report | within **3 business days** |
| We confirm or rule out the issue and tell you our severity assessment | within **10 business days** |
| A fixed release is published | within **90 days** of the report, sooner for severe issues |
| Public disclosure | once a fixed release is out and users have had time to update, coordinated with you |

We keep you informed at each step and, if the 90-day target cannot be met, we tell you why and
agree a new date with you rather than letting it lapse silently. We will credit you in the
advisory unless you ask us not to.

If you do not hear back within the acknowledgement window, please follow up with `@tc-imba` or open
a details-free reminder issue asking the maintainers to check the pending security report. Put **no
details of the vulnerability** in any public issue.

## Supported versions

CADRE is in **alpha**. Releases are published at
[DASHUIBOJI/gear-cadre-releases](https://github.com/DASHUIBOJI/gear-cadre-releases/releases), and
only the **latest** of them receives security fixes: there are no backports, and a fix ships as
a new release. Please reproduce on the latest release, or on `main`, before reporting.

| version | supported |
|---|---|
| the latest release | yes |
| `main` | yes: fixes land here first |
| any earlier release | no, please update |
| any other branch | no |

This will change once CADRE has a stable release line, and this file will say so.

## Scope

In scope: everything in this repository, and the releases built from it.

Out of scope, please do not report:

- vulnerabilities in the agent CLIs CADRE drives (Claude Code, Codex, ...), which belong with
  their own vendors, unless CADRE makes them exploitable in a way they are not on their own;
- attacks that start from code already running as the **same OS user** as the daemon: such a
  process can read that user's files and credentials directly, so CADRE does not try to defend
  against it. Another *local user* on the same machine, or a web page, reaching the daemon
  **is** in scope;
- volumetric denial of service, load testing or automated scanning against a hosted relay;
- social engineering of maintainers or users.

## Safe harbour

We will not pursue or support legal action against anyone who researches and reports a
vulnerability in good faith under this policy: that is, who avoids privacy violations, data
destruction and service disruption, only interacts with accounts and machines they own or have
permission to test, and gives us reasonable time to fix the issue before disclosing it.
