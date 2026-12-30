# Paperless imports

Open **Browse > Imports** to search and filter failed or cancelled Paperless
tasks of any type, including imports and cleared tasks. Select a row to see each
attempt's full Paperless task record. **Needs Review > Imports** contains open items;
viewing a document does not dismiss an item. Use **Review later**, **Dismiss**,
or restore a matching document from Trash. Reopening affects OWL only.
Review later returns the item to pending after seven days by default, even if
Paperless is unavailable. The Imports review filter defaults to priority:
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
`status` (`open`, `pending`, `deferred`, `resolved`, or `dismissed`), `kind` (`trashed`,
`duplicate`, `failure`, or `revoked`), `source` (exact Paperless trigger
source), and `search`; pagination uses `limit` (1–200) and `offset`.
`open` includes pending and deferred. `trashed` selects duplicates whose last
observed document state is trash; `duplicate` excludes those items. Both retain
`kind: "duplicate"` in item responses.
`GET /api/imports/{id}` returns one item. Items include the complete v10 task
records, OWL status and history, acknowledgement state, duplicate document
ID/title, and its last observed `document_state` (`live`, `trash`, `missing`,
or `unknown`). A 404 is treated as unknown, not proof of permanent deletion.
`deleted_at` and `trash_delay` contain the observed deletion date and configured
retention days when available. `paperless_acknowledged` is true only if all grouped tasks are
acknowledged. `deferred_until` is the scheduled return time for deferred items.
Detail responses include a `trash_url` when a browser URL is
configured. Item `status` remains `open` or `resolved`; `triage_status`
distinguishes `pending`, `deferred`, and `resolved`. `owl_status` is the
underlying triage status, including `dismissed`. The status filter matches
that exact value, except `open` selects both pending and deferred. Unknown
document state means OWL could not establish the document's state.

`POST /api/imports/sync` refreshes the snapshot and returns `tasks`, `created`,
`last_synced_at`, and `available`. A failed task sync preserves the previous
snapshot and marks it unavailable. State is refreshed at each sync; it is not a
subscription to Paperless changes. A restore always rechecks state first.
`GET /api/imports/status` reports whether Paperless is configured, whether
the last sync succeeded, and the last successful sync time.

`POST /api/imports/{id}/dismiss` acknowledges all grouped tasks and resolves
the OWL item only after Paperless confirms acknowledgement.
`POST /api/imports/{id}/restore` restores a confirmed trashed document, then
acknowledges and resolves, including for previously resolved items. These are
separate Paperless operations: if restore succeeds but acknowledgement fails,
the document is restored and the OWL status remains unchanged. Sync, restore
and acknowledgement errors during restore include `error.details` with
`document_id`, `restore_attempted`, `restore_confirmed`,
`acknowledgement_attempted`, and `acknowledgement_confirmed`; false
confirmation means unconfirmed, not necessarily that Paperless did nothing.
`POST /api/imports/{id}/reopen` reopens a resolved OWL item or returns a
deferred item to pending, without changing Paperless acknowledgement. Reopen
returns 409 if another open duplicate group for the same document already exists.

Imports appear as real `paperless_import` items in `/api/triage/queue` and
`/api/triage/stats`; their IDs are the import IDs. Triage dismiss and undo
dispatch to the import actions. Import-only bulk dismiss returns `affected`
and an `errors` array for individual failures. With `payload.routine_only: true`,
each item is rechecked and dismissed only if its matched document is still
confirmed live. Generic resolve is not supported for imports. Existing triage
defer is supported. Triage metadata includes
`latest_filename`, `latest_task_id`, `task_count`, `outcome`, `summary`,
`duplicate_of`, `document_title`, and the last observed `document_state`.
The triage reason combines the latest filename and outcome.
