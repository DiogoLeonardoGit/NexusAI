import { useEffect, useRef, useState } from "react";
import { apiImage } from "./api";
import MarkdownBody from "./MarkdownBody";

// Each attachment loads only near the viewport and aborts when its comment closes.
function CommentImage({ taskId, source, alt, width, height }) {
  const root = useRef(null), dialog = useRef(null);
  const [visible, setVisible] = useState(false), [revision, setRevision] = useState(0);
  const [image, setImage] = useState(""), [error, setError] = useState("");
  useEffect(() => {
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setVisible(true); observer.disconnect();
      }
    }, { rootMargin: "200px" });
    observer.observe(root.current);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!visible) return;
    const controller = new AbortController();
    setImage(""); setError("");
    apiImage(/^\/task-images\/[a-f0-9]{32}\.(png|jpg|gif|webp)$/.test(source) ? source : `/tasks/${taskId}/comment-image/?source=${encodeURIComponent(source)}`, { signal: controller.signal })
      .then((value) => { if (!controller.signal.aborted) setImage(value); })
      .catch((failure) => { if (!controller.signal.aborted) setError(failure.message); });
    return () => controller.abort();
  }, [visible, taskId, source, revision]);
  return <span ref={root} className="gitlab-image-preview">
    {image ? <>
      <button type="button" className="gitlab-image-thumbnail" aria-label={`Ampliar imagem: ${alt || "Anexo"}`} onClick={() => dialog.current.showModal()}>
        <img src={image} alt={alt || "Imagem anexada"} width={width} height={height} onError={() => { setImage(""); setError("Não foi possível apresentar esta imagem."); }}/>
      </button>
      <dialog ref={dialog} className="gitlab-image-dialog" aria-label={alt || "Imagem anexada"} onClick={(event) => { if (event.target === event.currentTarget) dialog.current.close(); }}>
        <button type="button" className="gitlab-image-close" aria-label="Fechar imagem" onClick={() => dialog.current.close()} autoFocus>Fechar ×</button>
        <img src={image} alt={alt || "Imagem anexada"}/>
      </dialog>
    </> : error ? <span role="alert">{alt || "Imagem"}: {error} <button type="button" className="text-button" onClick={() => setRevision((value) => value + 1)}>Tentar novamente</button></span>
      : <span role="status">A carregar imagem: {alt || "Anexo"}…</span>}
  </span>;
}

// Read bounded GitLab size hints without accepting arbitrary HTML or CSS attributes.
function imageDimension(attributes, name) {
  const value = Number(attributes?.match(new RegExp(`\\b${name}=(\\d+)\\b`))?.[1]);
  return value > 0 && value <= 10000 ? value : undefined;
}

// Group adjacent Markdown images; text between galleries keeps its original order.
export default function GitLabCommentBody({ taskId, text = "", className = "gitlab-comment-body", localImagesOnly = false, onChecklistChange, checklistDisabled = false }) {
  const pattern = /!\[([^\]\n]*)\]\((<[^<>\n]+>|(?:[^\s<>()]|\([^()\s]*\))+)(?:\s+"[^"\n]*")?\)(?:\{([^{}\n]*)\})?/g;
  // Markdown image examples inside code must stay text rather than trigger downloads.
  const codeRanges = Array.from(text.matchAll(/(?<fence>^ {0,3}(?<marker>`{3,}|~{3,})[^\n]*\n[\s\S]*?^ {0,3}\k<marker>[`~]*[ \t]*(?=\n|$))|(?<inline>`+)[^`]*?\k<inline>/gm),
    (match) => [match.index, match.index + match[0].length]);
  const parts = [];
  let gallery = [];
  let start = 0;
  // Image galleries split the Markdown into fragments; keep checkbox positions in the full source.
  const markdownPart = (key, from, to = text.length, trim = true) => {
    const source = text.slice(from, to), leading = trim ? source.match(/^(?:\r\n|\r|\n)+/)?.[0].length || 0 : 0;
    const body = trim ? source.slice(leading).replace(/(?:\r\n|\r|\n)+$/g, "") : source;
    return <MarkdownBody key={key} text={body} sourceOffset={from + leading} onChecklistChange={onChecklistChange} checklistDisabled={checklistDisabled}/>;
  };
  const flushGallery = () => {
    if (!gallery.length) return;
    parts.push(<div className="gitlab-image-gallery" key={`gallery-${parts.length}`}>{gallery}</div>);
    gallery = [];
  };
  for (const match of text.matchAll(pattern)) {
    if (codeRanges.some(([from, to]) => match.index >= from && match.index < to)) continue;
    const source = match[2].replace(/^<|>$/g, "");
    // Notes only load private local attachments; remote task images require a task identity.
    if (localImagesOnly && !/^\/task-images\/[a-f0-9]{32}\.(png|jpg|gif|webp)$/.test(source)) continue;
    const between = text.slice(start, match.index);
    if (between.trim()) {
      flushGallery();
      parts.push(markdownPart(`text-${match.index}`, start, match.index));
    }
    gallery.push(<CommentImage key={`${match.index}-${source}`} taskId={taskId} source={source} alt={match[1]}
      width={imageDimension(match[3], "width")} height={imageDimension(match[3], "height")}/>);
    start = match.index + match[0].length;
  }
  const hasImages = gallery.length > 0 || parts.length > 0;
  flushGallery();
  parts.push(markdownPart("tail", hasImages ? start : 0, text.length, hasImages));
  return <div className={className}>{parts}</div>;
}
