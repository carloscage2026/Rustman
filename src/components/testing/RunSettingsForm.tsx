/**
 * Settings of a run (collection runner and scenarios): environment,
 * iterations and data file, pacing, failure policy, variables, cookies and
 * what the report keeps.
 */

import { Picker, Text, View } from "nsh";
import { Checkbox, Input } from "nsh/base";
import { useTesting } from "../../testing";
import type { ScenarioSettings, TestingStore } from "../../testing";
import { ACTIVE_ENVIRONMENT, MAX_ITERATIONS } from "../../testing";
import { useI18n } from "../../i18n";
import { useWorkspace } from "../../types/contracts";
import type { WorkspaceStore } from "../../types/contracts";
import { AppButton, DropdownMenu } from "../ui";

const NO_ENVIRONMENT = "__none__";
const NO_DATA_FILE = "__none__";

const FAILURE_OPTIONS = [
  { value: "continue", label: "Continue" },
  { value: "stopIteration", label: "Stop the iteration" },
  { value: "stopRun", label: "Stop the run" },
] as const;

const COOKIE_OPTIONS = [
  { value: "isolated", label: "Empty cookie jar" },
  { value: "workspace", label: "Copy of workspace cookies" },
] as const;

const DETAIL_OPTIONS = [
  { value: "failed", label: "Failed steps" },
  { value: "all", label: "All steps" },
  { value: "none", label: "None" },
] as const;

/** Picks a CSV or JSON file and stores it as a data file; returns its id and row count. */
export async function pickAndImportDataFile(
  testing: TestingStore,
  ws: WorkspaceStore,
): Promise<{ id: string; rowCount: number } | null> {
  try {
    const picked = await Picker.pickFiles({
      multiple: false,
      filters: [{ name: "CSV or JSON data", extensions: ["csv", "json", "txt"] }],
    });
    const first = picked?.[0];
    if (!first) return null;
    if (first.status === "tooLarge" || !first.file) {
      ws.showToast(`"${first.name}" is too large for a data file.`, "error");
      return null;
    }
    const text = await first.file.text();
    const info = await testing.importDataFile(first.name, text);
    ws.showToast(`Imported "${info.name}" (${info.rowCount} rows)`, "success");
    return { id: info.id, rowCount: info.rowCount };
  } catch (err) {
    ws.showToast(
      `The data file was not imported: ${err instanceof Error ? err.message : String(err)}`,
      "error",
    );
    return null;
  }
}

function parseCount(text: string, min: number, max: number): number | null {
  const n = Number.parseInt(text.trim(), 10);
  if (!Number.isFinite(n)) return null;
  return Math.max(min, Math.min(max, n));
}

function FieldLabel(props: { text: string }) {
  return <Text class="w-[120px] text-[11px] font-medium text-muted-foreground">{props.text}</Text>;
}

export function RunSettingsForm(props: {
  settings: ScenarioSettings;
  onChange: (patch: Partial<ScenarioSettings>) => void;
  testIDPrefix: string;
}) {
  const ws = useWorkspace();
  const testing = useTesting();
  const { t } = useI18n();
  const p = () => props.testIDPrefix;

  const failureOptions = () => [
    { value: "continue", label: t("runSettings.continue") },
    { value: "stopIteration", label: t("runSettings.stopTheIteration") },
    { value: "stopRun", label: t("runSettings.stopTheRun") },
  ];
  const cookieOptions = () => [
    { value: "isolated", label: t("runSettings.emptyCookieJar") },
    { value: "workspace", label: t("runSettings.copyOfWorkspaceCookies") },
  ];
  const detailOptions = () => [
    { value: "failed", label: t("runSettings.failedSteps") },
    { value: "all", label: t("runSettings.allSteps") },
    { value: "none", label: t("runSettings.none") },
  ];

  const envOptions = () => [
    { value: ACTIVE_ENVIRONMENT, label: t("runSettings.activeEnvironment") },
    { value: NO_ENVIRONMENT, label: t("runSettings.noEnvironment") },
    ...ws.environments().map((e) => ({ value: e.id, label: e.name })),
  ];
  const envValue = () => props.settings.environmentId ?? NO_ENVIRONMENT;

  const dataOptions = () => [
    { value: NO_DATA_FILE, label: t("runSettings.noDataFile") },
    ...testing.dataFiles().map((f) => ({
      value: f.id,
      label: t(f.rowCount === 1 ? "runSettings.dataFileOptionOne" : "runSettings.dataFileOptionMany", { name: f.name, count: f.rowCount }),
    })),
  ];
  const dataValue = () => props.settings.dataFileId ?? NO_DATA_FILE;

  function pickDataFile(id: string): void {
    if (id === NO_DATA_FILE) {
      props.onChange({ dataFileId: null });
      return;
    }
    const file = testing.dataFiles().find((f) => f.id === id);
    props.onChange({
      dataFileId: id,
      ...(file && file.rowCount > 0 ? { iterations: Math.min(file.rowCount, MAX_ITERATIONS) } : {}),
    });
  }

  async function importFile(): Promise<void> {
    const imported = await pickAndImportDataFile(testing, ws);
    if (imported) {
      props.onChange({
        dataFileId: imported.id,
        ...(imported.rowCount > 0 ? { iterations: Math.min(imported.rowCount, MAX_ITERATIONS) } : {}),
      });
    }
  }

  return (
    <View testID={`${p()}-settings`} class="flex-col gap-2.5">
      <View class="flex-row items-center gap-2">
        <FieldLabel text={t("runSettings.environment")} />
        <DropdownMenu
          options={envOptions()}
          value={envValue()}
          onChange={(v) => props.onChange({ environmentId: v === NO_ENVIRONMENT ? null : v })}
          triggerTestID={`${p()}-env`}
          optionTestIDPrefix={`${p()}-env-opt`}
          triggerClass="min-w-[200px]"
        />
      </View>

      <View class="flex-row items-center gap-2">
        <FieldLabel text={t("runSettings.iterations")} />
        <Input
          testID={`${p()}-iterations`}
          value={String(props.settings.iterations)}
          keyboardType="number-pad"
          onChange={({ value }) => {
            const n = parseCount(value, 1, MAX_ITERATIONS);
            if (n !== null) props.onChange({ iterations: n });
          }}
          class="w-[90px] rounded border border-input bg-card px-2 py-1 text-xs font-mono text-foreground"
        />
        <Text class="text-[11px] text-muted-foreground">
          {props.settings.dataFileId
            ? t("runSettings.oneDataRowPerIterationThe")
            : t("runSettings.upToMax", { max: MAX_ITERATIONS.toLocaleString("en-US") })}
        </Text>
      </View>

      <View class="flex-row items-center gap-2">
        <FieldLabel text={t("runSettings.dataFile")} />
        <DropdownMenu
          options={dataOptions()}
          value={dataValue()}
          onChange={pickDataFile}
          triggerTestID={`${p()}-data`}
          optionTestIDPrefix={`${p()}-data-opt`}
          triggerClass="min-w-[200px]"
        />
        <AppButton
          testID={`${p()}-data-import`}
          label={t("runSettings.importCsvJson")}
          variant="ghost"
          size="xs"
          onPress={() => void importFile()}
        />
      </View>

      <View class="flex-row items-center gap-2">
        <FieldLabel text={t("runSettings.delayMs")} />
        <Input
          testID={`${p()}-delay`}
          value={String(props.settings.delayMs)}
          keyboardType="number-pad"
          onChange={({ value }) => {
            const n = parseCount(value, 0, 600_000);
            if (n !== null) props.onChange({ delayMs: n });
          }}
          class="w-[90px] rounded border border-input bg-card px-2 py-1 text-xs font-mono text-foreground"
        />
        <Text class="text-[11px] text-muted-foreground">
          {t("runSettings.pauseBetweenRequests")}
        </Text>
      </View>

      <View class="flex-row items-center gap-2">
        <FieldLabel text={t("runSettings.onFailure")} />
        <DropdownMenu
          options={failureOptions()}
          value={props.settings.onFailure}
          onChange={(v) => props.onChange({ onFailure: v as ScenarioSettings["onFailure"] })}
          triggerTestID={`${p()}-on-failure`}
          optionTestIDPrefix={`${p()}-on-failure-opt`}
          triggerClass="min-w-[200px]"
        />
      </View>

      <View class="flex-row items-center gap-2">
        <FieldLabel text="Cookies" />
        <DropdownMenu
          options={cookieOptions()}
          value={props.settings.cookieMode}
          onChange={(v) => props.onChange({ cookieMode: v as ScenarioSettings["cookieMode"] })}
          triggerTestID={`${p()}-cookies`}
          optionTestIDPrefix={`${p()}-cookies-opt`}
          triggerClass="min-w-[200px]"
        />
      </View>

      <View class="flex-row items-center gap-2">
        <FieldLabel text={t("runSettings.saveDetailsOf")} />
        <DropdownMenu
          options={detailOptions()}
          value={props.settings.saveDetails}
          onChange={(v) => props.onChange({ saveDetails: v as ScenarioSettings["saveDetails"] })}
          triggerTestID={`${p()}-details`}
          optionTestIDPrefix={`${p()}-details-opt`}
          triggerClass="min-w-[200px]"
        />
      </View>

      <View class="flex-row items-center gap-2">
        <FieldLabel text={t("runSettings.variables")} />
        <Checkbox
          testID={`${p()}-persist`}
          checked={props.settings.persistVariables}
          onChange={({ checked }) => props.onChange({ persistVariables: checked })}
          accessibilityLabel={t("runSettings.keepVariableValuesAfterTheRun")}
          indicatorClass="w-4 h-4 rounded border border-input bg-card items-center justify-center checked:bg-primary checked:border-primary"
          indicator={
            <Text
              class={
                props.settings.persistVariables
                  ? "text-[10px] font-bold text-primary-foreground"
                  : "text-[10px] opacity-0"
              }
            >
              ✓
            </Text>
          }
        />
        <Text class="text-[11px] text-foreground">
          {t("runSettings.keepTheRunSGlobalCollection")}
        </Text>
      </View>
    </View>
  );
}
