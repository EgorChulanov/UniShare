// Sheets opened from a platform card (components/PlatformLibrary.tsx): the game picker scoped
// to the platform, a pasted list matched against the catalog, a copy from another platform,
// and the Xbox import by gamertag. All of them change the edit draft; nothing is saved here.
import { Circle, ClipboardPaste, ExternalLink, EyeOff } from "lucide-react";
import { useMemo, useState, type FormEvent } from "react";
import {
  BULK_MATCH_MAX,
  LIMITS,
  PLATFORMS,
  XBOX_PRIVACY_URL,
  normalizePlatformHandle,
  parseGameList,
  type BulkMatchItem,
  type GameSearchResult,
  type GameTag,
  type Platform,
  type XboxLibrary,
} from "@unishare/shared";
import { useApp } from "../app/store";
import { api } from "../lib/api";
import { useI18n, useT } from "../i18n/i18n";
import { platform as host } from "../platform/platform";
import { GamePicker } from "../components/GamePicker";
import { addDraftGames, draftList, listLimit, looseKey, toggleDraftGame, type LibraryList, type LibraryView } from "../components/PlatformLibrary";
import { GameArt, GlassButton, PlatformMark, SelectedDot, Sheet, Spinner, platformColor, platformName, useEscape } from "../components/ui";
import { useEditDraft } from "./EditProfileSheet";

interface SheetProps {
  list: LibraryList;
  /** Set where the sheet is drawn outside the overlay stack (onboarding); otherwise it closes through the stack. */
  onClose?: () => void;
}

export function LibrarySheet({ view, list, onClose }: SheetProps & { view: LibraryView }) {
  // Outside the overlay stack nothing else closes the sheet on Escape.
  const pop = useApp((state) => state.pop);
  useEscape(onClose ?? pop, Boolean(onClose));
  if (view === "games") return <GamesSheet list={list} onClose={onClose} />;
  if (list === "wanted") return null;
  if (view === "paste") return <PasteSheet list={list} onClose={onClose} />;
  if (view === "copy") return <CopySheet list={list} onClose={onClose} />;
  return <XboxSheet onClose={onClose} />;
}

function useClose(onClose?: () => void): () => void {
  const pop = useApp((state) => state.pop);
  return onClose ?? pop;
}

function toTag(game: GameSearchResult): GameTag {
  return {
    name: game.name,
    coverUrl: game.backgroundImage,
    rawgId: game.source === "rawg" || (!game.source && game.id > 0) ? game.id : null,
    steamAppId: game.steamAppId ?? (game.source === "steam" ? game.id : null),
  };
}

function DoneButton({ onClick }: { onClick(): void }) {
  const t = useT();
  return (
    <GlassButton accent className="gp-flat" onClick={onClick}>
      {t("lib.done")}
    </GlassButton>
  );
}

// ── Picker ─────────────────────────────────────────────────────────────────

function GamesSheet({ list, onClose }: SheetProps) {
  const t = useT();
  const close = useClose(onClose);
  const selected = useEditDraft((state) => (list === "wanted" ? state.wanted : state.games[list])) ?? [];
  return (
    <Sheet title={list === "wanted" ? t("lib.wanted") : t("lib.picker.title", platformName(list))} onClose={close} trail={<DoneButton onClick={close} />}>
      <div className="container lib-sheet">
        <GamePicker
          selected={selected}
          limit={listLimit(list)}
          platform={list === "wanted" ? undefined : list}
          chipColor={list === "wanted" ? "var(--primary)" : platformColor(list)}
          placeholder={list === "wanted" ? undefined : t("lib.picker.search", platformName(list))}
          onToggle={(tag) => toggleDraftGame(list, tag)}
        />
      </div>
    </Sheet>
  );
}

// ── Review list (pasted titles, an imported library) ───────────────────────

interface ReviewItem {
  key: string;
  tag: GameTag;
  /** Second line: the typed line, when the game was last played, … */
  note?: string | null;
}

/** A checklist of games to add: the ones the list already has are shown ticked off and cannot be picked. */
function ReviewList({ items, owned, selected, onToggle }: { items: ReviewItem[]; owned: Set<string>; selected: Set<string>; onToggle(key: string): void }) {
  const t = useT();
  return (
    <div className="lib-review" role="list">
      {items.map((item) => {
        const has = owned.has(looseKey(item.tag.name));
        const on = selected.has(item.key);
        return (
          <button key={item.key} type="button" role="listitem" className={`lib-review-row ${has ? "owned" : ""}`} disabled={has} aria-pressed={on} onClick={() => onToggle(item.key)}>
            <span className="cover">
              <GameArt name={item.tag.name} src={item.tag.coverUrl} />
            </span>
            <span className="col grow" style={{ gap: 2, minWidth: 0 }}>
              <span className="name">{item.tag.name}</span>
              {(has || item.note) && <span className="note ellipsis">{has ? t("lib.review.already") : item.note}</span>}
            </span>
            {has ? null : on ? <SelectedDot size={24} /> : <Circle size={24} strokeWidth={1.6} className="secondary" />}
          </button>
        );
      })}
    </div>
  );
}

/** Selection of a review list that never exceeds the room left in the target list. */
function useSelection(list: Platform, items: ReviewItem[], initial: (item: ReviewItem) => boolean) {
  const t = useT();
  const current = useEditDraft((state) => state.games[list]) ?? [];
  const owned = useMemo(() => new Set(current.map((tag) => looseKey(tag.name))), [current]);
  const room = Math.max(0, LIMITS.gamesPerPlatform - current.length);
  const [selected, setSelected] = useState<Set<string>>(() => {
    const picks = items.filter((item) => !owned.has(looseKey(item.tag.name)) && initial(item)).slice(0, room);
    return new Set(picks.map((item) => item.key));
  });
  const toggle = (key: string) => {
    const next = new Set(selected);
    if (next.has(key)) next.delete(key);
    else if (next.size >= room) {
      host.haptic("warning");
      return useApp.getState().toast(t("lib.full", LIMITS.gamesPerPlatform), "error");
    } else next.add(key);
    host.haptic("selection");
    setSelected(next);
  };
  const add = (): number => {
    const { added } = addDraftGames(list, items.filter((item) => selected.has(item.key)).map((item) => item.tag));
    host.haptic("success");
    useApp.getState().toast(t("lib.added", added), "success");
    return added;
  };
  return { owned, room, selected, toggle, add };
}

function AddFooter({ count, onAdd }: { count: number; onAdd(): void }) {
  const t = useT();
  return (
    <div className="sheet-footer">
      <GlassButton variant="filled" className="gs-cta" disabled={count === 0} onClick={onAdd}>
        {count ? t("lib.review.add", count) : t("lib.review.none")}
      </GlassButton>
    </div>
  );
}

// ── Bulk paste ─────────────────────────────────────────────────────────────

function PasteSheet({ list, onClose }: SheetProps & { list: Platform }) {
  const t = useT();
  const close = useClose(onClose);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [items, setItems] = useState<BulkMatchItem[] | null>(null);
  const lines = useMemo(() => parseGameList(text), [text]);

  const find = async () => {
    if (!lines.length || busy) return;
    setBusy(true);
    try {
      setItems((await api.matchGames(lines, list)).items);
    } catch (error) {
      useApp.getState().toastError(error);
    } finally {
      setBusy(false);
    }
  };

  const paste = async () => {
    try {
      const clip = await navigator.clipboard.readText();
      if (clip.trim()) setText((current) => (current.trim() ? `${current.replace(/\s+$/, "")}\n${clip}` : clip));
    } catch {
      // The browser refused: the field still takes a normal paste.
    }
  };

  if (items) return <PasteReview list={list} items={items} onBack={() => setItems(null)} onClose={close} />;

  return (
    <Sheet
      title={t("lib.paste.title")}
      onClose={close}
      footer={
        <div className="sheet-footer">
          <GlassButton variant="filled" className="gs-cta" disabled={!lines.length || busy} icon={busy ? <Spinner size={18} /> : undefined} onClick={() => void find()}>
            {t("lib.paste.find")}
          </GlassButton>
        </div>
      }
    >
      <div className="container lib-sheet">
        <SheetLead platform={list} text={t("lib.paste.lead", platformName(list))} />
        <textarea
          className="lib-textarea"
          value={text}
          rows={9}
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          placeholder={t("lib.paste.placeholder")}
          aria-label={t("lib.paste.title")}
          onChange={(event) => setText(event.target.value.slice(0, 8000))}
        />
        <div className="lib-paste-bar">
          <span className={lines.length >= BULK_MATCH_MAX ? "full" : ""}>{t("lib.paste.lines", lines.length, BULK_MATCH_MAX)}</span>
          {typeof navigator.clipboard?.readText === "function" && (
            <button type="button" onClick={() => void paste()}>
              <ClipboardPaste size={15} strokeWidth={2.4} /> {t("lib.paste.clipboard")}
            </button>
          )}
        </div>
      </div>
    </Sheet>
  );
}

function PasteReview({ list, items, onBack, onClose }: { list: Platform; items: BulkMatchItem[]; onBack(): void; onClose(): void }) {
  const t = useT();
  const found = useMemo<ReviewItem[]>(
    () =>
      items.flatMap((item): ReviewItem[] =>
        item.game ? [{ key: `g:${looseKey(item.game.name)}`, tag: toTag(item.game), note: looseKey(item.input) === looseKey(item.game.name) ? null : t("lib.paste.typed", item.input) }] : [],
      ),
    [items],
  );
  const missing = useMemo<ReviewItem[]>(() => items.filter((item) => !item.game).map((item) => ({ key: `t:${looseKey(item.input)}`, tag: { name: item.input } })), [items]);
  const all = useMemo(() => [...found, ...missing], [found, missing]);
  // Found games arrive ticked; lines we could not find are the player's call.
  const selection = useSelection(list, all, (item) => item.key.startsWith("g:"));
  return (
    <Sheet
      title={t("lib.paste.title")}
      onClose={onClose}
      lead={
        <GlassButton className="gp-secondary gp-flat" onClick={onBack}>
          {t("back")}
        </GlassButton>
      }
      footer={
        <AddFooter
          count={selection.selected.size}
          onAdd={() => {
            selection.add();
            onClose();
          }}
        />
      }
    >
      <div className="container lib-sheet">
        {found.length > 0 && (
          <>
            <ReviewHead title={t("lib.paste.found", found.length)} room={selection.room} />
            <ReviewList items={found} owned={selection.owned} selected={selection.selected} onToggle={selection.toggle} />
          </>
        )}
        {missing.length > 0 && (
          <>
            <ReviewHead title={t("lib.paste.missing", missing.length)} hint={t("lib.paste.missing.hint")} room={found.length ? undefined : selection.room} />
            <ReviewList items={missing} owned={selection.owned} selected={selection.selected} onToggle={selection.toggle} />
          </>
        )}
      </div>
    </Sheet>
  );
}

function ReviewHead({ title, hint, room }: { title: string; hint?: string; room?: number }) {
  const t = useT();
  return (
    <div className="lib-review-head">
      <span className="col" style={{ gap: 2, minWidth: 0 }}>
        <span className="title">{title}</span>
        {hint && <span className="hint">{hint}</span>}
      </span>
      {room !== undefined && <span className={`picker-counter ${room === 0 ? "full" : ""}`}>{t("lib.review.room", room)}</span>}
    </div>
  );
}

function SheetLead({ platform, text }: { platform: Platform; text: string }) {
  return (
    <div className="lib-lead">
      <PlatformMark platform={platform} size={44} />
      <p>{text}</p>
    </div>
  );
}

// ── Copy from another platform ─────────────────────────────────────────────

function CopySheet({ list, onClose }: SheetProps & { list: Platform }) {
  const t = useT();
  const close = useClose(onClose);
  const games = useEditDraft((state) => state.games);
  const platforms = useEditDraft((state) => state.platforms);
  const own = useMemo(() => new Set((games[list] ?? []).map((tag) => looseKey(tag.name))), [games, list]);
  const sources = PLATFORMS.filter((id) => id !== list && platforms.includes(id) && (games[id]?.length ?? 0) > 0);

  const copy = (from: Platform) => {
    const { added, skipped } = addDraftGames(list, draftList(from));
    if (added) {
      host.haptic("success");
      useApp.getState().toast(t("lib.copy.done", added), "success");
    } else {
      host.haptic("warning");
      useApp.getState().toast(skipped ? t("lib.full", LIMITS.gamesPerPlatform) : t("lib.copy.nothing"), "info");
    }
    close();
  };

  return (
    <Sheet title={t("lib.copy.title")} onClose={close} detent="medium">
      <div className="container lib-sheet">
        <SheetLead platform={list} text={sources.length ? t("lib.copy.lead", platformName(list)) : t("lib.copy.none")} />
        <div className="lib-sources">
          {sources.map((id) => {
            const tags = games[id] ?? [];
            const fresh = tags.filter((tag) => !own.has(looseKey(tag.name))).length;
            return (
              <button key={id} type="button" className="lib-source" onClick={() => copy(id)}>
                <PlatformMark platform={id} size={38} />
                <span className="col grow" style={{ gap: 2, minWidth: 0 }}>
                  <span className="name">{platformName(id)}</span>
                  <span className="meta">{t("lib.copy.meta", tags.length, fresh)}</span>
                </span>
                <span className="lib-source-covers" aria-hidden>
                  {tags.slice(0, 3).map((tag) => (
                    <span key={tag.name}>
                      <GameArt name={tag.name} src={tag.coverUrl} />
                    </span>
                  ))}
                </span>
              </button>
            );
          })}
        </div>
      </div>
    </Sheet>
  );
}

// ── Xbox import ────────────────────────────────────────────────────────────

function XboxSheet({ onClose }: { onClose?: () => void }) {
  const t = useT();
  const close = useClose(onClose);
  const [gamertag, setGamertag] = useState(() => useEditDraft.getState().handles.Xbox ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [library, setLibrary] = useState<XboxLibrary | null>(null);
  const valid = Boolean(normalizePlatformHandle("Xbox", gamertag));

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!valid || busy) return;
    setBusy(true);
    setError(null);
    try {
      setLibrary(await api.xboxResolve(gamertag));
    } catch (failure) {
      const code = (failure as { code?: string }).code;
      if (code === "xbox_gamertag_not_found" || code === "invalid_handle") setError(t(`error.${code}`));
      else useApp.getState().toastError(failure);
    } finally {
      setBusy(false);
    }
  };

  if (library && !library.private) return <XboxReview library={library} onBack={() => setLibrary(null)} onClose={close} />;

  return (
    <Sheet
      title={t("lib.xbox.title")}
      onClose={close}
      footer={
        <div className="sheet-footer">
          <GlassButton variant="filled" className="gs-cta" disabled={!valid || busy} icon={busy ? <Spinner size={18} /> : undefined} onClick={() => void submit()}>
            {t("lib.xbox.submit")}
          </GlassButton>
        </div>
      }
    >
      <form className="container lib-sheet" onSubmit={(event) => void submit(event)}>
        <SheetLead platform="Xbox" text={t("lib.xbox.lead")} />
        <label className="field gp-field gp-glass">
          <input
            value={gamertag}
            maxLength={24}
            autoFocus
            autoComplete="off"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            enterKeyHint="search"
            placeholder={t("lib.handle.placeholder.Xbox")}
            aria-label={t("lib.handle.Xbox")}
            onChange={(event) => {
              setGamertag(event.target.value);
              setError(null);
              setLibrary(null);
            }}
          />
        </label>
        {error ? <p className="lib-note bad">{error}</p> : <p className="lib-note">{t("lib.xbox.note")}</p>}
        {library?.private && (
          <div className="lib-state">
            <span className="badge">
              <EyeOff size={26} strokeWidth={2.2} />
            </span>
            <h3>{t("lib.xbox.private.title")}</h3>
            <p>{t("lib.xbox.private.text")}</p>
            <GlassButton accent className="gp-flat" icon={<ExternalLink strokeWidth={2.4} />} onClick={() => host.openLink(XBOX_PRIVACY_URL)}>
              {t("lib.xbox.private.open")}
            </GlassButton>
          </div>
        )}
      </form>
    </Sheet>
  );
}

function XboxReview({ library, onBack, onClose }: { library: XboxLibrary; onBack(): void; onClose(): void }) {
  const t = useT();
  const language = useI18n((state) => state.language);
  const items = useMemo<ReviewItem[]>(
    () =>
      library.games.map((game) => ({
        key: game.titleId,
        tag: { name: game.name, coverUrl: game.coverUrl },
        note: game.lastPlayedAt ? t("lib.xbox.played", new Date(game.lastPlayedAt).toLocaleDateString(language, { day: "numeric", month: "short", year: "numeric" })) : null,
      })),
    [library, language],
  );
  // The games played most recently arrive ticked.
  const recent = useMemo(() => new Set(items.slice(0, 12).map((item) => item.key)), [items]);
  const selection = useSelection("Xbox", items, (item) => recent.has(item.key));
  return (
    <Sheet
      title={library.gamertag}
      onClose={onClose}
      lead={
        <GlassButton className="gp-secondary gp-flat" onClick={onBack}>
          {t("back")}
        </GlassButton>
      }
      footer={
        <AddFooter
          count={selection.selected.size}
          onAdd={() => {
            selection.add();
            // The gamertag the games came from becomes the handle, unless one is typed already.
            const draft = useEditDraft.getState();
            if (!draft.handles.Xbox?.trim()) useEditDraft.setState({ handles: { ...draft.handles, Xbox: library.gamertag } });
            onClose();
          }}
        />
      }
    >
      <div className="container lib-sheet">
        <ReviewHead title={t("profile.stats.games", library.gameCount)} room={selection.room} />
        <ReviewList items={items} owned={selection.owned} selected={selection.selected} onToggle={selection.toggle} />
      </div>
    </Sheet>
  );
}
