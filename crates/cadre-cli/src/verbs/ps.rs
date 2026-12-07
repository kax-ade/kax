//! `cadre ps`'s roster — a port of `cli.ts`'s `addPsSummary` and `printPsRoster`.
//!
//! Two machines' worth of state and thirty lines of formatting, and the whole of it is what a user
//! reads to decide whether to attach to someone else's session. See [`crate::verbs`] for why the
//! verb itself is not dispatched yet; everything here is finished and tested.
//!
//! # The order is part of the output
//!
//! Both collections in the source are JavaScript `Map`s, which are **insertion-ordered**, but only
//! the inner one is iterated: [`format_ps_roster`] walks the relay's own `machines` list and uses
//! the outer collection purely as a lookup, so a machine's position comes from `/machines` and a
//! session's position comes from the order its `session.list.result` frame arrived in. (An earlier
//! draft of this comment claimed both levels were iterated; a review caught it. The outer level is
//! ordered anyway, because a lookup structure that reorders is a trap for the next reader.)
//!
//! The inner order is genuinely observable, and a `HashMap` would have made `cadre ps` print a
//! machine's sessions differently on every run — not wrong exactly, but unreadable, and a diff of
//! two runs would be noise. `Map.set` on an existing key also updates **in place** rather than
//! moving the entry to the end, which is what [`PsSessions::add`] reproduces.

use cadre_protocol::generated::{
    MachineInfo, SessionOccupant, SessionState, SessionStatus, SessionSummary, Vendor,
};

/// `Map<machineId, Map<sessionId, SessionSummary>>`, insertion-ordered on both levels.
#[derive(Clone, Debug, Default)]
pub struct PsSessions {
    machines: Vec<(String, Vec<(String, SessionSummary)>)>,
}

impl PsSessions {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// `addPsSummary` — last summary for a session id wins, and keeps its place.
    ///
    /// `cadre ps` collects `session.list.result` frames from several machines over a grace window,
    /// and a machine may send more than one. Replacing in place rather than appending is what
    /// keeps the second frame from reordering a roster the user is already reading.
    ///
    /// # `machine_id` is a parameter, and that is a fix rather than a signature preference
    ///
    /// `addPsSummary` groups on `summary.machineId` (`cli.ts:668`), and this port did too. That
    /// field is **not the machine the session runs on**: the daemon stores whatever the
    /// `session.spawn` carried, and `cadre spawn` sends the literal string `"cli"` in both
    /// implementations (`session-client.ts:130`, `session_client.rs`'s `machine_id: "cli"`). So
    /// every session started from either CLI was filed under a machine called `cli`, which
    /// `format_ps_roster` — walking the relay's real machine list — never looks up. The session was
    /// running, its summary was in the `session.list.result` this function was handed, and the
    /// roster printed `(no sessions)` (issue #177).
    ///
    /// The caller passes the machine the *reply arrived from*, which
    /// `MultiMachineTransport::machine_of` knows because the subscription it arrived on is bound to
    /// one machine. That is attribution the pool owns rather than a field the payload asserts.
    pub fn add(&mut self, machine_id: &str, summary: SessionSummary) {
        let machine_id = machine_id.to_string();
        let sessions = match self.machines.iter_mut().find(|(id, _)| *id == machine_id) {
            Some((_, sessions)) => sessions,
            None => {
                self.machines.push((machine_id, Vec::new()));
                &mut self.machines.last_mut().expect("just pushed").1
            }
        };
        match sessions
            .iter_mut()
            .find(|(id, _)| *id == summary.session_id)
        {
            Some(slot) => slot.1 = summary,
            None => sessions.push((summary.session_id.clone(), summary)),
        }
    }

    /// Records that a machine replied, whatever it replied with.
    ///
    /// A `session.list.result` carrying no sessions leaves nothing behind otherwise — [`add`] is
    /// called once per summary — so "answered with none" and "never answered" would be the same
    /// state. The text renders both as `(no sessions)` and always has; `--json` says which, and
    /// this is the only place that difference is observable.
    ///
    /// [`add`]: Self::add
    pub fn mark_answered(&mut self, machine_id: &str) {
        if !self.answered(machine_id) {
            self.machines.push((machine_id.to_string(), Vec::new()));
        }
    }

    /// Whether a `session.list.result` arrived from this machine during the grace period.
    ///
    /// A machine that sent a summary answered by construction: [`add`] files it under the same
    /// entry, so the flag cannot fall out of step with the sessions beside it.
    ///
    /// [`add`]: Self::add
    #[must_use]
    pub fn answered(&self, machine_id: &str) -> bool {
        self.machines.iter().any(|(id, _)| id == machine_id)
    }

    /// The sessions recorded for one machine, in arrival order. Empty for a machine that sent none.
    #[must_use]
    pub fn for_machine(&self, machine_id: &str) -> &[(String, SessionSummary)] {
        self.machines
            .iter()
            .find(|(id, _)| id == machine_id)
            .map_or(&[][..], |(_, sessions)| sessions.as_slice())
    }
}

/// `cadre ps --json`'s payload: the roster as data, beside — never derived from — the lines.
///
/// # Why this is a second function and not a reshaped first one
///
/// `--json` used to serialise [`format_ps_roster`]'s `Vec<String>`, so a script got the rendered
/// roster in a JSON array and had to re-parse it, inferring a session's owning machine from two
/// leading spaces (#189). The obvious repair — build this structure and render the text from it —
/// would put every line of human output at the mercy of a future field rename. The text is read by
/// people and pinned character for character by the tests above, so it keeps its own function; the
/// two share [`PsSessions`], which is where the facts actually live.
///
/// # The shape
///
/// An **object** with a `machines` key rather than a bare array: a sibling key (the relay answered,
/// the machines dialled that never replied) can be added later without moving anything a consumer
/// already reads, which an array cannot offer. Field names are the protocol's wire spellings
/// (`machineId`, `sessionId`, `cwd`) — the enums serialise themselves, so `vendor`, `status` and
/// `state` are the same strings the daemon sent.
#[must_use]
pub fn format_ps_json(machines: &[MachineInfo], sessions: &PsSessions) -> String {
    let roster = PsRoster {
        machines: machines
            .iter()
            .map(|machine| PsRosterMachine {
                machine_id: &machine.machine_id,
                name: &machine.name,
                online: machine.online,
                // Reported for an offline machine too, where the text suppresses it. That is not an
                // oversight in either direction: `caps=` beside the word `offline` would read to a
                // person as current, while a script has `online` as a field to qualify it with, and
                // withholding data from `--json` answers a question the caller did not ask.
                capabilities: &machine.capabilities,
                answered: sessions.answered(&machine.machine_id),
                sessions: sessions
                    .for_machine(&machine.machine_id)
                    .iter()
                    .map(|(_, session)| PsRosterSession {
                        session_id: &session.session_id,
                        vendor: session.vendor,
                        status: session.status,
                        state: session.state,
                        cwd: &session.cwd,
                        started_at: &session.started_at,
                        modified_at: session.modified_at.as_deref(),
                        occupant: session.occupant.as_ref(),
                    })
                    .collect(),
            })
            .collect(),
    };
    // Pretty, as the line-array output was: `cadre ps` is run by hand at least as often as it is
    // piped, and a parser cannot tell the difference.
    serde_json::to_string_pretty(&roster).unwrap_or_else(|err| format!("{{\"error\":\"{err}\"}}"))
}

/// The `--json` payload. Borrowed throughout: it is built and serialised inside one call.
#[derive(Debug, serde::Serialize)]
struct PsRoster<'a> {
    machines: Vec<PsRosterMachine<'a>>,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct PsRosterMachine<'a> {
    machine_id: &'a str,
    name: &'a str,
    online: bool,
    capabilities: &'a [Vendor],
    /// Whether this machine replied to the `session.list` it was sent, within the grace period
    /// `ps` waits. `false` beside an empty `sessions` means *unknown*, not *none* — a machine can
    /// be listed `online` and still be wedged, and the text has no room to say so.
    answered: bool,
    /// Empty for a machine that reported none — never absent, and never the `(no sessions)` string
    /// the text prints, which is a fact about a line rather than about the machine. Read it with
    /// `answered`: empty is only "runs nothing" when the machine actually answered.
    sessions: Vec<PsRosterSession<'a>>,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct PsRosterSession<'a> {
    session_id: &'a str,
    vendor: Vendor,
    status: SessionStatus,
    /// `state` **and** `status`, because they answer different questions and the text prints both:
    /// `status` is what the process is doing, `state` is whether anyone is holding the session.
    state: SessionState,
    cwd: &'a str,
    /// When the session began, and when its underlying transcript was last written.
    ///
    /// Both are here for the same reason `capabilities` is reported for an offline machine:
    /// withholding data from `--json` answers a question the caller did not ask. A roster is
    /// mostly `ended` sessions — 26 of 28 on the machine this was written on — and `status` alone
    /// cannot tell the one worked on ten minutes ago from the one finished yesterday. The daemon
    /// maintains both (`modifiedAt` monotonically, from the transcript's own mtime), so the only
    /// thing standing between a caller and an ordered roster was this projection.
    ///
    /// `modified_at` is `null` rather than skipped when the daemon did not report one, matching
    /// `occupant` below: the key is present for every session, so a consumer never has to tell an
    /// absent field from an unknown value. The *value* is missing for an app-managed session, whose
    /// activity is the event stream rather than a file; the *key* never is.
    started_at: &'a str,
    modified_at: Option<&'a str>,
    /// The protocol object, not the `[occupied by pid N]` badge — and serialised as `null` rather
    /// than skipped, so the key is there for every session and a consumer never has to tell an
    /// absent field from an unheld session.
    occupant: Option<&'a SessionOccupant>,
}

/// `printPsRoster`, as lines.
///
/// Lines rather than a `stdout` callback because that is what makes the interesting rows testable
/// at all: an occupied session, a dead one and a machine that is online with nothing on it cannot
/// be arranged against a real relay.
#[must_use]
pub fn format_ps_roster(machines: &[MachineInfo], sessions: &PsSessions) -> Vec<String> {
    let mut lines = Vec::new();
    for machine in machines {
        let state = if machine.online { "online" } else { "offline" };
        // `caps=` is suppressed for an offline machine rather than printed empty: the capability
        // list is a fact about a *running* daemon, and an offline machine's last-known one would
        // read as current.
        let caps = if machine.online {
            format!(
                "  caps={}",
                machine
                    .capabilities
                    .iter()
                    .map(wire_name)
                    .collect::<Vec<_>>()
                    .join(",")
            )
        } else {
            String::new()
        };
        lines.push(format!(
            "{}  {}  {state}{caps}",
            machine.name, machine.machine_id
        ));
        if !machine.online {
            continue;
        }

        let machine_sessions = sessions.for_machine(&machine.machine_id);
        if machine_sessions.is_empty() {
            lines.push("  (no sessions)".to_string());
            continue;
        }

        for (_, session) in machine_sessions {
            lines.push(format!(
                "  {}  {}  {}  {}{}",
                session.session_id,
                wire_name(&session.vendor),
                wire_name(&session.status),
                session.cwd,
                note(session)
            ));
        }
    }
    lines
}

/// The badge after a session's cwd.
///
/// **The state, not a read-only badge.** The line used to say `[read-only]`, which was a
/// consequence being printed as though it were a property: it named neither what was running the
/// session nor what to do about it. `[occupied by pid N]` names the process to look for.
fn note(session: &SessionSummary) -> String {
    match session.state {
        SessionState::Occupied => {
            // `session.occupant?.pid === undefined` — an occupant with no pid and no occupant at
            // all are the same answer here, which is why this is one `and_then` and not two
            // branches. `SessionOccupant`'s `.refine()` makes `{kind:"process"}` with no pid
            // impossible in the TypeScript, but the generated Rust type does not enforce it, so
            // this path is reachable here and must not panic or print `pid None`.
            match session.occupant.as_ref().and_then(|occupant| occupant.pid) {
                Some(pid) => format!("  [occupied by pid {pid}]"),
                None => "  [occupied]".to_string(),
            }
        }
        SessionState::Dead => "  [dead]".to_string(),
        // `alive` prints nothing. The absence *is* the answer: an unannotated line is a session
        // nobody is holding.
        SessionState::Alive => String::new(),
    }
}

/// A closed enum's spelling on the wire, through serde rather than a hand-written table.
///
/// The TypeScript interpolates the value straight out of the parsed object, so the printed string
/// is the wire string by construction. A `match` here would be a second table, and a second table
/// is a second thing that can drift from the artifact.
fn wire_name<T: serde::Serialize>(value: &T) -> String {
    serde_json::to_value(value)
        .ok()
        .and_then(|value| value.as_str().map(str::to_string))
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use cadre_protocol::generated::{SessionOccupant, SessionOccupantKind, SessionStatus, Vendor};

    const TIMESTAMP: &str = "2026-06-14T00:00:00.000Z";

    fn machine(id: &str, name: &str, online: bool, caps: Vec<Vendor>) -> MachineInfo {
        MachineInfo {
            adapters: None,
            models: None,
            capabilities: caps,
            last_seen_at: TIMESTAMP.into(),
            machine_id: id.into(),
            name: name.into(),
            // Absent, standing for a relay that predates configurable names -- which is what
            // `cadre ps` must keep rendering correctly. The named cases live in the relay's own
            // suite; this fixture is about the table.
            default_name: None,
            name_overridden: None,
            online,
            // Absent for the same reason as `default_name`: `cadre ps` prints a table of machines
            // and never asks who owns one. The desktop's transcript is the only reader.
            owner_user_id: None,
            owner_name: None,
            path_style: None,
        }
    }

    fn summary(machine_id: &str, session_id: &str, state: SessionState) -> SessionSummary {
        SessionSummary {
            repo_root: None,
            permission_mode: None,
            conversation_id: None,
            cwd: "/repo".into(),
            // `ps` prints `name`, which the daemon has already resolved the title into.
            title: None,
            title_pending: None,
            // Absent means not done; `ps` neither reads nor prints the flag.
            done: None,
            user_named: None,
            cleanup_threat: None,
            parent_session_id: None,
            parent_tool_call_id: None,
            subagent_path: None,
            endpoint: None,
            last_seq: -1,
            machine_id: machine_id.into(),
            mode: None,
            model: None,
            profile_id: None,
            pending_model: None,
            model_switch_defers: None,
            modified_at: None,
            name: String::new(),
            occupant: None,
            project_id: None,
            session_id: session_id.into(),
            started_at: TIMESTAMP.into(),
            state,
            status: SessionStatus::Running,
            tracked: None,
            vendor: Vendor::Claude,
            worktree_id: None,
            automated: None,
            branched_from: None,
            suspension: None,
            spawn_source: None,
            spawn_source_detail: None,
        }
    }

    #[test]
    fn an_online_machine_lists_its_capabilities_and_an_offline_one_does_not() {
        let machines = vec![
            machine("m-on", "alpha", true, vec![Vendor::Claude, Vendor::Codex]),
            machine("m-off", "beta", false, vec![Vendor::Claude]),
        ];
        let lines = format_ps_roster(&machines, &PsSessions::new());
        assert_eq!(
            lines,
            vec![
                "alpha  m-on  online  caps=claude,codex".to_string(),
                "  (no sessions)".to_string(),
                // No `caps=` and no session block: an offline machine's last-known capability list
                // would read as current, and it has no sessions to report either way.
                "beta  m-off  offline".to_string(),
            ]
        );
    }

    #[test]
    fn an_online_machine_with_no_capabilities_prints_an_empty_list_rather_than_omitting_it() {
        // `["".join(",")]` is `""`, so the TypeScript prints a bare `caps=`. Suppressing it would
        // make "advertises nothing" indistinguishable from "is offline".
        let lines = format_ps_roster(&[machine("m-1", "alpha", true, vec![])], &PsSessions::new());
        assert_eq!(lines[0], "alpha  m-1  online  caps=");
    }

    #[test]
    fn a_session_is_printed_with_its_id_vendor_status_and_cwd() {
        let mut sessions = PsSessions::new();
        sessions.add("m-1", summary("m-1", "s-1", SessionState::Alive));
        let lines = format_ps_roster(
            &[machine("m-1", "alpha", true, vec![Vendor::Claude])],
            &sessions,
        );
        assert_eq!(lines[1], "  s-1  claude  running  /repo");
    }

    /// The three states, and the badge each of them earns.
    #[test]
    fn the_badge_names_the_state_rather_than_the_consequence() {
        let mut sessions = PsSessions::new();
        sessions.add("m-1", summary("m-1", "s-alive", SessionState::Alive));
        let mut occupied = summary("m-1", "s-occupied", SessionState::Occupied);
        occupied.occupant = Some(SessionOccupant {
            cwd: None,
            detail: None,
            kind: SessionOccupantKind::Process,
            process_name: None,
            pid: Some(4242),
            proc_start: None,
        });
        sessions.add("m-1", occupied);
        sessions.add("m-1", summary("m-1", "s-dead", SessionState::Dead));

        let lines = format_ps_roster(&[machine("m-1", "alpha", true, vec![])], &sessions);
        assert_eq!(lines[1], "  s-alive  claude  running  /repo");
        assert_eq!(
            lines[2],
            "  s-occupied  claude  running  /repo  [occupied by pid 4242]"
        );
        assert_eq!(lines[3], "  s-dead  claude  running  /repo  [dead]");
    }

    /// An occupant with no pid — an `unnamed` one — is `[occupied]` with no number.
    #[test]
    fn an_occupant_without_a_pid_is_still_reported_as_occupied() {
        let mut sessions = PsSessions::new();
        let mut occupied = summary("m-1", "s-1", SessionState::Occupied);
        occupied.occupant = Some(SessionOccupant {
            cwd: None,
            detail: None,
            kind: SessionOccupantKind::Unnamed,
            process_name: None,
            pid: None,
            proc_start: None,
        });
        sessions.add("m-1", occupied);
        let lines = format_ps_roster(&[machine("m-1", "alpha", true, vec![])], &sessions);
        assert_eq!(lines[1], "  s-1  claude  running  /repo  [occupied]");

        // ...and so is one with no occupant object at all, which is what `?.` produces.
        let mut sessions = PsSessions::new();
        sessions.add("m-1", summary("m-1", "s-2", SessionState::Occupied));
        let lines = format_ps_roster(&[machine("m-1", "alpha", true, vec![])], &sessions);
        assert_eq!(lines[1], "  s-2  claude  running  /repo  [occupied]");
    }

    /// A session filed under the machine that **answered**, not under the `machineId` its summary
    /// carries.
    ///
    /// **Issue #177.** `session.spawn` carries the id of whoever asked, and `cadre spawn` sends the
    /// literal `"cli"` — so the summary of every CLI-started session says `machineId: "cli"`.
    /// Grouping on it filed the session under a machine the relay has never heard of, and
    /// `cadre ps` printed `(no sessions)` for a machine that was running one. The summary here
    /// keeps that exact shape, because it is the shape the live two-machine environment produced.
    #[test]
    fn a_session_is_filed_under_the_machine_that_answered_not_the_one_its_summary_names() {
        let mut sessions = PsSessions::new();
        sessions.add("m-real", summary("cli", "s-1", SessionState::Alive));
        let lines = format_ps_roster(
            &[machine("m-real", "alpha", true, vec![Vendor::Claude])],
            &sessions,
        );
        assert_eq!(
            lines,
            vec![
                "alpha  m-real  online  caps=claude".to_string(),
                "  s-1  claude  running  /repo".to_string(),
            ],
            "a session whose summary says machineId=cli must still appear under the machine it \
             actually runs on"
        );
    }

    /// A session belonging to a machine that is not in the roster is not printed. The relay's
    /// `/machines` answer is the list; the frames only fill it in.
    #[test]
    fn a_session_from_a_machine_the_relay_did_not_list_is_not_printed() {
        let mut sessions = PsSessions::new();
        sessions.add("m-ghost", summary("m-ghost", "s-1", SessionState::Alive));
        let lines = format_ps_roster(&[machine("m-1", "alpha", true, vec![])], &sessions);
        assert_eq!(
            lines,
            vec![
                "alpha  m-1  online  caps=".to_string(),
                "  (no sessions)".to_string()
            ]
        );
    }

    /// An offline machine's sessions are never printed even when frames arrived for it — the
    /// source `continue`s before it looks.
    #[test]
    fn an_offline_machine_prints_no_sessions_even_if_some_were_collected() {
        let mut sessions = PsSessions::new();
        sessions.add("m-off", summary("m-off", "s-1", SessionState::Alive));
        let lines = format_ps_roster(&[machine("m-off", "beta", false, vec![])], &sessions);
        assert_eq!(lines, vec!["beta  m-off  offline".to_string()]);
    }

    /// `Map.set` semantics: a repeated session id replaces in place and does not reorder.
    #[test]
    fn a_repeated_summary_replaces_in_place_rather_than_appending() {
        let mut sessions = PsSessions::new();
        sessions.add("m-1", summary("m-1", "s-1", SessionState::Alive));
        sessions.add("m-1", summary("m-1", "s-2", SessionState::Alive));
        sessions.add("m-1", summary("m-1", "s-1", SessionState::Dead));

        let lines = format_ps_roster(&[machine("m-1", "alpha", true, vec![])], &sessions);
        assert_eq!(
            lines[1], "  s-1  claude  running  /repo  [dead]",
            "updated, and still first"
        );
        assert_eq!(lines[2], "  s-2  claude  running  /repo");
    }

    /// Machines are printed in the relay's order, not in the order frames arrived.
    #[test]
    fn machines_are_printed_in_the_order_the_relay_listed_them() {
        let mut sessions = PsSessions::new();
        sessions.add("m-b", summary("m-b", "s-b", SessionState::Alive));
        sessions.add("m-a", summary("m-a", "s-a", SessionState::Alive));
        let machines = vec![
            machine("m-a", "alpha", true, vec![]),
            machine("m-b", "beta", true, vec![]),
        ];
        let lines = format_ps_roster(&machines, &sessions);
        assert_eq!(lines[0], "alpha  m-a  online  caps=");
        assert_eq!(lines[1], "  s-a  claude  running  /repo");
        assert_eq!(lines[2], "beta  m-b  online  caps=");
        assert_eq!(lines[3], "  s-b  claude  running  /repo");
    }

    /// A machine name may be the empty string — `MachineInfo.name` is a plain `z.string()`, not
    /// `min(1)` — and the line is printed with the gap rather than refused.
    #[test]
    fn an_empty_machine_name_is_printed_rather_than_refused() {
        let lines = format_ps_roster(&[machine("m-1", "", true, vec![])], &PsSessions::new());
        assert_eq!(lines[0], "  m-1  online  caps=");
    }

    // ---- `--json` as data (#189) ---------------------------------------------------------------

    fn parsed_json(machines: &[MachineInfo], sessions: &PsSessions) -> serde_json::Value {
        serde_json::from_str(&format_ps_json(machines, sessions)).expect("`--json` emits JSON")
    }

    /// The whole payload, field for field: nesting instead of indentation, and one object per
    /// machine and per session rather than a rendered line.
    ///
    /// **Issue #189.** `--json` used to serialise [`format_ps_roster`]'s `Vec<String>`, so a script
    /// had to re-parse the human format and infer a session's owning machine from two leading
    /// spaces. Every name here is the protocol's wire spelling (`machineId`, `sessionId`, `cwd`),
    /// which is what the CLI's other `--json` outputs emit.
    #[test]
    fn the_json_roster_nests_each_machines_sessions_inside_it() {
        let mut sessions = PsSessions::new();
        sessions.add("m-a", summary("cli", "s-1", SessionState::Alive));
        sessions.add("m-b", summary("cli", "s-2", SessionState::Dead));
        let machines = vec![
            machine("m-a", "alpha", true, vec![Vendor::Claude, Vendor::Codex]),
            machine("m-b", "beta", true, vec![Vendor::Claude]),
        ];
        assert_eq!(
            parsed_json(&machines, &sessions),
            serde_json::json!({
                "machines": [
                    {
                        "machineId": "m-a",
                        "name": "alpha",
                        "online": true,
                        "capabilities": ["claude", "codex"],
                        "answered": true,
                        "sessions": [{
                            "sessionId": "s-1",
                            "vendor": "claude",
                            "status": "running",
                            "state": "alive",
                            "cwd": "/repo",
                            "startedAt": TIMESTAMP,
                            "modifiedAt": null,
                            "occupant": null,
                        }],
                    },
                    {
                        "machineId": "m-b",
                        "name": "beta",
                        "online": true,
                        "capabilities": ["claude"],
                        "answered": true,
                        "sessions": [{
                            "sessionId": "s-2",
                            "vendor": "claude",
                            "status": "running",
                            "state": "dead",
                            "cwd": "/repo",
                            "startedAt": TIMESTAMP,
                            "modifiedAt": null,
                            "occupant": null,
                        }],
                    },
                ],
            })
        );
    }

    /// The top level is an **object**, not the array the machines alone would make.
    ///
    /// An array's only extension point is the element; an object can grow a sibling key — the relay
    /// the roster came from, the machines that were dialled and never answered — without moving
    /// anything a consumer already reads. That costs one `.machines` in every script, once.
    #[test]
    fn the_json_roster_is_an_object_so_a_sibling_key_can_be_added_later() {
        let roster = parsed_json(&[machine("m-1", "alpha", true, vec![])], &PsSessions::new());
        let object = roster
            .as_object()
            .expect("the top level is an object, not an array");
        assert_eq!(object.keys().collect::<Vec<_>>(), vec!["machines"]);
        assert_eq!(roster["machines"][0]["sessions"], serde_json::json!([]));
    }

    /// An online machine running nothing is an empty `sessions` array — never the `(no sessions)`
    /// string, and never a missing key. The rendered placeholder is a fact about a line of text.
    #[test]
    fn a_machine_with_no_sessions_is_an_empty_array_rather_than_the_rendered_placeholder() {
        let roster = parsed_json(&[machine("m-1", "alpha", true, vec![])], &PsSessions::new());
        assert_eq!(roster["machines"][0]["sessions"], serde_json::json!([]));
    }

    /// The occupant is the protocol object, not the `[occupied by pid N]` badge: a script that
    /// wants the pid should read `occupant.pid`, and one that wants "is anyone on it" should read
    /// `state`. `occupant` is present-and-`null` rather than absent so the shape does not change
    /// under a consumer between two sessions.
    #[test]
    fn the_json_roster_carries_the_occupant_rather_than_the_rendered_badge() {
        let mut sessions = PsSessions::new();
        let mut occupied = summary("m-1", "s-1", SessionState::Occupied);
        occupied.occupant = Some(SessionOccupant {
            cwd: None,
            detail: None,
            kind: SessionOccupantKind::Process,
            process_name: None,
            pid: Some(4242),
            proc_start: None,
        });
        sessions.add("m-1", occupied);
        sessions.add("m-1", summary("m-1", "s-2", SessionState::Alive));

        let roster = parsed_json(&[machine("m-1", "alpha", true, vec![])], &sessions);
        let listed = &roster["machines"][0]["sessions"];
        assert_eq!(listed[0]["state"], "occupied");
        assert_eq!(
            listed[0]["occupant"],
            serde_json::json!({ "kind": "process", "pid": 4242 })
        );
        assert!(
            !format_ps_json(&[machine("m-1", "alpha", true, vec![])], &sessions)
                .contains("[occupied by pid"),
            "the badge is a rendering; the data path must not carry it"
        );
        assert_eq!(
            listed[1]["occupant"],
            serde_json::Value::Null,
            "present, and null"
        );
    }

    /// A roster of `ended` sessions is unorderable without a date, and the daemon reports one.
    ///
    /// `status` distinguishes two states; a real machine's roster was 26 `ended` out of 28, which
    /// `status` renders identical. Dropping `startedAt`/`modifiedAt` from the data path made
    /// `--json` answer a question the caller did not ask, exactly as dropping an offline machine's
    /// capabilities would.
    #[test]
    fn the_data_path_reports_when_a_session_started_and_was_last_written() {
        const MODIFIED: &str = "2026-06-14T09:30:00.000Z";

        let mut sessions = PsSessions::new();
        let mut dated = summary("m-1", "s-1", SessionState::Dead);
        dated.modified_at = Some(MODIFIED.to_owned());
        sessions.add("m-1", dated);
        // An app-managed session has no transcript mtime: its activity is the event stream.
        sessions.add("m-1", summary("m-1", "s-2", SessionState::Alive));

        let roster = parsed_json(&[machine("m-1", "alpha", true, vec![])], &sessions);
        let listed = &roster["machines"][0]["sessions"];
        assert_eq!(listed[0]["startedAt"], TIMESTAMP);
        assert_eq!(listed[0]["modifiedAt"], MODIFIED);
        // `Value`'s `Index` yields `Null` for a *missing* key as well as a null one, so indexing
        // cannot tell "present, and null" from "not serialised at all" — which is the whole claim.
        // (The `occupant` assertion above reads the same way and has the same blind spot; it is
        // covered in aggregate by the full-payload test, and left alone here rather than widening
        // this change.)
        let app_managed = listed[1].as_object().expect("a session is an object");
        assert!(
            app_managed.contains_key("modifiedAt"),
            "the key is there for every session: {app_managed:?}"
        );
        assert_eq!(app_managed["modifiedAt"], serde_json::Value::Null);
    }

    /// **The two paths diverge here, deliberately.** The text suppresses an offline machine's
    /// capabilities and its sessions because a reader would take the last-known list as current;
    /// `online: false` is a field a script filters on, so the data path reports what is known and
    /// lets the consumer qualify it. Dropping the data instead would make `--json` answer a
    /// question the caller did not ask.
    #[test]
    fn an_offline_machine_keeps_its_capabilities_and_sessions_in_the_data_path() {
        let mut sessions = PsSessions::new();
        sessions.add("m-off", summary("m-off", "s-1", SessionState::Alive));
        let machines = [machine("m-off", "beta", false, vec![Vendor::Claude])];

        assert_eq!(
            format_ps_roster(&machines, &sessions),
            vec!["beta  m-off  offline".to_string()],
            "the human output is unchanged by any of this"
        );
        let roster = parsed_json(&machines, &sessions);
        assert_eq!(roster["machines"][0]["online"], false);
        assert_eq!(
            roster["machines"][0]["capabilities"],
            serde_json::json!(["claude"])
        );
        assert_eq!(roster["machines"][0]["sessions"][0]["sessionId"], "s-1");
    }

    /// **An empty `sessions` array is not the same fact as silence**, and the data path has to say
    /// which one it is.
    ///
    /// `cadre ps` waits one fixed grace period and prints whatever arrived: a machine listed
    /// `online` that never answers is indistinguishable, in the text, from one running nothing —
    /// both render `(no sessions)`, which the verb's module docs call the honest rendering for a
    /// reader. A script cannot act on that: "zero sessions" invites a spawn, "did not answer" is a
    /// machine to retry or report. `answered` is the fact the text collapses.
    #[test]
    fn a_machine_that_answered_with_no_sessions_is_not_a_machine_that_never_answered() {
        let mut sessions = PsSessions::new();
        sessions.mark_answered("m-empty");
        let machines = [
            machine("m-empty", "alpha", true, vec![]),
            machine("m-silent", "beta", true, vec![]),
        ];

        let roster = parsed_json(&machines, &sessions);
        assert_eq!(roster["machines"][0]["answered"], true);
        assert_eq!(
            roster["machines"][0]["sessions"],
            serde_json::json!([]),
            "and it has none"
        );
        assert_eq!(
            roster["machines"][1]["answered"], false,
            "dialled, and silent"
        );
        assert_eq!(roster["machines"][1]["sessions"], serde_json::json!([]));

        // A machine that sent a summary answered by construction — the flag is not a second thing
        // to remember to set.
        let mut sessions = PsSessions::new();
        sessions.add("m-1", summary("m-1", "s-1", SessionState::Alive));
        assert!(sessions.answered("m-1"));
        assert!(!sessions.answered("m-2"));

        // ...and none of it reaches the text, which still cannot tell the two apart.
        assert_eq!(
            format_ps_roster(&machines, &PsSessions::new()),
            format_ps_roster(&machines, &{
                let mut answered = PsSessions::new();
                answered.mark_answered("m-empty");
                answered
            }),
            "recording the reply must not move a byte of the human roster",
        );
    }

    /// A session whose summary says `machineId: "cli"` is still filed under the machine that
    /// answered — the same #177 attribution the text path uses, since both read [`PsSessions`].
    /// A machine the relay did not list contributes nothing, in either path.
    #[test]
    fn the_json_roster_lists_only_the_machines_the_relay_named() {
        let mut sessions = PsSessions::new();
        sessions.add(
            "m-ghost",
            summary("m-ghost", "s-ghost", SessionState::Alive),
        );
        sessions.add("m-1", summary("cli", "s-1", SessionState::Alive));
        let roster = parsed_json(&[machine("m-1", "alpha", true, vec![])], &sessions);
        assert_eq!(
            roster["machines"]
                .as_array()
                .expect("machines is an array")
                .len(),
            1
        );
        assert_eq!(roster["machines"][0]["machineId"], "m-1");
        assert_eq!(roster["machines"][0]["sessions"][0]["sessionId"], "s-1");
    }
}
