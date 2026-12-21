/**
 * ScopeInspector — Workspace-level editor for Collection Scripts, Collection
 * Variables, and Folder Scripts.
 *
 * Mounted as a persistent `<Visible>` panel in the main workspace (NOT inside
 * `<ModalDialog>` / `<Overlay>`) so nested `<List>` and `<Input>` controls stay
 * 100% crash-free on macOS 13.7.8 Ventura.
 */

import { computed, effect, List, signal, Text, View } from "nsh";
import { Button, Checkbox, Input, Tab, Tabs } from "nsh/base";
import { useWorkspace } from "../types/contracts";
import type {
  AuthConfig,
  Collection,
  CollectionFolder,
  EnvVariable,
  ScriptConfig,
} from "../types/models";
import { createDefaultAuth, createEnvVariable, ensureScripts } from "../types/models";
import { AUTH_TYPE_OPTIONS, buildLayeredVariableMap, resolveEffectiveAuth } from "../engine";
import { AuthEditor } from "./AuthEditor";
import { ScriptEditorPanel } from "./ScriptEditorPanel";
import { AppButton, Visible } from "./ui";

function findFolderWithTrail(
  folders: CollectionFolder[],
  folderId: string,
  trail: CollectionFolder[] = [],
): { folder: CollectionFolder; trail: CollectionFolder[] } | null {
  for (const folder of folders) {
    const nextTrail = [...trail, folder];
    if (folder.id === folderId) {
      return { folder, trail: nextTrail };
    }
    const nested = findFolderWithTrail(folder.folders, folderId, nextTrail);
    if (nested) return nested;
  }
  return null;
}

export function ScopeInspector() {
  const ws = useWorkspace();
  const activeTab = signal<"scripts" | "variables" | "auth">("scripts");

  const target = computed(() => ws.scopeInspector());

  const targetCollection = computed<Collection | null>(() => {
    const t = target();
    if (!t) return null;
    return ws.collections().find((c) => c.id === t.collectionId) ?? null;
  });

  const targetFolderInfo = computed(() => {
    const t = target();
    const col = targetCollection();
    if (!t || t.kind !== "folder" || !col) return null;
    return findFolderWithTrail(col.folders, t.folderId);
  });

  // Always fall back to Scripts tab when inspecting a folder (folders have no variables)
  effect(() => {
    if (target()?.kind === "folder" && activeTab() === "variables") {
      activeTab.set("scripts");
    }
  });

  const isCollection = computed(() => target()?.kind === "collection");

  const breadcrumb = computed(() => {
    const col = targetCollection();
    if (!col) return "Scope Inspector";
    const t = target();
    if (t?.kind === "collection") return col.name;
    const fldInfo = targetFolderInfo();
    if (!fldInfo) return col.name;
    return [col.name, ...fldInfo.trail.map((f) => f.name)].join(" › ");
  });

  const scripts = computed<ScriptConfig>(() => {
    const t = target();
    const col = targetCollection();
    if (!t || !col) return ensureScripts(null);
    if (t.kind === "collection") return ensureScripts(col.scripts);
    return ensureScripts(targetFolderInfo()?.folder.scripts);
  });

  const collectionVars = computed<EnvVariable[]>(
    () => targetCollection()?.variables ?? [],
  );

  /** A folder without auth inherits; a collection without auth sends none. */
  const scopeAuth = computed<AuthConfig>(() => {
    const t = target();
    const col = targetCollection();
    if (!t || !col) return createDefaultAuth("none");
    if (t.kind === "collection") return col.auth ?? createDefaultAuth("none");
    return targetFolderInfo()?.folder.auth ?? createDefaultAuth("inherit");
  });

  const folderInheritedSummary = computed(() => {
    const col = targetCollection();
    const info = targetFolderInfo();
    if (!col || !info) return "";
    const parents = info.trail.slice(0, -1);
    const { auth, source } = resolveEffectiveAuth(createDefaultAuth("inherit"), {
      collection: col,
      ancestorFolders: parents,
    });
    if (source.kind === "none") return "No parent folder or the collection sets auth, so none is sent.";
    const label = AUTH_TYPE_OPTIONS.find((o) => o.value === auth.type)?.label ?? auth.type;
    return `${label} from ${source.kind} "${source.name}"`;
  });

  const scopeVariables = () =>
    buildLayeredVariableMap({
      globals: ws.globals(),
      collection: targetCollection()?.variables ?? [],
      environment: ws.activeEnvironment(),
    });

  function handleAuthChange(next: AuthConfig) {
    const t = target();
    if (!t) return;
    if (t.kind === "collection") ws.updateCollectionAuth(t.collectionId, next);
    else ws.updateFolderAuth(t.collectionId, t.folderId, next);
  }

  function handleScriptsChange(next: ScriptConfig) {
    const t = target();
    if (!t) return;
    if (t.kind === "collection") {
      ws.updateCollectionScripts(t.collectionId, next);
    } else {
      ws.updateFolderScripts(t.collectionId, t.folderId, next);
    }
  }

  function addCollectionVar() {
    const t = target();
    if (!t || t.kind !== "collection") return;
    ws.setCollectionVariables(t.collectionId, [
      ...collectionVars(),
      createEnvVariable("", "", true, false),
    ]);
  }

  function updateCollectionVar(varId: string, patch: Partial<EnvVariable>) {
    const t = target();
    if (!t || t.kind !== "collection") return;
    ws.setCollectionVariables(
      t.collectionId,
      collectionVars().map((v) => (v.id === varId ? { ...v, ...patch } : v)),
    );
  }

  function deleteCollectionVar(varId: string) {
    const t = target();
    if (!t || t.kind !== "collection") return;
    ws.setCollectionVariables(
      t.collectionId,
      collectionVars().filter((v) => v.id !== varId),
    );
  }

  return (
    <View
      testID="scope-inspector"
      class="flex-col flex-1 bg-background px-4 py-3 gap-3"
    >
      {/* Header Bar */}
      <View class="flex-row items-center justify-between border-b border-border pb-2.5 gap-3">
        <View class="flex-col flex-1 gap-0.5">
          <View class="flex-row items-center gap-2">
            <View class="rounded bg-primary/15 border border-primary/30 px-1.5 py-0.5">
              <Text class="text-[10px] font-mono font-semibold text-primary uppercase">
                {isCollection() ? "Collection" : "Folder"}
              </Text>
            </View>
            <Text
              testID="scope-inspector-title"
              class="text-sm font-bold text-foreground line-clamp-1"
            >
              {breadcrumb()}
            </Text>
          </View>
          <Text class="text-[11px] text-muted-foreground">
            {isCollection()
              ? "Scripts run first for every request in this collection. Collection variables override globals and are overridden by the active environment."
              : "Scripts run after the parent collection/ancestor folder scripts and before child folder/request scripts."}
          </Text>
        </View>

        <AppButton
          testID="scope-inspector-back-btn"
          label="← Back to Request"
          variant="secondary"
          size="sm"
          onPress={() => ws.closeScopeInspector()}
        />
      </View>

      {/* Sub-Tabs */}
      <View class="flex-row items-center border-b border-border">
        <Tabs
          orientation="horizontal"
          accessibilityLabel="Scope inspector sections"
          class="flex-row items-center gap-4"
        >
          <Tab
            testID="scope-tab-scripts"
            selected={activeTab() === "scripts"}
            onPress={() => activeTab.set("scripts")}
            class="flex-row items-center gap-1.5 pb-2 border-b-2 border-transparent selected:border-primary"
          >
            <Text
              class={`text-xs font-medium ${
                activeTab() === "scripts"
                  ? "text-foreground"
                  : "text-muted-foreground"
              }`}
            >
              Scripts
            </Text>
          </Tab>

          <Tab
            testID="scope-tab-auth"
            selected={activeTab() === "auth"}
            onPress={() => activeTab.set("auth")}
            class="flex-row items-center gap-1.5 pb-2 border-b-2 border-transparent selected:border-primary"
          >
            <Text
              class={`text-xs font-medium ${
                activeTab() === "auth" ? "text-foreground" : "text-muted-foreground"
              }`}
            >
              Auth
            </Text>
          </Tab>

          <View class={isCollection() ? "flex-row" : "hidden"}>
            <Tab
              testID="scope-tab-variables"
              selected={activeTab() === "variables"}
              onPress={() => activeTab.set("variables")}
              class="flex-row items-center gap-1.5 pb-2 border-b-2 border-transparent selected:border-primary"
            >
              <Text
                class={`text-xs font-medium ${
                  activeTab() === "variables"
                    ? "text-foreground"
                    : "text-muted-foreground"
                }`}
              >
                Variables
              </Text>
              <View
                class={
                  collectionVars().length > 0
                    ? "rounded-full bg-primary/15 px-1.5 py-0.5"
                    : "hidden"
                }
              >
                <Text class="text-[10px] font-mono font-semibold text-primary">
                  {String(collectionVars().length)}
                </Text>
              </View>
            </Tab>
          </View>
        </Tabs>
      </View>

      {/* Scripts Panel */}
      <Visible when={activeTab() === "scripts"} testID="scope-pane-scripts">
        <ScriptEditorPanel
          scripts={scripts()}
          onChange={handleScriptsChange}
          testIDPrefix="scope-script"
          placeholderPre={
            isCollection()
              ? '// Collection Pre-request script\n// Runs before every request in this collection'
              : '// Folder Pre-request script\n// Runs before every request inside this folder'
          }
          placeholderPost={
            isCollection()
              ? '// Collection Post-response script\n// Runs after every response in this collection'
              : '// Folder Post-response script\n// Runs after every response inside this folder'
          }
        />
      </Visible>

      {/* Auth Panel */}
      <Visible when={activeTab() === "auth"} testID="scope-pane-auth" class="flex-col flex-1">
        <AuthEditor
          auth={scopeAuth()}
          onChange={handleAuthChange}
          allowInherit={!isCollection()}
          inheritedSummary={folderInheritedSummary()}
          variables={scopeVariables}
          testIDPrefix="scope-auth"
        />
      </Visible>

      {/* Collection Variables Panel */}
      <Visible
        when={isCollection() && activeTab() === "variables"}
        testID="scope-pane-variables"
        class="flex-col flex-1 gap-2"
      >
        <View class="flex-row items-center justify-between gap-2">
          <Text class="text-[11px] text-muted-foreground">
            Accessible via {"{{key}}"} or pm.collectionVariables.get/set/unset().
          </Text>
          <AppButton
            testID="col-var-add-btn"
            label="+ Add Variable"
            variant="secondary"
            size="xs"
            onPress={addCollectionVar}
          />
        </View>

        <View class="flex-row items-center border-b border-border pb-1.5 px-1 gap-2">
          <View class="w-6" />
          <Text class="flex-1 text-[11px] font-semibold uppercase text-muted-foreground">
            Variable
          </Text>
          <Text class="flex-1 text-[11px] font-semibold uppercase text-muted-foreground">
            Value
          </Text>
          <View class="w-12" />
          <View class="w-7" />
        </View>

        <View
          testID="col-vars-empty"
          class={
            collectionVars().length === 0
              ? "flex-1 items-center justify-center p-6"
              : "hidden"
          }
        >
          <Text class="text-xs text-muted-foreground">
            No collection variables defined yet. Click + Add Variable to create one.
          </Text>
        </View>

        <List
          testID="col-vars-list"
          bounces={false}
          each={collectionVars()}
          keyExtractor={(v) => v.id}
          class={collectionVars().length > 0 ? "flex-1" : "hidden"}
          contentClass="gap-1.5 pb-2"
        >
          {(variable, index) => (
            <View class="flex-row items-center gap-2 px-1">
              <Checkbox
                testID={`col-var-check-${index()}`}
                checked={variable().enabled}
                onChange={({ checked }) =>
                  updateCollectionVar(variable().id, { enabled: checked })
                }
                accessibilityLabel={`Toggle variable ${variable().key || "unnamed"}`}
                indicatorClass="w-4 h-4 rounded border border-input bg-card items-center justify-center checked:bg-primary checked:border-primary"
                indicator={
                  <Text
                    class={
                      variable().enabled
                        ? "text-[10px] font-bold text-primary-foreground"
                        : "text-[10px] opacity-0"
                    }
                  >
                    ✓
                  </Text>
                }
              />
              <Input
                testID={`col-var-key-${index()}`}
                value={variable().key}
                placeholder="VARIABLE_NAME"
                autoCapitalize="none"
                autoCorrect={false}
                onChange={({ value }) =>
                  updateCollectionVar(variable().id, { key: value })
                }
                class="flex-1 rounded border border-input bg-card px-2 py-1 text-xs font-mono font-semibold text-amber-400"
              />
              <Input
                testID={`col-var-value-${index()}`}
                value={variable().value}
                masked={variable().secret}
                placeholder="Value"
                autoCapitalize="none"
                autoCorrect={false}
                onChange={({ value }) =>
                  updateCollectionVar(variable().id, { value })
                }
                class="flex-1 rounded border border-input bg-card px-2 py-1 text-xs font-mono text-foreground"
              />
              <Button
                testID={`col-var-secret-${index()}`}
                accessibilityLabel={
                  variable().secret ? "Unmask secret" : "Mask as secret"
                }
                onPress={() =>
                  updateCollectionVar(variable().id, {
                    secret: !variable().secret,
                  })
                }
                class={`w-12 rounded border px-1.5 py-1 items-center justify-center ${
                  variable().secret
                    ? "bg-amber-500/20 border-amber-500/50"
                    : "bg-secondary border-border hover:bg-accent"
                }`}
              >
                <Text
                  class={`text-[10px] font-mono font-semibold ${
                    variable().secret
                      ? "text-amber-400"
                      : "text-muted-foreground"
                  }`}
                >
                  {variable().secret ? "•••" : "abc"}
                </Text>
              </Button>
              <Button
                testID={`col-var-del-${index()}`}
                accessibilityLabel="Delete collection variable"
                onPress={() => deleteCollectionVar(variable().id)}
                class="w-7 h-7 items-center justify-center rounded hover:bg-destructive/20"
              >
                <Text class="text-xs text-muted-foreground">×</Text>
              </Button>
            </View>
          )}
        </List>
      </Visible>
    </View>
  );
}
