/**
 * Lets the browser save what `url` answers – the server sends a photo with
 * `Content-Disposition: attachment`. A link with `download` never leaves the app, also not when
 * the server answers with an error. The element exists only for the click.
 */
export function startDownload(doc: Document, url: string): void {
  click(doc, url, '');
}

/** Lets the browser save a text the page made itself. */
export function downloadText(doc: Document, fileName: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  click(doc, url, fileName);
  // the browser reads it after the click
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function click(doc: Document, url: string, fileName: string): void {
  const link = doc.createElement('a');
  link.href = url;
  link.download = fileName;
  link.hidden = true;
  doc.body.append(link);
  link.click();
  link.remove();
}
