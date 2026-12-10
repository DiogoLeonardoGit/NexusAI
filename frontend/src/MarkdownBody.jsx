import { Fragment } from "react";

// Render the commonly used GitLab Markdown subset as React elements, never raw HTML.
function inline(text, depth = 0, parseHtml = true) {
  if (depth > 12) return text;
  if (parseHtml && /<\/?[a-z][^>]*>/i.test(text)) {
    // Mask inline code before parsing HTML so examples remain literal and readable.
    const code = [];
    const masked = text.replace(/(`+)([^`]*?)\1/g, (match, delimiter, content) => {
      code.push(content); return `\uE000${code.length - 1}\uE001`;
    });
    const document = new DOMParser().parseFromString(masked, "text/html");
    // Build React elements from an allowlist; never adopt nodes or arbitrary attributes.
    const render = (node, key, level = 0) => {
      if (level > 12) return null;
      if (node.nodeType === 3) return <Fragment key={key}>{node.textContent.split(/(\uE000\d+\uE001)/).map((part, index) => /^\uE000\d+\uE001$/.test(part) ? <code key={index}>{code[Number(part.slice(1, -1))]}</code> : <Fragment key={index}>{inline(part, depth + 1, false)}</Fragment>)}</Fragment>;
      if (node.nodeType !== 1 || ["SCRIPT", "STYLE", "IFRAME", "OBJECT", "SVG", "MATH"].includes(node.tagName)) return null;
      const children = Array.from(node.childNodes).map((child, index) => render(child, index, level + 1));
      const tag = node.tagName.toLowerCase();
      if (tag === "a") {
        const href = node.getAttribute("href") || "";
        return /^(https?:\/\/|mailto:|#|\/(?!\/))/i.test(href) && !/[\u0000-\u0020\\]/.test(href) ? <a key={key} href={href} target="_blank" rel="noreferrer">{children}</a> : <Fragment key={key}>{children}</Fragment>;
      }
      if (tag === "code") return <code key={key}>{node.textContent}</code>;
      const allowed = { strong: "strong", b: "strong", em: "em", i: "em", s: "del", strike: "del", del: "del", u: "u", br: "br", p: "span", div: "span", ul: "ul", ol: "ol", li: "li" };
      const Tag = allowed[tag];
      return Tag ? tag === "br" ? <br key={key}/> : <Tag key={key}>{children}{["p", "div"].includes(tag) && <br/>}</Tag> : <Fragment key={key}>{children}</Fragment>;
    };
    return Array.from(document.body.childNodes).map((node, index) => render(node, index));
  }
  const tokens = /\\(?<escape>[\\`*_{}\[\]()#+.!>~\-])|(?<code>`+)(?<codeText>[^`]*?)\k<code>|\*\*\*(?<bothText>\S(?:[\s\S]*?\S)?)\*\*\*|\*\*(?<boldText>\S(?:[\s\S]*?\S)?)\*\*(?!\*)|(?<![\p{L}\p{N}])__(?<underBoldText>\S(?:[\s\S]*?\S)?)__(?![\p{L}\p{N}_])|~~(?<strike>\S(?:[\s\S]*?\S)?)~~|\*(?<italicText>\S(?:[\s\S]*?\S)?)\*(?!\*)|(?<![\p{L}\p{N}])_(?<underItalicText>\S(?:[\s\S]*?\S)?)_(?![\p{L}\p{N}_])|\[(?<label>[^\]\n]+)\]\((?<url><[^>\n]+>|(?:[^\s()]|\([^()]*\))+)(?:\s+"[^"\n]*")?\)|(?<newline>\n)/gu;
  const result = [];
  let start = 0;
  for (const match of text.matchAll(tokens)) {
    result.push(text.slice(start, match.index));
    const group = match.groups;
    let element;
    if (group.escape) element = group.escape;
    else if (group.code) element = <code>{group.codeText}</code>;
    else if (group.bothText) element = <strong><em>{inline(group.bothText, depth + 1)}</em></strong>;
    else if (group.boldText || group.underBoldText) element = <strong>{inline(group.boldText || group.underBoldText, depth + 1)}</strong>;
    else if (group.strike) element = <del>{inline(group.strike, depth + 1)}</del>;
    else if (group.italicText || group.underItalicText) element = <em>{inline(group.italicText || group.underItalicText, depth + 1)}</em>;
    else if (group.url) {
      const url = group.url.replace(/^<|>$/g, "");
      element = /^(?:https?:\/\/|mailto:|#|\/(?!\/))/i.test(url) && !/[\u0000-\u0020\\]/.test(url)
        ? <a href={url} target="_blank" rel="noreferrer">{inline(group.label, depth + 1)}</a> : match[0];
    } else element = <br/>;
    result.push(<Fragment key={match.index}>{element}</Fragment>);
    start = match.index + match[0].length;
  }
  result.push(text.slice(start));
  return result;
}

const listItem = (line) => line.match(/^( *)([-+*]|\d+[.)])\s+(?:\[([ xX])\]\s+)?(.*)$/);
const fenceStart = (line) => line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
const heading = (line) => line.match(/^ {0,3}(#{1,6})\s+(.+?)\s*#*$/);
const rule = (line) => /^ {0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/.test(line);
const blockStart = (line) => fenceStart(line) || heading(line) || rule(line) || listItem(line) || /^ {0,3}>/.test(line);

// Parse nested lists and quotations in bounded recursion; unsupported syntax stays readable.
function blocks(lines, depth = 0, offsets = [], checklistOptions = {}) {
  if (depth > 12) return <p>{lines.join("\n")}</p>;
  const result = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (!line.trim()) { index++; continue; }
    const key = index;
    const fence = fenceStart(line);
    if (fence) {
      const content = [];
      index++;
      while (index < lines.length) {
        const closing = fenceStart(lines[index]);
        if (closing && closing[1][0] === fence[1][0] && closing[1].length >= fence[1].length && !closing[2].trim()) { index++; break; }
        content.push(lines[index++]);
      }
      result.push(<pre key={key}><code>{content.join("\n")}</code></pre>);
      continue;
    }
    const title = heading(line);
    if (title) {
      const Heading = `h${title[1].length}`;
      result.push(<Heading key={key}>{inline(title[2])}</Heading>); index++; continue;
    }
    if (rule(line)) { result.push(<hr key={key}/>); index++; continue; }
    if (/^ {0,3}>/.test(line)) {
      const quoted = [], quotedOffsets = [];
      while (index < lines.length && /^ {0,3}>/.test(lines[index])) {
        const prefix = lines[index].match(/^ {0,3}> ?/)[0].length;
        quotedOffsets.push(offsets[index] + prefix); quoted.push(lines[index++].slice(prefix));
      }
      result.push(<blockquote key={key}>{blocks(quoted, depth + 1, quotedOffsets, checklistOptions)}</blockquote>); continue;
    }
    const firstItem = listItem(line);
    if (firstItem) {
      const ordered = /^\d/.test(firstItem[2]), indent = firstItem[1].length, items = [];
      while (index < lines.length) {
        const item = listItem(lines[index]);
        if (!item || item[1].length !== indent || /^\d/.test(item[2]) !== ordered) break;
        const marker = lines[index].match(/^ *([-+*]|\d+[.)])\s+\[([ xX])\]/);
        const checkboxOffset = marker ? offsets[index] + marker[0].length - 2 : null;
        const itemLines = [item[4]], itemOffsets = [offsets[index] + lines[index].length - item[4].length], contentIndent = indent + item[2].length + 1;
        index++;
        while (index < lines.length && lines[index].trim() && /^ +/.test(lines[index]) && lines[index].match(/^ */)[0].length > indent) {
          const removed = Math.min(contentIndent, lines[index].match(/^ */)[0].length);
          itemOffsets.push(offsets[index] + removed); itemLines.push(lines[index].slice(removed)); index++;
        }
        const checklist = item[3] !== undefined;
        const checked = checklist && item[3].toLowerCase() === "x";
        const interactive = checklist && Boolean(checklistOptions.onChange);
        const toggle = (value) => { if (interactive && !checklistOptions.disabled) checklistOptions.onChange(checkboxOffset, value); };
        items.push(<li key={items.length} className={checklist ? `markdown-check-item ${checked ? "is-checked" : ""} ${interactive ? "is-interactive" : ""}` : undefined}
          onClick={interactive ? (event) => {
            if (event.target.closest("li") !== event.currentTarget || event.target.closest("a, button, input, textarea, select, pre")) return;
            event.stopPropagation(); toggle(!checked);
          } : undefined}>
          {checklist && <input type="checkbox" checked={checked} disabled={!interactive || checklistOptions.disabled} readOnly={!interactive} aria-label={item[4]} onClick={(event) => event.stopPropagation()} onChange={(event) => toggle(event.target.checked)}/>}
          {blocks(itemLines, depth + 1, itemOffsets, checklistOptions)}
        </li>);
      }
      const List = ordered ? "ol" : "ul";
      result.push(<List key={key} start={ordered ? parseInt(firstItem[2], 10) : undefined}>{items}</List>); continue;
    }
    const paragraph = [line];
    index++;
    while (index < lines.length && lines[index].trim() && !blockStart(lines[index])) paragraph.push(lines[index++]);
    // GitLab hard-break markers should not be displayed as literal punctuation.
    result.push(<p key={key}>{inline(paragraph.join("\n").replace(/ {2,}(?=\n)|\\(?=\n)/g, ""))}</p>);
  }
  return result;
}

export default function MarkdownBody({ text = "", className = "", onChecklistChange, checklistDisabled = false, sourceOffset = 0 }) {
  // Retain original character positions through CRLF, quotations and nested lists.
  const offsets = [sourceOffset, ...Array.from(text.matchAll(/\r\n|\r|\n/g), (match) => sourceOffset + match.index + match[0].length)];
  return <div className={`markdown-body ${className}`} aria-busy={onChecklistChange && checklistDisabled || undefined}>{blocks(text.split(/\r\n|\r|\n/), 0, offsets, { onChange: onChecklistChange, disabled: checklistDisabled })}</div>;
}
