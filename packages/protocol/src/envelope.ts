import { ClientCommand } from "./commands.js";
import { DaemonEvent } from "./events.js";

export const decodeClientCommand = (raw: unknown) =>
  ClientCommand.safeParse(raw);

export const decodeDaemonEvent = (raw: unknown) =>
  DaemonEvent.safeParse(raw);
