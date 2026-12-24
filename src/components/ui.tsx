/**
 * Shared macOS-13-safe UI primitives for Rustman.
 *
 * CRITICAL NSH 0.8.1 + macOS 13.7.8 Ventura CONSTRAINTS:
 * 1. Never destructure component props (SolidJS/NSH components run once).
 * 2. Never use <Select>, <Editor>, <Window>, CSS `transition-*`, or `animate-*`.
 * 3. Never pass `indicatorClass` on <Tabs>.
 * 4. Avoid unmounting views on interactive toggles (macOS 13 `nsh-macos-host`
 *    calls macOS-14-only `displayLinkWithTarget:selector:` on NSView teardown).
 *    Use `<Visible when={...}>`, `<DropdownMenu>`, `<ModalDialog>`, and
 *    `class={cond ? "..." : "hidden"}` instead of `<If>` for interactive UI state!
 *    The first three create their content the first time it shows (memory:
 *    hidden panes, dialogs and menus cost nothing until used) and only hide
 *    it afterwards, so nothing is ever torn down.
 */

import { computed, effect, List, Overlay, signal, Text, untracked, View } from "nsh";
import type { JSX, ViewRef } from "nsh";
import { Button, Checkbox, Input, Tooltip } from "nsh/base";
import { useI18n } from "../i18n";
import { useWorkspace } from "../types/contracts";
import type { HttpMethod, KeyValueRow } from "../types/models";
import { createKeyValueRow } from "../types/models";

// ---------------------------------------------------------------------------
// Color Helpers
// ---------------------------------------------------------------------------

export function methodTextColorClass(method: HttpMethod | string): string {
  switch (method.toUpperCase()) {
    case "GET":
      return "text-emerald-400";
    case "POST":
      return "text-amber-400";
    case "PUT":
      return "text-sky-400";
    case "PATCH":
      return "text-violet-400";
    case "DELETE":
      return "text-rose-400";
    case "HEAD":
      return "text-cyan-400";
    case "OPTIONS":
      return "text-slate-400";
    case "WS":
      return "text-teal-400";
    default:
      return "text-foreground";
  }
}

export function methodBgColorClass(method: HttpMethod | string): string {
  switch (method.toUpperCase()) {
    case "GET":
      return "bg-emerald-500/15 border-emerald-500/30";
    case "POST":
      return "bg-amber-500/15 border-amber-500/30";
    case "PUT":
      return "bg-sky-500/15 border-sky-500/30";
    case "PATCH":
      return "bg-violet-500/15 border-violet-500/30";
    case "DELETE":
      return "bg-rose-500/15 border-rose-500/30";
    case "HEAD":
      return "bg-cyan-500/15 border-cyan-500/30";
    case "OPTIONS":
      return "bg-slate-500/15 border-slate-500/30";
    case "WS":
      return "bg-teal-500/15 border-teal-500/30";
    default:
      return "bg-muted border-border";
  }
}

export function statusBadgeClasses(status: number): {
  bg: string;
  text: string;
} {
  if (status >= 100 && status < 200) {
    return {
      bg: "bg-teal-500/15 border-teal-500/40",
      text: "text-teal-400",
    };
  }
  if (status >= 200 && status < 300) {
    return {
      bg: "bg-emerald-500/15 border-emerald-500/40",
      text: "text-emerald-400",
    };
  }
  if (status >= 300 && status < 400) {
    return {
      bg: "bg-sky-500/15 border-sky-500/40",
      text: "text-sky-400",
    };
  }
  if (status >= 400 && status < 500) {
    return {
      bg: "bg-amber-500/15 border-amber-500/40",
      text: "text-amber-400",
    };
  }
  return {
    bg: "bg-rose-500/15 border-rose-500/40",
    text: "text-rose-400",
  };
}

// ---------------------------------------------------------------------------
// Visible (macOS-13-safe conditional visibility without NSView teardown)
// ---------------------------------------------------------------------------

/**
 * True from the first time `when()` is truthy on, for good. Content built
 * under it is made on first use and then only hidden: never torn down.
 */
export function useShownOnce(when: () => unknown): () => boolean {
  // Once true it reads nothing more, so it never changes again.
  return computed<boolean>((was) => was === true || Boolean(when()));
}

/**
 * Shows its children while `when` holds. They are created the first time it
 * holds (a pane, tab or form the user never opens costs no views, texts or
 * native inputs) and stay mounted, hidden, after that.
 */
export function Visible(props: {
  when: unknown;
  class?: string;
  testID?: string;
  children?: JSX.Element;
}) {
  const shown = useShownOnce(() => props.when);
  return (
    <View
      testID={props.testID}
      class={props.when ? (props.class ?? "flex-col flex-1") : "hidden"}
    >
      <If when={shown()}>{props.children}</If>
    </View>
  );
}

// ---------------------------------------------------------------------------
// MethodBadge & StatusBadge
// ---------------------------------------------------------------------------

export function MethodBadge(props: {
  method: HttpMethod | string;
  compact?: boolean;
}) {
  return (
    <View
      class={
        props.compact
          ? "flex-row items-center justify-center min-w-[36px]"
          : `flex-row items-center justify-center rounded border px-1.5 py-0.5 ${methodBgColorClass(props.method)}`
      }
    >
      <Text
        class={`font-mono font-bold ${props.compact ? "text-[10px]" : "text-[11px]"} ${methodTextColorClass(props.method)}`}
      >
        {props.compact && props.method === "DELETE"
          ? "DEL"
          : props.compact && props.method === "OPTIONS"
            ? "OPT"
            : props.method}
      </Text>
    </View>
  );
}

export function StatusBadge(props: { status: number; statusText?: string }) {
  return (
    <View
      class={`flex-row items-center gap-1 rounded border px-2 py-0.5 ${statusBadgeClasses(props.status).bg}`}
    >
      <Text
        class={`font-mono text-xs font-semibold ${statusBadgeClasses(props.status).text}`}
      >
        {props.statusText
          ? `${props.status} ${props.statusText}`
          : String(props.status)}
      </Text>
    </View>
  );
}

// ---------------------------------------------------------------------------
// TextTooltip
// ---------------------------------------------------------------------------

/**
 * A view's `tooltip` with text: `tooltip={<TextTooltip text={t("...")} />}`.
 * `tooltip` takes an element; text alone shows nothing.
 */
export function TextTooltip(props: { text: string }) {
  return (
    <Tooltip class="max-w-[280px] rounded border border-border bg-popover px-2 py-1 shadow-md">
      <Text class="text-[11px] text-popover-foreground">{props.text}</Text>
    </Tooltip>
  );
}

// ---------------------------------------------------------------------------
// AppButton
// ---------------------------------------------------------------------------

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";

export function AppButton(props: {
  label: string;
  variant?: ButtonVariant;
  size?: "xs" | "sm" | "md";
  disabled?: boolean;
  selected?: boolean;
  testID?: string;
  accessibilityLabel?: string;
  class?: string;
  onPress: () => void;
}) {
  const variantClass = () => {
    switch (props.variant ?? "secondary") {
      case "primary":
        return "bg-primary hover:bg-primary/90 active:bg-primary/80 border border-primary";
      case "danger":
        return "bg-destructive/15 hover:bg-destructive/25 active:bg-destructive/30 border border-destructive/40";
      case "ghost":
        return "bg-transparent hover:bg-accent active:bg-accent/80 border border-transparent";
      default:
        return "bg-secondary hover:bg-accent active:bg-accent/80 border border-border";
    }
  };

  const textClass = () => {
    switch (props.variant ?? "secondary") {
      case "primary":
        return "text-primary-foreground font-semibold";
      case "danger":
        return "text-rose-400 font-medium";
      case "ghost":
        return "text-muted-foreground font-medium";
      default:
        return "text-secondary-foreground font-medium";
    }
  };

  const sizeClass = () => {
    switch (props.size ?? "sm") {
      case "xs":
        return "px-2 py-1";
      case "md":
        return "px-3.5 py-1.5";
      default:
        return "px-2.5 py-1.5";
    }
  };

  return (
    <Button
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      disabled={props.disabled}
      selected={props.selected}
      onPress={props.onPress}
      class={`flex-row items-center justify-center rounded-(--radius) disabled:opacity-40 ${variantClass()} ${sizeClass()} ${props.class ?? ""}`}
    >
      <Text class={`${textClass()} ${props.size === "xs" ? "text-[11px]" : "text-xs"}`}>
        {props.label}
      </Text>
    </Button>
  );
}

// ---------------------------------------------------------------------------
// DropdownMenu (macOS-13-safe anchored <Overlay> replacement for <Select>/<Menu>)
// ---------------------------------------------------------------------------

export interface DropdownOption {
  value: string;
  label: string;
  labelClass?: string;
  disabled?: boolean;
}

/**
 * Returns a monotonically non-decreasing array of slot indices `[0, 1, ..., N-1]`.
 * Because the list only ever grows and never shrinks, `<Each>` never removes an
 * NSView from superview (avoiding macOS 13.7.8 `displayLinkWithTarget:` crashes),
 * while supporting arbitrarily large lists without a hard slot cap.
 */
export function useGrowOnlySlots(getLength: () => number, initialMin = 8) {
  const highWater = signal(Math.max(initialMin, untracked(getLength)));
  effect(() => {
    const len = getLength();
    if (len > untracked(highWater)) {
      highWater.set(len);
    }
  });
  return computed(() =>
    Array.from({ length: highWater() }, (_, idx) => idx),
  );
}

export function DropdownMenu(props: {
  options: readonly DropdownOption[];
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  triggerTestID?: string;
  optionTestIDPrefix?: string;
  triggerClass?: string;
  triggerLabelClass?: string;
  popupClass?: string;
  align?: "start" | "center" | "end";
}) {
  const { t } = useI18n();
  const open = signal(false);
  // Option rows are made the first time the menu opens.
  const opened = useShownOnce(open);
  const triggerRef = signal<ViewRef | null>(null);
  const slotIndices = useGrowOnlySlots(() => props.options.length, 8);

  const selectedOption = () =>
    props.options.find((opt) => opt.value === props.value);

  return (
    <View ref={(node) => triggerRef.set(node)}>
      <Button
        testID={props.triggerTestID}
        accessibilityLabel={
          selectedOption()?.label ?? props.placeholder ?? t("common.selectOption")
        }
        expanded={open()}
        hasPopup
        onPress={() => open.update((v) => !v)}
        class={`flex-row items-center justify-between gap-2 rounded-(--radius) border border-input bg-card px-2.5 py-1.5 hover:bg-accent ${props.triggerClass ?? ""}`}
      >
        <Text
          class={`text-xs font-medium ${selectedOption()?.labelClass ?? props.triggerLabelClass ?? "text-foreground"}`}
        >
          {selectedOption()?.label ?? props.placeholder ?? t("common.select")}
        </Text>
        <Text class="text-[10px] text-muted-foreground">▾</Text>
      </Button>

      {/* Closed, the overlay stays mounted, only hidden, and NSH 0.11 still
          counts it as shown: with `onPressOutside` it turns every right
          click into a press that only closes it, so no context menu opens.
          `closing` lets presses outside, Escape and right clicks pass it. */}
      <Overlay
        anchor={triggerRef()}
        placement="bottom"
        align={props.align ?? "start"}
        offset={4}
        margin={8}
        closing={!open()}
        onPressOutside={() => {
          if (open()) open.set(false);
        }}
        onCancel={() => {
          if (open()) open.set(false);
        }}
        class={
          open()
            ? `min-w-[140px] rounded-(--radius) border border-border bg-popover p-1 ${props.popupClass ?? ""}`
            : "hidden"
        }
      >
        <If when={opened()}>
        <View class="flex-col">
          <Each of={slotIndices()} key={(slotIdx) => slotIdx}>
            {(slotIdx) => {
              const opt = () => props.options[slotIdx()];
              return (
                <Button
                  testID={
                    props.optionTestIDPrefix && opt()
                      ? `${props.optionTestIDPrefix}-${opt()!.value}`
                      : undefined
                  }
                  disabled={opt() ? Boolean(opt()!.disabled) : true}
                  selected={Boolean(opt() && opt()!.value === props.value)}
                  onPress={() => {
                    const current = opt();
                    if (!current || current.disabled) return;
                    props.onChange(current.value);
                    open.set(false);
                  }}
                  class={
                    opt()
                      ? "flex-row items-center justify-between gap-3 rounded px-2.5 py-1.5 hover:bg-accent selected:bg-accent/70 disabled:opacity-40"
                      : "hidden"
                  }
                >
                  <Text
                    class={`text-xs font-medium ${opt()?.labelClass ?? "text-popover-foreground"}`}
                  >
                    {opt()?.label ?? ""}
                  </Text>
                  <Text
                    class={
                      opt() && opt()!.value === props.value
                        ? "text-[11px] text-primary font-bold"
                        : "text-[11px] opacity-0"
                    }
                  >
                    ✓
                  </Text>
                </Button>
              );
            }}
          </Each>
        </View>
        </If>
      </Overlay>
    </View>
  );
}

// ---------------------------------------------------------------------------
// ModalDialog (macOS-13-safe <Overlay> dialog that hides instead of unmounting)
// ---------------------------------------------------------------------------

export function ModalDialog(props: {
  open: boolean;
  onClose: () => void;
  testID?: string;
  title: string;
  widthClass?: string;
  children?: JSX.Element;
}) {
  const { t } = useI18n();
  // The dialog and its content are made the first time it opens.
  const opened = useShownOnce(() => props.open);
  return (
    <Overlay
      // Hidden while closed: Escape goes past it (see DropdownMenu).
      closing={!props.open}
      onCancel={() => {
        if (props.open) props.onClose();
      }}
      class={
        props.open
          ? "inset-0 bg-black/60 items-center justify-center p-4"
          : "hidden"
      }
    >
      <If when={opened()}>
      <View
        testID={props.testID}
        role="dialog"
        accessibilityLabel={props.title}
        class={`flex-col rounded-(--radius) border border-border bg-card p-4 gap-3 ${props.widthClass ?? "w-[520px]"}`}
      >
        <View class="flex-row items-center justify-between border-b border-border pb-2.5">
          <Text class="text-sm font-semibold text-foreground">{props.title}</Text>
          <Button
            testID={props.testID ? `${props.testID}-close` : undefined}
            accessibilityLabel={t("common.closeDialog")}
            onPress={props.onClose}
            class="w-6 h-6 items-center justify-center rounded hover:bg-accent"
          >
            <Text class="text-sm text-muted-foreground">×</Text>
          </Button>
        </View>
        {props.children}
      </View>
      </If>
    </Overlay>
  );
}

// ---------------------------------------------------------------------------
// KeyValueTable
// ---------------------------------------------------------------------------

export function KeyValueTable(props: {
  rows: KeyValueRow[];
  onChange: (rows: KeyValueRow[]) => void;
  keyPlaceholder?: string;
  valuePlaceholder?: string;
  addLabel?: string;
  testIDPrefix?: string;
  emptyHint?: string;
}) {
  const { t } = useI18n();

  function updateRow(id: string, patch: Partial<KeyValueRow>) {
    props.onChange(
      props.rows.map((r) => (r.id === id ? { ...r, ...patch } : r)),
    );
  }

  function removeRow(id: string) {
    props.onChange(props.rows.filter((r) => r.id !== id));
  }

  function addRow() {
    props.onChange([...props.rows, createKeyValueRow("", "", true)]);
  }

  return (
    <View class="flex-col flex-1 gap-2">
      {/* Column header */}
      <View class="flex-row items-center border-b border-border pb-1.5 px-1 gap-2">
        <View class="w-6" />
        <Text class="flex-1 text-[11px] font-semibold text-muted-foreground uppercase">
          {t("common.key")}
        </Text>
        <Text class="flex-1 text-[11px] font-semibold text-muted-foreground uppercase">
          {t("common.value")}
        </Text>
        <View class="w-7" />
      </View>

      <View class={props.rows.length === 0 ? "flex-1 py-4 px-2" : "hidden"}>
        <Text class="text-xs text-muted-foreground">
          {props.emptyHint ?? t("common.noEntriesHint")}
        </Text>
      </View>

      <List
        bounces={false}
        estimatedItemSize={32}
        each={props.rows}
        keyExtractor={(r) => r.id}
        class={props.rows.length > 0 ? "flex-1" : "hidden"}
        contentClass="gap-1.5 pb-2"
      >
        {(row, index) => (
          <View class="flex-row items-center gap-2 px-1">
            <Checkbox
              testID={
                props.testIDPrefix
                  ? `${props.testIDPrefix}-check-${index()}`
                  : undefined
              }
              checked={row().enabled}
              onChange={({ checked }) =>
                updateRow(row().id, { enabled: checked })
              }
              accessibilityLabel={`Toggle ${row().key || "row"}`}
              indicatorClass="w-4 h-4 rounded border border-input bg-card items-center justify-center checked:bg-primary checked:border-primary"
              indicator={
                <Text
                  class={
                    row().enabled
                      ? "text-[10px] font-bold text-primary-foreground"
                      : "text-[10px] opacity-0"
                  }
                >
                  ✓
                </Text>
              }
            />
            <Input
              testID={
                props.testIDPrefix
                  ? `${props.testIDPrefix}-key-${index()}`
                  : undefined
              }
              value={row().key}
              placeholder={props.keyPlaceholder ?? t("common.key")}
              autoCapitalize="none"
              autoCorrect={false}
              onChange={({ value }) => updateRow(row().id, { key: value })}
              class="flex-1 rounded border border-input bg-card px-2 py-1 text-xs font-mono text-foreground"
            />
            <Input
              testID={
                props.testIDPrefix
                  ? `${props.testIDPrefix}-value-${index()}`
                  : undefined
              }
              value={row().value}
              placeholder={props.valuePlaceholder ?? t("common.value")}
              autoCapitalize="none"
              autoCorrect={false}
              onChange={({ value }) => updateRow(row().id, { value: value })}
              class="flex-1 rounded border border-input bg-card px-2 py-1 text-xs font-mono text-foreground"
            />
            <Button
              testID={
                props.testIDPrefix
                  ? `${props.testIDPrefix}-del-${index()}`
                  : undefined
              }
              accessibilityLabel={t("common.deleteRow")}
              onPress={() => removeRow(row().id)}
              class="w-7 h-7 items-center justify-center rounded hover:bg-destructive/20"
            >
              <Text class="text-xs text-muted-foreground">×</Text>
            </Button>
          </View>
        )}
      </List>

      <View class="flex-row items-center pt-1">
        <AppButton
          testID={props.testIDPrefix ? `${props.testIDPrefix}-add` : undefined}
          label={props.addLabel ?? t("common.addRow")}
          variant="secondary"
          size="xs"
          onPress={addRow}
        />
      </View>
    </View>
  );
}

// ---------------------------------------------------------------------------
// EmptyState & ToastBanner
// ---------------------------------------------------------------------------

export function EmptyState(props: {
  title: string;
  subtitle?: string;
  action?: JSX.Element;
}) {
  return (
    <View class="flex-1 items-center justify-center p-6 gap-2">
      <Text class="text-sm font-semibold text-foreground">{props.title}</Text>
      <View class={props.subtitle ? "" : "hidden"}>
        <Text class="text-xs text-muted-foreground text-center">
          {props.subtitle ?? ""}
        </Text>
      </View>
      <View class={props.action ? "pt-2" : "hidden"}>{props.action}</View>
    </View>
  );
}

export function ToastBanner() {
  const ws = useWorkspace();
  const { t } = useI18n();
  const current = () => ws.toast();

  return (
    <Overlay class={current() ? "bottom-4 right-4" : "hidden"}>
      <View
        testID="toast-banner"
        class={`flex-row items-center gap-3 rounded-(--radius) border px-3.5 py-2 ${
          current()?.kind === "error"
            ? "bg-rose-950 border-rose-500/60"
            : current()?.kind === "success"
              ? "bg-emerald-950 border-emerald-500/60"
              : "bg-popover border-border"
        }`}
      >
        <Text
          class={`text-xs font-medium ${
            current()?.kind === "error"
              ? "text-rose-200"
              : current()?.kind === "success"
                ? "text-emerald-200"
                : "text-popover-foreground"
          }`}
        >
          {current()?.text ?? ""}
        </Text>
        <Button
          accessibilityLabel={t("common.dismissNotification")}
          onPress={() => ws.dismissToast()}
          class="px-1 py-0.5 rounded hover:bg-accent"
        >
          <Text class="text-xs text-muted-foreground">×</Text>
        </Button>
      </View>
    </Overlay>
  );
}
