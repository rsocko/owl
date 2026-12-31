# Paperless imports

Open **Browse > Imports** to search and filter failed or cancelled Paperless
tasks of any type, including imports and cleared tasks. Select a row to see each
attempt's full Paperless task record. The list defaults to newest attempt first;
choose **Sort by > Priority** to put items needing attention first, ordered by
Trash matches, other failures or cancellations, then routine duplicates.
Use **Status > Needs attention** to hide cleared history. **Needs Review > Imports** contains
unacknowledged items. Opening a document in OWL does not dismiss a notice;
opening it from a Paperless task can acknowledge it. Use **Dismiss** to
acknowledge a notice or restore a matching document from Trash. Both the Imports
list and review queue offer **Open document** for live matches and **Dismiss**
for notices needing attention. Dismissal is optimistic: the item leaves the
needs-attention list immediately and you can keep working or move to another
page while OWL finishes. A notification reports the result. If dismissal cannot
be confirmed, the item returns with an error; sync Paperless or refresh the
item's status before trying again. Closing or reloading the tab loses that
notification, so check the list afterwards.

OWL checks Paperless at startup and every five minutes, or when you use **Sync
Paperless** or **Refresh status**. An open Imports list rereads OWL's latest
results every minute and when the window regains focus. Paperless does
not support reopening an acknowledged notice. The Imports review filter defaults to priority:
Trash matches, other failures/cancellations, then routine duplicates.

When Paperless provides both the deletion date and its configured Trash delay,
OWL shows when a document becomes eligible for automatic removal. This is not a
guaranteed deletion time: Trash can also be emptied manually. If either value is
unavailable, OWL does not guess. An inaccessible or missing matching document
is shown as unknown because Paperless may hide documents from the account.

The Paperless account must have the necessary task and Trash permissions.
Remote actions require Paperless writes to be enabled in OWL. If a restore
succeeds but acknowledging the task fails, OWL reports the partial result;
refresh before trying again. A duplicate's incoming file may already have been
deleted according to the Paperless consumer configuration.

## API

OWL requires **Paperless-ngx 3.0 or later**, including its API v10 task
contract. OWL syncs all `failure` and `revoked` tasks visible to the configured
account at startup and every five minutes. The configured account must have permission to
view tasks, acknowledge them, and view and restore trash. Older Paperless task
responses are rejected rather than silently misinterpreted. The sync lock is
process-local; run a single OWL API worker.

`GET /api/imports` returns `items`, `total`, `limit`, `offset`, `available`,
`last_synced_at`, and `sources`, the distinct nonempty Paperless trigger sources
across the deployment before filters or pagination. Optional filters are
`status` (`open` or `resolved`), `kind` (`trashed`,
`duplicate`, `failure`, or `revoked`), `source` (exact Paperless trigger
source), `search`, and `sort` (`priority`, the API default, or `recent`).
Both sort modes use the most recent Paperless attempt as their date, with
missing dates last. Priority puts open items before resolved items, then orders
each status by Trash matches, other failures or cancellations, and duplicates.
Pagination uses `limit` (1–200) and `offset`.
`trashed` selects duplicates whose last
observed document state is trash; `duplicate` excludes those items. Both retain
`kind: "duplicate"` in item responses.
`GET /api/imports/{id}` returns one item. Items include the complete v10 task
records, OWL history, acknowledgement state, duplicate document
ID/title, and its last observed `document_state` (`live`, `trash`, `missing`,
or `unknown`). A 404 is treated as unknown, not proof of permanent deletion.
`deleted_at` and `trash_delay` contain the observed deletion date and configured
retention days when available. `paperless_acknowledged` is true only if all grouped tasks are
acknowledged. `unavailable_task_count` identifies cached tasks no longer returned
by Paperless; their acknowledgement state is last known, not necessarily current.
Detail responses include a `trash_url` when a browser URL is
configured. Item `status` is `open` if any grouped task is unacknowledged and
`resolved` when all are acknowledged. Legacy `pending` and `dismissed` filter
values map to `open` and `resolved`, respectively. Unknown
document state means OWL could not establish the document's state.

`POST /api/imports/sync` refreshes the snapshot and returns `tasks`, `created`,
`last_synced_at`, and `available`. A failed task sync preserves the previous
snapshot and marks it unavailable. State is refreshed at each sync; it is not a
subscription to Paperless changes. A restore always rechecks state first.
`GET /api/imports/status` reports whether Paperless is configured, whether
the last sync succeeded, and the last successful sync time.

`POST /api/imports/{id}/dismiss` acknowledges remaining unacknowledged grouped
tasks and updates their status after Paperless confirms acknowledgement. It
acts on the tasks from the last sync without syncing first; attempts that arrived
since then appear as a new item at the next sync.
`POST /api/imports/{id}/restore` restores a confirmed trashed document, then
acknowledges any remaining tasks, including for previously cleared items. These are
separate Paperless operations: if restore succeeds but acknowledgement fails,
the document is restored and the OWL status remains unchanged. Sync, restore
and acknowledgement errors during restore include `error.details` with
`document_id`, `restore_attempted`, `restore_confirmed`,
`acknowledgement_attempted`, and `acknowledgement_confirmed`; false
confirmation means unconfirmed, not necessarily that Paperless did nothing.
`POST /api/imports/{id}/reopen` returns 409 because Paperless does not support
reopening acknowledged tasks. If task records disappear from Paperless,
their last known state remains visible; dismissal and restoration that require
acknowledgement are blocked until all task records are visible again.

Imports appear as real `paperless_import` items in `/api/triage/queue` and
`/api/triage/stats`; their IDs are the import IDs. Triage dismiss
dispatches to the import action. Import-only bulk dismiss returns `affected`
and an `errors` array for individual failures. With `payload.routine_only: true`,
each item is rechecked and dismissed only if its matched document is still
confirmed live. Generic resolve, defer, and undo are not supported for Paperless
tasks. Existing deferred items return to their last known Paperless status.
Triage metadata includes
`latest_filename`, `latest_task_id`, `task_count`, `outcome`, `summary`,
`duplicate_of`, `document_title`, and the last observed `document_state`.
The triage reason combines the latest filename and outcome.
