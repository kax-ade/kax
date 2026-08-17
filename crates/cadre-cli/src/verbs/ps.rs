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

use cadre_protocol::generated::{MachineInfo, SessionState, SessionSummary};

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
        match sessions.iter_mut().find(|(id, _)| *id == summary.session_id) {
            Some(slot) => slot.1 = summary,
            None => sessions.push((summary.session_id.clone(), summary)),
        }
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
                machine.capabilities.iter().map(wire_name).collect::<Vec<_>>().join(",")
            )
        } else {
            String::new()
        };
        lines.push(format!("{}  {}  {state}{caps}", machine.name, machine.machine_id));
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
    use cadre_protocol::generated::{
        SessionOccupant, SessionOccupantKind, SessionStatus, Vendor,
    };

    const TIMESTAMP: &str = "2026-06-14T00:00:00.000Z";

    fn machine(id: &str, name: &str, online: bool, caps: Vec<Vendor>) -> MachineInfo {
        MachineInfo {
            adapters: None,
            capabilities: caps,
            last_seen_at: TIMESTAMP.into(),
            machine_id: id.into(),
            name: name.into(),
            online,
            path_style: None,
        }
    }

    fn summary(machine_id: &str, session_id: &str, state: SessionState) -> SessionSummary {
        SessionSummary {
            conversation_id: None,
            cwd: "/repo".into(),
            endpoint: None,
            last_seq: -1,
            machine_id: machine_id.into(),
            mode: None,
            model: None,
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
        let lines = format_ps_roster(&[machine("m-1", "alpha", true, vec![Vendor::Claude])], &sessions);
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
            pid: Some(4242),
            proc_start: None,
        });
        sessions.add("m-1", occupied);
        sessions.add("m-1", summary("m-1", "s-dead", SessionState::Dead));

        let lines = format_ps_roster(&[machine("m-1", "alpha", true, vec![])], &sessions);
        assert_eq!(lines[1], "  s-alive  claude  running  /repo");
        assert_eq!(lines[2], "  s-occupied  claude  running  /repo  [occupied by pid 4242]");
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
        let lines =
            format_ps_roster(&[machine("m-real", "alpha", true, vec![Vendor::Claude])], &sessions);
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
        assert_eq!(lines, vec!["alpha  m-1  online  caps=".to_string(), "  (no sessions)".to_string()]);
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
        assert_eq!(lines[1], "  s-1  claude  running  /repo  [dead]", "updated, and still first");
        assert_eq!(lines[2], "  s-2  claude  running  /repo");
    }

    /// Machines are printed in the relay's order, not in the order frames arrived.
    #[test]
    fn machines_are_printed_in_the_order_the_relay_listed_them() {
        let mut sessions = PsSessions::new();
        sessions.add("m-b", summary("m-b", "s-b", SessionState::Alive));
        sessions.add("m-a", summary("m-a", "s-a", SessionState::Alive));
        let machines =
            vec![machine("m-a", "alpha", true, vec![]), machine("m-b", "beta", true, vec![])];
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
}
