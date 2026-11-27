type Badge = { kind: "branch" | "worktree"; name: string; detail?: string | undefined };
type Target = { kind: "issue" | "pull" | "commit"; href: string; reference: string };
type Preview = { title: string; summary?: string; author?: string; state?: string };

export const GITHUB_PREVIEW = { pluginId: "cadre.github", contributionId: "cadre.github.service", method: "linkPreview" };
export const gitCheckoutBadge = (_name: string, _checkout?: { ref: string; isPrimary: boolean }): Badge | undefined => undefined;
export const githubPreviewTarget = (_href: string): Target | undefined => undefined;
export const githubPreviewValue = (_value: unknown): Preview | undefined => undefined;
