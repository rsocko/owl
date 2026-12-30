# Paperless import attention

Status: implemented for Paperless-ngx 3.0+ (API v10). Mockup: `mockups/imports/index.html`.

## Problem

Paperless-ngx (verified against v3.6.3 source) records duplicate and failed
imports as tasks, but its Tasks page is easy to lose them in:

- "Open Document" in the list also dismisses the notice; "Open" in the expanded
  view does not.
- A duplicate of a trashed document is not labelled in the UI, and opening it
  returns 404.
- The trashed document is purged after `PAPERLESS_EMPTY_TRASH_DELAY` (default 30
  days). With `PAPERLESS_CONSUMER_DELETE_DUPLICATES` the incoming file is also
  gone.

## Placement

- **Needs Review**, type **Imports** (`paperless_import`): all visible Paperless
  tasks with `failure` or `revoked` status, including non-import tasks.
- **Browse > Imports** (`/imports`): full history, including resolved items,
  searchable and filterable by what happened, source and Paperless status.

Product decision: raise every needs-attention task, not only the risky ones. To
keep routine duplicates from crowding the queue, items are grouped, filterable
and bulk-dismissable.

## Drill-through

Every row in Browse > Imports opens a detail view, resolved ones included. The
Needs Review detail shows the same information.

- A "What Paperless reported" section is always shown, never gated on message
  length: a plain-language summary, task id, received time, source, file type,
  whether it is cleared in Paperless, and the full task record.
- For duplicates, Paperless 3.6.3 stores only `duplicate_of` and
  `duplicate_in_trash`, so OWL writes the sentence and looks up the matched
  document's title. Failures show `error_message` in full.
- Cleared items drop Dismiss. Open document or Restore remain where they still
  apply. Paperless does not expose a way to reopen an acknowledged task.
- Acknowledging only hides a task in the Paperless UI; the API still returns it.

## Rules

| Rule | Behaviour |
| --- | --- |
| Grouping | Open duplicate attempts for one matched document are one item. Failures and cancellations are one item per task. |
| Order | Trashed matches first, then failures, then duplicates. |
| Viewing | Opening a document never dismisses anything. |
| Dismiss | Acknowledges remaining grouped tasks in Paperless. If Paperless rejects it, the item stays open with the error. |
| Cleared in Paperless | Synchronization removes the item from Needs Review when all grouped tasks are acknowledged. |
| Restore | Manual only. Restore the document and acknowledge any remaining grouped tasks. |
| Restored elsewhere | Re-label as a routine duplicate of a live document. |
| Not found or inaccessible | Item stays open, Restore is removed, and OWL does not infer permanent deletion. |
| New attempt after resolution | Creates a new open item. |
| Newly observed task | Only unacknowledged tasks enter Needs Review. Already acknowledged tasks go to history. |
| Paperless unreachable | Show last synced data with its time; disable Restore and Dismiss. |
| Task no longer returned | Show last known status; block actions requiring acknowledgement until all tasks are visible again. |

Trash state is refreshed during sync and again before restore. The task's
`duplicate_in_trash` value is a snapshot from consume time. Sync runs on startup
and every five minutes; cached state can therefore lag behind Paperless.

## Data

| Need | Paperless API (`Accept: application/json; version=10`) |
| --- | --- |
| Tasks | `GET /api/tasks/?status=failure` and `status=revoked` |
| Acknowledge | `POST /api/tasks/acknowledge/` `{"tasks": [ids]}` |
| Trash | `GET /api/trash/` |
| Restore | `POST /api/trash/` `{"documents": [id], "action": "restore"}` |
| Trash retention | `GET /api/ui_settings/` returns `settings.trash_delay`; Trash documents provide `deleted_at` |

The matched document is `result_data.duplicate_of`. OWL keeps its own copy of
each task, keyed by Paperless task id.

## Deployment checks

- Paperless-ngx 3.0 or newer (API v9 returns a different task shape).
- The OWL token can see the tasks (non-staff users see only their own and
  unowned tasks), acknowledge them, and restore from Trash.
- The sync lock is process-local; use a single OWL API worker.
