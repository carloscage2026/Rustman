/**
 * Auth settings editor shared by requests, WebSocket handshakes, folders and
 * collections. Every type's form stays mounted and is shown with
 * `<Visible>` (macOS 13.7.8: no view teardown on interactive toggles).
 */

import { computed, Scroll, signal, Text, View } from "nsh";
import { Checkbox, Input } from "nsh/base";
import { useOAuth } from "../auth";
import { tokenFingerprint } from "../auth/oauth2";
import { AUTH_TYPE_OPTIONS, interpolateString } from "../engine";
import { useI18n } from "../i18n";
import { useWorkspace } from "../types/contracts";
import type {
  AuthConfig,
  AuthType,
  AwsV4AuthConfig,
  DigestAuthConfig,
  HawkAuthConfig,
  JwtAuthConfig,
  OAuth1AuthConfig,
  OAuth2AuthConfig,
} from "../types/models";
import {
  createDefaultAwsV4Auth,
  createDefaultDigestAuth,
  createDefaultHawkAuth,
  createDefaultJwtAuth,
  createDefaultOAuth1Auth,
  createDefaultOAuth2Auth,
} from "../types/models";
import { AppButton, DropdownMenu, Visible } from "./ui";
import type { DropdownOption } from "./ui";

const API_KEY_IN_OPTIONS: readonly DropdownOption[] = [
  { value: "header", label: "Header" },
  { value: "query", label: "Query Params" },
];
const TOKEN_PLACEMENT: readonly DropdownOption[] = [
  { value: "header", label: "Request Header" },
  { value: "query", label: "Query Params" },
];
const GRANT_TYPES: readonly DropdownOption[] = [
  { value: "authorization_code", label: "Authorization Code" },
  { value: "client_credentials", label: "Client Credentials" },
  { value: "password", label: "Password Credentials" },
];
const CLIENT_AUTH: readonly DropdownOption[] = [
  { value: "basic", label: "Basic Auth header" },
  { value: "body", label: "In the request body" },
];
const PKCE_METHODS: readonly DropdownOption[] = [
  { value: "S256", label: "SHA-256" },
  { value: "plain", label: "Plain" },
];
const HAWK_ALGORITHMS: readonly DropdownOption[] = [
  { value: "sha256", label: "SHA-256" },
  { value: "sha1", label: "SHA-1" },
];
const OAUTH1_METHODS: readonly DropdownOption[] = [
  "HMAC-SHA1",
  "HMAC-SHA256",
  "HMAC-SHA512",
  "RSA-SHA1",
  "RSA-SHA256",
  "RSA-SHA512",
  "PLAINTEXT",
].map((m) => ({ value: m, label: m }));
const OAUTH1_PLACEMENT: readonly DropdownOption[] = [
  { value: "header", label: "Request Header" },
  { value: "query", label: "Query Params" },
  { value: "body", label: "Request Body (form)" },
];
const JWT_ALGORITHMS: readonly DropdownOption[] = [
  "HS256", "HS384", "HS512", "RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512",
].map((m) => ({ value: m, label: m }));

const INPUT_CLASS = "rounded border border-input bg-card px-2.5 py-1.5 text-xs font-mono text-foreground";

function Field(props: {
  label: string;
  testID: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  masked?: boolean;
  multiline?: boolean;
  class?: string;
}) {
  return (
    <View class={`flex-col gap-1 ${props.class ?? "flex-1"}`}>
      <Text class="text-[11px] font-semibold text-muted-foreground uppercase">{props.label}</Text>
      <Input
        testID={props.testID}
        value={props.value}
        placeholder={props.placeholder ?? ""}
        masked={props.masked ?? false}
        multiline={props.multiline ?? false}
        autoCapitalize="none"
        autoCorrect={false}
        onChange={({ value }) => props.onChange(value)}
        class={props.multiline ? `${INPUT_CLASS} min-h-[64px]` : INPUT_CLASS}
      />
    </View>
  );
}

function Choice(props: {
  label: string;
  testID: string;
  /** Option test IDs are `${optionPrefix}-${value}` (default `${testID}-opt`). */
  optionPrefix?: string;
  options: readonly DropdownOption[];
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <View class="flex-col gap-1">
      <Text class="text-[11px] font-semibold text-muted-foreground uppercase">{props.label}</Text>
      <DropdownMenu
        triggerTestID={props.testID}
        optionTestIDPrefix={props.optionPrefix ?? `${props.testID}-opt`}
        options={props.options}
        value={props.value}
        onChange={props.onChange}
        triggerClass="w-[180px]"
      />
    </View>
  );
}

function Toggle(props: { label: string; testID: string; checked: boolean; onChange: (checked: boolean) => void }) {
  return (
    <View class="flex-row items-center gap-2">
      <Checkbox
        testID={props.testID}
        checked={props.checked}
        onChange={({ checked }) => props.onChange(checked)}
        accessibilityLabel={props.label}
        indicatorClass="w-4 h-4 rounded border border-input bg-card items-center justify-center checked:bg-primary checked:border-primary"
        indicator={
          <Text class={props.checked ? "text-[10px] font-bold text-primary-foreground" : "text-[10px] opacity-0"}>✓</Text>
        }
      />
      <Text class="text-xs text-foreground">{props.label}</Text>
    </View>
  );
}

function Note(props: { text: string }) {
  return <Text class="text-[11px] text-muted-foreground">{props.text}</Text>;
}

function formatExpiry(expiresAt: number | null): string {
  if (expiresAt === null) return "no expiry given";
  const ms = expiresAt - Date.now();
  if (ms <= 0) return "expired";
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `expires in ${minutes} min`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `expires in ${hours} h` : `expires in ${Math.round(hours / 24)} days`;
}

export interface AuthEditorProps {
  auth: AuthConfig;
  onChange: (auth: AuthConfig) => void;
  /** Offer "Inherit from parent" (items inside a collection). */
  allowInherit: boolean;
  /** What `inherit` currently resolves to, e.g. `Bearer Token from collection "Shop"`. */
  inheritedSummary?: string;
  /** Limit the types offered (WebSocket handshakes cannot sign per request). */
  types?: readonly AuthType[];
  /** Resolve `{{variables}}` of OAuth 2.0 settings when fetching tokens. */
  variables?: () => Record<string, string>;
  /** Prefix of test IDs (default `auth`). */
  testIDPrefix?: string;
}

export function AuthEditor(props: AuthEditorProps) {
  const ws = useWorkspace();
  const oauth = useOAuth();
  const { t } = useI18n();
  const masked = signal(true);
  const redirectDraft = signal("");
  const tokenError = signal<string | null>(null);
  const busy = signal(false);
  const p = () => props.testIDPrefix ?? "auth";

  const authTypeLabel = (val: AuthType, fallback: string): string => {
    switch (val) {
      case "none":
        return t("auth.noAuth");
      case "inherit":
        return t("auth.inheritFromParent");
      case "bearer":
        return t("auth.bearerToken");
      case "basic":
        return t("auth.basicAuth");
      case "apikey":
        return "API Key";
      case "digest":
        return t("auth.digestAuth");
      case "oauth1":
        return "OAuth 1.0";
      case "oauth2":
        return "OAuth 2.0";
      case "awsv4":
        return "AWS Signature";
      case "hawk":
        return "Hawk";
      case "jwt":
        return "JWT Bearer";
      default:
        return fallback;
    }
  };

  const apiKeyInOptions = () => [
    { value: "header", label: t("auth.header") },
    { value: "query", label: t("auth.queryParams") },
  ];
  const tokenPlacementOptions = () => [
    { value: "header", label: t("auth.requestHeader") },
    { value: "query", label: t("auth.queryParams") },
  ];
  const grantTypeOptions = () => [
    { value: "authorization_code", label: t("auth.authorizationCode") },
    { value: "client_credentials", label: t("auth.clientCredentials") },
    { value: "password", label: t("auth.passwordCredentials") },
  ];
  const clientAuthOptions = () => [
    { value: "basic", label: t("auth.basicAuthHeader") },
    { value: "body", label: t("auth.inTheRequestBody") },
  ];
  const oauth1PlacementOptions = () => [
    { value: "header", label: t("auth.requestHeader") },
    { value: "query", label: t("auth.queryParams") },
    { value: "body", label: t("auth.requestBodyForm") },
  ];

  const typeOptions = computed<DropdownOption[]>(() =>
    AUTH_TYPE_OPTIONS.filter(
      (o) => (props.allowInherit || o.value !== "inherit") && (!props.types || props.types.includes(o.value)),
    ).map((o) => ({ value: o.value, label: authTypeLabel(o.value, o.label) })),
  );

  const type = () => props.auth.type;
  const update = (patch: Partial<AuthConfig>) => props.onChange({ ...props.auth, ...patch });

  const digest = () => props.auth.digest ?? createDefaultDigestAuth();
  const aws = () => props.auth.awsv4 ?? createDefaultAwsV4Auth();
  const hawk = () => props.auth.hawk ?? createDefaultHawkAuth();
  const oauth1 = () => props.auth.oauth1 ?? createDefaultOAuth1Auth();
  const oauth2 = () => props.auth.oauth2 ?? createDefaultOAuth2Auth();
  const jwt = () => props.auth.jwt ?? createDefaultJwtAuth();
  const setDigest = (patch: Partial<DigestAuthConfig>) => update({ digest: { ...digest(), ...patch } });
  const setAws = (patch: Partial<AwsV4AuthConfig>) => update({ awsv4: { ...aws(), ...patch } });
  const setHawk = (patch: Partial<HawkAuthConfig>) => update({ hawk: { ...hawk(), ...patch } });
  const setOAuth1 = (patch: Partial<OAuth1AuthConfig>) => update({ oauth1: { ...oauth1(), ...patch } });
  const setOAuth2 = (patch: Partial<OAuth2AuthConfig>) => update({ oauth2: { ...oauth2(), ...patch } });
  const setJwt = (patch: Partial<JwtAuthConfig>) => update({ jwt: { ...jwt(), ...patch } });

  /** The OAuth 2.0 settings with `{{variables}}` resolved, as requests will send them. */
  const resolvedOAuth2 = computed<OAuth2AuthConfig>(() => {
    const vars = props.variables?.() ?? {};
    const raw = oauth2();
    const out = { ...raw } as Record<string, unknown>;
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === "string") out[k] = interpolateString(v, vars);
    }
    return out as unknown as OAuth2AuthConfig;
  });
  const currentToken = computed(() => (type() === "oauth2" ? oauth.tokenFor(resolvedOAuth2()) : null));
  const pending = computed(() => {
    const session = oauth.pendingAuthorization();
    return session && type() === "oauth2" && session.configKey === tokenFingerprint(resolvedOAuth2()) ? session : null;
  });

  async function getNewToken(): Promise<void> {
    tokenError.set(null);
    busy.set(true);
    try {
      await oauth.obtainToken(resolvedOAuth2());
      ws.showToast("Access token received", "success");
    } catch (err) {
      tokenError.set(err instanceof Error ? err.message : String(err));
    } finally {
      busy.set(false);
    }
  }

  const usesKey = () => /^(RS|PS|ES)/.test(jwt().algorithm);
  const oauth1UsesKey = () => oauth1().signatureMethod.startsWith("RSA");

  return (
    <View class="flex-col flex-1 gap-2.5">
      <View class="flex-row items-center justify-between gap-2 border-b border-border pb-2">
        <View class="flex-row items-center gap-2.5">
          <Text class="text-xs font-medium text-muted-foreground">
            {t("auth.authType")}
          </Text>
          <DropdownMenu
            triggerTestID={`${p()}-type-select`}
            optionTestIDPrefix={`${p()}-type-opt`}
            options={typeOptions()}
            value={type()}
            onChange={(value) => update({ type: value as AuthType })}
            triggerClass="w-[176px]"
          />
        </View>
        <View class={type() !== "none" && type() !== "inherit" ? "" : "hidden"}>
          <AppButton
            testID={`${p()}-secret-toggle`}
            label={masked() ? t("auth.showSecret") : t("auth.hideSecret")}
            variant="ghost"
            size="xs"
            onPress={() => masked.update((v) => !v)}
          />
        </View>
      </View>

      <Scroll bounces={false} class="flex-1">
        <View class="flex-col gap-3 pb-2 max-w-[720px]">
          <Visible when={type() === "none"} testID={`${p()}-pane-none`} class="flex-col rounded border border-border/70 bg-muted/30 p-3 gap-1">
            <Text class="text-xs font-medium text-foreground">
              {t("auth.noAuthorizationConfigured")}
            </Text>
            <Note text={t("auth.pickATypeAboveToAttach")} />
          </Visible>

          <Visible when={type() === "inherit"} testID={`${p()}-pane-inherit`} class="flex-col rounded border border-border/70 bg-muted/30 p-3 gap-1">
            <Text testID={`${p()}-inherited-summary`} class="text-xs font-medium text-foreground">
              {props.inheritedSummary ?? t("auth.usesTheAuthOfItsFolder")}
            </Text>
            <Note text={t("auth.changeItInTheFolderS")} />
          </Visible>

          <Visible when={type() === "bearer"} testID={`${p()}-pane-bearer`} class="flex-col gap-2">
            <Field label={t("auth.token")} testID={`${p()}-bearer-token`} value={props.auth.bearerToken} masked={masked()} placeholder={t("auth.enterTokenOrToken")} onChange={(v) => update({ bearerToken: v })} />
          </Visible>

          <Visible when={type() === "basic"} testID={`${p()}-pane-basic`} class="flex-row gap-3">
            <Field label={t("auth.username")} testID={`${p()}-basic-username`} value={props.auth.basicUsername} onChange={(v) => update({ basicUsername: v })} />
            <Field label={t("auth.password")} testID={`${p()}-basic-password`} value={props.auth.basicPassword} masked={masked()} onChange={(v) => update({ basicPassword: v })} />
          </Visible>

          <Visible when={type() === "apikey"} testID={`${p()}-pane-apikey`} class="flex-row items-end gap-3">
            <Field label={t("auth.keyName")} testID={`${p()}-apikey-name`} value={props.auth.apiKeyName} placeholder="X-API-Key" onChange={(v) => update({ apiKeyName: v })} />
            <Field label={t("common.value")} testID={`${p()}-apikey-value`} value={props.auth.apiKeyValue} masked={masked()} placeholder={t("auth.enterApiKeyOrApikey")} onChange={(v) => update({ apiKeyValue: v })} />
            <Choice label={t("auth.addTo")} testID={`${p()}-apikey-in-select`} optionPrefix={`${p()}-apikey-in-opt`} options={apiKeyInOptions()} value={props.auth.apiKeyIn} onChange={(v) => update({ apiKeyIn: v === "query" ? "query" : "header" })} />
          </Visible>

          <Visible when={type() === "digest"} testID={`${p()}-pane-digest`} class="flex-col gap-2">
            <View class="flex-row gap-3">
              <Field label={t("auth.username")} testID={`${p()}-digest-username`} value={digest().username} onChange={(v) => setDigest({ username: v })} />
              <Field label={t("auth.password")} testID={`${p()}-digest-password`} value={digest().password} masked={masked()} onChange={(v) => setDigest({ password: v })} />
            </View>
            <Note text={t("auth.answersTheServerS401Challenge")} />
          </Visible>

          <Visible when={type() === "awsv4"} testID={`${p()}-pane-awsv4`} class="flex-col gap-2">
            <View class="flex-row gap-3">
              <Field label="Access Key" testID={`${p()}-aws-access-key`} value={aws().accessKey} onChange={(v) => setAws({ accessKey: v })} />
              <Field label="Secret Key" testID={`${p()}-aws-secret-key`} value={aws().secretKey} masked={masked()} onChange={(v) => setAws({ secretKey: v })} />
            </View>
            <View class="flex-row gap-3">
              <Field label={t("auth.region")} testID={`${p()}-aws-region`} value={aws().region} placeholder="us-east-1" onChange={(v) => setAws({ region: v })} />
              <Field label={t("auth.service")} testID={`${p()}-aws-service`} value={aws().service} placeholder="execute-api, s3, …" onChange={(v) => setAws({ service: v })} />
            </View>
            <Field label={t("auth.sessionToken")} testID={`${p()}-aws-session-token`} value={aws().sessionToken} masked={masked()} placeholder={t("auth.optionalTemporaryCredentials")} onChange={(v) => setAws({ sessionToken: v })} />
            <Toggle label={t("auth.signInsteadOfTheBodyHash")} testID={`${p()}-aws-unsigned`} checked={aws().unsignedPayload} onChange={(v) => setAws({ unsignedPayload: v })} />
          </Visible>

          <Visible when={type() === "hawk"} testID={`${p()}-pane-hawk`} class="flex-col gap-2">
            <View class="flex-row items-end gap-3">
              <Field label="Hawk Auth ID" testID={`${p()}-hawk-id`} value={hawk().id} onChange={(v) => setHawk({ id: v })} />
              <Field label="Hawk Auth Key" testID={`${p()}-hawk-key`} value={hawk().key} masked={masked()} onChange={(v) => setHawk({ key: v })} />
              <Choice label={t("auth.algorithm")} testID={`${p()}-hawk-algorithm`} options={HAWK_ALGORITHMS} value={hawk().algorithm} onChange={(v) => setHawk({ algorithm: v === "sha1" ? "sha1" : "sha256" })} />
            </View>
            <View class="flex-row gap-3">
              <Field label="ext" testID={`${p()}-hawk-ext`} value={hawk().ext} placeholder={t("auth.optional")} onChange={(v) => setHawk({ ext: v })} />
              <Field label="app" testID={`${p()}-hawk-app`} value={hawk().app} placeholder={t("auth.optional")} onChange={(v) => setHawk({ app: v })} />
              <Field label="dlg" testID={`${p()}-hawk-dlg`} value={hawk().dlg} placeholder={t("auth.optional")} onChange={(v) => setHawk({ dlg: v })} />
            </View>
            <Toggle label={t("auth.includeThePayloadHash")} testID={`${p()}-hawk-payload`} checked={hawk().includePayloadHash} onChange={(v) => setHawk({ includePayloadHash: v })} />
          </Visible>

          <Visible when={type() === "oauth1"} testID={`${p()}-pane-oauth1`} class="flex-col gap-2">
            <View class="flex-row gap-3">
              <Field label="Consumer Key" testID={`${p()}-oauth1-consumer-key`} value={oauth1().consumerKey} onChange={(v) => setOAuth1({ consumerKey: v })} />
              <Field label="Consumer Secret" testID={`${p()}-oauth1-consumer-secret`} value={oauth1().consumerSecret} masked={masked()} onChange={(v) => setOAuth1({ consumerSecret: v })} />
            </View>
            <View class="flex-row gap-3">
              <Field label="Access Token" testID={`${p()}-oauth1-token`} value={oauth1().token} onChange={(v) => setOAuth1({ token: v })} />
              <Field label="Token Secret" testID={`${p()}-oauth1-token-secret`} value={oauth1().tokenSecret} masked={masked()} onChange={(v) => setOAuth1({ tokenSecret: v })} />
            </View>
            <View class="flex-row items-end gap-3">
              <Choice label={t("auth.signatureMethod")} testID={`${p()}-oauth1-method`} options={OAUTH1_METHODS} value={oauth1().signatureMethod} onChange={(v) => setOAuth1({ signatureMethod: v as OAuth1AuthConfig["signatureMethod"] })} />
              <Choice label={t("auth.addParametersTo")} testID={`${p()}-oauth1-placement`} options={oauth1PlacementOptions()} value={oauth1().addParamsTo} onChange={(v) => setOAuth1({ addParamsTo: v as OAuth1AuthConfig["addParamsTo"] })} />
            </View>
            <Visible when={oauth1UsesKey()} class="flex-col">
              <Field label={t("auth.privateKeyPem")} testID={`${p()}-oauth1-private-key`} value={oauth1().privateKey} multiline masked={false} placeholder="-----BEGIN PRIVATE KEY-----" onChange={(v) => setOAuth1({ privateKey: v })} />
            </Visible>
            <View class="flex-row gap-3">
              <Field label="Realm" testID={`${p()}-oauth1-realm`} value={oauth1().realm} placeholder={t("auth.optional")} onChange={(v) => setOAuth1({ realm: v })} />
              <Field label="Callback" testID={`${p()}-oauth1-callback`} value={oauth1().callback} placeholder={t("auth.optional")} onChange={(v) => setOAuth1({ callback: v })} />
              <Field label="Verifier" testID={`${p()}-oauth1-verifier`} value={oauth1().verifier} placeholder={t("auth.optional")} onChange={(v) => setOAuth1({ verifier: v })} />
              <Field label={t("auth.version")} testID={`${p()}-oauth1-version`} value={oauth1().version} placeholder="1.0" class="w-[90px]" onChange={(v) => setOAuth1({ version: v })} />
            </View>
            <Toggle label={t("auth.includeABodyHashBodies")} testID={`${p()}-oauth1-body-hash`} checked={oauth1().includeBodyHash} onChange={(v) => setOAuth1({ includeBodyHash: v })} />
          </Visible>

          <Visible when={type() === "jwt"} testID={`${p()}-pane-jwt`} class="flex-col gap-2">
            <View class="flex-row items-end gap-3">
              <Choice label={t("auth.algorithm")} testID={`${p()}-jwt-algorithm`} options={JWT_ALGORITHMS} value={jwt().algorithm} onChange={(v) => setJwt({ algorithm: v as JwtAuthConfig["algorithm"] })} />
              <Choice label={t("auth.addTokenTo")} testID={`${p()}-jwt-placement`} options={tokenPlacementOptions()} value={jwt().addTo} onChange={(v) => setJwt({ addTo: v === "query" ? "query" : "header" })} />
              <Field label={jwt().addTo === "query" ? t("auth.queryParameter") : t("auth.headerPrefix")} testID={`${p()}-jwt-prefix`} value={jwt().addTo === "query" ? jwt().queryParamName : jwt().headerPrefix} onChange={(v) => (jwt().addTo === "query" ? setJwt({ queryParamName: v }) : setJwt({ headerPrefix: v }))} />
            </View>
            <Visible when={!usesKey()} class="flex-col gap-2">
              <Field label={t("auth.secret")} testID={`${p()}-jwt-secret`} value={jwt().secret} masked={masked()} onChange={(v) => setJwt({ secret: v })} />
              <Toggle label={t("auth.theSecretIsBase64Encoded")} testID={`${p()}-jwt-secret-b64`} checked={jwt().secretBase64} onChange={(v) => setJwt({ secretBase64: v })} />
            </Visible>
            <Visible when={usesKey()} class="flex-col">
              <Field label={t("auth.privateKeyPem")} testID={`${p()}-jwt-private-key`} value={jwt().privateKey} multiline placeholder="-----BEGIN PRIVATE KEY-----" onChange={(v) => setJwt({ privateKey: v })} />
            </Visible>
            <View class="flex-row gap-3">
              <Field label="Payload (JSON)" testID={`${p()}-jwt-payload`} value={jwt().payload} multiline placeholder='{"sub": "{{userId}}"}' onChange={(v) => setJwt({ payload: v })} />
              <Field label={t("auth.extraHeaderJson")} testID={`${p()}-jwt-header`} value={jwt().header} multiline placeholder='{"kid": "key-1"}' onChange={(v) => setJwt({ header: v })} />
            </View>
            <View class="flex-row items-center gap-4">
              <Toggle label={t("auth.addIat")} testID={`${p()}-jwt-iat`} checked={jwt().autoIat} onChange={(v) => setJwt({ autoIat: v })} />
              <Toggle label={t("auth.addARandomJti")} testID={`${p()}-jwt-jti`} checked={jwt().autoJti} onChange={(v) => setJwt({ autoJti: v })} />
              <Field label={t("auth.expInSeconds0None")} testID={`${p()}-jwt-exp`} value={String(jwt().expiresIn)} class="w-[180px]" onChange={(v) => setJwt({ expiresIn: Math.max(0, Number.parseInt(v, 10) || 0) })} />
            </View>
            <Note text={t("auth.signedForEveryRequestHsRs")} />
          </Visible>

          <Visible when={type() === "oauth2"} testID={`${p()}-pane-oauth2`} class="flex-col gap-2">
            {/* Current token */}
            <View class="flex-col gap-1.5 rounded border border-border bg-muted/30 p-2.5">
              <View class="flex-row items-center justify-between gap-2">
                <Text testID={`${p()}-oauth2-token-status`} class="text-xs font-medium text-foreground">
                  {oauth2().accessToken.trim()
                    ? t("auth.usingTheAccessTokenEnteredBelow")
                    : currentToken()
                      ? t("auth.tokenSummary", { name: currentToken()?.name ?? "", expiry: formatExpiry(currentToken()?.expiresAt ?? null), refreshSuffix: currentToken()?.refreshToken ? t("auth.tokenRefreshableSuffix") : "" })
                      : t("auth.noAccessTokenYet")}
                </Text>
                <View class="flex-row items-center gap-2">
                  <AppButton
                    testID={`${p()}-oauth2-get-token`}
                    label={busy() ? t("auth.waiting") : t("auth.getNewAccessToken")}
                    variant="primary"
                    size="xs"
                    disabled={busy()}
                    onPress={() => void getNewToken()}
                  />
                  <AppButton testID={`${p()}-oauth2-manage-tokens`} label={t("auth.manageTokens")} variant="ghost" size="xs" onPress={() => ws.openMainView({ kind: "tokens" })} />
                </View>
              </View>
              <Visible when={pending() !== null} class="flex-col gap-1.5">
                <Text class="text-[11px] text-amber-300">
                  {pending()?.mode === "loopback"
                    ? t("auth.signInInYourBrowserRustman", { redirectUri: pending()?.redirectUri ?? "" })
                    : t("auth.signInInYourBrowserThen")}
                </Text>
                <View class={pending()?.mode === "manual" ? "flex-row items-center gap-2" : "hidden"}>
                  <Input
                    testID={`${p()}-oauth2-redirect-input`}
                    value={redirectDraft()}
                    placeholder="https://…?code=…&state=…"
                    autoCapitalize="none"
                    autoCorrect={false}
                    onChange={({ value }) => redirectDraft.set(value)}
                    class={`flex-1 ${INPUT_CLASS}`}
                  />
                  <AppButton testID={`${p()}-oauth2-redirect-submit`} label={t("auth.continue")} variant="secondary" size="xs" onPress={() => { oauth.submitRedirectUrl(redirectDraft()); redirectDraft.set(""); }} />
                </View>
                <View class="flex-row">
                  <AppButton testID={`${p()}-oauth2-cancel`} label={t("common.cancel")} variant="ghost" size="xs" onPress={() => oauth.cancelAuthorization()} />
                </View>
              </Visible>
              <Text testID={`${p()}-oauth2-error`} class={tokenError() ? "text-[11px] font-mono text-rose-400" : "hidden"}>
                {tokenError() ?? ""}
              </Text>
            </View>

            <View class="flex-row items-end gap-3">
              <Choice label={t("auth.grantType")} testID={`${p()}-oauth2-grant`} options={grantTypeOptions()} value={oauth2().grantType} onChange={(v) => setOAuth2({ grantType: v as OAuth2AuthConfig["grantType"] })} />
              <Choice label={t("auth.clientAuthentication")} testID={`${p()}-oauth2-client-auth`} options={clientAuthOptions()} value={oauth2().clientAuth} onChange={(v) => setOAuth2({ clientAuth: v === "body" ? "body" : "basic" })} />
            </View>
            <Visible when={oauth2().grantType === "authorization_code"} class="flex-col gap-2">
              <Field label="Auth URL" testID={`${p()}-oauth2-auth-url`} value={oauth2().authUrl} placeholder="https://idp.example.com/authorize" onChange={(v) => setOAuth2({ authUrl: v })} />
              <Field label="Callback URL" testID={`${p()}-oauth2-callback-url`} value={oauth2().callbackUrl} placeholder="http://127.0.0.1:8765/callback" onChange={(v) => setOAuth2({ callbackUrl: v })} />
              <Note text={t("auth.aHttp127001")} />
              <View class="flex-row items-end gap-3">
                <Toggle label="PKCE" testID={`${p()}-oauth2-pkce`} checked={oauth2().usePkce} onChange={(v) => setOAuth2({ usePkce: v })} />
                <Choice label="Code Challenge" testID={`${p()}-oauth2-pkce-method`} options={PKCE_METHODS} value={oauth2().pkceMethod} onChange={(v) => setOAuth2({ pkceMethod: v === "plain" ? "plain" : "S256" })} />
                <Field label="State" testID={`${p()}-oauth2-state`} value={oauth2().state} placeholder={t("auth.randomWhenEmpty")} onChange={(v) => setOAuth2({ state: v })} />
              </View>
            </Visible>
            <Field label="Access Token URL" testID={`${p()}-oauth2-token-url`} value={oauth2().accessTokenUrl} placeholder="https://idp.example.com/oauth/token" onChange={(v) => setOAuth2({ accessTokenUrl: v })} />
            <View class="flex-row gap-3">
              <Field label="Client ID" testID={`${p()}-oauth2-client-id`} value={oauth2().clientId} onChange={(v) => setOAuth2({ clientId: v })} />
              <Field label="Client Secret" testID={`${p()}-oauth2-client-secret`} value={oauth2().clientSecret} masked={masked()} placeholder={t("auth.optionalForPublicClients")} onChange={(v) => setOAuth2({ clientSecret: v })} />
            </View>
            <Visible when={oauth2().grantType === "password"} class="flex-row gap-3">
              <Field label={t("auth.username")} testID={`${p()}-oauth2-username`} value={oauth2().username} onChange={(v) => setOAuth2({ username: v })} />
              <Field label={t("auth.password")} testID={`${p()}-oauth2-password`} value={oauth2().password} masked={masked()} onChange={(v) => setOAuth2({ password: v })} />
            </Visible>
            <View class="flex-row gap-3">
              <Field label="Scope" testID={`${p()}-oauth2-scope`} value={oauth2().scope} placeholder="openid profile" onChange={(v) => setOAuth2({ scope: v })} />
              <Field label="Audience" testID={`${p()}-oauth2-audience`} value={oauth2().audience} placeholder={t("auth.optional")} onChange={(v) => setOAuth2({ audience: v })} />
              <Field label="Resource" testID={`${p()}-oauth2-resource`} value={oauth2().resource} placeholder={t("auth.optional")} onChange={(v) => setOAuth2({ resource: v })} />
            </View>
            <View class="flex-row gap-3">
              <Field label={t("auth.extraAuthRequestParams")} testID={`${p()}-oauth2-extra-auth`} value={oauth2().extraAuthParams} multiline placeholder="prompt=consent" onChange={(v) => setOAuth2({ extraAuthParams: v })} />
              <Field label={t("auth.extraTokenRequestParams")} testID={`${p()}-oauth2-extra-token`} value={oauth2().extraTokenParams} multiline placeholder={t("auth.keyValuePerLine")} onChange={(v) => setOAuth2({ extraTokenParams: v })} />
            </View>
            <View class="flex-row items-end gap-3">
              <Choice label={t("auth.addTokenTo")} testID={`${p()}-oauth2-placement`} options={tokenPlacementOptions()} value={oauth2().addTokenTo} onChange={(v) => setOAuth2({ addTokenTo: v === "query" ? "query" : "header" })} />
              <Field label={oauth2().addTokenTo === "query" ? t("auth.queryParameter") : t("auth.headerPrefix")} testID={`${p()}-oauth2-prefix`} value={oauth2().addTokenTo === "query" ? oauth2().queryParamName : oauth2().headerPrefix} onChange={(v) => (oauth2().addTokenTo === "query" ? setOAuth2({ queryParamName: v }) : setOAuth2({ headerPrefix: v }))} />
              <Field label={t("auth.tokenName")} testID={`${p()}-oauth2-token-name`} value={oauth2().tokenName} placeholder={t("auth.shownInManageTokens")} onChange={(v) => setOAuth2({ tokenName: v })} />
            </View>
            <Toggle label={t("auth.refreshTheTokenAutomaticallyBeforeIt")} testID={`${p()}-oauth2-auto-refresh`} checked={oauth2().autoRefresh} onChange={(v) => setOAuth2({ autoRefresh: v })} />
            <Field label={t("auth.accessTokenOptionalSentAsIs")} testID={`${p()}-oauth2-access-token`} value={oauth2().accessToken} masked={masked()} placeholder={t("auth.leaveEmptyToUseTheToken")} onChange={(v) => setOAuth2({ accessToken: v })} />
          </Visible>
        </View>
      </Scroll>
    </View>
  );
}
