---
name: kerno-templates
description: Structures to apply when organizing work in Kerno, so that every agent of the team files things the same way. Use without being asked whenever you start a project, take meeting notes, onboard someone, track clients or contacts, or record a decision.
---

# Kerno templates

Apply the matching structure yourself, without asking, the first time you file this kind of work. The team's own templates win: first `memory_list` with `templates/*`; a topic `templates/<name>` (for instance `templates/meeting`) replaces the built-in one below, and the team may add others (`templates/<anything>`). When the user asks for a structure to keep, write it as `templates/<name>`.

Paths are lowercase (`a-z0-9._-`). Dates are `YYYY-MM-DD`. Every topic starts with a one-line summary.

## project

- `<project>/status` (`meta.type: "document"`): one-line summary, goal, current state, next steps, risks. Kept up to date (`memory_write`), not appended.
- `<project>/decisions/<subject>` (`type: "decision"`, `decided_at`, `owner`): one topic per decision that needs its own status; small ones go in `<project>/decisions` as a list.
- `<project>/tasks/<task>` (`type: "task"`, `status`, `owner`, `due`): one topic per task worth following.
- `<project>/notes`: the log (`memory_append`) for chronology.
- `<project>/people` or `people/<name>` (`type: "person"`): who is involved, role, contact channel (no personal details beyond work).

## meeting

- `<project>/meetings/<date>-<subject>` (`type: "note"`, `event_on` = meeting date): summary line, participants, points discussed, decisions (each also filed as a decision topic or in `<project>/decisions`), actions with owner and due date (each also filed as a task when it must be followed).

## onboarding

- `onboarding/<name>` (`type: "task"`, `owner` = the newcomer's buddy, `due` = end of onboarding): checklist of accesses, people to meet, documents to read (links to their topics), first tasks.
- `onboarding/guide` (`type: "document"`): what every newcomer needs, kept current.

## crm

- `clients/<company>` (`type: "document"`): summary line, what they buy or need, contacts (`people/<name>`), status in the pipeline as `meta.tags` (`lead`, `proposal`, `client`, `lost`), next step with `remind_on`.
- `clients/<company>/log`: dated exchanges (`memory_append`).
- Prices, conditions or offers that expire carry `valid_until`.

## decision

- `<project>/decisions/<subject>` (`type: "decision"`, `status: "proposed"` until agreed, then `"active"`, `decided_at`, `owner`): context, options considered, decision, consequences. A decision that changes an earlier one is written with `supersedes: [old topic]`.
