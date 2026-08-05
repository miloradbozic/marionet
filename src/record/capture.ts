import type { BrowserContext, Page } from "playwright";
import { DESCRIBE_ELEMENT_SRC } from "../../mcp-servers/browser/src/identity.js";
import type { RawCaptureEvent } from "./translate.js";

/**
 * Page-injected listener, raw JS source (not a real function passed to
 * page.evaluate/addInitScript): tsx/esbuild's keepNames transform injects an
 * undefined `__name` helper into any function literal it compiles, which
 * breaks when that function is serialized into the page context. Every
 * page-context script in this codebase (identity.ts, snapshot.ts, settle())
 * uses this same raw-string convention to dodge that hazard.
 *
 * Deliberately dumb: reports every keystroke/click/select/Enter as a raw
 * event and does no fill-commit choreography itself -- that logic lives in
 * translate.ts (pure, unit-testable without a browser).
 */
const LISTENER_SRC = `
(function () {
  if (window.__marionetRecordInstalled) return;
  window.__marionetRecordInstalled = true;
  var describeElement = ${DESCRIBE_ELEMENT_SRC};

  function isUniqueSelector(sel) {
    try { return document.querySelectorAll(sel).length === 1; } catch (e) { return false; }
  }

  // Fallback selector only -- replay's semantic-first targeting tries the
  // recorded role+name locator before ever falling back to this, so it needs
  // to be decent, not perfect.
  function cssSelector(el) {
    if (el.id) {
      var idSel = '#' + CSS.escape(el.id);
      if (isUniqueSelector(idSel)) return idSel;
    }
    var testAttrs = ['data-testid', 'data-test', 'data-qa', 'data-cy'];
    for (var i = 0; i < testAttrs.length; i++) {
      var v = el.getAttribute(testAttrs[i]);
      if (v) {
        var sel = '[' + testAttrs[i] + '=' + JSON.stringify(v) + ']';
        if (isUniqueSelector(sel)) return sel;
      }
    }
    var name = el.getAttribute('name');
    if (name) {
      var nameSel = el.tagName.toLowerCase() + '[name=' + JSON.stringify(name) + ']';
      if (isUniqueSelector(nameSel)) return nameSel;
    }
    var parts = [];
    var node = el;
    for (var depth = 0; node && node.nodeType === 1 && depth < 6; depth++) {
      var tag = node.tagName.toLowerCase();
      var parent = node.parentElement;
      if (!parent) { parts.unshift(tag); break; }
      var siblings = Array.prototype.filter.call(parent.children, function (c) { return c.tagName === node.tagName; });
      var idx = siblings.indexOf(node) + 1;
      parts.unshift(tag + (siblings.length > 1 ? ':nth-of-type(' + idx + ')' : ''));
      if (parent.id) { parts.unshift('#' + CSS.escape(parent.id)); node = null; break; }
      node = parent;
    }
    return parts.join(' > ');
  }

  function isTextLike(el) {
    var tag = el.tagName.toLowerCase();
    if (tag === 'textarea') return true;
    if (el.isContentEditable) return true;
    if (tag === 'input') {
      var type = (el.getAttribute('type') || 'text').toLowerCase();
      var nonText = ['button', 'submit', 'reset', 'checkbox', 'radio', 'image', 'file', 'range', 'color'];
      return nonText.indexOf(type) === -1;
    }
    return false;
  }

  document.addEventListener('click', function (e) {
    var el = e.target;
    if (!el || el.nodeType !== 1) return;
    var d = describeElement(el);
    // Role is reported as-is, including textbox/searchbox/combobox -- it's
    // translate.ts's job (not this page script's) to decide a focusing click
    // on those is a no-op, so that decision stays unit-testable without a browser.
    window.__marionetRecord({ type: 'click', selector: cssSelector(el), role: d ? d.role : 'generic', name: d ? d.name : '' });
  }, true);

  document.addEventListener('input', function (e) {
    var el = e.target;
    if (!el || el.nodeType !== 1 || !isTextLike(el)) return;
    var d = describeElement(el);
    var value = el.value !== undefined ? el.value : el.textContent;
    window.__marionetRecord({ type: 'input', selector: cssSelector(el), role: d ? d.role : 'textbox', name: d ? d.name : '', value: value });
  }, true);

  document.addEventListener('change', function (e) {
    var el = e.target;
    if (!el || el.nodeType !== 1 || el.tagName.toLowerCase() !== 'select') return;
    var d = describeElement(el);
    var opt = el.selectedOptions && el.selectedOptions[0] ? el.selectedOptions[0].textContent.replace(/\\s+/g, ' ').trim() : el.value;
    window.__marionetRecord({ type: 'select', selector: cssSelector(el), role: d ? d.role : 'combobox', name: d ? d.name : '', option: opt });
  }, true);

  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Enter') return;
    var el = e.target;
    if (!el || el.nodeType !== 1 || !isTextLike(el)) return;
    var d = describeElement(el);
    var value = el.value !== undefined ? el.value : el.textContent;
    window.__marionetRecord({ type: 'enter', selector: cssSelector(el), role: d ? d.role : 'textbox', name: d ? d.name : '', value: value });
  }, true);
})();
`;

export type CaptureEvent = RawCaptureEvent & { page: Page };

export interface Capture {
  onEvent(cb: (event: CaptureEvent) => void): void;
}

/**
 * Installs the listener context-wide (covers every current and future page/
 * tab/navigation) and returns a subscription handle. `context.exposeBinding`
 * (not `page.exposeFunction`) is used deliberately: it is context-scoped, so
 * it persists across navigations and new tabs/popups automatically, and its
 * callback receives `source.page`, telling us exactly which tab produced
 * each event -- no manual re-installation on `context.on('page', ...)`
 * needed, unlike the sticky-page dance in mcp-servers/browser/src/server.ts.
 */
export async function startCapture(context: BrowserContext, initialPage: Page): Promise<Capture> {
  let handler: ((event: CaptureEvent) => void) | undefined;
  // Serialize dispatch so rapid captures (e.g. a fast keystroke burst) can't interleave out of order.
  let chain: Promise<void> = Promise.resolve();

  await context.exposeBinding("__marionetRecord", (source, payload: RawCaptureEvent) => {
    chain = chain.then(() => {
      handler?.({ ...payload, page: source.page });
    });
    return chain;
  });

  await context.addInitScript(LISTENER_SRC);
  await initialPage.evaluate(LISTENER_SRC);

  return {
    onEvent(cb) {
      handler = cb;
    },
  };
}
