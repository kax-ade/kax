# Security policy

<!-- Owner, before the repository goes public (#740): turn on private vulnerability reporting
     (Settings > Code security). Until it is on, the reporting route below does not work. By owner
     decision (#753, 2026-09-25) it is the only route: no security email address is published. -->

CADRE is a control plane for coding agents: the daemon can start agents, run shell commands and
read files on the machine it runs on, and the relay carries end-to-end encrypted traffic between
people and machines. A flaw in any of that can hand someone else your machine, so we treat
security reports as the highest-priority work in the project.

## Reporting a vulnerability

**Please do not open a public issue, discussion or pull request for a security problem.**

Report it privately through **GitHub private vulnerability reporting**. On this repository, open
the **Security** tab and choose **Report a vulnerability**
([direct link](https://github.com/DASHUIBOJI/gear-cadre/security/advisories/new)). The report is
visible only to the maintainers, and we can discuss it, credit you and publish the fix from the same
advisory. This is the only reporting route. It requires a GitHub account with access to the
repository and private vulnerability reporting enabled.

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

If you do not hear back within the acknowledgement window, please add a short follow-up comment to
your advisory: a report that has not been acknowledged has not been received. If that goes
unanswered too, open a public issue that only asks the maintainers to check the security advisory
queue. Put **no details of the vulnerability** in it.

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
