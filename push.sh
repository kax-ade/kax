#!/usr/bin/env bash
# Scratch: push slice 4 to a fresh branch. The shell's HOME hides the ssh config that routes
# GitHub over 443, and a squash-merged predecessor makes rebasing the old branch conflict with
# itself -- hence a new name. Deleted after use, and never committed.
set -uo pipefail
cd "$(dirname "$0")"
git branch -f identity-slice4-approval HEAD
HOME=/c/Users/ADMIN git push -u origin identity-slice4-approval:identity-slice4-approval
