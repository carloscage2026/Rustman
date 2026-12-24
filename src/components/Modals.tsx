/**
 * Modals — Application dialogs built on macOS-13-safe `<ModalDialog>`.
 *
 * Includes:
 * 1. Import Modal: cURL paste (with clipboard paste) & Postman v2.1 JSON paste
 *    or native `Picker.pickFiles` file import, with live validation/error feedback.
 * 2. Save Request Modal: request name, collection picker (plus inline quick-create),
 *    and recursive folder picker.
 * 3. Export Modal: formatted cURL / Postman v2.1 JSON preview, Copy to Clipboard
 *    via `Clipboard.writeText`, and Save to Data Dir via `ws.saveToDataFile`.
 * 4. Prompt Modal: create & rename collections, folders, requests, and environments.
 *
 * macOS 13.7.8 safety:
 * - Always uses `<ModalDialog>` from `./ui` (never `<Dialog>`).
 * - Never unmounts views via `<If>` during toggles (`<Visible>` / `class="hidden"`).
 * - Never places `<Scroll>` or `<List>` inside `<ModalDialog>` (`<Overlay>`).
 * - No `<Tabs indicatorClass>`, no CSS `transition-*` / `animate-*`.
 */

import { Clipboard, computed, effect, Picker, signal, Text, View } from "nsh";
import { Input, Tab, Tabs } from "nsh/base";
import { useI18n } from "../i18n";
import { useWorkspace } from "../types/contracts";
import type { CollectionFolder, ImportModalMode } from "../types/models";
import type { DropdownOption } from "./ui";
import { AppButton, DropdownMenu, ModalDialog, Visible } from "./ui";
import { DatabaseModal } from "./DatabaseModal";
import { MigrationWizardModal } from "./MigrationWizardModal";
import { UpdateModal } from "./UpdateModal";

const ROOT_FOLDER_VALUE = "__root__";
const NO_COLLECTION_VALUE = "__none__";

function flattenFoldersToOptions(
  folders: CollectionFolder[],
  prefix = "",
  out: DropdownOption[] = [],
): DropdownOption[] {
  for (const folder of folders) {
    const label = prefix ? `${prefix} / ${folder.name}` : folder.name;
    out.push({ value: folder.id, label });
    if (folder.folders.length > 0) {
      flattenFoldersToOptions(folder.folders, label, out);
    }
  }
  return out;
}

export function Modals() {
  const ws = useWorkspace();
  const { t } = useI18n();

  // =========================================================================
  // 1. Import Modal State
  // =========================================================================

  const importMode = signal<ImportModalMode>("curl");
  const curlText = signal("");
  const postmanText = signal("");
  const importError = signal<string | null>(null);
  const importStatusNote = signal<string | null>(null);
  const importingFile = signal(false);

  let prevImportOpen = false;
  effect(() => {
    const isOpen = ws.importModalOpen();
    const requestedMode = ws.importModalMode();
    if (isOpen && !prevImportOpen) {
      importMode.set(requestedMode);
      importError.set(null);
      importStatusNote.set(null);
    }
    prevImportOpen = isOpen;
  });

  function switchImportMode(mode: ImportModalMode) {
    importMode.set(mode);
    importError.set(null);
    importStatusNote.set(null);
  }

  async function handlePasteCurlClipboard() {
    try {
      const text = await Clipboard.readText();
      if (!text.trim()) {
        importError.set("Clipboard does not contain text.");
        return;
      }
      curlText.set(text);
      importError.set(null);
      importStatusNote.set("Pasted text from clipboard.");
    } catch (err) {
      importError.set(
        err instanceof Error ? err.message : "Could not read clipboard.",
      );
    }
  }

  async function handlePickPostmanFile() {
    if (importingFile()) return;
    importingFile.set(true);
    importError.set(null);
    importStatusNote.set(null);

    try {
      const picked = await Picker.pickFiles({
        multiple: false,
        filters: [{ name: "Postman Collection JSON", extensions: ["json"] }],
      });
      if (!picked || picked.length === 0) {
        return;
      }
      const first = picked[0];
      if (first.status === "tooLarge" || !first.file) {
        importError.set(
          `File "${first.name}" is too large to import into memory.`,
        );
        return;
      }
      const text = await first.file.text();
      postmanText.set(text);
      const result = ws.importPostmanJson(text);
      if (!result.ok) {
        importError.set(`${first.name}: ${result.error}`);
        return;
      }
      postmanText.set("");
      importError.set(null);
      importStatusNote.set(null);
      ws.setSidebarSection("collections");
      ws.closeImportModal();
      ws.showToast(
        `Imported "${result.collection.name}" (${result.requestCount} request${result.requestCount === 1 ? "" : "s"})`,
        "success",
      );
    } catch (err) {
      importError.set(
        err instanceof Error ? err.message : "Failed to read selected file.",
      );
    } finally {
      importingFile.set(false);
    }
  }

  function handleImportSubmit() {
    importError.set(null);

    if (importMode() === "curl") {
      const raw = curlText().trim();
      if (!raw) {
        importError.set("Paste a cURL command before importing.");
        return;
      }
      const res = ws.importCurlToNewTab(raw);
      if (!res.ok) {
        importError.set(res.error);
        return;
      }
      curlText.set("");
      importStatusNote.set(null);
      ws.closeImportModal();
      ws.showToast("Imported cURL command into new tab", "success");
      return;
    }

    const rawJson = postmanText().trim();
    if (!rawJson) {
      importError.set(
        "Paste Postman Collection v2.1 JSON or choose a .json file.",
      );
      return;
    }
    const res = ws.importPostmanJson(rawJson);
    if (!res.ok) {
      importError.set(res.error);
      return;
    }
    postmanText.set("");
    importStatusNote.set(null);
    ws.setSidebarSection("collections");
    ws.closeImportModal();
    ws.showToast(
      `Imported "${res.collection.name}" (${res.requestCount} request${res.requestCount === 1 ? "" : "s"})`,
      "success",
    );
  }

  // =========================================================================
  // 2. Save Request Modal State
  // =========================================================================

  const saveName = signal("");
  const saveCollectionId = signal<string>(NO_COLLECTION_VALUE);
  const saveFolderId = signal<string>(ROOT_FOLDER_VALUE);
  const saveError = signal<string | null>(null);
  const creatingSaveCol = signal(false);
  const newSaveColName = signal("");

  let prevSaveOpen = false;
  effect(() => {
    const isOpen = ws.saveModalOpen();
    if (isOpen && !prevSaveOpen) {
      const tab = ws.activeTab();
      const cols = ws.collections();
      saveName.set(tab.draft.name || "Untitled Request");
      const defaultColId =
        (tab.collectionId && cols.some((c) => c.id === tab.collectionId)
          ? tab.collectionId
          : cols[0]?.id) ?? NO_COLLECTION_VALUE;
      saveCollectionId.set(defaultColId);
      saveFolderId.set(
        tab.collectionId === defaultColId && tab.folderId
          ? tab.folderId
          : ROOT_FOLDER_VALUE,
      );
      saveError.set(null);
      creatingSaveCol.set(cols.length === 0);
      newSaveColName.set("");
    }
    prevSaveOpen = isOpen;
  });

  const saveCollectionOptions = computed<DropdownOption[]>(() => {
    const cols = ws.collections();
    if (cols.length === 0) {
      return [
        {
          value: NO_COLLECTION_VALUE,
          label: t("modals.noCollectionsCreateOneBelow"),
          disabled: true,
        },
      ];
    }
    return cols.map((c) => ({ value: c.id, label: c.name }));
  });

  const saveFolderOptions = computed<DropdownOption[]>(() => {
    const base: DropdownOption[] = [
      { value: ROOT_FOLDER_VALUE, label: t("modals.rootCollection") },
    ];
    const col = ws.collections().find((c) => c.id === saveCollectionId());
    if (!col) return base;
    return flattenFoldersToOptions(col.folders, "", base);
  });

  function handleQuickCreateCollection() {
    const trimmed = newSaveColName().trim();
    if (!trimmed) {
      saveError.set("Enter a name for the new collection.");
      return;
    }
    const col = ws.createCollection(trimmed);
    saveCollectionId.set(col.id);
    saveFolderId.set(ROOT_FOLDER_VALUE);
    newSaveColName.set("");
    creatingSaveCol.set(false);
    saveError.set(null);
  }

  function handleSaveSubmit() {
    const name = saveName().trim();
    if (!name) {
      saveError.set("Request name cannot be empty.");
      return;
    }
    const colId = saveCollectionId();
    if (!colId || colId === NO_COLLECTION_VALUE) {
      saveError.set("Select or create a collection to save into.");
      return;
    }
    const folderId =
      saveFolderId() === ROOT_FOLDER_VALUE ? null : saveFolderId();
    ws.saveActiveTabToCollection(colId, folderId, name);
    ws.closeSaveModal();
  }

  // =========================================================================
  // 3. Export Modal State
  // =========================================================================

  const exportCopied = signal(false);
  const exportSavedMessage = signal<string | null>(null);
  const exportSaving = signal(false);

  let prevExportOpen = false;
  effect(() => {
    const data = ws.exportModalData();
    const isOpen = data !== null;
    if (isOpen && !prevExportOpen) {
      exportCopied.set(false);
      exportSavedMessage.set(null);
      exportSaving.set(false);
    }
    prevExportOpen = isOpen;
  });

  async function handleExportCopy() {
    const data = ws.exportModalData();
    if (!data) return;
    try {
      await Clipboard.writeText(data.content);
      exportCopied.set(true);
      ws.showToast("Copied to clipboard", "success");
    } catch (err) {
      ws.showToast(
        err instanceof Error ? err.message : "Failed to copy to clipboard",
        "error",
      );
    }
  }

  async function handleExportSaveToFile() {
    const data = ws.exportModalData();
    if (!data || exportSaving()) return;
    exportSaving.set(true);
    try {
      const savedPath = await ws.saveToDataFile(
        data.suggestedFilename,
        data.content,
      );
      if (savedPath) {
        exportSavedMessage.set(`Saved to ${savedPath}`);
        ws.showToast(`Saved ${data.suggestedFilename}`, "success");
      } else {
        exportSavedMessage.set(
          `Saved "${data.suggestedFilename}" to local storage (no dataDir in headless mode).`,
        );
        ws.showToast(`Saved ${data.suggestedFilename}`, "info");
      }
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : "Failed to save export file.";
      exportSavedMessage.set(msg);
      ws.showToast(msg, "error");
    } finally {
      exportSaving.set(false);
    }
  }

  // =========================================================================
  // 4. Prompt Modal State (Create / Rename)
  // =========================================================================

  const promptValue = signal("");
  const promptError = signal<string | null>(null);

  let prevPromptRef: object | null = null;
  effect(() => {
    const data = ws.promptModalData();
    if (data && data !== prevPromptRef) {
      promptValue.set(data.initialValue);
      promptError.set(null);
    }
    prevPromptRef = data;
  });

  function handlePromptSubmit() {
    const data = ws.promptModalData();
    if (!data) return;
    const trimmed = promptValue().trim();
    if (!trimmed) {
      promptError.set("Please enter a non-empty name.");
      return;
    }
    ws.closePromptModal();
    data.onSubmit(trimmed);
  }

  // =========================================================================
  // Render
  // =========================================================================

  return (
    <>
      {/* ------------------------------------------------------------------- */}
      {/* 1. IMPORT MODAL (cURL & Postman v2.1 JSON)                          */}
      {/* ------------------------------------------------------------------- */}
      <ModalDialog
        testID="import-dialog"
        open={ws.importModalOpen()}
        onClose={() => ws.closeImportModal()}
        title={t("modals.importRequestOrCollection")}
        widthClass="w-[560px]"
      >
        <Tabs
          orientation="horizontal"
          accessibilityLabel={t("modals.importFormat")}
          class="flex-row border-b border-border gap-1"
        >
          <Tab
            testID="import-tab-curl"
            selected={importMode() === "curl"}
            onPress={() => switchImportMode("curl")}
            class="px-3 py-1.5 rounded-t border-b-2 border-transparent selected:border-primary selected:bg-muted/60"
          >
            <Text class="text-xs font-medium text-foreground">
              {t("modals.curlCommand")}
            </Text>
          </Tab>
          <Tab
            testID="import-tab-postman"
            selected={importMode() === "postman"}
            onPress={() => switchImportMode("postman")}
            class="px-3 py-1.5 rounded-t border-b-2 border-transparent selected:border-primary selected:bg-muted/60"
          >
            <Text class="text-xs font-medium text-foreground">
              Postman v2.1 JSON
            </Text>
          </Tab>
        </Tabs>

        {/* cURL Import Pane */}
        <Visible
          when={importMode() === "curl"}
          testID="import-pane-curl"
          class="flex-col gap-2"
        >
          <View class="flex-row items-center justify-between gap-2">
            <Text class="text-xs text-muted-foreground flex-1">
              {t("modals.pasteACurlCommandToOpen")}
            </Text>
            <AppButton
              testID="import-curl-paste-btn"
              label={t("modals.pasteClipboard")}
              variant="secondary"
              size="xs"
              onPress={() => void handlePasteCurlClipboard()}
            />
          </View>

          <Input
            testID="import-curl-input"
            multiline
            value={curlText()}
            placeholder={
              "curl -X POST https://api.example.com/items -H 'Content-Type: application/json' -d '{\"name\":\"Rustman\"}'"
            }
            autoCapitalize="none"
            autoCorrect={false}
            onChange={({ value }) => {
              curlText.set(value);
              if (importError()) importError.set(null);
            }}
            class="h-44 rounded border border-input bg-background p-2.5 text-xs font-mono text-foreground"
          />
        </Visible>

        {/* Postman v2.1 JSON Import Pane */}
        <Visible
          when={importMode() === "postman"}
          testID="import-pane-postman"
          class="flex-col gap-2"
        >
          <View class="flex-row items-center justify-between gap-2">
            <Text class="text-xs text-muted-foreground flex-1">
              {t("modals.pastePostmanCollectionV21Json")}
            </Text>
            <AppButton
              testID="import-postman-file-btn"
              label={
                importingFile()
                  ? t("modals.reading")
                  : t("modals.chooseJsonFile")
              }
              variant="secondary"
              size="xs"
              disabled={importingFile()}
              onPress={() => void handlePickPostmanFile()}
            />
          </View>

          <Input
            testID="import-postman-input"
            multiline
            value={postmanText()}
            placeholder='{ "info": { "name": "My API", "schema": "https://schema.getpostman.com/json/collection/v2.1.0/collection.json" }, "item": [] }'
            autoCapitalize="none"
            autoCorrect={false}
            onChange={({ value }) => {
              postmanText.set(value);
              if (importError()) importError.set(null);
            }}
            class="h-44 rounded border border-input bg-background p-2.5 text-xs font-mono text-foreground"
          />

          <View class="flex-row items-center justify-between gap-2 rounded border border-primary/30 bg-primary/10 px-2.5 py-2">
            <Text class="text-[11px] text-foreground flex-1">
              {t("modals.migratingMultipleCollectionsEnvironmentsGlob")}
            </Text>
            <AppButton
              testID="import-open-migration-wizard-btn"
              label={t("modals.openMigrationWizard")}
              variant="secondary"
              size="xs"
              onPress={() => {
                ws.closeImportModal();
                ws.openMigrationWizard();
              }}
            />
          </View>
        </Visible>

        {/* Status Note */}
        <View
          class={
            importStatusNote()
              ? "rounded border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1.5"
              : "hidden"
          }
        >
          <Text class="text-xs text-emerald-400">
            {importStatusNote() ?? ""}
          </Text>
        </View>

        {/* Live Error Banner */}
        <View
          testID="import-error"
          class={
            importError()
              ? "rounded border border-rose-500/50 bg-rose-500/15 px-2.5 py-2"
              : "hidden"
          }
        >
          <Text class="text-xs text-rose-300 font-medium">
            {importError() ?? ""}
          </Text>
        </View>

        {/* Footer */}
        <View class="flex-row items-center justify-end gap-2 pt-1 border-t border-border">
          <AppButton
            testID="import-cancel-btn"
            label={t("common.cancel")}
            variant="ghost"
            onPress={() => ws.closeImportModal()}
          />
          <AppButton
            testID="import-submit-btn"
            label={
              importMode() === "curl"
                ? t("modals.importCurl")
                : t("modals.importCollection")
            }
            variant="primary"
            onPress={handleImportSubmit}
          />
        </View>
      </ModalDialog>

      {/* ------------------------------------------------------------------- */}
      {/* 2. SAVE REQUEST MODAL                                               */}
      {/* ------------------------------------------------------------------- */}
      <ModalDialog
        testID="save-dialog"
        open={ws.saveModalOpen()}
        onClose={() => ws.closeSaveModal()}
        title={t("modals.saveRequestToCollection")}
        widthClass="w-[460px]"
      >
        <View class="flex-col gap-3">
          {/* Request Name */}
          <View class="flex-col gap-1">
            <Text class="text-xs font-medium text-foreground">
              {t("sidebar.collections.requestNameLabel")}
            </Text>
            <Input
              testID="save-name-input"
              autoCorrect={false}
              value={saveName()}
              placeholder={t("modals.eGListUsers")}
              submitBehavior="submit"
              onChange={({ value }) => {
                saveName.set(value);
                if (saveError()) saveError.set(null);
              }}
              onSubmit={handleSaveSubmit}
              class="rounded border border-input bg-background px-2.5 py-1.5 text-xs text-foreground"
            />
          </View>

          {/* Collection Picker + Inline New Collection */}
          <View class="flex-col gap-1.5">
            <View class="flex-row items-center justify-between">
              <Text class="text-xs font-medium text-foreground">
                {t("modals.collection")}
              </Text>
              <AppButton
                testID="save-new-col-toggle"
                label={
                  creatingSaveCol()
                    ? t("modals.hideNew")
                    : t("modals.newCollection")
                }
                variant="ghost"
                size="xs"
                onPress={() => creatingSaveCol.update((v) => !v)}
              />
            </View>

            <DropdownMenu
              triggerTestID="save-collection-select"
              optionTestIDPrefix="save-collection-opt"
              options={saveCollectionOptions()}
              value={saveCollectionId()}
              onChange={(val) => {
                saveCollectionId.set(val);
                saveFolderId.set(ROOT_FOLDER_VALUE);
                if (saveError()) saveError.set(null);
              }}
              placeholder={t("modals.selectCollection")}
              triggerClass="w-full"
              popupClass="min-w-[260px]"
            />

            {/* Inline Quick-Create Collection Row */}
            <View
              testID="save-new-col-row"
              class={
                creatingSaveCol()
                  ? "flex-row items-center gap-1.5 pt-1"
                  : "hidden"
              }
            >
              <Input
                testID="save-new-col-input"
                autoCorrect={false}
                value={newSaveColName()}
                placeholder={t("modals.newCollectionName")}
                submitBehavior="submit"
                onChange={({ value }) => newSaveColName.set(value)}
                onSubmit={handleQuickCreateCollection}
                class="flex-1 rounded border border-input bg-background px-2 py-1 text-xs text-foreground"
              />
              <AppButton
                testID="save-new-col-create-btn"
                label={t("common.create")}
                variant="secondary"
                size="xs"
                onPress={handleQuickCreateCollection}
              />
            </View>
          </View>

          {/* Folder Picker */}
          <View class="flex-col gap-1">
            <Text class="text-xs font-medium text-foreground">
              {t("modals.folderOptional")}
            </Text>
            <DropdownMenu
              triggerTestID="save-folder-select"
              optionTestIDPrefix="save-folder-opt"
              options={saveFolderOptions()}
              value={saveFolderId()}
              onChange={(val) => saveFolderId.set(val)}
              placeholder={t("modals.rootCollection")}
              triggerClass="w-full"
              popupClass="min-w-[260px]"
            />
          </View>

          {/* Validation Error */}
          <View
            testID="save-error"
            class={
              saveError()
                ? "rounded border border-rose-500/50 bg-rose-500/15 px-2.5 py-1.5"
                : "hidden"
            }
          >
            <Text class="text-xs text-rose-300">{saveError() ?? ""}</Text>
          </View>
        </View>

        <View class="flex-row items-center justify-end gap-2 pt-1 border-t border-border">
          <AppButton
            testID="save-cancel-btn"
            label={t("common.cancel")}
            variant="ghost"
            onPress={() => ws.closeSaveModal()}
          />
          <AppButton
            testID="save-submit-btn"
            label={t("modals.saveRequest")}
            variant="primary"
            onPress={handleSaveSubmit}
          />
        </View>
      </ModalDialog>

      {/* ------------------------------------------------------------------- */}
      {/* 3. EXPORT MODAL (Copy to Clipboard & Save to Data Dir)              */}
      {/* ------------------------------------------------------------------- */}
      <ModalDialog
        testID="export-dialog"
        open={ws.exportModalData() !== null}
        onClose={() => ws.closeExportModal()}
        title={ws.exportModalData()?.title ?? t("modals.export")}
        widthClass="w-[580px]"
      >
        <View class="flex-row items-center justify-between gap-2">
          <View class="flex-row items-center gap-2">
            <View class="rounded bg-primary/15 border border-primary/30 px-2 py-0.5">
              <Text class="text-[10px] font-mono font-semibold text-primary uppercase">
                {ws.exportModalData()?.format === "postman"
                  ? "Postman v2.1 JSON"
                  : "cURL"}
              </Text>
            </View>
            <Text class="text-xs font-mono text-muted-foreground line-clamp-1">
              {ws.exportModalData()?.suggestedFilename ?? ""}
            </Text>
          </View>
          <Text class="text-[11px] font-mono text-muted-foreground">
            {t("modals.countChars", { count: ws.exportModalData()?.content.length ?? 0 })}
          </Text>
        </View>

        <Input
          testID="export-content-input"
          multiline
          readonly
          value={ws.exportModalData()?.content ?? ""}
          class="h-56 rounded border border-input bg-background p-2.5 text-xs font-mono text-foreground"
        />

        <View
          testID="export-saved-banner"
          class={
            exportSavedMessage()
              ? "rounded border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1.5"
              : "hidden"
          }
        >
          <Text class="text-xs font-mono text-emerald-300">
            {exportSavedMessage() ?? ""}
          </Text>
        </View>

        <View class="flex-row items-center justify-between gap-2 pt-1 border-t border-border">
          <View class="flex-row items-center gap-2">
            <AppButton
              testID="export-copy-btn"
              label={
                exportCopied()
                  ? t("modals.copied")
                  : t("modals.copyToClipboard")
              }
              variant="primary"
              onPress={() => void handleExportCopy()}
            />
            <AppButton
              testID="export-save-file-btn"
              label={
                exportSaving()
                  ? t("modals.saving")
                  : t("modals.saveToDataDir")
              }
              variant="secondary"
              disabled={exportSaving()}
              onPress={() => void handleExportSaveToFile()}
            />
          </View>
          <AppButton
            testID="export-close-btn"
            label={t("common.close")}
            variant="ghost"
            onPress={() => ws.closeExportModal()}
          />
        </View>
      </ModalDialog>

      {/* ------------------------------------------------------------------- */}
      {/* 4. PROMPT MODAL (Create / Rename Collections, Folders, Envs)        */}
      {/* ------------------------------------------------------------------- */}
      <ModalDialog
        testID="prompt-dialog"
        open={ws.promptModalData() !== null}
        onClose={() => ws.closePromptModal()}
        title={ws.promptModalData()?.title ?? t("common.rename")}
        widthClass="w-[420px]"
      >
        <View class="flex-col gap-2">
          <Text class="text-xs font-medium text-foreground">
            {ws.promptModalData()?.label ?? t("common.name")}
          </Text>
          <Input
            testID="prompt-input"
            autoCorrect={false}
            value={promptValue()}
            placeholder={ws.promptModalData()?.placeholder ?? ""}
            submitBehavior="submit"
            onChange={({ value }) => {
              promptValue.set(value);
              if (promptError()) promptError.set(null);
            }}
            onSubmit={handlePromptSubmit}
            class="rounded border border-input bg-background px-2.5 py-1.5 text-xs text-foreground"
          />
          <View
            testID="prompt-error"
            class={
              promptError()
                ? "rounded border border-rose-500/50 bg-rose-500/15 px-2.5 py-1.5"
                : "hidden"
            }
          >
            <Text class="text-xs text-rose-300">{promptError() ?? ""}</Text>
          </View>
        </View>

        <View class="flex-row items-center justify-end gap-2 pt-1 border-t border-border">
          <AppButton
            testID="prompt-cancel-btn"
            label={t("common.cancel")}
            variant="ghost"
            onPress={() => ws.closePromptModal()}
          />
          <AppButton
            testID="prompt-submit-btn"
            label={ws.promptModalData()?.submitLabel ?? t("common.save")}
            variant="primary"
            onPress={handlePromptSubmit}
          />
        </View>
      </ModalDialog>

      {/* ------------------------------------------------------------------- */}
      {/* 5. POSTMAN ONE-CLICK MIGRATION WIZARD                               */}
      {/* ------------------------------------------------------------------- */}
      <MigrationWizardModal />

      {/* ------------------------------------------------------------------- */}
      {/* 6. SOFTWARE UPDATE MODAL (STABLE & BETA CHANNELS)                   */}
      {/* ------------------------------------------------------------------- */}
      <UpdateModal />

      {/* ------------------------------------------------------------------- */}
      {/* 7. SQLITE DATABASE & STORAGE MANAGEMENT MODAL                       */}
      {/* ------------------------------------------------------------------- */}
      <DatabaseModal />
    </>
  );
}
