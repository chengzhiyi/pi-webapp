import { useEffect, useRef, useState } from "react";
import type { UpdateStatus, UpdateChannel, UpdateRequest } from "#client/bridge/pi-bridge.ts";
import { HttpError } from "#client/bridge/http-error.ts";
import { useLocale, textFor } from "#ui/locale/preference.ts";
import { isDeferredUpdateError, updateErrorMessage } from "./update-error.ts";
import { markPageUnloading, reportError } from "#client/app/telemetry/telemetry.ts";

export interface AppUpdateActions {
  getUpdate: (signal?: AbortSignal) => Promise<UpdateStatus>;
  getRunningVersion: (signal?: AbortSignal) => Promise<{ current: string | null }>;
  setUpdateChannel?: (channel: UpdateChannel) => Promise<{ channel: UpdateChannel }>;
  cancelUpdate?: () => Promise<void>;
  update: (request?: UpdateRequest) => Promise<{ version: string }>;
}

/** Shared by Settings and the one-click shortcut, including restart readiness. */
export function useAppUpdate({ getUpdate, getRunningVersion, setUpdateChannel, cancelUpdate, update }: AppUpdateActions, enabled = true) {
  const locale = useLocale();
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [checking, setChecking] = useState(enabled);
  const [installing, setInstalling] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [targetVersion, setTargetVersion] = useState<string | null>(null);
  const [restartTimedOut, setRestartTimedOut] = useState(false);
  const [error, setError] = useState("");
  const [errorKind, setErrorKind] = useState<"check" | "install" | null>(null);
  const [errorTone, setErrorTone] = useState<"info" | "error">("error");
  const installLock = useRef(false);
  const cancelLock = useRef(false);
  const checkSequence = useRef(0);
  const checkAbort = useRef<AbortController | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      checkAbort.current?.abort();
      checkAbort.current = null;
    };
  }, []);

  const clearError = () => { setError(""); setErrorKind(null); setErrorTone("error"); };
  const recordError = (message: string, kind: "check" | "install", tone: "info" | "error" = "error") => { setError(message); setErrorKind(kind); setErrorTone(tone); };

  const check = async () => {
    const sequence = ++checkSequence.current;
    checkAbort.current?.abort();
    const controller = new AbortController();
    checkAbort.current = controller;
    setChecking(true);
    clearError();
    try {
      const result = await getUpdate(controller.signal);
      if (mounted.current && sequence === checkSequence.current) setStatus(result);
    } catch (cause) {
      if (mounted.current && sequence === checkSequence.current && !controller.signal.aborted) {
        setStatus(null);
        recordError(updateErrorMessage(cause, locale, "check"), "check");
      }
    } finally {
      if (checkAbort.current === controller) checkAbort.current = null;
      if (mounted.current && sequence === checkSequence.current) setChecking(false);
    }
  };
  useEffect(() => {
    if (!enabled) {
      ++checkSequence.current;
      checkAbort.current?.abort();
      checkAbort.current = null;
      setChecking(false);
      return;
    }
    void check();
    const refresh = () => { void check(); };
    window.addEventListener("pi-update-channel", refresh);
    return () => {
      window.removeEventListener("pi-update-channel", refresh);
      checkAbort.current?.abort();
      checkAbort.current = null;
    };
  }, [enabled]);

  const changeChannel = async (channel: UpdateChannel) => {
    if (!setUpdateChannel || checking || installing || targetVersion) return;
    ++checkSequence.current;
    checkAbort.current?.abort();
    checkAbort.current = null;
    setChecking(true); clearError();
    try {
      await setUpdateChannel(channel);
      // Settings and the sidebar shortcut must never retain different targets.
      window.dispatchEvent(new Event("pi-update-channel"));
    } catch (cause) {
      if (mounted.current) { setChecking(false); recordError(updateErrorMessage(cause, locale, "check"), "check"); }
    }
  };

  useEffect(() => {
    if (!targetVersion) return;
    let cancelled = false;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const timeout = setTimeout(() => {
      cancelled = true;
      controller.abort();
      clearTimeout(timer);
      setTargetVersion(null);
      setRestartTimedOut(true);
      setError(textFor(locale, "新版未能及时就绪，后台可能已回退到旧版。请刷新页面检查当前版本；若无法连接，请重新打开应用。", "The new version was not ready in time; the backend may have rolled back. Refresh to check the running version, or reopen the app if disconnected."));
      setErrorKind("install");
      reportError(new Error("Updated service did not become ready within 60 seconds"), { stage: "update_restart", code: "update_restart_timeout", route: "/api/update/version", timeoutMs: 60_000 });
    }, 60_000);
    const poll = async () => {
      try {
        const result = await getRunningVersion(controller.signal);
        if (cancelled) return;
        if (result.current === targetVersion) { clearTimeout(timeout); markPageUnloading(); location.reload(); return; }
      } catch { /* The old service is shutting down. */ }
      if (!cancelled) timer = setTimeout(() => { void poll(); }, 1200);
    };
    timer = setTimeout(() => { void poll(); }, 1200);
    return () => { cancelled = true; controller.abort(); clearTimeout(timer); clearTimeout(timeout); };
  }, [targetVersion]);

  const cancel = async () => {
    if (!cancelUpdate || cancelLock.current || targetVersion) return;
    cancelLock.current = true; setCancelling(true); clearError();
    try { await cancelUpdate(); setRestartTimedOut(false); await check(); }
    catch (cause) { if (mounted.current) recordError(updateErrorMessage(cause, locale, "install"), "install"); }
    finally { cancelLock.current = false; if (mounted.current) setCancelling(false); }
  };

  const install = async () => {
    if (installLock.current || checking || !status?.available || !status.canRestart || targetVersion || restartTimedOut) return;
    if (status.downgrade && !window.confirm(textFor(locale,
      `将从 ${status.current} 切换至稳定版 ${status.latest}。部分新功能可能不可用；请先备份重要数据。是否继续？`,
      `Switch from ${status.current} to stable ${status.latest}? Some new features may be unavailable. Back up important data before continuing.`))) return;
    installLock.current = true;
    setInstalling(true);
    clearError();
    const request: UpdateRequest | undefined = status.channel && status.latest ? { channel: status.channel, version: status.latest, ...(status.downgrade ? { allowDowngrade: true } : {}) } : undefined;
    try {
      let result: { version: string };
      try { result = await update(request); }
      catch (cause) {
        // Plugins never refuse an update; what they hold (open terminals, unconfirmed views) is confirmed once.
        if ((cause as { reason?: string })?.reason !== "update_confirm_required") throw cause;
        if (!window.confirm(textFor(locale, `${(cause as Error).message}。\n\n仍然升级？`, `${(cause as Error).message}.\n\nUpdate anyway?`))) return;
        result = await update({ ...request, force: true });
      }
      if (mounted.current) setTargetVersion(result.version);
    }
    catch (cause) {
      if (mounted.current) recordError(updateErrorMessage(cause, locale, "install"), "install", isDeferredUpdateError(cause) ? "info" : "error");
      // A rejected checkpoint can leave recoverable staged state. Refresh status
      // without clearing the failure so its real cancellation action is visible.
      // Skip the follow-up probe when the backend already reported 503 (e.g. io_stalled)
      // so the UI unlocks immediately instead of waiting on a second stalled probe.
      if (!(cause instanceof HttpError && cause.status === 503)) {
        try { const next = await getUpdate(); if (mounted.current) setStatus(next); } catch {}
      }
    }
    finally { installLock.current = false; if (mounted.current) setInstalling(false); }
  };
  return { status, checking, installing, cancelling, targetVersion, restartTimedOut, error, installError: errorKind === "install" ? error : "", installErrorTone: errorKind === "install" ? errorTone : "error" as const, check, install, changeChannel, cancel };
}
