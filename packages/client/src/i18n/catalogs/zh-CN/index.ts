import type { Catalog } from "../en/index.js";
import { common } from "./common.js";
import { connection } from "./connection.js";
import { machine } from "./machine.js";
import { misc } from "./misc.js";
import { mobile } from "./mobile.js";
import { notifications } from "./notifications.js";
import { project } from "./project.js";
import { search } from "./search.js";
import { session } from "./session.js";
import { settings } from "./settings.js";
import { signin } from "./signin.js";
import { spawn } from "./spawn.js";
import { summary } from "./summary.js";
import { workbench } from "./workbench.js";
import { workspace } from "./workspace.js";

/**
 * The `: Catalog` annotation is the drift guard, and it is the whole reason this file is worth
 * having rather than letting i18next merge whatever it finds.
 *
 * A key present in `en` and missing here is a **type error**, caught by `pnpm typecheck` in the
 * same run that checks everything else -- not a runtime fallback that silently ships English to a
 * Chinese user, and not a bespoke CI script somebody has to remember to keep working. A key here
 * that `en` does not have is also an error, which catches the other direction: a string deleted
 * from the UI but left behind in translation.
 *
 * Plural keys appear here in both `_one` and `_other` form even though `Intl.PluralRules("zh-CN")`
 * only ever selects `other`. That is a consequence of exact-shape matching, and it is the right
 * trade: a redundant `_one` costs a duplicated line, whereas relaxing the type to permit missing
 * plural forms would also permit a missing *singular* in a language that needs one.
 */
export const zhCN: Catalog = {
  common,
  connection,
  machine,
  misc,
  mobile,
  notifications,
  project,
  search,
  session,
  settings,
  signin,
  spawn,
  summary,
  workbench,
  workspace,
};
