/**
 * Cookie manager: the cookies of the HTTP engine's workspace jar (the jar of
 * manual sends), grouped by domain, with add, delete and clear.
 *
 * Mounted as a persistent `<Visible>` pane (not a modal) so its `<List>` and
 * `<Input>`s are safe on macOS 13.7.8; rows toggle with `hidden` classes.
 */

import { computed, effect, List, signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import type { HttpCookie } from "rustman/native";
import { useNetwork } from "../net";
import { useWorkspace } from "../types/contracts";
import { AppButton } from "./ui";

type CookieRow =
  | { kind: "domain"; key: string; domain: string; count: number }
  | { kind: "cookie"; key: string; cookie: HttpCookie };

function formatExpiry(cookie: HttpCookie | null): string {
  if (!cookie) return "";
  if (cookie.expiresMs === null || cookie.expiresMs === undefined) return "Session";
  try {
    return new Date(cookie.expiresMs).toISOString().replace("T", " ").replace(/\.\d+Z$/, " UTC");
  } catch {
    return String(cookie.expiresMs);
  }
}

function cookieFlags(cookie: HttpCookie | null): string {
  if (!cookie) return "";
  const flags: string[] = [];
  if (cookie.secure) flags.push("Secure");
  if (cookie.httpOnly) flags.push("HttpOnly");
  if (cookie.sameSite) flags.push(`SameSite=${cookie.sameSite}`);
  if (!cookie.hostOnly) flags.push("Subdomains");
  return flags.join(" · ");
}

export function CookieManager() {
  const ws = useWorkspace();
  const net = useNetwork();
  const urlDraft = signal("");
  const cookieDraft = signal("");

  const visible = computed(() => ws.mainView().kind === "cookies");

  effect(() => {
    if (visible()) void net.refreshCookies();
  });

  const rows = computed<CookieRow[]>(() => {
    const out: CookieRow[] = [];
    let current = "";
    let header: Extract<CookieRow, { kind: "domain" }> | null = null;
    for (const cookie of net.cookies()) {
      if (!header || cookie.domain !== current) {
        current = cookie.domain;
        header = { kind: "domain", key: `d:${cookie.domain}`, domain: cookie.domain, count: 0 };
        out.push(header);
      }
      header.count += 1;
      out.push({
        kind: "cookie",
        key: `c:${cookie.domain}|${cookie.path}|${cookie.name}`,
        cookie,
      });
    }
    return out;
  });

  const usingNative = computed(() => net.engine() === "native");

  async function addCookie(): Promise<void> {
    const ok = await net.addCookie(urlDraft(), cookieDraft());
    if (ok) {
      cookieDraft.set("");
      ws.showToast("Cookie saved", "success");
    }
  }

  return (
    <View testID="cookie-manager" class="flex-col flex-1 gap-3 p-4 bg-background">
      {/* Header */}
      <View class="flex-row items-start justify-between gap-3">
        <View class="flex-col flex-1 gap-1">
          <Text class="text-sm font-bold text-foreground">Cookies</Text>
          <Text class="text-[11px] text-muted-foreground">
            Cookies Rustman's HTTP engine stores for manual requests. Collection runs and schedules use jars of their own.
          </Text>
        </View>
        <View class="flex-row items-center gap-2">
          <AppButton
            testID="cookies-refresh-btn"
            label="Refresh"
            variant="ghost"
            size="sm"
            onPress={() => void net.refreshCookies()}
          />
          <AppButton
            testID="cookies-clear-all-btn"
            label="Clear All"
            variant="danger"
            size="sm"
            disabled={net.cookies().length === 0}
            onPress={() => void net.clearCookies()}
          />
          <AppButton
            testID="cookies-back-btn"
            label="← Back to Request"
            variant="secondary"
            size="sm"
            onPress={() => ws.showRequestView()}
          />
        </View>
      </View>

      {/* System stack notice */}
      <View
        testID="cookies-system-notice"
        class={
          usingNative()
            ? "hidden"
            : "flex-row items-center justify-between gap-3 rounded-(--radius) border border-amber-500/40 bg-amber-500/10 px-3 py-2"
        }
      >
        <Text class="flex-1 text-[11px] text-amber-300">
          {net.nativeAvailable()
            ? "Requests use the system network stack, which keeps its own cookies. The cookies below are only sent by Rustman's engine."
            : "Rustman's HTTP engine is not available in this build; requests use the system network stack and its cookies."}
        </Text>
        <AppButton
          testID="cookies-open-settings-btn"
          label="Network Settings"
          variant="secondary"
          size="xs"
          onPress={() => ws.openMainView({ kind: "settings" })}
        />
      </View>

      {/* Add cookie */}
      <View class="flex-col gap-1.5 rounded-(--radius) border border-border bg-card p-3">
        <Text class="text-[11px] font-semibold uppercase text-muted-foreground">Add or replace a cookie</Text>
        <View class="flex-row items-center gap-2">
          <Input
            testID="cookies-add-url"
            value={urlDraft()}
            placeholder="https://api.example.com/"
            autoCapitalize="none"
            autoCorrect={false}
            onChange={({ value }) => urlDraft.set(value)}
            class="w-[260px] rounded border border-input bg-background px-2 py-1 text-xs font-mono text-foreground"
          />
          <Input
            testID="cookies-add-value"
            value={cookieDraft()}
            placeholder="session=abc123; Path=/; Max-Age=3600; HttpOnly"
            autoCapitalize="none"
            autoCorrect={false}
            onChange={({ value }) => cookieDraft.set(value)}
            onSubmit={() => void addCookie()}
            class="flex-1 rounded border border-input bg-background px-2 py-1 text-xs font-mono text-foreground"
          />
          <AppButton
            testID="cookies-add-btn"
            label="Save"
            variant="primary"
            size="sm"
            disabled={!urlDraft().trim() || !cookieDraft().trim()}
            onPress={() => void addCookie()}
          />
        </View>
        <Text class="text-[10px] text-muted-foreground">
          The value is a Set-Cookie header; the URL decides its default domain and path.
        </Text>
        <Text
          testID="cookies-error"
          class={net.cookieError() ? "text-[11px] font-mono text-rose-400" : "hidden"}
        >
          {net.cookieError() ?? ""}
        </Text>
      </View>

      {/* Empty state */}
      <View
        testID="cookies-empty"
        class={
          rows().length === 0
            ? "flex-1 items-center justify-center rounded-(--radius) border border-border bg-card p-6 gap-1"
            : "hidden"
        }
      >
        <Text class="text-xs font-semibold text-foreground">No cookies</Text>
        <Text class="text-[11px] text-muted-foreground text-center">
          Cookies that servers set on your requests appear here.
        </Text>
      </View>

      {/* Cookie list grouped by domain */}
      <List
        testID="cookies-list"
        bounces={false}
        each={rows()}
        keyExtractor={(row) => row.key}
        class={rows().length > 0 ? "flex-1 rounded-(--radius) border border-border bg-card" : "hidden"}
      >
        {(row, index) => {
          const domainRow = () => {
            const r = row();
            return r.kind === "domain" ? r : null;
          };
          const cookie = () => {
            const r = row();
            return r.kind === "cookie" ? r.cookie : null;
          };
          return (
            <View testID={`cookies-row-${index()}`} class="flex-col">
              <View
                class={
                  domainRow()
                    ? "flex-row items-center justify-between gap-2 border-b border-border bg-muted/40 px-3 py-1.5"
                    : "hidden"
                }
              >
                <Text class="text-xs font-semibold text-foreground">
                  {`${domainRow()?.domain ?? ""}  (${domainRow()?.count ?? 0})`}
                </Text>
                <AppButton
                  testID={`cookies-clear-domain-${index()}`}
                  label="Clear"
                  variant="ghost"
                  size="xs"
                  onPress={() => {
                    const d = domainRow();
                    if (d) void net.clearCookies(d.domain);
                  }}
                />
              </View>
              <View
                class={
                  cookie()
                    ? "flex-row items-center gap-3 border-b border-border/50 px-3 py-1.5"
                    : "hidden"
                }
              >
                <View selectable class="flex-col flex-1 gap-0.5">
                  <Text class="text-xs font-mono font-semibold text-amber-400">
                    {cookie()?.name ?? ""}
                  </Text>
                  <Text class="text-[11px] font-mono text-foreground line-clamp-1">
                    {cookie()?.value ?? ""}
                  </Text>
                </View>
                <View class="flex-col w-[220px] gap-0.5">
                  <Text class="text-[10px] font-mono text-muted-foreground">
                    {`Path ${cookie()?.path ?? ""}`}
                  </Text>
                  <Text class="text-[10px] font-mono text-muted-foreground">
                    {cookieFlags(cookie())}
                  </Text>
                </View>
                <Text class="w-[160px] text-[10px] font-mono text-muted-foreground">
                  {formatExpiry(cookie())}
                </Text>
                <AppButton
                  testID={`cookies-delete-${index()}`}
                  label="Delete"
                  variant="ghost"
                  size="xs"
                  onPress={() => {
                    const c = cookie();
                    if (c) void net.deleteCookie(c);
                  }}
                />
              </View>
            </View>
          );
        }}
      </List>
    </View>
  );
}
