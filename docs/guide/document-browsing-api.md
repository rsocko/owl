# Documents and Views browsing API

Grid and List layouts support selecting individual documents or the current
page. Selection is preserved when switching between those layouts, but cleared
when the page or filters change or Split layout opens. Selected documents can
be added or removed by clicking their thumbnails while any selection is active;
when nothing is selected, thumbnails open documents. Document titles always
open documents. Ctrl-click (Command-click on macOS) a thumbnail to toggle a
document without opening it. Shift-click a checkbox or thumbnail to select or
deselect the visible range from the last individually selected document;
collapsed groups and other pages are excluded. Selected documents can
be assigned to an existing series for their shared correspondent, analyzed by
OWL, or edited in Paperless: set or clear correspondent, document type, or
storage path, add or remove a tag, or set or remove an editable custom field.
Use **Compare selected** with at least two documents to open the shared
side-by-side comparison. When more are selected, choose which two to display
in the comparison; the selection is not changed.
The comparison honors the existing auto-analyze setting, which can run AI
analysis when it opens or when the displayed pair changes.
Paperless tag hierarchy rules apply: removing a tag also removes descendants.
OWL-managed read-only fields remain protected. Document-link fields cannot be
edited in bulk because Paperless also changes reciprocal links and older
Paperless versions do not validate permissions for those changes; edit them
individually instead. Bulk reprocessing and deletion are not offered here.

Paperless bulk edits require OWL's Paperless write setting and appropriate
Paperless permissions. For asynchronous edits, the browser reports the task ID
and waits for the result; older Paperless releases complete edits synchronously.
The results refresh on success. A pending task or an unconfirmed submission is
remembered in the current browser tab. If a submission cannot be confirmed,
check the documents and Paperless tasks before attempting it again.

Bulk operations also show an app-wide notice with their status and a link back
to the relevant workflow. Paperless tasks show indeterminate progress because
their status does not include a completion count; status checking pauses when
you leave Documents & Views and resumes when you return in the same tab.
Document analysis and correspondent bulk edits show counts as items finish.
Check image analysis cancels unfinished work when leaving the page; saved
suggestions remain available on the affected documents. Notices do not make
browser-side work durable across a tab close or reload.

In Documents & Views, the optional Split layout keeps an Actions-style document
queue beside the selected document's preview and details. The saved-view rail
collapses when Split is opened and can be expanded again. The queue includes
thumbnails, document information, and search, filter, and sort controls; search
is submitted explicitly. Split opens the first matching document automatically
and prompts before discarding unsaved edits when changing documents, filters,
pages, or layouts.
The results show the total document count and page count. Previous and next
document controls follow the current filtered order across pages in both
standalone and Split detail views. They are disabled while changes are unsaved
or a document operation is in progress.
The Details editor's save split button also offers **Save & next**, which saves
before following that same filtered order. The last selected save action is
the main button for the browser session. If no next document is available, the
main button saves in place. Save errors and warnings remain visible instead of
automatically leaving the document.

These endpoints are separate from the existing `GET /api/document-views`
configured launcher, which remains unchanged. They use the configured Paperless
account and its permissions; they do not use the launcher's allowlist.

* `GET /api/document-views/browse/catalog` returns
  `{"views":[{"id":7,"name":"Inbox","show_on_dashboard":true,"show_in_sidebar":false}],"correspondents":[{"id":1,"name":"Example"}],"document_types":[],"tags":[]}`.
  Lists include every accessible page. Visibility comes from saved-view flags on
  older Paperless releases or the account's UI settings on newer releases.
  Visibility is `null` when UI settings are unavailable or invalid; it does not
  prevent the catalog from being returned.
* `GET /api/document-views/browse/storage-paths` returns accessible Paperless
  storage paths as a list of IDs and names.
* `GET /api/document-views/browse/bulk-custom-fields` returns field definitions,
  editable status and select options for the configured Paperless account.
* `GET` and `PUT /api/document-views/browse/field-settings` read and save
  browse-field selections and detail groups. Document-type browse selections
  are defaults; a saved-view selection replaces them for every document in
  that view. Those browse fields are shared by Grid, List and Split. Detail
  groups are configured separately for all document types by default, with
  optional per-type overrides. In the editable detail form, visible groups
  contain their configured fields even when empty. Populated fields outside
  visible groups, including hidden-group fields, appear in “Other fields”;
  empty fields can be added there. OWL-managed fields remain read-only.
  Changing the layout never changes Paperless values.
* `POST /api/document-views/browse/bulk-edit` accepts 1–100 distinct document
  IDs, a `method` (`set_correspondent`, `set_document_type`,
  `set_storage_path`, `add_tag`, `remove_tag`, `set_custom_field`, or
  `remove_custom_field`), and a `value` (positive ID, or null to clear a
  correspondent, type, or storage path). Setting a custom field also requires
  `custom_value`; Account Identifier requires `identifier_class`. Definitions
  and value types are checked before submission. It returns 202 with
  `{"task_id":"..."}` for a queued task or `{"status":"completed"}` for a
  synchronous success. Writes are not automatically retried; a
  `paperless_write_unconfirmed` error means the operation may have been submitted.
* `GET /api/document-views/browse/bulk-edit/task?task_id=...` returns
  `pending`, `success`, `failure`, or `revoked` for the exact Paperless task.
* `GET /api/document-views/browse/documents` accepts optional positive
  `saved_view`, `correspondent`, `document_type`, and `tag` IDs; `search`
  uses Paperless's server-side `query` syntax; `ordering` is `created`, `added`,
  or `title`, optionally prefixed by `+` for ascending or `-` for descending.
  When omitted, Paperless chooses its default ordering. `page` defaults to 1 and
  `page_size` defaults to 25 (range 1–100). The response is
  `{"results":[{"id":123,"title":"Invoice","created":"2026-01-01","added":"2026-01-02","correspondent":1,"document_type":2,"tags":[3],"display_fields":[{"label":"Due date","value":"2026-02-01"}],"detail_fields_configured":true,"detail_fields":[{"field_id":8,"label":"Account number","value":"4821","group_id":"account","group_name":"Account"}]}],"count":123,"next_page":2,"custom_fields_available":true}`.
  `display_fields` contains the selected browse fields in configured order.
  When a detail layout is configured, `detail_fields` contains supported
  custom-field values with their group IDs and labels; fields not assigned to a
  group use “Other fields”; fields assigned to hidden groups are omitted from
  this browse projection. The editable detail form uses the full document
  metadata instead. Select values use their option labels, document
  links are represented by document IDs, and values longer than 2,000 characters
  are excluded. Unrelated OCR content is excluded. When field metadata is
  unavailable, `custom_fields_available` is false. Use
  `include_custom_fields=false` to skip this projection; its status is then null.
  `next_page` is null on the last page. An out-of-range Paperless page is 404.
* `POST /api/document-views/browse/indicators` accepts up to 100 positive
  IDs as `{"document_ids":[123]}` and returns `{"needs_attention":[123]}` for
  documents with an unsuperseded, ready OWL action in pending or acknowledged
  status. These indicators are OWL state, not Paperless tags.
* `GET /api/document-views/browse/groups` returns
  `{"groups":[{"id":"review","name":"Review","view_ids":[7,42]}]}`.
  `PUT` accepts and returns the same shape, atomically replacing the entire
  ordered list. It defaults to `{"groups":[]}`. IDs are caller-supplied,
  group IDs and view IDs within a group must be unique, and view IDs may appear
  in multiple groups. Membership may reference deleted or inaccessible views so
  it survives Paperless changes. Groups are OWL-owned shared settings stored in
  the triage database, not Paperless settings or per-user data.

Saved views translate supported Paperless rules using OWL's existing
translator; an explicit empty `filter_rules` list means no constraints, while a
missing/malformed rule list or unsupported rule returns 422. Temporary filters
are ANDed with saved rules. An existing exact correspondent or type must match;
an existing correspondent set must contain the selection; null-only constraints,
excluded tags, and untagged-only constraints conflict with a corresponding
refinement. Required tags are combined. An existing saved advanced query permits
only an identical `search`, not a second different query. Opaque search and
custom-field expressions are not inspected for logical contradictions; Paperless
evaluates them in conjunction with the other filters.

The saved sort is preserved when no temporary `ordering` is supplied. Without an
override, only created, added, and title saved sorts are supported; a supported
temporary override may replace an unsupported saved sort. Conflicts and
unsupported rules/sorts return 422 with
`error.code = "saved_view_unsupported"`; no approximation is attempted.
Due-date ordering is not supported. Current Paperless main implements date
custom-field sorting, but OWL cannot verify that an arbitrary deployed
Paperless version honors it, including with search and pagination; some
versions may silently ignore an unrecognized ordering. A missing, ambiguous or
incompatible `DOCUMENT_DUE_DATE` field also cannot faithfully define a global
sort. Requests for `due`, `+due`, or `-due` return 422 with
`error.code = "due_ordering_unavailable"`. Failed or malformed upstream
responses return an error rather than an empty success.
All browsing errors use `{"error":{"code":"...","message":"..."}}`.

## Saving refinements

* `POST /api/document-views/browse/views/preview` takes
  `{"saved_view":7,"search":"invoice","correspondent":1,"document_type":2,"tag":3,"ordering":"-created"}`
  (all fields optional). It returns
  `{"source_id":7,"revision":"<opaque revision>","can_update":true,"writes_enabled":true,"filter_rules":[{"rule_type":6,"value":"3"}],"sort_field":"created","sort_reverse":true}`.
  `can_update` is Paperless's object permission, or null if unavailable;
  `writes_enabled` is OWL's independent write switch. Without a saved view,
  `source_id`, `revision`, and `can_update` are null and ordering is required.
* `POST /api/document-views/browse/views` takes the same fields plus `name` and,
  when `saved_view` is set, the preview's `expected_revision`. It creates a new
  Paperless view and returns 201 with
  `{"id":8,"name":"Invoices","revision":"<opaque revision>","can_update":true,"filter_rules":[],"sort_field":"created","sort_reverse":true}`.
  A copied view uses the Paperless account's default ownership/permissions and
  display settings, not the source's sharing, ownership, or display settings.
* `PUT /api/document-views/browse/views/{id}` accepts refinements and the
  required `expected_revision` from a preview for that ID, but not `saved_view`
  or `name`. It returns the same shape as create. Existing names, owner,
  permissions, and display configuration are not sent in the Paperless PATCH.

Preview and save reject conflicting or unsupported rules and unknown rule
shapes, rather than dropping them. The original filter rules are preserved in
order; representable additions are appended. Search expressions longer than 255
characters can be browsed but cannot be saved as a Paperless rule. Saved-view
sort/refinement restrictions above also apply. Paperless enforces account-level
create and object-level change permissions; updates additionally require an
explicit `user_can_change=true`. Disabled OWL writes return
`paperless_writes_disabled`. Paperless permission failures are surfaced.

Each save re-reads the source immediately before writing and returns 409
`saved_view_changed` on a revision mismatch. Paperless's saved-view API does
not offer an atomic revision precondition, so a change between the read and
PATCH can still be lost; the revision is a best-effort comparison, not a lock.
Writes are never automatically retried. A `paperless_write_unconfirmed` error
means the mutation might have succeeded: check Paperless before retrying,
especially for creation.

Paperless's [document sort fields](https://github.com/paperless-ngx/paperless-ngx/blob/main/src-ui/src/app/data/document.ts)
and [pagination implementation](https://github.com/paperless-ngx/paperless-ngx/blob/main/src/paperless/views.py)
define the supported ordering names and page-number semantics.
The [saved-view serializer](https://github.com/paperless-ngx/paperless-ngx/blob/main/src/documents/serialisers.py)
replaces rules when supplied on update; Paperless's
[saved-view endpoint](https://github.com/paperless-ngx/paperless-ngx/blob/main/src/documents/views.py)
applies object permissions.
