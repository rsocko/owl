# Documents and Views browsing API

These endpoints are separate from the existing `GET /api/document-views`
configured launcher, which remains unchanged. They use the configured Paperless
account and its permissions; they do not use the launcher's allowlist.

* `GET /api/document-views/browse/catalog` returns
  `{"views":[{"id":7,"name":"Inbox","show_on_dashboard":true,"show_in_sidebar":false}],"correspondents":[{"id":1,"name":"Example"}],"document_types":[],"tags":[]}`.
  Lists include every accessible page. Visibility comes from saved-view flags on
  older Paperless releases or the account's UI settings on newer releases.
  Visibility is `null` when UI settings are unavailable or invalid; it does not
  prevent the catalog from being returned.
* `GET /api/document-views/browse/documents` accepts optional positive
  `saved_view`, `correspondent`, `document_type`, and `tag` IDs; `search`
  uses Paperless's server-side `query` syntax; `ordering` is `created`, `added`,
  or `title`, optionally prefixed by `+` for ascending or `-` for descending.
  When omitted, Paperless chooses its default ordering. `page` defaults to 1 and
  `page_size` defaults to 25 (range 1–100). The response is
  `{"results":[{"id":123,"title":"Invoice","created":"2026-01-01","added":"2026-01-02","correspondent":1,"document_type":2,"tags":[3]}],"count":123,"next_page":2}`;
  only `id`, `title`, `created`, `added`, `correspondent`, `document_type`,
  and `tags` are returned (where present); OCR content is excluded.
  `next_page` is null on the last page. An out-of-range Paperless page is 404.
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
Due-date ordering is
not supported: Paperless has no universal document due-date field, and a
deployment-specific custom field would not be equivalent. Failed or malformed
upstream responses return an error rather than an empty success.
All browsing errors use `{"error":{"code":"...","message":"..."}}`.

Paperless's [document sort fields](https://github.com/paperless-ngx/paperless-ngx/blob/main/src-ui/src/app/data/document.ts)
and [pagination implementation](https://github.com/paperless-ngx/paperless-ngx/blob/main/src/paperless/views.py)
define the supported ordering names and page-number semantics.
