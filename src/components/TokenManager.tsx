/**
 * OAuth 2.0 token store: the tokens requests use, with their expiry, and
 * delete / clear. Tokens refresh on their own when a request needs them.
 *
 * A persistent `<Visible>` pane (not a modal) with a recycled `<List>`.
 */

import { Clipboard, computed, List, Text, View } from "nsh";
import { useOAuth } from "../auth";
import { useWorkspace } from "../types/contracts";
import type { OAuth2Token } from "../types/models";
import { AppButton } from "./ui";

function describeKey(key: string): string {
  try {
    const [grant, tokenUrl, clientId, scope] = JSON.parse(key) as string[];
    const parts = [grant, clientId && `client ${clientId}`, scope && `scope ${scope}`, tokenUrl].filter(Boolean);
    return parts.join(" · ");
  } catch {
    return key;
  }
}

function expiry(token: OAuth2Token): { text: string; expired: boolean } {
  if (token.expiresAt === null) return { text: "No expiry given", expired: false };
  const ms = token.expiresAt - Date.now();
  if (ms <= 0) {
    return { text: token.refreshToken ? "Expired · refreshes on next use" : "Expired", expired: true };
  }
  const minutes = Math.round(ms / 60_000);
  return { text: minutes < 120 ? `Expires in ${minutes} min` : `Expires in ${Math.round(minutes / 60)} h`, expired: false };
}

export function TokenManager() {
  const ws = useWorkspace();
  const oauth = useOAuth();
  const tokens = computed(() => oauth.tokens());

  return (
    <View testID="token-manager" class="flex-col flex-1 gap-3 p-4 bg-background">
      <View class="flex-row items-start justify-between gap-3">
        <View class="flex-col flex-1 gap-1">
          <Text class="text-sm font-bold text-foreground">OAuth 2.0 Tokens</Text>
          <Text class="text-[11px] text-muted-foreground">
            Tokens are shared by requests with the same grant, token URL, client, scope, audience and resource, and are refreshed before they expire.
          </Text>
        </View>
        <View class="flex-row items-center gap-2">
          <AppButton
            testID="tokens-clear-all-btn"
            label="Delete All"
            variant="danger"
            size="sm"
            disabled={tokens().length === 0}
            onPress={() => oauth.clearTokens()}
          />
          <AppButton testID="tokens-back-btn" label="← Back to Request" variant="secondary" size="sm" onPress={() => ws.showRequestView()} />
        </View>
      </View>

      <View
        testID="tokens-empty"
        class={tokens().length === 0 ? "flex-1 items-center justify-center rounded-(--radius) border border-border bg-card p-6 gap-1" : "hidden"}
      >
        <Text class="text-xs font-semibold text-foreground">No tokens</Text>
        <Text class="text-[11px] text-muted-foreground text-center">
          Use Get New Access Token in an OAuth 2.0 Auth tab, or send a request with client credentials.
        </Text>
      </View>

      <List
        testID="tokens-list"
        bounces={false}
        each={tokens()}
        keyExtractor={(t) => t.id}
        class={tokens().length > 0 ? "flex-1 rounded-(--radius) border border-border bg-card" : "hidden"}
      >
        {(token, index) => (
          <View testID={`tokens-row-${index()}`} class="flex-row items-center gap-3 border-b border-border/50 px-3 py-2">
            <View class="flex-col flex-1 gap-0.5">
              <Text class="text-xs font-semibold text-foreground">{token().name}</Text>
              <Text class="text-[10px] font-mono text-muted-foreground line-clamp-1">{describeKey(token().key)}</Text>
            </View>
            <Text class={`w-[200px] text-[11px] font-mono ${expiry(token()).expired ? "text-amber-400" : "text-muted-foreground"}`}>
              {expiry(token()).text}
            </Text>
            <AppButton
              testID={`tokens-copy-${index()}`}
              label="Copy Token"
              variant="ghost"
              size="xs"
              onPress={() => {
                void Clipboard.writeText(token().accessToken);
                ws.showToast("Access token copied", "success");
              }}
            />
            <AppButton testID={`tokens-delete-${index()}`} label="Delete" variant="ghost" size="xs" onPress={() => oauth.deleteToken(token().id)} />
          </View>
        )}
      </List>
    </View>
  );
}
