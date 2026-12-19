class DCLogic { constructor(props){ this.props = props; this.state = {}; } setState(){} }
window.DCLogic = DCLogic;
function lookup(expr, scope){ try { return Function('scope', 'with(scope){ return (' + expr + '); }')(scope); } catch(e){ return ''; } }
function interp(str, scope){ return str.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_, e) => { const v = lookup(e, scope); return v == null ? '' : String(v); }); }
function expand(node, scope){
  if (node.nodeType === 3) return [document.createTextNode(interp(node.textContent, scope))];
  if (node.nodeType !== 1) return [];
  const tag = node.tagName.toLowerCase();
  if (tag === 'sc-for') {
    const m = node.getAttribute('list').match(/\{\{\s*(.+?)\s*\}\}/); const list = lookup(m[1], scope) || [];
    const as = node.getAttribute('as'); const out = [];
    list.forEach((item, i) => { const s = Object.create(scope); s[as] = item; s.index = i; for (const c of node.childNodes) out.push(...expand(c, s)); });
    return out;
  }
  if (tag === 'sc-if') {
    const m = node.getAttribute('value').match(/\{\{\s*(.+?)\s*\}\}/); const v = lookup(m[1], scope);
    if (!v) return []; const out = []; for (const c of node.childNodes) out.push(...expand(c, scope)); return out;
  }
  if (tag === 'helmet') return [];
  const el = document.createElementNS(node.namespaceURI, node.tagName);
  for (const a of node.attributes) { if (a.name.startsWith('hint-')) continue; el.setAttribute(a.name, interp(a.value, scope)); }
  for (const c of node.childNodes) for (const n of expand(c, scope)) el.appendChild(n);
  return [el];
}
document.addEventListener('DOMContentLoaded', () => {
  const script = document.querySelector('script[data-dc-script]');
  const def = JSON.parse(script.dataset.props); const q = new URLSearchParams(location.search); const props = {};
  for (const k in def) if (k[0] !== '$') props[k] = q.get(k) ?? def[k].default;
  const Comp = Function('DCLogic', script.textContent + '\n;return Component;')(DCLogic);
  const vals = new Comp(props).renderVals();
  const xdc = document.querySelector('x-dc');
  const helmet = xdc.querySelector('helmet'); if (helmet) for (const c of [...helmet.childNodes]) document.head.appendChild(c);
  const out = []; for (const c of xdc.childNodes) out.push(...expand(c, vals));
  xdc.replaceWith(...out);
});
