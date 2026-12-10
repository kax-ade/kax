import type { Vendor } from "@cadre/protocol";
import { useT } from "../i18n/index.js";
import { DEFAULT_MODEL_ID, nameModel, splitModifier } from "./modelIdentity.js";
import type { EndpointModels } from "./useEndpointModels.js";
import type { ModelOption } from "./useAvailableModels.js";
import { Tooltip } from "./ui/tooltip.js";

/**
 * **The id beside a model's name, in a menu** — the text that answers "which Opus?".
 *
 * # Why a row needs one at all
 *
 * A picker row was the vendor's `displayName` and nothing else: `Opus`, `Sonnet`, `Haiku`. Which
 * Opus it is was left to a table (`MODEL_ALIASES`) that is wrong on this machine's endpoint — it
 * points `opus` at `claude-opus-4-8`, which `GET {ANTHROPIC_BASE_URL}/v1/models` does not serve and
 * a live spawn refused. So the row now carries a string, and {@link nameModel} decides which string
 * it is allowed to be: the endpoint's own complete id where one is known, and otherwise the exact
 * text a spawn will send.
 *
 * # What each state renders, and what it is careful not to say
 *
 * - **Nothing has been asked** — the advertised id alone. No claim, and no endpoint named.
 * - **The endpoint listed it** — that complete id, with the endpoint that listed it. Where the
 *   listed id and the sent id differ (`claude-sonnet-5` listed, `sonnet` sent) both appear, because
 *   #409's rule is that the complete id is a *name* and the advertised string is the *wire*, and a
 *   line showing only one of them would hide half of that.
 * - **The endpoint did not list it** — the advertised id, and the disagreement said out loud rather
 *   than hidden. Worded as a fact about a *list*: `/v1/models` names complete ids, so an alias is
 *   absent from it by construction and is not thereby broken. `set_model` also answers success for
 *   ids no vendor serves, so nothing here may promise a turn will work — the same honesty
 *   `machine.providers.models.notValidated` already carries.
 *
 * `default` renders nothing. It is CADRE's sentinel, never sent, never suffixed, and its resolution
 * text comes from the machine (#449) — a second line calling it `default` would displace the one
 * line on that row that says something.
 *
 * # What this does *not* clean up, stated rather than implied
 *
 * The row's third line is still the vendor's own `description`, and on a proxied endpoint that prose
 * can name a snapshot the endpoint refuses — a live claude describes `opus[1m]` as "Opus 4.8 with 1M
 * context" against a gateway serving no 4.8. So a row can read "did not list this id" above a
 * sentence that says "Opus 4.8". An independent review raised it and it is **left**, for two reasons:
 * the description is the one thing on the `default` row that says anything at all (#449), so
 * suppressing it by rule would cost the feature it was added for; and the id line is deliberately
 * placed *above* it, so the checkable fact is what a reader meets first and the prose reads as what
 * it is — a third party's sentence, at rung 3 of the ordering this module documents.
 */
export function ModelIdLine({
  vendor,
  option,
  endpoint,
}: {
  vendor: Vendor;
  option: ModelOption;
  /** What the machine's active endpoint said, from {@link useEndpointModels}. */
  endpoint: EndpointModels;
}) {
  const t = useT();
  if (option.id === DEFAULT_MODEL_ID) return null;
  const naming = nameModel(vendor, option.id, endpoint.served, option.resolvedModel);
  const where = endpoint.endpoint ?? t("session.transcript.modelIdEndpoint");
  /*
    **The alias and what it runs, both on the line.** The advertised string is what a spawn sends
    and the name a person knows the model by (`opus[1m]`); the complete id is what it runs — the
    endpoint's confirmation where it listed one, else the CLI's own answer. Printing only the
    complete id hid the alias for every model an endpoint happened to list.
  */
  // The CLI's answer as it gave it, `[1m]` kept (it is a different model in the menu), with only a
  // snapshot date dropped — endpoints list the undated id.
  const resolved = option.resolvedModel?.replace(/-\d{8}(?=\[|$)/, "");
  const runs = naming.confirmed ?? resolved;
  const target = runs !== undefined && runs !== naming.id && runs !== splitModifier(naming.id).base ? runs : undefined;
  // The alias a person knows the model by, without the 1M modifier: the row's switch says 1M.
  const alias = splitModifier(naming.id).base;
  const shown = alias;
  // The exact id a spawn sends, and what the CLI says it runs, for whoever hovers.
  const full = target === undefined ? naming.id : `${naming.id} → ${target}`;
  const note =
    naming.confirmed === undefined
      ? naming.unlisted === true
        ? t("session.transcript.modelIdUnlisted", { endpoint: where })
        : undefined
      : naming.confirmed === naming.id
        ? t("session.transcript.modelIdListed", { endpoint: where })
        : t("session.transcript.modelIdListedAs", { endpoint: where, sent: naming.id });
  /*
    A custom id is its own label, so a row already reading `claude-next-preview` gets no second line
    saying `claude-next-preview` — the same rule the Providers page's default picker keeps ("mine —
    mine" reads as a bug). It applies only when there is nothing else to add: the moment an endpoint
    has something to say about that id, the line is what says it.
  */
  if (note === undefined && shown === option.label) return null;
  /*
    Rendered as the row's right-hand `aside`, beside the name: a picker row is at most two lines (name
    and id, then the description), so what the endpoint said about the id is its tooltip — and,
    for a screen reader, its text — rather than a third line.
  */
  return (
    <span className="text-2xs text-muted-foreground/70 group-data-[highlighted]:text-accent-foreground/70" data-testid="model-id-line">
      <Tooltip label={note === undefined ? full : `${full} · ${note}`} anchorClassName="min-w-0">
        {/* The id itself is never translated and never wrapped in prose: it is the string a reader
            copies into a config file, and a sentence around it makes that harder for no gain. */}
        <span data-testid="model-id">{alias}</span>
      </Tooltip>
      <span className="sr-only">{`${alias === full ? "" : ` · ${full}`}${note === undefined ? "" : ` · ${note}`}`}</span>
    </span>
  );
}
