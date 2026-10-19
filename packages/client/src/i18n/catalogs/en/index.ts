/**
 * The English catalog, and the source of truth for both the key space and the *type* of every
 * other locale (see ../zh-CN/index.ts).
 *
 * One file per area rather than one big object, because the areas are edited independently and a
 * single file would serialise every change to it. The area list is fixed here; adding a key means
 * editing one area file and nothing else.
 */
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

export const en = {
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

/** The shape every other locale must satisfy exactly. */
export type Catalog = typeof en;
