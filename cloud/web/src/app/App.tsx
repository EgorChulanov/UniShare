import { AnimatePresence, motion } from "framer-motion";
import { TabBar as GlassTabBar } from "glisse";
import { useEffect, useLayoutEffect, useRef, type AnchorHTMLAttributes, type ReactNode } from "react";
import { resolvedTheme, useApp, useUnreadCount, type Overlay, type Tab } from "./store";
import { platform } from "../platform/platform";
import { useT } from "../i18n/i18n";
import { Avatar, BrandBackground, GlassIconButton, Spinner, Toasts } from "../components/ui";
import { IconChats, IconFeed, IconSearch } from "../components/icons";
import { Landing, AuthErrorScreen } from "../screens/Landing";
import { Onboarding } from "../screens/Onboarding";
import { Greeting } from "../screens/Greeting";
import { FeedScreen } from "../screens/FeedScreen";
import { ChatsScreen } from "../screens/ChatsScreen";
import { ProfileScreen } from "../screens/ProfileScreen";
import { SearchScreen, GameSheet, PlatformSheet } from "../screens/SearchScreen";
import { ProfileDetailSheet } from "../screens/ProfileDetail";
import { ChatSheet } from "../screens/ChatView";
import { AdminSheet } from "../screens/AdminSheet";
import { BugReportSheet } from "../screens/BugReportSheet";
import { SteamImportSheet } from "../screens/SteamImportSheet";
import { LibrarySheet } from "../screens/LibrarySheets";
import { AvatarPickerSheet } from "../screens/AvatarPickerSheet";
import { InviteSheet } from "../screens/InviteSheet";
import { StoryViewer } from "../screens/StoryViewer";
import { SettingsSheet } from "../screens/SettingsSheet";
import { EditProfileSheet, SubscriptionEditorSheet } from "../screens/EditProfileSheet";
import { SkillsSheet } from "../screens/SkillsSheet";
import { AirShareSheet } from "../screens/AirShareSheet";
import { LinkAccountsSheet } from "../screens/LinkSheet";
import { ReportSheet } from "../screens/ReportSheet";
import { RatingSheet } from "../screens/RatingSheet";
import { TransparencySheet } from "../screens/TransparencySheet";
// VK round: legal texts inside the app, and the confirmation an account-linking link ends in.
import { LegalSheet } from "../screens/LegalSheet";
import { LinkConfirmSheet } from "../screens/LinkConfirmSheet";

let booted = false;
const COLORS = { light: "#F6F5FA", dark: "#0D0B19" };

function useThemeSync() {
  const theme = useApp(resolvedTheme);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    platform.applyColors(COLORS[theme], COLORS[theme]);
  }, [theme]);
}

export function App() {
  const phase = useApp((state) => state.phase);
  const profile = useApp((state) => state.profile);
  const showGreeting = useApp((state) => state.showGreeting);
  useThemeSync();

  useEffect(() => {
    // StrictMode runs effects twice in development; boot exactly once.
    if (booted) return;
    booted = true;
    void useApp.getState().boot();
  }, []);

  let content: ReactNode;
  if (phase === "booting" || phase === "signing_in") {
    content = (
      <div className="center" style={{ height: "100%" }}>
        <Spinner size={30} />
      </div>
    );
  } else if (phase === "signed_out") {
    content = <Landing />;
  } else if (phase === "auth_error") {
    content = <AuthErrorScreen />;
  } else if (profile && !profile.onboardingComplete) {
    content = <Onboarding />;
  } else if (showGreeting) {
    content = <Greeting />;
  } else {
    content = <MainShell />;
  }

  return (
    <>
      <BrandBackground />
      <div className="app">{content}</div>
      {/* Above every screen: an account-linking link can be opened before onboarding is finished. */}
      <LinkConfirmSheet />
      <Toasts />
    </>
  );
}

function MainShell() {
  const tab = useApp((state) => state.tab);
  const overlays = useApp((state) => state.overlays);

  // Desktop: Escape closes the top sheet, like the close button. Nested layers
  // (lightbox, confirmations, menus) claim the key first through useEscape.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      if (useApp.getState().overlays.length) useApp.getState().pop();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <>
      <AnimatePresence mode="wait" initial={false}>
        <motion.div
          key={tab}
          style={{ position: "absolute", inset: 0 }}
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.16 }}
        >
          {tab === "feed" && <FeedScreen />}
          {tab === "chats" && <ChatsScreen />}
          {tab === "profile" && <ProfileScreen />}
          {tab === "search" && <SearchScreen />}
        </motion.div>
      </AnimatePresence>
      <TabBar />
      <AnimatePresence>
        {overlays.map((overlay, index) => (
          // One stacking layer per overlay, above the tab bar: the last opened is drawn on top
          // whatever its type (a chat over a sheet, a sheet opened from a chat).
          <div key={`${overlay.type}-${index}`} style={{ position: "relative", zIndex: 50 + index }}>
            <OverlayView overlay={overlay} />
          </div>
        ))}
      </AnimatePresence>
    </>
  );
}

function OverlayView({ overlay }: { overlay: Overlay }) {
  switch (overlay.type) {
    case "profile":
      return <ProfileDetailSheet uid={overlay.uid} card={overlay.card} source={overlay.source} />;
    case "chat":
      return <ChatSheet chatId={overlay.chatId} />;
    case "story":
      return <StoryViewer index={overlay.index} />;
    case "settings":
      return <SettingsSheet />;
    case "edit":
      return <EditProfileSheet />;
    case "subscription":
      return <SubscriptionEditorSheet name={overlay.name} />;
    case "skills":
      return <SkillsSheet />;
    case "airshare":
      return <AirShareSheet />;
    case "game":
      return <GameSheet game={overlay.game} />;
    case "platform":
      return <PlatformSheet platformId={overlay.platform} />;
    case "link":
      return <LinkAccountsSheet />;
    case "report":
      return <ReportSheet uid={overlay.uid} username={overlay.username} />;
    case "rating":
      return <RatingSheet chatId={overlay.chatId} uid={overlay.uid} username={overlay.username} />;
    case "transparency":
      return <TransparencySheet />;
    case "admin":
      return <AdminSheet view={overlay.view} />;
    case "bug":
      return <BugReportSheet />;
    case "steamImport":
      return <SteamImportSheet />;
    case "library":
      return <LibrarySheet view={overlay.view} list={overlay.list} />;
    case "avatar":
      return <AvatarPickerSheet />;
    case "invite":
      return <InviteSheet />;
    case "legal":
      return <LegalSheet doc={overlay.doc} />;
  }
}

/** Where the bar docks under the chat list (global.css, glass-nav.css). */
const DOCKS = "(min-width: 1000px)";

/**
 * glisse draws a tab that has an `href` through its `link` component. Every tab gets one (its id),
 * and this renders it as a link-free anchor that acts as a button: the tabs stay buttons in the Tab
 * order marked with aria-current, as before, instead of glisse's tablist. glisse leaves the arrow
 * keys alone on an anchor, so ← / → still reach the feed's pass / like after a tab was clicked or
 * focused, as with the old buttons; Enter and Space press it, as they press a button.
 */
function TabLink({ href: _href, onKeyDown, ...props }: AnchorHTMLAttributes<HTMLAnchorElement>) {
  return (
    <a
      {...props}
      role="button"
      tabIndex={0}
      onKeyDown={(event) => {
        onKeyDown?.(event);
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        if (!event.repeat) event.currentTarget.click();
      }}
    />
  );
}

/**
 * TabBarView.swift on glisse: a Liquid Glass bar with icon-only feed / chats / profile tabs, whose
 * selection is a lens that springs between them, follows a drag and lifts while held, plus the
 * round glass search button. Collapsed (scrolling, or searching) the bar folds into one glass circle
 * for the shown tab. Both stay mounted and fade on the glass itself (glass-nav.css): opacity on an
 * ancestor would cut the glass off from what is behind it, and resizing it would build a new SVG
 * filter for every in-between width. At rest the glass is frosted; it bends what is behind it only
 * while held (glass-nav.css), as a refracting backdrop is redrawn on every frame anything moves.
 */
function TabBar() {
  const t = useT();
  const tab = useApp((state) => state.tab);
  const collapsed = useApp((state) => state.tabBarCollapsed);
  const lastTab = useApp((state) => state.lastTab);
  // Sheets and pushed screens cover the tab bar, as on iOS; on desktop it would poke out under a dialog.
  const hidden = useApp((state) => state.overlays.length > 0);
  const setTab = useApp((state) => state.setTab);
  const profile = useApp((state) => state.profile);
  const unread = useUnreadCount();
  // Not part of the tab's name, as before (the old tabs were named by aria-label alone).
  const badge = unread > 0 && (
    <span className="badge red" aria-hidden>
      {unread > 99 ? "99+" : unread}
    </span>
  );
  // Icons sit in a span so glisse's 26px rule for a tab's own <svg> leaves our sizes alone. Each
  // glyph carries its outline and its solid drawing; glass-nav.css shows the solid one where the
  // tab is drawn selected (glisse's tinted copy, the lens, the collapsed circle).
  const pair = (Icon: typeof IconFeed) => (
    <>
      <Icon size={27} className="tab-line" />
      <Icon size={27} className="tab-solid" filled />
    </>
  );
  const glyph = (id: Exclude<Tab, "search">, withBadge = false): ReactNode =>
    id === "feed" ? (
      <span className="tab-glyph">{pair(IconFeed)}</span>
    ) : id === "chats" ? (
      <span className="tab-glyph">
        {pair(IconChats)}
        {withBadge && badge}
      </span>
    ) : (
      <span className="tab-glyph tab-avatar">
        <Avatar url={profile?.avatarUrl} name={profile?.username} size={32} />
      </span>
    );
  const labels = { feed: t("tab.feed"), chats: t("tab.chats"), profile: t("tab.profile") };
  // The label is the tab's accessible name; glass-nav.css hides it, as the tabs are icon-only.
  const items = (["feed", "chats", "profile"] as const).map((id) => ({ value: id, href: id, label: labels[id], icon: glyph(id) }));
  // iOS 26: while searching, the tabs shrink into one button for the last tab.
  const searching = tab === "search";
  const isCollapsed = collapsed || searching;
  const shown = searching ? lastTab : tab;
  // On desktop the bar narrows to dock under the chat list (glass-nav.css). The glass takes its new
  // width at once (a resized glass is a new SVG filter), so its slot does too rather than spring.
  const docked = tab === "chats";
  const slot = useRef<HTMLDivElement>(null);
  // The half of the bar that collapses or expands becomes inert, which would drop keyboard focus to
  // <body>: read before the commit whether that half holds focus, then move it to the other half.
  const focusInSlot = slot.current?.contains(document.activeElement) ?? false;
  useLayoutEffect(() => {
    const element = slot.current;
    if (!element || !focusInSlot) return;
    const target = isCollapsed ? element.querySelector<HTMLElement>(".g-tab-mini") : element.querySelector<HTMLElement>('.g-tab-full [aria-current="page"]');
    target?.focus({ preventScroll: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isCollapsed]);
  useLayoutEffect(() => {
    const element = slot.current;
    if (!element || !window.matchMedia(DOCKS).matches) return;
    element.style.transition = "none";
    const frame = requestAnimationFrame(() => element.style.removeProperty("transition"));
    return () => cancelAnimationFrame(frame);
  }, [docked]);

  return (
    <AnimatePresence>
      {!hidden && (
        <motion.nav
          className={`tabbar-wrap ${tab === "search" ? "searching" : ""} ${tab === "chats" ? "chats" : ""}`}
          aria-label={t("tab.navigation")}
          // Slides only: fading it would leave the glass without a backdrop until it is opaque.
          initial={{ y: 140 }}
          animate={{ y: 0 }}
          exit={{ y: 140 }}
          transition={{ type: "spring", stiffness: 380, damping: 34 }}
        >
          <div ref={slot} className={`g-tab-slot ${isCollapsed ? "collapsed" : ""}`}>
            <div className="g-tab-full" inert={isCollapsed}>
              <GlassTabBar className="g-tabbar" items={items} value={shown} onValueChange={(value) => setTab(value as Tab)} link={TabLink} role={undefined} />
              {/* Over the bar rather than in the chats glyph: glisse draws the selected tab as a
                  clipped, tinted copy under the selection's veil, which would cut and pale it. */}
              {badge && <span className="g-tab-badge">{badge}</span>}
            </div>
            <div className="g-tab-mini-wrap" inert={!isCollapsed}>
              <GlassIconButton
                size={64}
                className="g-tab-mini"
                icon={
                  <>
                    {!searching && <span className="g-tab-mini-pill" />}
                    {glyph(shown, true)}
                  </>
                }
                tint={searching ? undefined : "var(--tab-tint)"}
                aria-label={labels[shown]}
                aria-current={tab === shown}
                onClick={() => {
                  if (searching) setTab(lastTab);
                  else useApp.setState({ tabBarCollapsed: false });
                }}
              />
            </div>
          </div>
          <GlassIconButton
            size={64}
            className="g-search-fab"
            icon={<IconSearch strokeWidth={searching ? 2.6 : 2.2} />}
            style={{ ["--g-icon" as string]: "26px" }}
            tint={searching ? "var(--tab-tint)" : undefined}
            aria-label={t("search")}
            onClick={() => setTab("search")}
          />
        </motion.nav>
      )}
    </AnimatePresence>
  );
}
