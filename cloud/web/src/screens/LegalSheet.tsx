// The Terms, the Privacy Policy and the support page inside the app. The texts are the same
// static pages the server serves under /legal/: they are fetched and laid out here, so reading
// them needs no browser tab (inside VK and Telegram an outside link may not open at all).
import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { useApp } from "../app/store";
import { useI18n, useT } from "../i18n/i18n";
import { legalDocOf, legalUrl, type LegalDoc } from "../lib/legal";
import { platform } from "../platform/platform";
import { GlassButton, Sheet, Spinner } from "../components/ui";

type Inline = string | { href: string; text: string };
interface Block {
  tag: "h1" | "h2" | "p" | "small" | "li";
  parts: Inline[];
}

const TEXT_TAGS = new Set(["h1", "h2", "p", "small", "li"]);
const GROUP_TAGS = new Set(["ul", "ol", "main", "div", "section", "article"]);

/** Headings, paragraphs, list items and links of our own legal page; everything else is dropped. */
function parseLegal(html: string): Block[] {
  const body = new DOMParser().parseFromString(html, "text/html").body;
  const blocks: Block[] = [];
  const inline = (element: Element): Inline[] =>
    [...element.childNodes].map((node) =>
      node instanceof HTMLAnchorElement ? { href: node.getAttribute("href") ?? "", text: node.textContent ?? "" } : (node.textContent ?? ""),
    );
  const walk = (element: Element) => {
    for (const child of [...element.children]) {
      const tag = child.tagName.toLowerCase();
      // The page's own switch between the Russian and the English text: the app picks the language itself.
      if (child.classList.contains("lang")) continue;
      if (TEXT_TAGS.has(tag)) blocks.push({ tag: tag as Block["tag"], parts: inline(child) });
      else if (GROUP_TAGS.has(tag)) walk(child);
    }
  };
  walk(body);
  return blocks;
}

/** Opens a legal text: inside the app when it is one of our pages, as a link when the server points elsewhere. */
export function showLegal(doc: LegalDoc): void {
  const state = useApp.getState();
  const target = legalUrl(doc, useI18n.getState().language, state.config);
  if (target.own) state.push({ type: "legal", doc });
  else platform.openLink(target.url);
}

const STYLES: Record<Block["tag"], CSSProperties> = {
  h1: { fontSize: 22, fontWeight: 800, lineHeight: 1.25, margin: "4px 0 2px" },
  h2: { fontSize: 17, fontWeight: 700, lineHeight: 1.3, margin: "18px 0 0" },
  p: { fontSize: 15, lineHeight: 1.55, margin: "8px 0 0" },
  small: { fontSize: 13, lineHeight: 1.4, color: "var(--text-2)", display: "block" },
  li: { fontSize: 15, lineHeight: 1.55, margin: "6px 0 0 18px", display: "list-item" },
};

export function LegalSheet({ doc, onClose }: { doc: LegalDoc; onClose?: () => void }) {
  const t = useT();
  const language = useI18n((state) => state.language);
  const config = useApp((state) => state.config);
  // The texts link to each other; such a link swaps the text in place.
  const [current, setCurrent] = useState(doc);
  const [attempt, setAttempt] = useState(0);
  const [blocks, setBlocks] = useState<Block[] | "failed" | null>(null);
  const { url } = legalUrl(current, language, config);

  useEffect(() => {
    let cancelled = false;
    setBlocks(null);
    fetch(url)
      .then((response) => (response.ok ? response.text() : Promise.reject(new Error(String(response.status)))))
      .then((html) => {
        const parsed = parseLegal(html);
        if (!cancelled) setBlocks(parsed.length ? parsed : "failed");
      })
      .catch(() => {
        if (!cancelled) setBlocks("failed");
      });
    return () => {
      cancelled = true;
    };
  }, [url, attempt]);

  const part = (item: Inline, index: number): ReactNode =>
    typeof item === "string" ? (
      item
    ) : (
      <a
        key={index}
        href={item.href}
        style={{ color: "var(--accent-text)", fontWeight: 600 }}
        onClick={(event) => {
          event.preventDefault();
          const other = legalDocOf(item.href);
          if (other) setCurrent(other);
          else platform.openLink(item.href);
        }}
      >
        {item.text}
      </a>
    );

  return (
    <Sheet title={t(`legal.title.${current}`)} onClose={onClose}>
      <div className="container" style={{ padding: "8px 20px 24px", userSelect: "text", WebkitUserSelect: "text" }}>
        {blocks === null && (
          <div className="center" style={{ padding: "48px 0" }}>
            <Spinner size={26} />
          </div>
        )}
        {blocks === "failed" && (
          <div className="col" style={{ gap: 14, alignItems: "center", textAlign: "center", padding: "40px 0" }}>
            <span className="secondary" style={{ fontSize: 15 }}>
              {t("legal.failed")}
            </span>
            <GlassButton small accent onClick={() => setAttempt((value) => value + 1)}>
              {t("legal.retry")}
            </GlassButton>
          </div>
        )}
        {Array.isArray(blocks) &&
          blocks.map((block, index) => (
            <div key={index} role={block.tag === "h1" || block.tag === "h2" ? "heading" : undefined} aria-level={block.tag === "h1" ? 1 : block.tag === "h2" ? 2 : undefined} style={STYLES[block.tag]}>
              {block.parts.map(part)}
            </div>
          ))}
      </div>
    </Sheet>
  );
}
