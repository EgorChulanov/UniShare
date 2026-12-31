// Port of UniShare/Features/Chat/ChatView.swift.
import { AnimatePresence, motion, useIsPresent } from "framer-motion";
import { ArrowUp, CheckCircle2, ChevronLeft, ChevronRight, Clock, Flag, Images, Star, Trash2, UserX } from "lucide-react";
import { IconSafety } from "../components/icons";
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type ChangeEvent, type ComponentProps, type KeyboardEvent, type UIEvent } from "react";
import type { MenuEntry } from "glisse";
import type { ChatDetails, ChatMessage, DirectContact } from "@unishare/shared";
import { useApp } from "../app/store";
import { ApiError, api, compressImage, mediaUrl } from "../lib/api";
import { realtime } from "../lib/realtime";
import { platform } from "../platform/platform";
import { errorMessage, useI18n, useT } from "../i18n/i18n";
import { ActionSheet, Avatar, GlassIconButton, GlassMenu, PROVIDER_COLORS, ProviderIcon, SelectedDot, Spinner, useEscape } from "../components/ui";

const PAGE_SIZE = 50;
const TYPING_INTERVAL = 2500;
const EMPTY: ChatMessage[] = [];

export function ChatSheet({ chatId }: { chatId: string }) {
  // Closes this chat only: a request may finish after it was closed or covered by a sheet.
  // Once a pop is on its way, later calls (the list update right after it) do nothing.
  const closing = useRef(false);
  // A sheet on its way out (already closed through history) never pops again; the
  // ref is read at call time, since block/delete/404 handlers hold an older `close`.
  // A sheet that was closing can be reused when a chat opens at the same layer during its exit.
  const isPresent = useIsPresent();
  const presentRef = useRef(isPresent);
  useLayoutEffect(() => {
    presentRef.current = isPresent;
    if (isPresent) closing.current = false;
  }, [isPresent]);
  const close = useCallback(() => {
    const top = useApp.getState().overlays.at(-1);
    if (!presentRef.current || closing.current || top?.type !== "chat" || top.chatId !== chatId) return;
    closing.current = true;
    useApp.getState().pop();
  }, [chatId]);
  return (
    <motion.div className="pushed" initial={{ x: "100%" }} animate={{ x: 0 }} exit={{ x: "100%" }} transition={{ type: "spring", stiffness: 420, damping: 42 }}>
      <ChatView chatId={chatId} onClose={close} />
    </motion.div>
  );
}

function removeLocalMessage(chatId: string, messageId: string) {
  const list = useApp.getState().messages[chatId];
  if (list) useApp.getState().setMessages(chatId, list.filter((message) => message.id !== messageId));
}

export function ChatView({ chatId, embedded, onClose }: { chatId: string; embedded?: boolean; onClose?(): void }) {
  const t = useT();
  const language = useI18n((state) => state.language);
  const me = useApp((state) => state.profile?.uid);
  const messages = useApp((state) => state.messages[chatId] ?? EMPTY);
  const summary = useApp((state) => state.chats.find((chat) => chat.id === chatId));
  const isTyping = useApp((state) => Boolean(state.typing[chatId]));

  const [details, setDetails] = useState<ChatDetails | null>(null);
  const [loading, setLoading] = useState(true);
  const [hasMore, setHasMore] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [pending, setPending] = useState<Set<string>>(() => new Set());
  const [confirmBlock, setConfirmBlock] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [lightbox, setLightbox] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);

  const listRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const lastTypingRef = useRef(0);
  const prependRef = useRef<number | null>(null);
  const lastIdRef = useRef<string | null>(null);

  const partner = details?.partner ?? summary?.partner ?? null;
  const close = useCallback(() => onClose?.(), [onClose]);

  // Escape closes the photo, not the whole chat (the menu and the action sheets handle it themselves).
  useEscape(() => setLightbox(null), lightbox !== null);

  // The chat left the list while open (blocked from the partner's profile, deleted elsewhere): close it.
  // Retried whenever the overlay stack changes, since a covered chat closes once it is on top again.
  const overlayCount = useApp((state) => state.overlays.length);
  const listedRef = useRef(false);
  useEffect(() => {
    if (summary) listedRef.current = true;
    else if (listedRef.current) close();
  }, [summary, close, overlayCount]);

  const markRead = useCallback(() => {
    void api.markRead(chatId).catch(() => undefined);
    useApp.setState((state) => ({ chats: state.chats.map((chat) => (chat.id === chatId ? { ...chat, unread: 0 } : chat)) }));
  }, [chatId]);

  // Chat details (contacts, review permission) — a 404 means blocked/removed.
  useEffect(() => {
    let cancelled = false;
    api
      .chat(chatId)
      .then((value) => !cancelled && setDetails(value))
      .catch((error) => {
        if (cancelled) return;
        if (error instanceof ApiError && error.status === 404) {
          useApp.getState().toast(t("chat.blocked"), "error");
          useApp.setState((state) => ({ chats: state.chats.filter((chat) => chat.id !== chatId) }));
          close();
        }
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatId]);

  // RatingSheet reports a submitted review so the banner disappears.
  useEffect(() => {
    const onReviewed = (event: Event) => {
      if ((event as CustomEvent<string>).detail === chatId) setDetails((current) => (current ? { ...current, canReview: false } : current));
    };
    window.addEventListener("unishare:reviewed", onReviewed);
    return () => window.removeEventListener("unishare:reviewed", onReviewed);
  }, [chatId]);

  // Latest messages.
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    api
      .messages(chatId)
      .then((list) => {
        if (cancelled) return;
        useApp.getState().setMessages(chatId, list);
        setHasMore(list.length >= PAGE_SIZE);
        markRead();
      })
      .catch((error) => !cancelled && !(error instanceof ApiError && error.status === 404) && useApp.getState().toastError(error))
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [chatId, markRead]);

  // Scroll handling: keep position when older messages are prepended,
  // stick to the bottom for new ones.
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    if (prependRef.current !== null) {
      list.scrollTop += list.scrollHeight - prependRef.current;
      prependRef.current = null;
      return;
    }
    const last = messages[messages.length - 1];
    if (!last || last.id === lastIdRef.current) return;
    const firstRender = lastIdRef.current === null;
    lastIdRef.current = last.id;
    const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 160;
    if (firstRender || nearBottom || last.senderId === me) {
      list.scrollTo({ top: list.scrollHeight, behavior: firstRender ? "auto" : "smooth" });
    }
    if (!firstRender && last.senderId !== me && document.visibilityState === "visible") markRead();
  }, [messages, me, markRead]);

  // Mark as read when the app returns to the foreground on this chat.
  useEffect(() => {
    const onVisible = () => document.visibilityState === "visible" && markRead();
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [markRead]);

  const loadOlder = async () => {
    const current = useApp.getState().messages[chatId] ?? [];
    if (!current.length || loadingOlder || !hasMore) return;
    setLoadingOlder(true);
    try {
      const older = await api.messages(chatId, current[0].createdAt);
      setHasMore(older.length >= PAGE_SIZE);
      if (older.length) {
        prependRef.current = listRef.current?.scrollHeight ?? null;
        const latest = useApp.getState().messages[chatId] ?? [];
        const known = new Set(latest.map((message) => message.id));
        useApp.getState().setMessages(chatId, [...older.filter((message) => !known.has(message.id)), ...latest]);
      }
    } catch (error) {
      useApp.getState().toastError(error);
    } finally {
      setLoadingOlder(false);
    }
  };

  const onScroll = (event: UIEvent<HTMLDivElement>) => {
    if (event.currentTarget.scrollTop < 80) void loadOlder();
  };

  const autosize = () => {
    const area = textareaRef.current;
    if (!area) return;
    area.style.height = "auto";
    area.style.height = `${Math.min(area.scrollHeight, 140)}px`;
  };

  const onChange = (event: ChangeEvent<HTMLTextAreaElement>) => {
    setText(event.target.value);
    autosize();
    const now = Date.now();
    if (event.target.value && now - lastTypingRef.current > TYPING_INTERVAL) {
      lastTypingRef.current = now;
      realtime.send({ type: "typing", chatId });
    }
  };

  const reportSendError = (error: unknown) => {
    if (error instanceof ApiError && error.code === "content_blocked") useApp.getState().toast(t("chat.error.content.blocked"), "error");
    else useApp.getState().toast(errorMessage(error), "error");
  };

  const addPending = (id: string) => setPending((set) => new Set(set).add(id));
  const clearPending = (id: string) =>
    setPending((set) => {
      const next = new Set(set);
      next.delete(id);
      return next;
    });

  const optimistic = (id: string, values: Pick<ChatMessage, "text" | "imageUrl">): ChatMessage => ({
    id,
    chatId,
    senderId: me ?? "",
    createdAt: new Date().toISOString(),
    readAt: null,
    ...values,
  });

  const sendText = async () => {
    const value = text.trim();
    if (!value || sending || !me) return;
    const id = crypto.randomUUID();
    setText("");
    requestAnimationFrame(autosize);
    addPending(id);
    useApp.getState().upsertMessage(optimistic(id, { text: value, imageUrl: null }));
    platform.haptic("light");
    try {
      const saved = await api.sendMessage(chatId, { id, text: value });
      useApp.getState().upsertMessage(saved);
    } catch (error) {
      removeLocalMessage(chatId, id);
      setText((current) => current || value);
      reportSendError(error);
    } finally {
      clearPending(id);
    }
  };

  const sendImage = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file || !me) return;
    const id = crypto.randomUUID();
    setSending(true);
    let preview: string | null = null;
    try {
      const image = await compressImage(file);
      preview = URL.createObjectURL(image);
      addPending(id);
      useApp.getState().upsertMessage(optimistic(id, { text: null, imageUrl: preview }));
      const { imageUrl } = await api.uploadChatImage(chatId, image);
      const saved = await api.sendMessage(chatId, { id, imageUrl });
      useApp.getState().upsertMessage(saved);
    } catch (error) {
      removeLocalMessage(chatId, id);
      reportSendError(error);
    } finally {
      clearPending(id);
      setSending(false);
      if (preview) setTimeout(() => URL.revokeObjectURL(preview!), 30_000);
    }
  };

  // The glass buttons re-measure on every render, so they get callbacks that outlive a keystroke.
  const sendLatest = useRef(sendText);
  sendLatest.current = sendText;
  const onSend = useCallback(() => void sendLatest.current(), []);
  const pickImage = useCallback(() => fileRef.current?.click(), []);

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    const desktop = window.matchMedia("(pointer: fine)").matches;
    if (event.key === "Enter" && !event.shiftKey && desktop && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void sendText();
    }
  };

  const openProfile = useCallback(() => {
    if (partner) useApp.getState().push({ type: "profile", uid: partner.uid, card: partner });
  }, [partner]);
  const report = useCallback(() => {
    if (partner) useApp.getState().push({ type: "report", uid: partner.uid, username: partner.username });
  }, [partner]);
  const askBlock = useCallback(() => setConfirmBlock(true), []);
  const askDelete = useCallback(() => setConfirmDelete(true), []);

  const block = async () => {
    setConfirmBlock(false);
    if (!partner) return;
    try {
      await api.block(partner.uid);
      useApp.setState((state) => ({ chats: state.chats.filter((chat) => chat.id !== chatId) }));
      useApp.getState().toast(t("chat.blocked"), "success");
      close();
    } catch (error) {
      useApp.getState().toastError(error);
    }
  };

  const remove = async () => {
    setConfirmDelete(false);
    try {
      await api.hideChat(chatId);
      useApp.setState((state) => ({ chats: state.chats.filter((chat) => chat.id !== chatId) }));
      useApp.getState().toast(t("chat.deleted"), "success");
      close();
    } catch (error) {
      useApp.getState().toastError(error);
    }
  };

  const status = isTyping ? t("chat.typing") : partner?.isOnline ? t("chat.online") : t("chat.offline");

  return (
    <div className="col" style={{ flex: 1, minHeight: 0, height: "100%", width: "100%" }}>
      <ChatHeader
        partner={partner}
        status={status}
        statusColor={isTyping ? "var(--accent-text)" : partner?.isOnline ? "var(--green)" : "var(--text-2)"}
        contacts={details?.contacts}
        embedded={embedded}
        onBack={close}
        onOpenProfile={openProfile}
        onReport={report}
        onBlock={askBlock}
        onDelete={askDelete}
      />

      <div className="messages" ref={listRef} onScroll={onScroll}>
        <div className="safety" style={{ marginBottom: 4 }}>
          <IconSafety size={20} color="var(--accent-text)" style={{ flexShrink: 0 }} />
          <span>{t("chat.safety.notice")}</span>
        </div>
        {(loadingOlder || (loading && messages.length === 0)) && (
          <div className="center" style={{ padding: 12 }}>
            <Spinner size={22} />
          </div>
        )}
        {messages.map((message) => {
          const mine = message.senderId === me;
          const time = new Date(message.createdAt).toLocaleTimeString(language, { hour: "2-digit", minute: "2-digit" });
          const image = mediaUrl(message.imageUrl);
          return (
            <div key={message.id} className={`msg ${mine ? "mine" : "theirs"}`}>
              {image && <img className="photo" src={image} alt={t("chat.photo")} loading="lazy" onClick={() => setLightbox(image)} />}
              {message.text && <div className="bubble">{message.text}</div>}
              <div className="meta">
                {time}
                {mine &&
                  (pending.has(message.id) ? (
                    <Clock size={11} />
                  ) : message.readAt ? (
                    <SelectedDot size={13} />
                  ) : (
                    <CheckCircle2 size={12} />
                  ))}
              </div>
            </div>
          );
        })}
      </div>

      {details?.canReview && messages.length > 0 && partner && (
        <button className="confirm-banner" onClick={() => useApp.getState().push({ type: "rating", chatId, uid: partner.uid, username: partner.username })}>
          <Star size={20} fill="var(--yellow)" color="var(--yellow)" />
          <span className="col grow" style={{ gap: 2 }}>
            <span style={{ fontSize: 13, fontWeight: 600 }}>{t("chat.review.title")}</span>
            <span className="secondary" style={{ fontSize: 11 }}>
              {t("chat.review.subtitle")}
            </span>
          </span>
          <ChevronRight size={13} className="secondary" />
        </button>
      )}

      <div className="input-bar">
        <input ref={fileRef} type="file" accept="image/*" hidden onChange={sendImage} />
        <AttachButton busy={sending} onClick={pickImage} />
        <textarea ref={textareaRef} rows={1} value={text} maxLength={1000} placeholder={t("chat.placeholder")} onChange={onChange} onKeyDown={onKeyDown} enterKeyHint="send" />
        <SendButton ready={Boolean(text.trim())} onClick={onSend} />
      </div>

      {lightbox && (
        <div className="lightbox" onClick={() => setLightbox(null)} role="dialog" aria-modal>
          <img src={lightbox} alt={t("chat.photo")} />
        </div>
      )}

      <AnimatePresence>
        {confirmBlock && (
          <ActionSheet
            title={t("chat.block.confirmation")}
            actions={[{ label: t("chat.block"), destructive: true, onSelect: () => void block() }]}
            cancelLabel={t("cancel")}
            onCancel={() => setConfirmBlock(false)}
          />
        )}
      </AnimatePresence>
      <AnimatePresence>
        {confirmDelete && (
          <ActionSheet
            title={t("chat.delete.confirm")}
            actions={[{ label: t("chat.delete"), destructive: true, onSelect: () => void remove() }]}
            cancelLabel={t("cancel")}
            onCancel={() => setConfirmDelete(false)}
          />
        )}
      </AnimatePresence>
    </div>
  );
}

/**
 * Back, the partner and the glass "more" menu. Memoised, like the composer buttons below: glass
 * measures itself on every render, and the chat renders on every keystroke and message.
 */
const ChatHeader = memo(function ChatHeader({
  partner,
  status,
  statusColor,
  contacts,
  embedded,
  onBack,
  onOpenProfile,
  onReport,
  onBlock,
  onDelete,
}: {
  partner: ChatDetails["partner"] | null;
  status: string;
  statusColor: string;
  contacts?: DirectContact[];
  embedded?: boolean;
  onBack(): void;
  onOpenProfile(): void;
  onReport(): void;
  onBlock(): void;
  onDelete(): void;
}) {
  const t = useT();
  const items: MenuEntry[] = [
    ...(contacts ?? []).map((contact) => ({
      label: t(contact.provider === "telegram" ? "chat.contact.telegram" : "chat.contact.vk"),
      icon: (
        <span className="platform-badge gs-menu-badge" style={{ background: PROVIDER_COLORS[contact.provider] }}>
          <ProviderIcon provider={contact.provider} size={12} />
        </span>
      ),
      onSelect: () => platform.openLink(contact.url),
    })),
    ...(contacts?.length ? (["separator"] as const) : []),
    ...(partner ? [{ label: t("chat.report"), icon: <Flag />, destructive: true, onSelect: onReport }] : []),
    { label: t("chat.block"), icon: <UserX />, destructive: true, onSelect: onBlock },
    { label: t("chat.delete"), icon: <Trash2 />, destructive: true, onSelect: onDelete },
  ];
  return (
    <header className={`nav-header chat-nav${embedded ? " embedded" : ""}`}>
      <div className="lead">{!embedded && <GlassIconButton icon={<ChevronLeft strokeWidth={2.6} />} onClick={onBack} aria-label={t("chat.back")} />}</div>
      <button className="principal" onClick={onOpenProfile} disabled={!partner}>
        <Avatar url={partner?.avatarUrl} name={partner?.username} size={36} />
        <span className="col" style={{ minWidth: 0, alignItems: "flex-start", gap: 1 }}>
          <span className="ellipsis" style={{ fontSize: 17, fontWeight: 700, maxWidth: "100%" }}>
            {partner?.username ?? ""}
          </span>
          <span style={{ fontSize: 13, fontWeight: 600, color: statusColor }}>{status}</span>
        </span>
      </button>
      <div className="trail">
        <GuardedMenu accent items={items} aria-label={t("chat.more")} />
      </div>
    </header>
  );
});

/**
 * GlassMenu that keeps a tap to itself, as our menus always did. glisse closes its card on a press
 * outside it and picks an item on the press's release, but lets the tap's click through: dismissing
 * the menu would also open the partner's profile, focus the composer or close the sheet, and on a
 * phone the click of a chosen item would land on what the item opened under the finger (the block
 * confirmation's backdrop, which cancels it). So a clear layer lies just under the card (z-index 10
 * in glisse) while the menu is open, and a press while it is open holds the layer and swallows the
 * press's click, wherever it lands.
 */
export function GuardedMenu(props: ComponentProps<typeof GlassMenu>) {
  const host = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  const [pressed, setPressed] = useState(false);
  const letGo = useRef<(() => void) | null>(null);
  // The menu keeps its open state to itself; its trigger's aria-expanded shows it.
  useEffect(() => {
    const trigger = host.current?.querySelector(".lg-menu > .lg-button");
    if (!trigger) return;
    const observer = new MutationObserver(() => setOpen(trigger.getAttribute("aria-expanded") === "true"));
    observer.observe(trigger, { attributes: true, attributeFilter: ["aria-expanded"] });
    return () => observer.disconnect();
  }, []);
  // On the window, which hears a press before glisse's capturing listener on the document closes the
  // menu (that re-render would drop the layer before React heard of the press).
  useEffect(() => {
    if (!open) return;
    const down = (event: PointerEvent) => {
      // Any press but on the trigger (under the card anyway): on the layer, on the card, or on what the
      // layer cannot cover, such as the backdrop beside a sheet that is a dialog on a wide screen.
      const trigger = host.current?.querySelector<HTMLElement>(".lg-menu > .lg-button");
      if (!trigger || trigger.contains(event.target as Node)) return;
      // The card opens over its trigger, with its first row where the trigger was: a press there
      // closes the menu, as a second tap on the trigger always did, instead of picking that row.
      const box = trigger.getBoundingClientRect();
      const onTrigger = event.clientX >= box.left && event.clientX <= box.right && event.clientY >= box.top && event.clientY <= box.bottom;
      letGo.current?.();
      let timer = 0;
      // glisse picks the item with a synthetic click, and a keyboard press gives no pointer down.
      const click = (next: MouseEvent) => {
        if (!next.isTrusted) return;
        next.stopPropagation();
        next.preventDefault();
        release();
      };
      // A press that ends without a click (dragged away, scrubbed) lets go a moment later, or at the next press.
      const up = (next: PointerEvent) => {
        if (onTrigger) next.stopPropagation();
        timer = window.setTimeout(release, 500);
        window.addEventListener("pointerdown", release, true);
      };
      const release = () => {
        window.clearTimeout(timer);
        window.removeEventListener("click", click, true);
        window.removeEventListener("pointerup", up, true);
        window.removeEventListener("pointercancel", release, true);
        window.removeEventListener("pointerdown", release, true);
        letGo.current = null;
        setPressed(false);
      };
      window.addEventListener("click", click, true);
      window.addEventListener("pointerup", up, true);
      window.addEventListener("pointercancel", release, true);
      letGo.current = release;
      setPressed(true);
      if (onTrigger) {
        // Before glisse's listeners hear the press, so no row is picked on release; the trusted
        // click that follows lands on the trigger and is swallowed above, so it does not reopen.
        event.stopPropagation();
        event.preventDefault();
        trigger.click();
      }
    };
    window.addEventListener("pointerdown", down, true);
    return () => window.removeEventListener("pointerdown", down, true);
  }, [open]);
  useEffect(() => () => letGo.current?.(), []);
  return (
    <span ref={host} className="gs-menu">
      {(open || pressed) && <div className="gs-menu-scrim" aria-hidden />}
      <GlassMenu {...props} />
    </span>
  );
}

/** Glass circle for a photo; the spinner stays at full strength while the upload runs. */
const AttachButton = memo(function AttachButton({ busy, onClick }: { busy: boolean; onClick(): void }) {
  const t = useT();
  return <GlassIconButton className="gs-attach" accent icon={busy ? <Spinner size={18} /> : <Images />} onClick={onClick} disabled={busy} aria-label={t("chat.attach")} />;
});

/** The accent send button; its wrapper folds it away while the field is empty, so the glass itself never changes size. */
const SendButton = memo(function SendButton({ ready, onClick }: { ready: boolean; onClick(): void }) {
  const t = useT();
  return (
    <span className="gs-send" data-ready={ready || undefined}>
      <GlassIconButton variant="filled" icon={<ArrowUp strokeWidth={2.8} />} onClick={onClick} disabled={!ready} aria-label={t("chat.send")} />
    </span>
  );
});
