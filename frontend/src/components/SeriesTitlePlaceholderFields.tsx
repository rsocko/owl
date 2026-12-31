import { Fragment } from 'react';
import type { DocumentExpectation } from '../lib/documentSources';

type TitleConvention = NonNullable<DocumentExpectation['title_convention']>;

export default function SeriesTitlePlaceholderFields({ tagBindings = [] }: { tagBindings?: NonNullable<TitleConvention['tag_bindings']> }) {
  return <dl>
    <dt><code>{'{period}'}</code></dt><dd>Confirmed covered period in title review.</dd>
    <dt><code>{'{series}'}</code></dt><dd>Series name in title review.</dd>
    <dt><code>{'{correspondent}'}</code></dt><dd>Paperless correspondent name.</dd>
    <dt><code>{'{kind}'}</code></dt><dd>OWL document kind, not necessarily the Paperless document type.</dd>
    <dt><code>{'{document_type}'}</code></dt><dd>Paperless document type name.</dd>
    <dt><code>{'{document_date}'}</code></dt><dd>Paperless document date.</dd>
    <dt><code>{'{subject}'}</code></dt><dd>The single matching tag in the schedule's any-of metadata policy.</dd>
    <dt><code>{'{custom_invoice}'}</code></dt><dd>A configured Paperless custom field.</dd>
    <dt><code>{'{custom_invoice| - %s}'}</code></dt><dd>Optional value with punctuation; omitted when missing.</dd>
    {tagBindings.map((binding, bindingIndex) => <Fragment key={bindingIndex}>
      <dt><code>{`{tag_${binding.name || 'name'}}`}</code></dt><dd>{binding.parent || 'Choose a parent'} · {binding.mode === 'leaf' ? 'leaf name' : 'full tag path'}</dd>
    </Fragment>)}
  </dl>;
}
