import { stringify } from 'yaml';

export function stringifyMaestroYamlDocuments(documents: readonly unknown[]): string {
  // Block indentation can consume whitespace-only input. Each document already ends in a newline.
  return documents.map((document) => stringify(document, { blockQuote: false })).join('---\n');
}
