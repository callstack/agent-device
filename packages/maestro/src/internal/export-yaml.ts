import { stringify } from 'yaml';

export function stringifyMaestroYamlDocuments(documents: readonly unknown[]): string {
  // Block indentation and line folding can change spaces on otherwise blank lines.
  return documents
    .map((document) => stringify(document, { blockQuote: false, doubleQuotedAsJSON: true }))
    .join('---\n');
}
