/**
 * Makes text safe to print on a terminal. Devices and servers send free text (failure reasons, feedback, labels), and a
 * terminal obeys control characters in it: an escape sequence can write the clipboard, retitle the window or rewrite
 * lines already on screen. Every C0 and C1 control character becomes `?`, and so does an ESC sequence's lead-in; line
 * breaks and tabs stay when `keepLayout` is set, which is for text that is already several lines. Printable Unicode is
 * kept.
 */
export function printable(text: string, keepLayout = false): string {
  // oxlint-disable-next-line no-control-regex
  return text.replace(keepLayout ? /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g : /[\x00-\x1f\x7f-\x9f]/g, '?')
}
