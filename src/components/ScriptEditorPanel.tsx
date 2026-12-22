/**
 * Shared macOS-13-safe script editor panel with Pre-request / Post-response
 * switcher, optional inheritance chain hint, and one-click Postman snippet
 * insertion sidebar. Used by both `RequestBuilder` and `ScopeInspector`.
 */

import { computed, List, signal, Text, View } from "nsh";
import type { JSX } from "nsh";
import { Button, Input } from "nsh/base";
import { getSnippetsForPhase } from "../engine";
import { useI18n } from "../i18n";
import type { ScriptConfig, ScriptPhase } from "../types/models";
import { AppButton } from "./ui";

export function ScriptEditorPanel(props: {
  scripts: ScriptConfig;
  onChange: (next: ScriptConfig) => void;
  testIDPrefix: string;
  /** False while the panel is hidden: the editor then holds no text and ignores changes. Defaults to true. */
  active?: boolean;
  headerExtra?: JSX.Element;
  placeholderPre?: string;
  placeholderPost?: string;
}) {
  const { t } = useI18n();
  const phase = signal<ScriptPhase>("prerequest");

  const hasPre = computed(() => props.scripts.preRequest.trim().length > 0);
  const hasPost = computed(() => props.scripts.postResponse.trim().length > 0);

  const activeCode = computed(() =>
    phase() === "prerequest"
      ? props.scripts.preRequest
      : props.scripts.postResponse,
  );

  const isActive = () => props.active !== false;
  const editorValue = computed(() => (isActive() ? activeCode() : ""));

  const snippets = computed(() => getSnippetsForPhase(phase()));

  function setCode(nextCode: string) {
    if (phase() === "prerequest") {
      props.onChange({ ...props.scripts, preRequest: nextCode });
    } else {
      props.onChange({ ...props.scripts, postResponse: nextCode });
    }
  }

  function insertSnippet(snippetCode: string) {
    const current = activeCode();
    const next = current.trim().length > 0
      ? `${current.replace(/\s*$/, "")}\n\n${snippetCode}`
      : snippetCode;
    setCode(next);
  }

  return (
    <View
      testID={`${props.testIDPrefix}-panel`}
      class="flex-col flex-1 gap-2"
    >
      {/* Top phase bar */}
      <View class="flex-row items-center justify-between gap-2 border-b border-border pb-1.5">
        <View class="flex-row items-center gap-1">
          <Button
            testID={`${props.testIDPrefix}-phase-pre`}
            selected={phase() === "prerequest"}
            onPress={() => phase.set("prerequest")}
            class={`flex-row items-center gap-1.5 rounded-(--radius) border px-2.5 py-1 ${
              phase() === "prerequest"
                ? "bg-primary/15 border-primary/50"
                : "bg-transparent border-transparent hover:bg-accent"
            }`}
          >
            <Text
              class={`text-[11px] font-medium ${
                phase() === "prerequest"
                  ? "text-primary font-semibold"
                  : "text-muted-foreground"
              }`}
            >
              {t("script.text")}
            </Text>
            <View
              class={
                hasPre()
                  ? "w-1.5 h-1.5 rounded-full bg-emerald-400"
                  : "hidden"
              }
            />
          </Button>

          <Button
            testID={`${props.testIDPrefix}-phase-post`}
            selected={phase() === "test"}
            onPress={() => phase.set("test")}
            class={`flex-row items-center gap-1.5 rounded-(--radius) border px-2.5 py-1 ${
              phase() === "test"
                ? "bg-primary/15 border-primary/50"
                : "bg-transparent border-transparent hover:bg-accent"
            }`}
          >
            <Text
              class={`text-[11px] font-medium ${
                phase() === "test"
                  ? "text-primary font-semibold"
                  : "text-muted-foreground"
              }`}
            >
              {t("script.text2")}
            </Text>
            <View
              class={
                hasPost()
                  ? "w-1.5 h-1.5 rounded-full bg-emerald-400"
                  : "hidden"
              }
            />
          </Button>
        </View>

        <View class="flex-row items-center gap-2">
          <Text class="text-[10px] font-mono text-muted-foreground">
            pm.* · CryptoJS · console.*
          </Text>
          <AppButton
            testID={`${props.testIDPrefix}-clear-btn`}
            label={t("common.clear")}
            variant="ghost"
            size="xs"
            disabled={!activeCode()}
            onPress={() => setCode("")}
          />
        </View>
      </View>

      {/* Optional inheritance banner / extra header slot */}
      <View class={props.headerExtra ? "flex-row items-center" : "hidden"}>
        {props.headerExtra}
      </View>

      {/* Editor + Snippets split */}
      <View class="flex-row flex-1 gap-2">
        <Input
          testID={`${props.testIDPrefix}-code-input`}
          multiline
          submitBehavior="newline"
          value={editorValue()}
          placeholder={
            phase() === "prerequest"
              ? (props.placeholderPre ??
                '// Runs before this request is sent\n// e.g. pm.environment.set("ts", Date.now());')
              : (props.placeholderPost ??
                '// Runs after the response arrives\n// e.g. pm.test("Status is 200", () => pm.response.to.have.status(200));')
          }
          autoCapitalize="none"
          autoCorrect={false}
          onChange={({ value }) => {
            if (isActive()) setCode(value);
          }}
          class="flex-1 rounded-(--radius) border border-input bg-card p-2.5 text-xs font-mono leading-5 text-foreground"
        />

        <View class="flex-col w-[184px] rounded-(--radius) border border-border bg-muted/25">
          <View class="px-2.5 py-1.5 border-b border-border/70">
            <Text class="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
              {t("script.snippets")}
            </Text>
          </View>
          <List
            testID={`${props.testIDPrefix}-snippets-list`}
            bounces={false}
            each={snippets()}
            keyExtractor={(s) => s.id}
            class="flex-1"
            contentClass="p-1.5 gap-1"
          >
            {(snippet) => (
              <Button
                testID={`${props.testIDPrefix}-snippet-${snippet().id}`}
                accessibilityLabel={`Insert snippet ${snippet().label}`}
                onPress={() => insertSnippet(snippet().code)}
                class="flex-row items-center rounded border border-transparent hover:border-border hover:bg-accent px-2 py-1.5"
              >
                <Text class="text-[11px] font-medium text-sky-600 dark:text-sky-400 line-clamp-1">
                  {`+ ${snippet().label}`}
                </Text>
              </Button>
            )}
          </List>
        </View>
      </View>
    </View>
  );
}
