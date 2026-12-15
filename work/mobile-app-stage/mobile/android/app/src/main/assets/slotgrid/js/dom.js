'use strict';
((G) => {
  // Compare authored markup, so native details, live inputs, scroll containers
  // and temporary animation attributes stay owned by their current interaction.
  const committed = new WeakMap();
  function key(node) {
    if (node.nodeType !== 1) return node.nodeName;
    const d = node.dataset;
    return node.nodeName + '|' + (node.id || d.key || (d.action && d.action+'|'+(d.value || '')) ||
      node.getAttribute('name') || d.toggle || node.classList[0] || '');
  }
  function groups(parent) {
    const map = new Map();
    for (const child of parent.childNodes) {
      const id = key(child);
      if (!map.has(id)) map.set(id, []);
      map.get(id).push(child);
    }
    return map;
  }
  function liveDrift(el, node) {
    if (el.nodeType !== 1 || node.nodeType !== 1) return false;
    if (el.hasAttribute('inert') !== node.hasAttribute('inert') || el.inert !== node.hasAttribute('inert')) return true;
    if (el.classList.contains('is-open') !== node.classList.contains('is-open')) return true;
    if (el.getAttribute('aria-expanded') !== node.getAttribute('aria-expanded')) return true;
    return false;
  }
  function children(parent, previous, next, dirty = false) {
    const old = groups(previous), live = groups(parent);
    const ordered = [];
    for (const node of next.childNodes) {
      const id = key(node), before = old.get(id)?.shift(), el = live.get(id)?.shift();
      if (!el) { ordered.push(node.cloneNode(true)); continue; }
      if (dirty || !before?.isEqualNode(node) || liveDrift(el, node)) patch(el, before, node, dirty);
      ordered.push(el);
    }
    for (const rest of live.values()) for (const el of rest) el.remove();
    let ref = parent.firstChild;
    for (const el of ordered) {
      if (el !== ref) parent.insertBefore(el, ref);
      ref = el.nextSibling;
    }
  }
  function patch(el, before, node, dirty = false) {
    if (node.nodeType !== 1) { el.nodeValue = node.nodeValue; return; }
    for (const attr of before?.attributes || []) {
      if (!node.hasAttribute(attr.name)) el.removeAttribute(attr.name);
    }
    if (!node.hasAttribute('inert') && (el.hasAttribute('inert') || el.inert)) {
      el.removeAttribute('inert');
      el.inert = false;
    }
    for (const {name, value} of node.attributes) {
      if (before?.getAttribute(name) === value && el.getAttribute(name) === value) continue;
      el.setAttribute(name, value);
      if (name === 'inert') el.inert = true;
      if (name === 'value' && el.matches('input:not([type=file])') && el.value !== value) el.value = value;
    }
    if (el.matches('input[type=checkbox]') && before?.checked !== node.checked) el.checked = node.checked;
    children(el, before || el, node, dirty);
    if (el.matches('select') && before?.value !== node.value) el.value = node.value;
  }
  G.invalidateCommitted = (root = document.querySelector('#screen')) => {
    const last = root && committed.get(root);
    if (last) last.dirty = true;
  };
  G.patchHTML = (root, html, replace=false, decorate) => {
    const last = committed.get(root);
    if (!replace && !last?.dirty && last?.html === html) return;
    const tpl = document.createElement('template');
    tpl.innerHTML = html;
    decorate?.(tpl.content);
    if (!replace && last) children(root, last.tree, tpl.content, Boolean(last.dirty));
    else root.replaceChildren(tpl.content.cloneNode(true));
    committed.set(root, {html, tree:tpl.content, dirty:false});
  };
})(window.SLOTGRID);
