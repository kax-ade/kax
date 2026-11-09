/**
 * Japanese interface catalog, independently translated from Cadre's MIT-licensed English.
 * Keep both plural forms for the exact Catalog shape; Japanese selects `other` for all counts.
 * Coverage, interpolation and rich-text structure are checked in japanese.test.tsx.
 */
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

export const ja: Catalog = {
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
