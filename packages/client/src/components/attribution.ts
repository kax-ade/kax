import type { TFunction } from "i18next";

/**
 * The name a settled approval or answer is attributed to, as a person should read it.
 *
 * A decider on the daemon's own transport is whoever their `client.hello` said they were, and the
 * daemon marks such a record `origin: "local"` (#893). Their name is shown with a localised
 * "(local, unverified)" rather than as if the name had been checked.
 */
export function attributedName(t: TFunction, who: { name: string; local?: true }): string {
  return who.local ? t("common.attribution.localUnverified", { name: who.name }) : who.name;
}
