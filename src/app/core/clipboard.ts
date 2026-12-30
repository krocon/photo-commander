/**
 * Copies `text`; `false` = it did not work. The clipboard API exists in a secure context only
 * (desktop app, HTTPS, localhost) – not at `http://<address of the NAS>:8080`; there the old way
 * over a selected text field still works.
 */
export async function copyText(text: string, doc: Document = document): Promise<boolean> {
  try {
    await doc.defaultView!.navigator.clipboard.writeText(text);
    return true;
  } catch {
    return copyBySelection(text, doc);
  }
}

function copyBySelection(text: string, doc: Document): boolean {
  const focused = doc.activeElement;
  const field = doc.createElement('textarea');
  field.value = text;
  field.readOnly = true;
  field.style.cssText = 'position:fixed;top:0;opacity:0';
  doc.body.append(field);
  field.select();
  let done = false;
  try {
    done = doc.execCommand('copy');
  } catch {
    // not supported here either
  }
  field.remove();
  if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
  return done;
}
