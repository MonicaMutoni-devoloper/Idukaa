import { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, Linking, Platform, Pressable, Text, View } from "react-native";
import { Slot } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { SafeAreaProvider, useSafeAreaInsets } from "react-native-safe-area-context";
import { useSession } from "../src/services/api";
import { usePwaInstall } from "../src/services/pwa-install";
import { usePrecacheProgress } from "../src/services/precache-progress";
import { uuid } from "../src/services/util";
import { initDb, kvGet, kvSet, storageStatus } from "../src/database";
import { refreshCounts, startSyncEngine, syncNow } from "../src/synchronization/engine";
import { Banner, Button, Toaster } from "../src/components/ui";
import { applyWebChrome, loadThemeMode, useEffectiveScheme, space, useTheme } from "../src/theme/tokens";
import { loadLang, useT } from "../src/localization";
import { BrandIntro } from "../src/components/brand-intro";
import {
  INTRO_PREVIEW_ENABLED, INTRO_SEEN_KEY, INTRO_SEEN_VALUE, isIntroPreviewUrl, type IntroMode,
} from "../src/services/intro";

async function initDbPlatform() {
  await initDb();
  // `uuid` falls back when `crypto.randomUUID` is unavailable (plain http:// on a LAN address).
  if (!(await kvGet("device_id"))) await kvSet("device_id", uuid());
}

/** A route render failure must never leave the web page on the dark body colour with no text. */
export function ErrorBoundary({ error, retry }: { error: Error; retry: () => void }) {
  return (
    <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 24, backgroundColor: "#F6F8FA" }}>
      <View style={{ width: "100%", maxWidth: 440, gap: 10, padding: 24, borderRadius: 14, borderWidth: 1, borderColor: "#D7E3EC", backgroundColor: "#FFFFFF" }}>
        <Text style={{ fontSize: 18, fontWeight: "800", color: "#17252F" }}>Idukaa could not open this screen</Text>
        <Text style={{ fontSize: 13, lineHeight: 20, color: "#52616B" }}>
          Nothing saved on this device was lost. Reload to try the screen again.
        </Text>
        {error?.message ? <Text style={{ fontSize: 11, lineHeight: 17, color: "#8A4B2E" }}>{error.message}</Text> : null}
        <Pressable accessibilityRole="button" onPress={() => { if (Platform.OS === "web") (globalThis as any).location?.reload?.(); else retry(); }}
          style={{ minHeight: 44, alignItems: "center", justifyContent: "center", borderRadius: 10, backgroundColor: "#0F5C4D" }}>
          <Text style={{ fontSize: 14, fontWeight: "700", color: "#FFFFFF" }}>Reload Idukaa</Text>
        </Pressable>
      </View>
    </View>
  );
}

export default function Root() {
  const [ready, setReady] = useState(false);
  // Set when neither IndexedDB nor localStorage can hold data: saves would only appear to work.
  const [storageBlocked, setStorageBlocked] = useState<string | null>(null);
  // Root is mounted exactly once for the life of the app, so this overlay can never replay on a
  // route change, a shop switch, a sync or a sign-in. Only a real launch resolves a new mode.
  const [intro, setIntro] = useState<IntroMode>("loading");
  const introResolved = useRef(false);
  // A preview may replay the introduction, but it must never touch the real installation flag.
  const introPreview = useRef(false);
  // Listen from the first paint: Chrome can offer installation before Settings is ever opened.
  useEffect(() => { usePwaInstall.getState().start(); }, []);
  // The worker reports how much of the app it has saved; a first visit can then say when the app is
  // safe to close and open without internet.
  useEffect(() => { usePrecacheProgress.getState().start(); }, []);
  const precache = usePrecacheProgress((s) => s.progress);
  const [updateReady, setUpdateReady] = useState(false);
  const token = useSession((s) => s.token);
  const c = useTheme();
  const t = useT();
  const insets = useSafeAreaInsets();
  const scheme = useEffectiveScheme();

  /**
   * Safe PWA update: the service worker installs with skipWaiting() + clients.claim(), so a new
   * version can take over a tab that is already running older code — an SPA never reloads itself,
   * which is how users end up on a stale bundle after a deploy. `controllerchange` fires for that
   * handover, but also when a first-time visitor's worker claims the page; a page that already had
   * a controller is the only one that was superseded, so only those are offered an update.
   */
  useEffect(() => {
    const nav: any = typeof navigator === "undefined" ? undefined : navigator;
    if (!nav || !("serviceWorker" in nav)) return; // native builds have no service worker
    const hadController = !!nav.serviceWorker.controller;
    const onChange = () => { if (hadController) setUpdateReady(true); };
    nav.serviceWorker.addEventListener("controllerchange", onChange);
    return () => nav.serviceWorker.removeEventListener("controllerchange", onChange);
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      await initDbPlatform();
      { const s = storageStatus(); if (!s.usable) setStorageBlocked(s.reason ?? "no_storage"); }
      // The preview is build-time gated and requested explicitly with `?intro=preview` or
      // `shopmgmt:///?intro=preview`. It never clears or rewrites the real completion flag.
      if (INTRO_PREVIEW_ENABLED) {
        const webUrl = Platform.OS === "web" ? (globalThis as any).location?.href : null;
        const launchUrl = isIntroPreviewUrl(webUrl)
          ? webUrl
          : await Linking.getInitialURL().catch(() => null);
        introPreview.current = isIntroPreviewUrl(launchUrl);
      }
      // The flag belongs to this installation, not to an account or shop. Read it as soon as the
      // store exists, then let the scenes play while the session, theme and language keep loading.
      const seen = introPreview.current
        ? false
        : await kvGet(INTRO_SEEN_KEY).then((v) => v === INTRO_SEEN_VALUE).catch(() => false);
      if (!cancelled) {
        introResolved.current = true;
        setIntro(seen ? "returning" : "first");
      }
      await Promise.all([useSession.getState().load(), loadLang(), loadThemeMode()]);
      await refreshCounts();
      if (cancelled) return;
      setReady(true);
      startSyncEngine();
    })().catch((error) => {
      console.error("Startup failed", error);
      if (!cancelled) {
        const s = storageStatus(); if (!s.usable) setStorageBlocked(s.reason ?? "no_storage");
        // A storage failure must not leave the brand overlay blocking a spinner forever.
        if (!introResolved.current) setIntro("done");
        setReady(true);
      }
    });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => { if (token) void syncNow(); }, [token]);
  useEffect(() => { applyWebChrome(scheme); }, [scheme]);

  const finishIntro = useCallback(() => {
    setIntro("done");
    // A preview must leave the genuine first-launch flag exactly as it was.
    if (introPreview.current) return;
    // Completion and skipping both count: a user who chose Skip should not see it again.
    void kvSet(INTRO_SEEN_KEY, INTRO_SEEN_VALUE).catch(() => { /* the current session is still marked */ });
  }, []);

  return (
    <SafeAreaProvider>
      <StatusBar style={intro !== "done" ? "light" : scheme === "dark" ? "light" : "dark"} />
      {ready ? <Slot /> : (
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center", backgroundColor: c.bg }}>
          <ActivityIndicator size="large" color={c.primary} />
        </View>
      )}
      {precache || updateReady || storageBlocked ? (
        <View pointerEvents="box-none" style={{ position: "absolute", top: insets.top + space.md, left: 0, right: 0, alignItems: "center", paddingHorizontal: space.lg }}>
          <View style={{ width: "100%", maxWidth: 520, gap: space.sm }}>
            {storageBlocked ? (
              /* Without a local store nothing can be queued, so say why instead of failing per save. */
              <Banner tone="danger" title={t("storage.blockedTitle")} text={t("storage.blockedText")} />
            ) : null}
            {precache ? (
              /* Only the worker can report this, so it never claims "ready" on a guess. */
              <Banner tone="ok"
                title={precache.done >= precache.total ? t("offline.ready") : t("shell.savingTitle")}
                text={precache.done >= precache.total
                  ? t("shell.readyText")
                  : `${precache.done} / ${precache.total} · ${t("shell.savingHint")}`} />
            ) : null}
            {updateReady ? (
              /* Never reloads on its own: mid-entry work (a sale, a form) must not be interrupted. */
              <Banner tone="ok" title={t("update.title")} text={t("update.text")}
                action={<Button size="sm" kind="secondary" label={t("update.action")}
                  onPress={() => { const l = (globalThis as any).location; if (l?.reload) l.reload(); }} />} />
            ) : null}
          </View>
        </View>
      ) : null}
      <Toaster />
      {intro !== "done" ? <BrandIntro mode={intro} onDone={finishIntro} /> : null}
    </SafeAreaProvider>
  );
}
