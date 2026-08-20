/**
 * Per-machine settings: the gear on a machine row in the chat list.
 *
 * Its own namespace rather than a group under `session` or `project`, because it is scoped to a
 * *machine* and neither of those is -- and because the modal grows a second section (Models, design
 * 2026-08-21 §3.4) whose strings have no home in either.
 */
export const machine = {
  settings: {
    title: "Machine settings",
    navAria: "machine settings sections",
    closeAria: "close machine settings",
    folders: "Local folders",
  },

  folders: {
    /** What the whole section is for, above the first list. */
    lead: "The folders you work in on {{machine}}.",

    registeredHeading: "Registered",
    registeredEmpty: "Nothing is registered on this machine yet.",
    remove: "Remove",
    removeAria: "stop tracking {{path}}",

    discoveredHeading: "Discovered",
    // Says why the folder is in the list, which is the whole reason the list exists: these are not
    // suggestions, they are places work is already happening.
    discoveredLead: "Sessions are running in these folders and nothing has claimed them.",
    discoveredEmpty: "Every folder with a session in it is already registered.",
    add: "Add",
    addAria: "register {{path}}",
    sessionCount_one: "{{count}} session",
    sessionCount_other: "{{count}} sessions",

    browse: "Browse…",
    browseHint: "Register any folder on this machine, whether or not anything is running in it.",
    // A path that is already in the list above. Not an error: browsing to a folder you already
    // registered is an ordinary way to arrive at it, and the honest answer is to say so.
    alreadyRegistered: "{{path}} is already registered here.",
    addFailed: "{{path}} was not registered: {{message}}",
  },
};
