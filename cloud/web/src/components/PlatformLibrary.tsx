// One card per platform the player has switched on: the platform's account handle (PSN ID,
// gamertag, friend code, …), the games picked for it as cover tiles, and the ways to add more:
// the picker scoped to the platform, a pasted list, a copy from another platform, and the
// library import where the platform has one (Steam, Xbox).
//
// The games live in the edit draft (saved by the sheet's Save button, or at the end of
// onboarding). A handle is saved as soon as its field loses focus, like linking an account.
import { AnimatePresence, motion } from "framer-motion";
import { AtSign, Check, ChevronRight, ClipboardList, Copy, ExternalLink, Plus, X } from "lucide-react";
import { IconLibrary, IconLike } from "./icons";
import { useState, type CSSProperties, type ReactNode } from "react";
import {
  HANDLE_INPUT_MAX,
  HANDLE_PLATFORMS,
  LIBRARY_ACCESS,
  LIMITS,
  PLATFORMS,
  PLATFORM_INFO,
  formatHandleInput,
  isHandlePlatform,
  normalizeGameName,
  normalizePlatformHandle,
  type GameTag,
  type HandlePlatform,
  type Platform,
  type PlatformAccount,
} from "@unishare/shared";
import { useApp } from "../app/store";
import { api } from "../lib/api";
import { errorMessage, t as translate, useT } from "../i18n/i18n";
import { platform as host } from "../platform/platform";
import { useEditDraft } from "../screens/EditProfileSheet";
import { GameArt, PlatformMark, Spinner, copyText, platformName } from "./ui";

export type LibraryView = "games" | "paste" | "copy" | "xbox";
export type LibraryList = Platform | "wanted";

/** One game across spellings ("Counter-Strike 2" / "Counter Strike 2"), like the server's gameKey. */
export function looseKey(name: string): string {
  return normalizeGameName(name).replace(/['’`]/g, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

export function listLimit(list: LibraryList): number {
  return list === "wanted" ? LIMITS.wantedGames : LIMITS.gamesPerPlatform;
}

export function draftList(list: LibraryList): GameTag[] {
  const draft = useEditDraft.getState();
  return list === "wanted" ? draft.wanted : (draft.games[list] ?? []);
}

function setDraftList(list: LibraryList, tags: GameTag[]): void {
  const draft = useEditDraft.getState();
  if (list === "wanted") return useEditDraft.setState({ wanted: tags });
  useEditDraft.setState({
    games: { ...draft.games, [list]: tags },
    // A platform that gets games is switched on, as the Steam import does.
    platforms: tags.length ? PLATFORMS.filter((id) => id === list || draft.platforms.includes(id)) : draft.platforms,
  });
}

/** Picks or unpicks one game in a list of the draft. */
export function toggleDraftGame(list: LibraryList, tag: GameTag): void {
  const current = draftList(list);
  const key = normalizeGameName(tag.name);
  setDraftList(list, current.some((item) => normalizeGameName(item.name) === key) ? current.filter((item) => normalizeGameName(item.name) !== key) : [...current, tag]);
}

/** Adds the games a list does not have yet, as many as fit; says how many went in and how many did not. */
export function addDraftGames(list: LibraryList, tags: GameTag[]): { added: number; skipped: number } {
  const next = [...draftList(list)];
  const keys = new Set(next.map((tag) => looseKey(tag.name)));
  let added = 0;
  let skipped = 0;
  for (const tag of tags) {
    const key = looseKey(tag.name);
    if (!key || keys.has(key)) continue;
    if (next.length >= listLimit(list)) {
      skipped++;
      continue;
    }
    keys.add(key);
    next.push(tag);
    added++;
  }
  if (added) setDraftList(list, next);
  return { added, skipped };
}

// ── Handles ────────────────────────────────────────────────────────────────

function savedHandle(platform: HandlePlatform): string {
  return useApp.getState().profile?.platformAccounts?.find((account) => account.platform === platform)?.handle ?? "";
}

/** The handle fields as text, seeded from the saved accounts. */
export function handlesFromProfile(accounts: PlatformAccount[] | undefined): Partial<Record<HandlePlatform, string>> {
  return Object.fromEntries((accounts ?? []).map((account) => [account.platform, account.handle]));
}

/**
 * Saves what is typed in one handle field: a valid handle replaces the saved one, an empty
 * field removes it. Returns false when the text is not a valid handle or the server refused it.
 */
export async function commitHandle(platform: HandlePlatform): Promise<boolean> {
  const text = (useEditDraft.getState().handles[platform] ?? "").trim();
  const saved = savedHandle(platform);
  const handle = text ? normalizePlatformHandle(platform, text) : "";
  if (handle === null) return false;
  if (handle !== saved) {
    const updated = handle ? await api.setPlatformAccount(platform, handle) : await api.removePlatformAccount(platform);
    useApp.getState().setProfile(updated);
  }
  if (handle !== text || handle !== useEditDraft.getState().handles[platform]) {
    useEditDraft.setState({ handles: { ...useEditDraft.getState().handles, [platform]: handle } });
  }
  return true;
}

/** Saves every handle field of the given platforms before the profile itself is saved; toasts and returns false on the first bad one. */
export async function commitHandles(platforms: Platform[]): Promise<boolean> {
  for (const platform of HANDLE_PLATFORMS) {
    if (!platforms.includes(platform)) continue;
    try {
      if (await commitHandle(platform)) continue;
      useApp.getState().toast(translate("lib.handle.error", translate(`lib.handle.format.${platform}`)), "error");
    } catch (error) {
      useApp.getState().toast(errorMessage(error), "error");
    }
    return false;
  }
  return true;
}

function HandleField({ platform }: { platform: HandlePlatform }) {
  const t = useT();
  const text = useEditDraft((state) => state.handles[platform] ?? "");
  const saved = useApp((state) => state.profile?.platformAccounts?.find((account) => account.platform === platform)?.handle ?? "");
  const [busy, setBusy] = useState(false);
  const [touched, setTouched] = useState(false);
  const typed = text.trim();
  const normalized = typed ? normalizePlatformHandle(platform, typed) : "";
  const invalid = normalized === null;
  const isSaved = Boolean(saved) && normalized === saved;

  const set = (value: string) => useEditDraft.setState({ handles: { ...useEditDraft.getState().handles, [platform]: value } });
  const commit = async () => {
    setTouched(true);
    if (invalid || normalized === saved) return;
    setBusy(true);
    try {
      await commitHandle(platform);
      if (normalized) host.haptic("success");
    } catch (error) {
      useApp.getState().toastError(error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="col" style={{ gap: 6 }}>
      <label className={`lib-handle ${invalid && touched ? "invalid" : ""}`}>
        <span className="ico">
          <AtSign size={16} strokeWidth={2.4} />
        </span>
        <span className="col grow" style={{ gap: 1, minWidth: 0 }}>
          <span className="label">{t(`lib.handle.${platform}`)}</span>
          <input
            value={text}
            maxLength={HANDLE_INPUT_MAX}
            autoComplete="off"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            inputMode={platform === "Nintendo" ? "numeric" : undefined}
            enterKeyHint="done"
            placeholder={t(`lib.handle.placeholder.${platform}`)}
            onChange={(event) => set(formatHandleInput(platform, event.target.value))}
            onBlur={() => void commit()}
            onKeyDown={(event) => event.key === "Enter" && event.currentTarget.blur()}
          />
        </span>
        {busy ? (
          <Spinner size={18} />
        ) : isSaved ? (
          <span className="lib-saved" aria-hidden>
            <Check size={13} strokeWidth={3.2} />
          </span>
        ) : null}
        {typed && !busy && (
          <button
            type="button"
            className="lib-clear"
            aria-label={t("lib.handle.clear")}
            // Before the field's blur, so the cleared value is the one that gets saved.
            onPointerDown={(event) => event.preventDefault()}
            onClick={() => {
              set("");
              if (saved) {
                setBusy(true);
                void commitHandle(platform)
                  .catch((error) => useApp.getState().toastError(error))
                  .finally(() => setBusy(false));
              }
            }}
          >
            <X size={12} strokeWidth={3} />
          </button>
        )}
      </label>
      <p className={`lib-note ${invalid && touched ? "bad" : ""}`}>{invalid && touched ? t(`lib.handle.format.${platform}`) : typed ? t("lib.handle.privacy") : t(`lib.handle.format.${platform}`)}</p>
    </div>
  );
}

// ── Cards ──────────────────────────────────────────────────────────────────

/** The picked games of one list as cover tiles with a remove button. */
function Tiles({ list, tags }: { list: LibraryList; tags: GameTag[] }) {
  const t = useT();
  return (
    <div className="picked-strip lib-strip" role="list">
      <AnimatePresence initial={false} mode="popLayout">
        {tags.map((game) => (
          <motion.div
            layout
            key={normalizeGameName(game.name)}
            className="picked-tile"
            role="listitem"
            initial={{ opacity: 0, scale: 0.8 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.8 }}
            transition={{ type: "spring", stiffness: 460, damping: 34 }}
          >
            <GameArt name={game.name} src={game.coverUrl} className="art" />
            <span className="shade" />
            <span className="name">{game.name}</span>
            <button
              type="button"
              className="remove"
              aria-label={t("lib.remove", game.name)}
              onClick={() => {
                host.haptic("light");
                toggleDraftGame(list, game);
              }}
            >
              <X size={12} strokeWidth={3} />
            </button>
          </motion.div>
        ))}
      </AnimatePresence>
    </div>
  );
}

function ActionRow({ icon, label, accent, onClick }: { icon: ReactNode; label: string; accent?: boolean; onClick(): void }) {
  return (
    <button type="button" className={`lib-row ${accent ? "accent" : ""}`} onClick={onClick}>
      <span className="ico">{icon}</span>
      <span className="grow">{label}</span>
      <ChevronRight size={17} strokeWidth={2.4} className="chev" />
    </button>
  );
}

function PlatformCard({
  platform,
  onOpen,
  onSteamImport,
  xboxImport,
}: {
  platform: Platform;
  onOpen(view: LibraryView, list: LibraryList): void;
  onSteamImport?: () => void;
  xboxImport: boolean;
}) {
  const t = useT();
  const tags = useEditDraft((state) => state.games[platform]) ?? [];
  // Another platform has games this one could take.
  const canCopy = useEditDraft((state) => state.platforms.some((id) => id !== platform && (state.games[id]?.length ?? 0) > 0));
  const full = tags.length >= LIMITS.gamesPerPlatform;
  const access = LIBRARY_ACCESS[platform];
  const manualNote = access === "manual" && isHandlePlatform(platform) ? t(`lib.manual.${platform}`) : null;
  const open = (view: LibraryView) => {
    host.haptic("light");
    onOpen(view, platform);
  };

  return (
    <section className="lib-card" style={{ ["--brand" as string]: PLATFORM_INFO[platform].color } as CSSProperties} data-platform={platform}>
      <header className="lib-head">
        <PlatformMark platform={platform} size={40} />
        <span className="col grow" style={{ gap: 1, minWidth: 0 }}>
          <span className="lib-name ellipsis">{platformName(platform)}</span>
          <span className={`lib-sub ${full ? "full" : ""}`}>{tags.length ? t("lib.count", tags.length, LIMITS.gamesPerPlatform) : t("lib.empty")}</span>
        </span>
      </header>

      {isHandlePlatform(platform) && <HandleField platform={platform} />}

      {tags.length > 0 && <Tiles list={platform} tags={tags} />}

      <div className="lib-rows">
        <ActionRow accent icon={<Plus size={17} strokeWidth={2.8} />} label={t("lib.add")} onClick={() => open("games")} />
        <ActionRow icon={<ClipboardList size={16} strokeWidth={2.3} />} label={t("lib.paste")} onClick={() => open("paste")} />
        {canCopy && <ActionRow icon={<Copy size={16} strokeWidth={2.3} />} label={t("lib.copy")} onClick={() => open("copy")} />}
      </div>

      {platform === "Steam" && onSteamImport && (
        <button type="button" className="steam-import-row" onClick={onSteamImport}>
          <span className="mark">
            <IconLibrary size={20} />
          </span>
          <span className="col grow" style={{ gap: 2, minWidth: 0 }}>
            <span className="t">{t("lib.steam.row")}</span>
            <span className="s">{t("lib.steam.row.hint")}</span>
          </span>
          <ChevronRight size={18} strokeWidth={2.4} className="secondary" />
        </button>
      )}
      {platform === "Xbox" && xboxImport && (
        <button type="button" className="steam-import-row xbox" onClick={() => open("xbox")}>
          <span className="mark">
            <IconLibrary size={20} />
          </span>
          <span className="col grow" style={{ gap: 2, minWidth: 0 }}>
            <span className="t">{t("lib.xbox.row")}</span>
            <span className="s">{t("lib.xbox.row.hint")}</span>
          </span>
          <ChevronRight size={18} strokeWidth={2.4} className="secondary" />
        </button>
      )}
      {manualNote && <p className="lib-note">{manualNote}</p>}
    </section>
  );
}

function WantedCard({ onOpen }: { onOpen(view: LibraryView, list: LibraryList): void }) {
  const t = useT();
  const tags = useEditDraft((state) => state.wanted);
  return (
    <section className="lib-card wanted">
      <header className="lib-head">
        <span className="lib-heart">
          <IconLike size={20} />
        </span>
        <span className="col grow" style={{ gap: 1, minWidth: 0 }}>
          <span className="lib-name ellipsis">{t("lib.wanted")}</span>
          <span className={`lib-sub ${tags.length >= LIMITS.wantedGames ? "full" : ""}`}>{tags.length ? t("lib.count", tags.length, LIMITS.wantedGames) : t("lib.wanted.hint")}</span>
        </span>
      </header>
      {tags.length > 0 && <Tiles list="wanted" tags={tags} />}
      <div className="lib-rows">
        <ActionRow
          accent
          icon={<Plus size={17} strokeWidth={2.8} />}
          label={t("lib.add")}
          onClick={() => {
            host.haptic("light");
            onOpen("games", "wanted");
          }}
        />
      </div>
    </section>
  );
}

/** The platform cards of the edit draft, in catalog order; `wanted` adds the "want to play" card after them. */
export function PlatformLibrary({
  onOpen,
  onSteamImport,
  wanted,
}: {
  onOpen(view: LibraryView, list: LibraryList): void;
  /** Opens the Steam import; without it the Steam card has no import row. */
  onSteamImport?: () => void;
  wanted?: boolean;
}) {
  const platforms = useEditDraft((state) => state.platforms);
  const xboxImport = useApp((state) => Boolean(state.config?.xboxImport));
  return (
    <div className="lib-cards">
      {PLATFORMS.filter((id) => platforms.includes(id)).map((id) => (
        <PlatformCard key={id} platform={id} onOpen={onOpen} onSteamImport={onSteamImport} xboxImport={xboxImport} />
      ))}
      {wanted && <WantedCard onOpen={onOpen} />}
    </div>
  );
}

// ── Other people's profiles ────────────────────────────────────────────────

/** The platform handles of a profile: one row per account with a copy button. */
export function HandleList({ accounts, hint, inset }: { accounts: PlatformAccount[]; hint?: string; /** Side padding for screens whose container has none. */ inset?: boolean }) {
  const t = useT();
  if (!accounts.length) return null;
  return (
    <section className="col" style={{ gap: 10, padding: inset ? "0 16px" : undefined }}>
      <div className="col" style={{ gap: 2 }}>
        <span style={{ fontSize: 18, fontWeight: 800 }}>{t("lib.accounts.title")}</span>
        {hint && <span className="lib-note" style={{ margin: 0 }}>{hint}</span>}
      </div>
      <div className="lib-chips">
        {accounts.map((account) => (
          <HandleChip key={account.platform} account={account} />
        ))}
      </div>
    </section>
  );
}

/** A platform handle: tap copies it; a Steam handle also links to the profile. */
function HandleChip({ account }: { account: PlatformAccount }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    if (!(await copyText(account.handle))) return;
    host.haptic("success");
    setCopied(true);
    useApp.getState().toast(t("lib.handle.copied"), "success");
    setTimeout(() => setCopied(false), 1600);
  };
  return (
    <span className="lib-chip">
      <button type="button" className="main" onClick={() => void copy()} aria-label={t("lib.handle.copy", account.handle)}>
        <PlatformMark platform={account.platform} size={34} />
        <span className="col grow" style={{ gap: 1, minWidth: 0 }}>
          <span className="label">{t(`lib.handle.${account.platform}`)}</span>
          <span className="value ellipsis">{account.handle}</span>
        </span>
        <span className="copy">{copied ? <Check size={14} strokeWidth={3} /> : <Copy size={14} strokeWidth={2.4} />}</span>
      </button>
      {account.url && (
        <button type="button" className="link" onClick={() => host.openLink(account.url!)} aria-label={t("lib.handle.open")}>
          <ExternalLink size={14} strokeWidth={2.4} />
        </button>
      )}
    </span>
  );
}
