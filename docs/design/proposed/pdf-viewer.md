---
title: "PDF Viewer"
---

# PDF Viewer

*Status: Partly implemented. Preview caching, the opt-in OWL viewer
([#927](https://github.com/rsocko/owl/issues/927)), and synchronized comparison
scrolling are built; streaming and search/evidence highlights are not.*

Relates to [#714](https://github.com/rsocko/owl/issues/714) (synchronized
scrolling), [#637](https://github.com/rsocko/owl/issues/637) (richer preview),
[#535](https://github.com/rsocko/owl/issues/535) (document investigations),
[#397](https://github.com/rsocko/owl/issues/397) (payment evidence) and
[#853](https://github.com/rsocko/owl/issues/853) (page editing handoff).

Work items: [#926](https://github.com/rsocko/owl/issues/926) (streaming and
private caching), [#927](https://github.com/rsocko/owl/issues/927) (shared
component and OWL viewer) and
[#928](https://github.com/rsocko/owl/issues/928) (search and evidence
highlights).

## Recommendation

**Support both viewers behind one component.**

- **Browser viewer stays the default** for plain reading. It is mature and adds
  no JavaScript.
- **OWL viewer (PDF.js) is opt-in**, and is offered wherever a feature needs
  control of the page: synchronized comparison, search hits and AI evidence
  highlights.
- **Never override the user's choice silently.** If a browser-viewer user turns
  on a feature that needs the OWL viewer, say so and switch that view only.
- **Stream previews regardless of viewer.** This is independent work.
- **Do not edit PDFs in OWL.** Hand off to Paperless.

| Option | Assessment |
|---|---|
| Browser only (today) | No work, but OWL cannot read scroll position, draw highlights or drive search. Blocks #714. |
| PDF.js only | One code path, but OWL would have to rebuild search, print, download and accessibility behavior that browsers provide. |
| **Both** | Keeps today's experience and adds control where it matters. Costs a second path to test. |

To keep that cost low, the two viewers share loading, error and source-recovery
states, and the OWL viewer starts with a small toolbar.

## Analysis of Paperless-ngx

Reviewed at v3.6.3.

Paperless does not have its own rendering engine. It has its own Angular viewer
component around Mozilla's [PDF.js](https://github.com/mozilla/pdf.js)
(`pdfjs-dist`). It replaced the `ng2-pdf-viewer` wrapper in
[paperless-ngx#12043](https://github.com/paperless-ngx/paperless-ngx/pull/12043).
A user setting switches the document page back to the browser viewer (an
`<object>` element). PDF.js is the default there.

### Browser viewer and PDF.js compared

| Area | Browser viewer | PDF.js viewer |
|---|---|---|
| Control (page, zoom, search, overlays, scroll events) | Very limited; a few URL fragments such as `#page=` | Full |
| Consistency | Varies (Chromium uses PDFium, Firefox uses PDF.js) | Same renderer everywhere it is supported |
| Built-in features | Mature search, print, download, accessibility | Only what the app builds |
| Mobile | Inline PDFs in an iframe are unreliable (Android Chrome does not render them; iOS Safari is limited) | Renders inline |
| Maintenance | Updated with the browser | Ship and update the library, worker, CMaps, fonts and WASM decoders |
| Security | Browser's responsibility | OWL must keep PDF.js current |
| Performance | No extra bundle | Extra JavaScript; can render visible pages only |

Neither is faster in every case. Canvas rendering costs memory per page
(see the [PDF.js FAQ](https://github.com/mozilla/pdf.js/wiki/Frequently-Asked-Questions)),
so large scanned documents need measurement. Paperless has had to fix missing
CMaps, missing WASM assets, form value display and page/zoom loops, which is a
fair sample of the maintenance cost.

## PDF.js feature inventory

"Possible" features are provided by the PDF.js library or demo viewer. Several
still need OWL to build the controls.

### Used by Paperless

| Feature | How Paperless uses it | OWL |
|---|---|---|
| Rendering in a web worker | Continuous and single-page viewers | First release |
| Zoom, fit modes, resize | Fit width, fit page, percentages | First release |
| Page number and navigation | "Page N of M" | First release |
| Rotation | View rotation; also in the PDF editor | First release |
| Text layer (select and copy) | Enabled for selectable documents | First release |
| Find and highlight all | Driven by the app's search query in the **hover preview**; the document page does not pass it | First release, on both |
| Internal and external links | External links open in a new tab with `noopener noreferrer nofollow` | First release, same policy |
| Filled form values | Annotation layer | First release |
| Password-protected files | Password prompt | First release |
| CMaps, ICC profiles, WASM decoders | Served as static assets (CJK text, JBIG2/JPEG 2000 scans) | First release |

### Not used by Paperless (on the document page)

| Feature | Possible use in OWL | Recommendation |
|---|---|---|
| Text coordinates (`getTextContent`) | Evidence anchors, comparison differences | **Add** with highlighting |
| Custom overlay layers (page viewport coordinates) | Amount/date highlights, region boxes (#134) | **Add** with highlighting |
| Page labels and document metadata | Show printed page numbers | Cheap; add if useful |
| Outline / bookmarks | Jump within long policies and statements | Later |
| Thumbnails | Page overview for long documents | Later; the demo viewer's sidebar is not part of the component library |
| Embedded attachments | E-invoices that carry data files | Later, on demand |
| Optional content layers | Rare in this corpus | Skip |
| Scroll and spread modes, hand tool, presentation mode | Little value here | Skip |
| Demo viewer application | A ready-made full UI | Skip; heavy and hard to style |
| Annotation editor (highlight, text, ink, stamp, signature) and `saveDocument` | Writes changes into the PDF | Skip; see [Editing](#editing) |
| XFA forms and embedded JavaScript | Active content | Keep disabled |

### Download, print and zoom

Printing and downloading are not automatic with a custom viewer, and neither
needs the browser viewer's own buttons. Paperless hides its Print menu item on
mobile and when the browser viewer is selected.

- **Download:** a toolbar link to the existing
  `/api/documents/{id}/download` endpoint, as several OWL previews already have.
- **Print:** open the preview in a new tab, which uses the browser viewer and its
  print command. Printing directly from a hidden frame is possible but less
  reliable across browsers and on mobile.
- **Zoom:** PDF.js supports user zoom and fit modes, and code can set the scale or
  scroll to a position on a page. Zooming to a passage or field needs its
  coordinates, from the text layer or stored OCR boxes.

### Maintenance and security

PDF.js is maintained by Mozilla, ships inside Firefox and has released about
monthly (v6.5.438 in November 2026). It has had high-severity advisories where a
malicious PDF could run script, including
[GHSA-hq66-cqwq-w95j](https://github.com/mozilla/pdf.js/security/advisories/GHSA-hq66-cqwq-w95j)
(fixed in 6.2.108). Pin a patched version, set `enableScripting` to `false` and
keep dependency alerts on.

## OWL today

- `DocumentPreviewPane.tsx` is the shared preview. It downloads the whole PDF
  into a `Blob`, so nothing appears until the download finishes, then shows it
  in either viewer. The side-by-side modal, source document evidence and the
  expanded inbox preview use it too.
- `GET /api/statements/documents/{id}/preview` buffers the whole file in OWL
  before responding. It and the thumbnail endpoint send
  `Cache-Control: private, no-cache` and pass Paperless revalidation through.
- `pdfjs-dist` is loaded only when the OWL viewer is shown.
- OCR Quality already renders page images with word boxes
  (`RegionOverlayViewer.tsx`), from a server-side download and parse.

## Design

### Component

`DocumentPreviewPane` owns loading, availability and source recovery, with two
renderers:

- Browser viewer: an iframe.
- `PdfJsRenderer`: `pdfjs-dist` with its viewer components (`PDFViewer`,
  `EventBus`, `PDFLinkService`, `PDFFindController`), loaded with a dynamic
  import so browser-viewer users do not download it. It has its own toolbar.

Use `pdfjs-dist` directly, as Paperless now does, rather than a React wrapper.

The comparison uses a renderer contract to read and set page-relative scroll
positions. Search and evidence highlights still need a contract for passing
terms and anchors to the renderer.

The PDF.js CMaps, fonts, ICC profiles and WASM decoders are copied to
`/assets/pdfjs/` by the Vite build. The API registers MIME types for `.mjs` and
`.wasm`.

### Preference

- **PDF viewer: Browser (default) | OWL viewer.**
- One server-wide setting under **Admin → PDF viewer**, so it applies to every
  device.
- A per-view toggle allows a temporary switch and is not saved.
- If PDF.js fails to load or render, fall back to the browser viewer and say so.
- Consider a per-device choice if mobile and desktop need different viewers.

## Streaming and partial loading

**Recommendation: stream wherever possible, and add partial loading only when
the source supports it.** These are different things.

| Step | What it gives | Feasible now |
|---|---|---|
| 1. Stream the preview through OWL instead of buffering it | Lower server memory, earlier first byte | Yes; `stream_document_download` is the pattern |
| 2. Stop fetching a `Blob` in the frontend; give the viewer the URL | The viewer can start while bytes arrive | Yes |
| 3. PDF.js renders visible pages only | Less CPU and canvas memory | Yes, with `PDFViewer` |
| 4. HTTP Range requests | Fetch only the pages being read | **Not expected from Paperless** |

Paperless serves previews with Django `FileResponse` (Django 5.2), which does
not implement Range. A reverse proxy could change that, so verify against the
running instance with `curl -H "Range: bytes=0-99"`. OWL cannot pass through a
capability the source lacks, and must not advertise `Accept-Ranges` if so.

Without Range, a viewer can show the first page early only if the file is
linearized ("fast web view"). OCRmyPDF linearizes larger output by default, so
many archive PDFs may already be; check a sample before relying on it.

If measurement shows large documents are still slow:

1. Propose Range support upstream in Paperless.
2. Only then consider a short-lived OWL file cache that serves ranges. It adds
   sensitive data at rest and needs expiry and invalidation rules.

Implementation notes:

- Check the upstream status before sending headers, so
  `paperless_document_unavailable` still reaches the UI.
- The browser iframe cannot report HTTP errors. Replace the `Blob` fetch with a
  lightweight availability check that does not download the file.
- Implemented: previews and thumbnails use `Cache-Control: private, no-cache`.
  OWL forwards `If-None-Match` and `If-Modified-Since` to Paperless and relays
  `ETag`, `Last-Modified` and `304`, so an unchanged file is not sent to the
  browser again and an edited one is picked up.

### Reverse proxy compression

Traefik compresses previews (br or gzip) and drops `Content-Length`, so a viewer
cannot show a loading percentage. In a sample of 26 previews this saved 1.9% of
bytes overall, and 30-57% on several small text PDFs. It is left on. Revisit if
a loading percentage or Range support is wanted:
[#932](https://github.com/rsocko/owl/issues/932).

## Synchronized scrolling (#714)

This open item is the clearest reason for the OWL viewer: the parent page cannot
read or set scroll position inside the browser viewer.

- Sync is on by default, uses the OWL viewer in both panes, and remembers the
  toggle in the browser. Disabling sync leaves the OWL viewers in place so the
  documents can be independently scrolled and then realigned.
- Sync uses page number and position within the page, not raw pixels.
- When one document has fewer pages, it stops at its end while the longer one
  can continue. Re-enabling sync aligns to the last pane scrolled.
- Difference highlighting can follow, using text-layer coordinates. It is weak
  for separate scans and pages without text, and no highlights must not be read
  as "identical".

#714 also mentions the existing page-image endpoint. PDF.js is preferred because
it keeps text selection and search and does not need a server render per page.

## Search benefits

- Open a result on the first matching page with terms highlighted, as the
  Paperless hover preview does.
- Step through matches.
- Show the same highlights in a hover or side preview.

Limits: pass plain terms, not Paperless query syntax. PDF.js searches the PDF
text layer, which can differ from the Paperless `content` used for search
(edits, newer OCR, stemming, metadata-only hits). When nothing matches, say the
text was not located on a page.

## AI feature benefits

| Feature | What the viewer adds |
|---|---|
| Document investigations (#535) | Click a cited excerpt to open its page and highlight it |
| Payment evidence (#397) | Show where an amount, date or reference appears |
| Covered-date and similar extractions | Highlight the quoted evidence text for review |
| Comparison (#714, #757) | Show differences beside both documents |
| Stored AI findings (#758) | A durable location to return to |
| OCR review (#134, #135) | A shared page-coordinate model with region boxes |

Rules:

- Store an **anchor**, not only a page number: document ID, file checksum or
  version, exact quote with some surrounding text, and optionally page and
  normalized rectangles. Capture this as part of #758 early, even before the
  viewer can use it.
- Derive page references on the server from per-page text where possible. The
  viewer displays them; it should not be their only source.
- Highlight only what can be located. #535 already requires that page references
  and highlights are shown only when reliably mapped.
- A highlight shows where text is, not that a claim is correct.
- The viewer does not decide what is sent to a model. Existing consent rules and
  #757 still apply.

## Editing

OWL will not edit PDF pages. Paperless has a PDF editor (rotate, delete,
reorder, split, new version or new documents), but it is a dialog with no direct
link. OWL should link to the Paperless document page and handle stale or
replaced documents afterwards. See
[#853](https://github.com/rsocko/owl/issues/853).

## Phases

1. **Measure** with `tools/measure_preview.py` and the OWL HTTP metrics. Check
   Range and linearization. Record time to first page and
   memory for small, large, scanned, CJK and password-protected documents, on
   desktop and mobile.
2. **Stream** the preview. Useful on its own (private caching is already done).
3. **Shared component** with the preference and a basic OWL viewer. Browser
   remains the default.
4. **Synchronized comparison** (#714), implemented.
5. **Search and evidence highlights**, with stored anchors.

## Validation

- Both renderers show the same loading, unavailable and recovery states.
- Browser-viewer users do not download PDF.js.
- The PDF.js worker and assets load from the built app and container, with
  correct MIME types.
- Selection, find, zoom, keyboard use and screen reader behavior are checked in
  the OWL viewer.
- Sync scroll covers unequal page counts and page sizes without feedback loops.
- External links, XFA and embedded scripting follow the policy above.

## Open questions

- Should mobile default to the OWL viewer?
- Is one server-wide viewer setting enough, or is a per-device choice needed?
- Should OCR Quality later move from page images to the shared viewer?
