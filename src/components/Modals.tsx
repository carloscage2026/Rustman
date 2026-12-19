/**
 * Application modals stub (Import cURL/Postman, Save Request, Export, Prompt).
 * Owned by `chrome-sidebar-ui-builder` in Phase 2.
 * CRITICAL macOS 13 rule: Use `<ModalDialog>` (Overlay + hidden toggle) so
 * opening/closing modals never crashes on macOS 13.7.8!
 */

import { Text, View } from "nsh";
import { useWorkspace } from "../types/contracts";
import { AppButton, ModalDialog } from "./ui";

export function Modals() {
  const ws = useWorkspace();

  return (
    <>
      <ModalDialog
        testID="import-dialog"
        open={ws.importModalOpen()}
        onClose={() => ws.closeImportModal()}
        title="Import cURL or Postman Collection"
        widthClass="w-[540px]"
      >
        <Text class="text-xs text-muted-foreground">
          Paste a cURL command or Postman Collection v2.1 JSON.
        </Text>
        <View class="flex-row justify-end">
          <AppButton label="Close" onPress={() => ws.closeImportModal()} />
        </View>
      </ModalDialog>

      <ModalDialog
        testID="save-dialog"
        open={ws.saveModalOpen()}
        onClose={() => ws.closeSaveModal()}
        title="Save Request to Collection"
        widthClass="w-[440px]"
      >
        <Text class="text-xs text-muted-foreground">
          Choose a collection and name for this request.
        </Text>
        <View class="flex-row justify-end">
          <AppButton label="Close" onPress={() => ws.closeSaveModal()} />
        </View>
      </ModalDialog>
    </>
  );
}
