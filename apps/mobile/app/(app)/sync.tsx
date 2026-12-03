import { useEffect, useState } from "react";
import { Platform, Text, View } from "react-native";
import { Badge, Banner, Button, Card, DataTable, Empty, Screen, SyncProgress } from "../../src/components/ui";
import { formatQty } from "@sms/shared";
import { listOutbox, storageBackend, type OutboxRow } from "../../src/database/local";
import { useT, type Key } from "../../src/localization";
import { useSession } from "../../src/services/api";
import { fullResync, syncNow, useSync } from "../../src/synchronization/engine";
import { AWAITING_OWNER, COMMIT_UNCERTAIN, SERVER_ERROR_PERSISTENT, SHOP_ACCESS_DENIED, SHOP_SUSPENDED, SUBSCRIPTION_INACTIVE, schemaOutOfDate } from "../../src/synchronization/failure";
import { space, type, useTheme } from "../../src/theme/tokens";

const tone = (s: string) => (s === "synced" ? "ok" : s === "conflict" || s === "rejected" ? "danger" : s === "pending_approval" ? "info" : "warn") as "ok" | "danger" | "info" | "warn";

export default function SyncScreen() {
  const t = useT(); const c = useTheme(); const user = useSession((s) => s.user)!;
  const { online, live, running, lastSync, lastError, lastAttemptAt, retryAt, authRequired, pending, issues, awaitingApproval, dataVersion } = useSync();
  const [rows, setRows] = useState<OutboxRow[]>([]);
  // Set after a manual retry so the button reports what actually happened instead of only going
  // back to its idle label, whatever the outcome.
  const [note, setNote] = useState<"ok" | "failed" | null>(null);
  const [clock, setClock] = useState(Date.now());

  useEffect(() => {
    if (!retryAt) return;
    const timer = setInterval(() => setClock(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [retryAt]);

  useEffect(() => {
    const load = () => void listOutbox(user.id, user.shopId).then(setRows).catch(() => setRows([]));
    load(); const timer = setInterval(load, 3000); return () => clearInterval(timer);
  }, [user.id, user.shopId, dataVersion, pending, issues]);

  const storage = storageBackend();
  // The server's database being older than its code is the one failure the user cannot fix from
  // this screen; name it once, above the queue, instead of leaving a bare `server_503` in a row.
  const stale = rows.map((r) => schemaOutOfDate(r.message)).find((s) => s !== null) ?? null;
  const statusLabel = (s: string): Key => (s === "synced" ? "sync.synced" : s === "conflict" || s === "rejected" ? "sync.conflict" : s === "pending_approval" ? "appr.pending" : "sync.pending");
  // Name the cause the engine recorded. "The server could not answer" for every failure is what hid
  // a timeout, a throttle and an expired session behind the same sentence for days.
  const cause = (code: string): Key =>
    code === "network" ? "sync.errNetwork"
      : code === "timeout" ? "sync.errTimeout"
        : code === "storage" ? "sync.errStorage"
          : code === "auth" ? "sync.errAuth"
            : code === "rate_limited" ? "sync.errRateLimited"
              : code === "unavailable" ? "sync.errUnavailable"
                // The server answered and refused: say what has to change, never "cannot reach".
                : code === SUBSCRIPTION_INACTIVE ? "sync.errSubscription"
                  : code === SHOP_SUSPENDED ? "sync.errShopSuspended"
                    : code === SHOP_ACCESS_DENIED ? "sync.errNoShopAccess"
                      : code === "unexpected" ? "sync.errUnexpected"
                        : "sync.errServer";
  // Some verdicts store a stable code instead of a server string. Naming them is what separates
  // "the owner has to approve this" from "this record never left the device" from "the server
  // never confirmed whether it was saved" — three states that demand different actions.
  const detail = (m: string | null): string | null =>
    m === AWAITING_OWNER ? t("sync.awaitingOwner")
      : m === SERVER_ERROR_PERSISTENT ? t("sync.serverErrorKept")
        : m === COMMIT_UNCERTAIN ? t("sync.commitUncertain")
          : m === SUBSCRIPTION_INACTIVE ? t("sync.rowSubscription")
            : m === SHOP_SUSPENDED ? t("sync.rowShopSuspended")
              : m === SHOP_ACCESS_DENIED ? t("sync.rowNoShopAccess")
                // A stock correction was based on a figure another device has since changed: show
                // the figure the server holds, so the owner can decide again instead of reading a code.
                : m !== null && m.startsWith("stock_changed_since_seen:") ? t("sync.stockChanged")
                  .replace("{qty}", formatQty(Number(m.slice("stock_changed_since_seen:".length)) || 0))
                  : m !== null && m.startsWith("stock_remaining:") ? t("sync.stockRemaining")
                    .replace("{qty}", formatQty(Number(m.slice("stock_remaining:".length)) || 0))
                    : m;
  const retryIn = retryAt ? Math.max(0, Math.ceil((retryAt - clock) / 1000)) : 0;
  const retry = async () => {
    setNote(null);
    await syncNow(true);
    const s = useSync.getState();
    setNote(s.lastError || s.pending || s.authRequired ? "failed" : "ok");
  };

  return (
    <Screen title={t("nav.sync")} subtitle={t("sync.subtitle")}
      actions={<Button testID="sync-now" label={running ? t("common.loading") : t("sync.now")} disabled={!online || running} onPress={() => void retry()} />}>
      {authRequired ? <Banner tone="danger" title={t("sync.failed")} text={t("sync.authRequired")} /> : null}
      {/* An adjustment or an over-limit credit sale is on the server and waiting for the owner.
          Saying so (and where it is decided) is the difference between "my work never left" and
          "my work is waiting on someone else". */}
      {awaitingApproval > 0 ? <Banner tone="warn" title={t("sync.awaitingApproval")} text={t("sync.awaitingOwnerHelp")} /> : null}
      {note ? (
        <Banner tone={note === "ok" ? "ok" : "warn"} text={note === "ok" ? t("sync.retryOk") : t("sync.retryFailed")} />
      ) : null}
      {lastError && !authRequired ? (
        <Banner tone="warn" title={t("sync.lastErrorTitle")}
          text={`${t(cause(lastError))}${retryIn > 0 ? ` ${t("sync.retryIn").replace("{seconds}", String(retryIn))}` : ""}`}
          action={<Button size="sm" kind="secondary" label={t("sync.retryNow")} disabled={!online || running} onPress={() => void retry()} />} />
      ) : null}
      {stale ? (
        <Banner tone="warn" title={t("sync.schemaOutOfDateTitle")}
          text={`${t("sync.schemaOutOfDate")}${stale.migration ? ` (${stale.migration})` : ""}`} />
      ) : null}

      <SyncProgress />

      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.md }}>
        <Card style={{ flexGrow: 1, flexBasis: 200, gap: 6 }}>
          <Text style={{ color: c.muted, ...type.caption, textTransform: "uppercase" }}>{t("sync.connection")}</Text>
          <Badge dot tone={online ? "ok" : "warn"} label={online ? (live ? t("sync.live") : t("sync.online")) : t("sync.offline")} />
          <Text style={{ color: c.muted, fontSize: 12 }}>{t("sync.lastSync")}: {lastSync ? new Date(lastSync).toLocaleString() : t("common.never")}</Text>
          {lastAttemptAt ? <Text style={{ color: c.muted, fontSize: 12 }}>{t("sync.lastAttempt")}: {new Date(lastAttemptAt).toLocaleTimeString()}</Text> : null}
          {retryIn > 0 ? <Text style={{ color: c.warning, fontSize: 12 }}>{t("sync.retryIn").replace("{seconds}", String(retryIn))}</Text> : null}
          {online && live ? <Text style={{ color: c.muted, fontSize: 12 }}>{t("sync.liveHelp")}</Text> : null}
        </Card>
        <Card style={{ flexGrow: 1, flexBasis: 150, gap: 4 }}>
          <Text style={{ color: c.muted, ...type.caption, textTransform: "uppercase" }}>{t("sync.pending")}</Text>
          <Text testID="sync-pending-count" style={{ color: pending ? c.accent : c.ink, ...type.money }}>{pending}</Text>
          <Text style={{ color: c.muted, fontSize: 12 }}>{t("sync.awaitingApproval")}: {awaitingApproval}</Text>
        </Card>
        <Card style={{ flexGrow: 1, flexBasis: 150, gap: 4 }}>
          <Text style={{ color: c.muted, ...type.caption, textTransform: "uppercase" }}>{t("sync.needsReview")}</Text>
          <Text style={{ color: issues ? c.danger : c.ink, ...type.money }}>{issues}</Text>
          <Text style={{ color: c.muted, fontSize: 12 }}>{t("sync.issuesHelp")}</Text>
        </Card>
        <Card style={{ flexGrow: 1, flexBasis: 190, gap: 4 }}>
          <Text style={{ color: c.muted, ...type.caption, textTransform: "uppercase" }}>{t("sync.storage")}</Text>
          <Text style={{ color: c.ink, fontWeight: "700", fontSize: 14 }}>{storage === "sqlite" ? t("sync.storageSqlite") : storage === "indexeddb" ? t("sync.storageIdb") : storage === "localstorage" ? t("sync.storageLs") : t("sync.storageNone")}</Text>
          <Text style={{ color: c.muted, fontSize: 12 }}>{t("sync.storageHelp")}</Text>
        </Card>
      </View>

      <View style={{ gap: space.sm }}>
        <Text style={{ color: c.ink, ...type.h2 }}>{t("sync.queue")}</Text>
        <DataTable rows={rows} rowTitle={(r) => <Text style={{ color: c.ink, fontWeight: "700" }}>{r.type}</Text>} cols={[
          { key: "type", title: t("sync.opType"), width: 1.5 },
          { key: "status", title: t("common.status"), width: 1.2, render: (r) => <Badge tone={tone(r.status)} label={t(statusLabel(r.status))} /> },
          { key: "created_at", title: t("sync.savedAt"), width: 1.6, render: (r) => <Text style={{ color: c.inkSoft, fontSize: 12 }}>{new Date(r.created_at).toLocaleString()}</Text> },
          { key: "attempts", title: t("sync.attempts"), align: "right", width: 0.8, render: (r) => <Text style={{ color: c.muted, fontSize: 12 }}>{r.attempts}</Text> },
          { key: "message", title: t("sync.message"), width: 2, render: (r) => {
            const rowStale = schemaOutOfDate(r.message);
            // An unconfirmed save is not a failure the user caused: it is retried, so it reads as
            // information rather than an error.
            const unresolved = r.message === COMMIT_UNCERTAIN;
            return <Text style={{ color: r.message && !rowStale && !unresolved && r.status !== "pending_approval" ? c.danger : c.muted, fontSize: 12 }}>{rowStale ? t("sync.schemaOutOfDateShort") : detail(r.message) ?? "—"}</Text>;
          } },
        ]} empty={<Empty icon="sync" title={t("sync.emptyQueue")} description={t("sync.emptyQueueDesc")} />} />
      </View>

      <Card tone="muted" style={{ gap: 6 }}>
        <Text style={{ color: c.ink, fontWeight: "700", fontSize: 13 }}>{t("sync.howItWorks")}</Text>
        <Text style={{ color: c.muted, fontSize: 12, lineHeight: 18 }}>{t("sync.help")}</Text>
        {Platform.OS === "web" ? <Text style={{ color: c.accent, fontSize: 12, lineHeight: 18 }}>{t("sync.webWarning")}</Text> : null}
        {/* The heavier hammer for a device whose catalogue is empty or stale; it never touches the
            outbox, so it is safe while work is still waiting. */}
        <Button testID="sync-reload-catalogue" size="sm" kind="quiet" label={t("sync.reloadCatalogue")}
          disabled={!online || running} onPress={() => void fullResync()} />
      </Card>
    </Screen>
  );
}
