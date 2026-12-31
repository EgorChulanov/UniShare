import { AnimatePresence, motion } from "framer-motion";
import { AtSign, Camera, ChevronLeft, Circle, ImagePlus, Plus, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import {
  AVATAR_PRESETS,
  AVATAR_PRESET_PREFIX,
  LIMITS,
  PLATFORMS,
  SUBSCRIPTION_SERVICES,
  normalizeGameName,
  sanitizePickedAvatar,
  sanitizeUsername,
  suggestUsername,
  type GameTag,
  type Platform,
} from "@unishare/shared";
import { useApp } from "../app/store";
import { api } from "../lib/api";
import { errorMessage, useT } from "../i18n/i18n";
import { platform } from "../platform/platform";
import { Avatar, BrandIcon, GlassButton, GlassIconButton, PlatformBadge, PresetAvatar, SelectedDot, Spinner, platformName } from "../components/ui";
import { PlatformLibrary, commitHandles, handlesFromProfile, type LibraryList, type LibraryView } from "../components/PlatformLibrary";
import { AvatarPickerSheet, type AvatarChoice } from "./AvatarPickerSheet";
import { useEditDraft } from "./EditProfileSheet";
import { LibrarySheet } from "./LibrarySheets";
import { SteamImportSheet } from "./SteamImportSheet";

/** One-tap picks on the avatar step; the picker has the rest. */
const QUICK_PRESETS = AVATAR_PRESETS.slice(0, 5);

const STEPS = ["username", "avatar", "platform", "games", "skills", "subscriptions"] as const;
type Step = (typeof STEPS)[number];

const TITLES: Record<Step, string> = {
  username: "onboarding.title.username",
  avatar: "onboarding.title.avatar",
  platform: "onboarding.title.platform",
  games: "onboarding.title.games",
  skills: "onboarding.title.skills",
  subscriptions: "onboarding.title.subscriptions",
};

/** Port of UniShare/Features/Onboarding/OnboardingView.swift (six steps). */
export function Onboarding() {
  const t = useT();
  const profile = useApp((state) => state.profile)!;
  const setProfile = useApp((state) => state.setProfile);
  const toastError = useApp((state) => state.toastError);

  const [stepIndex, setStepIndex] = useState(0);
  const [direction, setDirection] = useState(1);
  const [username, setUsername] = useState(
    profile.username ?? suggestUsername(profile.suggestions?.username, profile.identities[0]?.displayName) ?? "",
  );
  const [usernameError, setUsernameError] = useState<string | null>(null);
  const [avatarUrl, setAvatarUrl] = useState<string | null>(profile.avatarUrl ?? null);
  const [avatarFile, setAvatarFile] = useState<Blob | null>(null);
  const [avatarPreview, setAvatarPreview] = useState<string | null>(null);
  const [platforms, setPlatforms] = useState<Platform[]>(profile.platforms);
  // The platform cards and their sheets work on the edit draft: games and handles are kept there.
  useState(() => {
    useEditDraft.setState({ platforms: PLATFORMS.filter((id) => profile.platforms.includes(id)), games: {}, wanted: [], handles: handlesFromProfile(profile.platformAccounts) });
    return null;
  });
  const steamImport = useApp((state) => Boolean(state.config?.steamImport));
  const [librarySheet, setLibrarySheet] = useState<{ view: LibraryView; list: LibraryList } | "steam" | null>(null);
  const [skills, setSkills] = useState<string[]>(profile.skills);
  const [skillInput, setSkillInput] = useState("");
  const [subscriptions, setSubscriptions] = useState<string[]>(profile.subscriptions.map((sub) => sub.name));
  const [saving, setSaving] = useState(false);
  const [avatarPicker, setAvatarPicker] = useState(false);

  const step = STEPS[stepIndex];
  const isLast = stepIndex === STEPS.length - 1;
  const platformPhoto = profile.suggestions?.avatarUrl ?? null;

  useEffect(() => {
    platform.setClosingConfirmation(true);
    return () => platform.setClosingConfirmation(false);
  }, []);

  useEffect(() => {
    if (!avatarFile) return;
    const url = URL.createObjectURL(avatarFile);
    setAvatarPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [avatarFile]);

  useEffect(() => {
    useEditDraft.setState({ platforms: PLATFORMS.filter((id) => platforms.includes(id)) });
  }, [platforms]);

  const canContinue = useMemo(() => {
    if (step === "username") return Boolean(sanitizeUsername(username));
    if (step === "platform") return platforms.length > 0;
    return true;
  }, [step, username, platforms]);

  const go = (delta: number) => {
    platform.haptic("light");
    setDirection(delta);
    setStepIndex((index) => Math.min(Math.max(index + delta, 0), STEPS.length - 1));
  };

  const next = async () => {
    if (step === "username") {
      const clean = sanitizeUsername(username);
      if (!clean) return setUsernameError(t("error.invalid_username"));
      const { available } = await api.usernameAvailable(clean).catch(() => ({ available: true }));
      if (!available) return setUsernameError(t("error.username_taken"));
      setUsernameError(null);
    }
    // A handle that is still being typed is saved before moving on; a bad one says why.
    if (step === "games" && !(await commitHandles(platforms))) return;
    if (isLast) return void finish();
    go(1);
  };

  const finish = async () => {
    setSaving(true);
    try {
      // Presets and game art are saved through their own endpoint; PATCH only takes photo URLs.
      const avatarPatch: { avatarUrl?: string | null } = {};
      // The picker already compressed the photo.
      if (avatarFile) avatarPatch.avatarUrl = (await api.uploadAvatar(avatarFile)).avatarUrl;
      else if (avatarUrl !== profile.avatarUrl) {
        if (avatarUrl && sanitizePickedAvatar(avatarUrl)) await api.pickAvatar(avatarUrl);
        else avatarPatch.avatarUrl = avatarUrl;
      }
      const platformGames: Partial<Record<Platform, string[]>> = {};
      const gameMetadata: Record<string, GameTag> = {};
      const games = useEditDraft.getState().games;
      for (const selected of platforms) {
        const tags = games[selected] ?? [];
        if (tags.length) platformGames[selected] = tags.map((tag) => tag.name);
        for (const tag of tags) gameMetadata[normalizeGameName(tag.name)] = tag;
      }
      const updated = await api.updateMe({
        username: sanitizeUsername(username)!,
        ...avatarPatch,
        platforms,
        platformGames,
        gameMetadata,
        skills,
        subscriptions: subscriptions.map((name) => ({ id: crypto.randomUUID(), name })),
        onboardingComplete: true,
      });
      platform.haptic("success");
      useApp.setState({ showGreeting: true });
      setProfile(updated);
    } catch (error) {
      if ((error as { code?: string }).code === "username_taken" || (error as { code?: string }).code === "invalid_username") {
        setUsernameError(errorMessage(error));
        setDirection(-1);
        setStepIndex(0);
      }
      toastError(error);
    } finally {
      setSaving(false);
    }
  };

  const chooseAvatar = (choice: AvatarChoice) => {
    if (choice.kind === "file") return setAvatarFile(choice.blob);
    setAvatarFile(null);
    setAvatarPreview(null);
    setAvatarUrl(choice.url);
  };

  const addSkill = () => {
    const value = skillInput.trim().slice(0, 40);
    if (value.length < 2 || skills.some((skill) => skill.toLowerCase() === value.toLowerCase()) || skills.length >= LIMITS.skills) return;
    platform.haptic("selection");
    setSkills([...skills, value]);
    setSkillInput("");
  };

  return (
    <div className="onboarding">
      <div className="progress-caps" style={{ padding: "calc(var(--safe-top) + 16px) 24px 8px" }}>
        {STEPS.map((item, index) => (
          <span key={item} className={index <= stepIndex ? "on" : ""} />
        ))}
      </div>

      <div className="onboarding-body">
        <AnimatePresence mode="wait" custom={direction} initial={false}>
          <motion.div
            key={step}
            className="col"
            style={{ gap: 24, padding: "24px 24px 16px", maxWidth: 560, margin: "0 auto", width: "100%" }}
            initial={{ opacity: 0, x: direction * 36 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: direction * -36 }}
            transition={{ duration: 0.3, ease: "easeInOut" }}
          >
            <h1 style={{ margin: 0, fontSize: 26, fontWeight: 700 }}>{t(TITLES[step])}</h1>

            {step === "username" && (
              <div className="col" style={{ gap: 16, alignItems: "center" }}>
                {/* glisse's field look in CSS (glass-profile.css: gp-glass), as tall as Next under it. */}
                <label className={`field gp-field gp-glass ${sanitizeUsername(username) ? "gradient-border" : ""}`} style={{ width: "100%" }}>
                  <AtSign size={18} className="secondary" />
                  <input
                    value={username}
                    autoFocus
                    maxLength={LIMITS.usernameMax}
                    autoCapitalize="off"
                    autoComplete="off"
                    spellCheck={false}
                    placeholder={t("onboarding.username.placeholder")}
                    onChange={(event) => {
                      setUsername(event.target.value);
                      setUsernameError(null);
                    }}
                    onKeyDown={(event) => event.key === "Enter" && canContinue && void next()}
                  />
                </label>
                {usernameError ? (
                  <span style={{ fontSize: 13, color: "var(--red)" }}>{usernameError}</span>
                ) : (
                  username.length > 0 &&
                  username.trim().length < 3 && <span style={{ fontSize: 13, color: "var(--accent-text)" }}>{t("onboarding.username.minimum")}</span>
                )}
              </div>
            )}

            {step === "avatar" && (
              <div className="col" style={{ alignItems: "center", gap: 22 }}>
                <span className="gp-pic">
                  <button className="onboarding-avatar" onClick={() => setAvatarPicker(true)} aria-label={t("avatar.choose")}>
                    <span className="gradient-border" style={{ borderRadius: "50%", padding: 3, display: "flex" }}>
                      <Avatar url={avatarPreview ?? avatarUrl} name={username} size={140} />
                    </span>
                  </button>
                  {/* The photo's own button already says this: the badge only adds a bigger target to tap. */}
                  <GlassIconButton
                    className="gp-camera large gp-flat"
                    size={40}
                    variant="filled"
                    icon={<Camera strokeWidth={2.4} />}
                    onClick={() => setAvatarPicker(true)}
                    aria-label={t("avatar.choose")}
                    aria-hidden
                    tabIndex={-1}
                  />
                </span>
                <div className="quick-presets" role="group" aria-label={t("avatar.presets")}>
                  {QUICK_PRESETS.map((preset) => {
                    const value = `${AVATAR_PRESET_PREFIX}${preset.id}`;
                    const selected = !avatarFile && avatarUrl === value;
                    return (
                      <button
                        key={preset.id}
                        className={`avatar-tile ${selected ? "selected" : ""}`}
                        aria-pressed={selected}
                        aria-label={t(`avatar.preset.${preset.id}`)}
                        onClick={() => {
                          platform.haptic("selection");
                          chooseAvatar({ kind: "url", url: value });
                        }}
                      >
                        <span className="disc">
                          <PresetAvatar preset={preset} size={52} />
                        </span>
                      </button>
                    );
                  })}
                </div>
                <GlassButton accent className="gp-choose gp-flat" icon={<ImagePlus />} onClick={() => setAvatarPicker(true)}>
                  {t("avatar.choose")}
                </GlassButton>
                {platformPhoto && (avatarFile || avatarUrl !== platformPhoto) && (
                  <GlassButton
                    small
                    accent
                    className="gp-flat"
                    onClick={() => {
                      setAvatarFile(null);
                      setAvatarPreview(null);
                      setAvatarUrl(platformPhoto);
                    }}
                  >
                    {t("onboarding.avatar.platform")}
                  </GlassButton>
                )}
                <span className="secondary" style={{ fontSize: 13, textAlign: "center" }}>
                  {t("avatar.onboarding.hint")}
                </span>
              </div>
            )}

            {step === "platform" && (
              <div className="col" style={{ gap: 10 }}>
                {PLATFORMS.map((id) => {
                  const selected = platforms.includes(id);
                  return (
                    <button
                      key={id}
                      className={`check-row glass ${selected ? "selected-2" : ""}`}
                      style={{ padding: "14px 16px", borderRadius: 14, gap: 14 }}
                      onClick={() => {
                        platform.haptic("light");
                        setPlatforms(selected ? platforms.filter((p) => p !== id) : [...platforms, id]);
                      }}
                    >
                      <PlatformBadge platform={id} size={32} />
                      <span className="grow ellipsis" style={{ fontSize: 15, fontWeight: 500 }}>
                        {platformName(id)}
                      </span>
                      {selected ? <SelectedDot size={22} /> : <Circle size={22} strokeWidth={1.6} className="secondary" />}
                    </button>
                  );
                })}
              </div>
            )}

            {step === "games" && (
              <div className="col" style={{ gap: 14 }}>
                <p className="edit-hint" style={{ margin: "-12px 2px 0" }}>
                  {t("lib.onboarding.hint")}
                </p>
                <PlatformLibrary onOpen={(view, list) => setLibrarySheet({ view, list })} onSteamImport={steamImport ? () => setLibrarySheet("steam") : undefined} />
              </div>
            )}

            {step === "skills" && (
              <div className="col" style={{ gap: 16 }}>
                <form
                  className="field gp-field gp-glass with-action"
                  onSubmit={(event) => {
                    event.preventDefault();
                    addSkill();
                  }}
                >
                  <input value={skillInput} onChange={(event) => setSkillInput(event.target.value)} placeholder={t("onboarding.skills.placeholder")} maxLength={40} />
                  <GlassIconButton type="submit" variant="filled" className="gp-flat" size={36} icon={<Plus strokeWidth={2.8} />} aria-label={t("skills.add")} />
                </form>
                <div className="flow">
                  {skills.map((skill) => (
                    <span key={skill} className="chip gp-chip" style={{ background: "color-mix(in srgb, var(--primary) 20%, transparent)", fontSize: 14 }}>
                      {skill}
                      <GlassIconButton className="gp-chip-x gp-flat" size={24} icon={<X strokeWidth={3} />} onClick={() => setSkills(skills.filter((item) => item !== skill))} aria-label={t("delete")} />
                    </span>
                  ))}
                </div>
              </div>
            )}

            {step === "subscriptions" && (
              <div className="col" style={{ gap: 10 }}>
                {SUBSCRIPTION_SERVICES.map((service) => {
                  const selected = subscriptions.includes(service.name);
                  return (
                    <button
                      key={service.name}
                      className={`check-row glass ${selected ? "selected" : ""}`}
                      style={{ padding: 16, borderRadius: 14 }}
                      onClick={() => {
                        platform.haptic("light");
                        setSubscriptions(selected ? subscriptions.filter((name) => name !== service.name) : [...subscriptions, service.name]);
                      }}
                    >
                      <span style={{ width: 28, display: "flex", justifyContent: "center", color: "var(--accent-text)" }}>{service.brand && <BrandIcon file={service.brand} size={22} />}</span>
                      <span className="grow ellipsis" style={{ fontSize: 15 }}>
                        {service.name}
                      </span>
                      {selected ? <SelectedDot size={22} /> : <Circle size={22} strokeWidth={1.6} className="secondary" />}
                    </button>
                  );
                })}
              </div>
            )}
          </motion.div>
        </AnimatePresence>
      </div>

      <div className="row onboarding-nav">
        {stepIndex > 0 && <GlassIconButton className="gp-flat" size={54} icon={<ChevronLeft strokeWidth={2.6} />} onClick={() => go(-1)} aria-label={t("back")} />}
        <GlassButton variant="filled" className="gp-cta gp-flat" disabled={!canContinue || saving} onClick={() => void next()}>
          {saving ? <Spinner size={20} /> : isLast ? t("onboarding.complete") : t("next")}
        </GlassButton>
        {step === "games" && (
          <GlassButton className="gp-cta gp-secondary gp-skip gp-flat" onClick={() => go(1)}>
            {t("skip")}
          </GlassButton>
        )}
      </div>

      {/* Overlays live in the main shell, which onboarding does not have yet: the picker is drawn here. */}
      <AnimatePresence>
        {avatarPicker && <AvatarPickerSheet current={avatarPreview ?? avatarUrl} onChoose={chooseAvatar} onClose={() => setAvatarPicker(false)} />}
      </AnimatePresence>
      <AnimatePresence>
        {librarySheet === "steam" ? (
          <SteamImportSheet key="steam" onClose={() => setLibrarySheet(null)} />
        ) : (
          librarySheet && <LibrarySheet key={`${librarySheet.view}-${librarySheet.list}`} view={librarySheet.view} list={librarySheet.list} onClose={() => setLibrarySheet(null)} />
        )}
      </AnimatePresence>
    </div>
  );
}
