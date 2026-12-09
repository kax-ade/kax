//! One vendor checklist → `PlanEntry` values, shared by every driver that has one.
//!
//! # Why this is a module and not two similar loops
//!
//! Three vendors produce a plan and CADRE has one `plan` event, so there were two nearly-identical
//! mappings — `claude::normalize::todo_write_plan` over `TodoWrite`'s `todos`, and
//! `codex_app_server::normalize::turn_plan_updated` over `turn/plan/updated`'s `plan`. They differ
//! in exactly two ways: the key holding the text, and whether the status needs renaming. Everything
//! else about them is a rule that must not have two answers, and an independent review found the
//! first thing to drift: both truncated a partly-malformed list, one of them was fixed, and the
//! comment claiming they agreed was still sitting above the other.
//!
//! # The rule that makes truncation wrong
//!
//! **A `plan` event is a replacement.** A reader takes the entries it is handed as the whole plan, so
//! dropping one unreadable item does not lose an item — it *reports a plan that no longer has that
//! step*, which reads as the agent having abandoned it. A payload with a malformed item is therefore
//! not a shorter plan; it is a payload this build cannot read, and the honest answer is to emit
//! nothing and leave the last good plan standing. Stale and true beats fresh and wrong.
//!
//! An **empty** list is the opposite case and must survive: `PlanData` defines `entries: []` as *the
//! plan is now empty*, so a cleared checklist has to reach the client as one.
//!
//! # Where the line sits, and why it is not "reject anything odd"
//!
//! Only the **text** is load-bearing enough to reject on. An entry whose content is missing or is not
//! a string cannot be drawn at all, and there is no honest default for it — so a list containing one
//! is unreadable.
//!
//! A **status** is different: it has a safe, truthful default. `pending` is drawable and means "not
//! reported as started or finished", which is exactly what an absent or unrecognised status tells
//! you. Rejecting the whole plan over one would be the worse trade in both directions — it would
//! throw away a checklist a person is reading because of a field with an obvious answer, and it would
//! turn a vendor adding a fourth status member into every plan vanishing rather than one entry
//! drawing conservatively.

use serde_json::{json, Value};

/// How a vendor spells its statuses, mapped onto [`PlanEntryStatus`]'s three.
///
/// Returns the CADRE spelling. Implementations must fall back to `"pending"` rather than passing an
/// unrecognised value through: `PlanEntryStatus` is an open enum, so a novel string would survive the
/// wire intact and then be drawn by no client — a running step rendered as *not started*, silently.
pub type StatusMap = fn(&str) -> &'static str;

/// The three statuses spelled the way ACP and Claude spell them.
///
/// `in_progress` with an underscore. Used by `TodoWrite`, whose values are already CADRE's.
#[must_use]
pub fn snake_case_status(raw: &str) -> &'static str {
    match raw {
        "in_progress" => "in_progress",
        "completed" => "completed",
        _ => "pending",
    }
}

/// The same three as Codex spells them.
///
/// `TurnPlanStepStatus` is `pending | inProgress | completed` — camelCase, read off the shipped
/// binary's generated schema — so the middle one is **renamed**, not passed through. The snake_case
/// spelling is deliberately *not* also accepted: the vendor never sends it, and accepting both would
/// hide a future rename behind a fallback that still looked correct.
#[must_use]
pub fn camel_case_status(raw: &str) -> &'static str {
    match raw {
        "inProgress" => "in_progress",
        "completed" => "completed",
        _ => "pending",
    }
}

/// The checklist statuses Antigravity's `update_steps` emits (`pending`, `in_progress`, `done`,
/// `skipped`, `failed`), mapped onto CADRE's three `PlanEntryStatus` values
/// (`pending | in_progress | completed`).
///
/// `skipped` and `failed` deliberately degrade to `"pending"` rather than `"completed"` so an
/// unexecuted or failed step is never reported as finished in the three-state checklist model.
#[must_use]
pub fn agy_step_status(raw: &str) -> &'static str {
    match raw {
        "in_progress" => "in_progress",
        "done" | "completed" => "completed",
        _ => "pending",
    }
}

/// One vendor's item list as `PlanEntry` values, or `None` when the list cannot be read whole.
///
/// `content_key` names the field holding the text — `content` for `TodoWrite`, `step` for Codex.
///
/// `None` means **emit no event**, which is not the same as an empty plan; see the module header.
/// An empty `items` yields `Some(vec![])`, because a cleared plan is a real thing that must arrive.
///
/// `priority` is always `medium`: no vendor CADRE drives reports one, and `PlanEntry` requires the
/// field because ACP does.
#[must_use]
pub fn plan_entries(
    items: &[Value],
    content_key: &str,
    status_of: StatusMap,
) -> Option<Vec<Value>> {
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        // The one rejecting condition. Not `filter_map`: skipping the item here is what produced a
        // truncated replacement, and a replacement missing a step is a claim that it was dropped.
        let content = item.get(content_key)?.as_str()?;
        let status = item
            .get("status")
            .and_then(Value::as_str)
            .map_or("pending", status_of);
        out.push(json!({ "content": content, "priority": "medium", "status": status }));
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_empty_list_is_a_cleared_plan_and_not_a_refusal() {
        assert_eq!(plan_entries(&[], "step", camel_case_status), Some(vec![]));
    }

    /// The finding this module was extracted for: two good steps beside one malformed one used to
    /// emit a two-step plan, which tells a reader the third was abandoned.
    #[test]
    fn one_malformed_item_rejects_the_whole_list_rather_than_shortening_it() {
        let items = vec![
            json!({ "step": "first", "status": "completed" }),
            json!({ "status": "pending" }), // no text: nothing to draw, and no honest default
            json!({ "step": "third", "status": "pending" }),
        ];
        assert_eq!(plan_entries(&items, "step", camel_case_status), None);

        let not_a_string = vec![json!({ "step": 7, "status": "pending" })];
        assert_eq!(plan_entries(&not_a_string, "step", camel_case_status), None);
    }

    /// A status, by contrast, has a truthful default — so one missing or unknown costs one entry's
    /// precision rather than the whole checklist.
    #[test]
    fn an_absent_or_unknown_status_degrades_to_pending_without_rejecting_the_list() {
        let items = vec![
            json!({ "step": "no status at all" }),
            json!({ "step": "novel status", "status": "deferred_until_tuesday" }),
        ];
        assert_eq!(
            plan_entries(&items, "step", camel_case_status),
            Some(vec![
                json!({ "content": "no status at all", "priority": "medium", "status": "pending" }),
                json!({ "content": "novel status", "priority": "medium", "status": "pending" }),
            ])
        );
    }

    #[test]
    fn the_two_vendors_spell_in_progress_differently_and_only_their_own_spelling_counts() {
        assert_eq!(camel_case_status("inProgress"), "in_progress");
        assert_eq!(
            camel_case_status("in_progress"),
            "pending",
            "codex never sends snake_case"
        );
        assert_eq!(snake_case_status("in_progress"), "in_progress");
        assert_eq!(
            snake_case_status("inProgress"),
            "pending",
            "TodoWrite never sends camelCase"
        );
    }

    #[test]
    fn the_content_key_differs_by_vendor() {
        let todo = vec![json!({ "content": "from TodoWrite", "status": "in_progress" })];
        assert_eq!(
            plan_entries(&todo, "content", snake_case_status),
            Some(vec![json!({
                "content": "from TodoWrite", "priority": "medium", "status": "in_progress"
            })])
        );
        // …and the wrong key makes every item unreadable, which is a rejection, not an empty plan.
        assert_eq!(plan_entries(&todo, "step", snake_case_status), None);
    }

    #[test]
    fn maps_antigravity_update_steps_statuses_to_cadre_plan_entries() {
        let steps = vec![
            json!({ "title": "Inspect", "status": "done" }),
            json!({ "title": "Fix", "status": "in_progress" }),
            json!({ "title": "Verify", "status": "pending" }),
            json!({ "title": "Skipped", "status": "skipped" }),
        ];
        assert_eq!(
            plan_entries(&steps, "title", agy_step_status),
            Some(vec![
                json!({ "content": "Inspect", "priority": "medium", "status": "completed" }),
                json!({ "content": "Fix", "priority": "medium", "status": "in_progress" }),
                json!({ "content": "Verify", "priority": "medium", "status": "pending" }),
                json!({ "content": "Skipped", "priority": "medium", "status": "pending" }),
            ])
        );
    }
}
