/**
 * Test fixture for `LazyMount.test.tsx`: `Visible`, `ModalDialog` and
 * `DropdownMenu` with probes that count how often their content is made and
 * disposed.
 */

import { cleanup, mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { DropdownMenu, ModalDialog, Visible } from "./ui";

function counter() {
  const made = signal(0);
  const disposed = signal(0);
  return { made, disposed };
}

function Probe(props: { testID: string; counts: ReturnType<typeof counter> }) {
  props.counts.made.update((n) => n + 1);
  cleanup(() => props.counts.disposed.update((n) => n + 1));
  return <Text testID={props.testID}>probe</Text>;
}

function Counts(props: { label: string; counts: ReturnType<typeof counter> }) {
  return (
    <Text>{`${props.label} made ${props.counts.made()} disposed ${props.counts.disposed()}`}</Text>
  );
}

function Toggle(props: { testID: string; onPress: () => void }) {
  return (
    <Button testID={props.testID} onPress={props.onPress} class="px-2 py-1">
      <Text>{props.testID}</Text>
    </Button>
  );
}

function Fixture() {
  const pane = counter();
  const dialog = counter();
  const paneOn = signal(false);
  const dialogOpen = signal(false);
  const choice = signal("a");

  return (
    <View class="flex-1 flex-col gap-2 p-4">
      <Counts label="pane" counts={pane} />
      <Counts label="dialog" counts={dialog} />
      <Text testID="choice">{`choice ${choice()}`}</Text>
      <Toggle testID="toggle-pane" onPress={() => paneOn.update((v) => !v)} />
      <Toggle testID="toggle-dialog" onPress={() => dialogOpen.update((v) => !v)} />
      <Visible when={paneOn()} testID="pane" class="flex-col">
        <Probe testID="pane-probe" counts={pane} />
      </Visible>
      <ModalDialog
        open={dialogOpen()}
        onClose={() => dialogOpen.set(false)}
        title="Probe dialog"
        testID="dialog"
      >
        <Probe testID="dialog-probe" counts={dialog} />
      </ModalDialog>
      <DropdownMenu
        options={[
          { value: "a", label: "Alpha" },
          { value: "b", label: "Beta" },
        ]}
        value={choice()}
        onChange={(v) => choice.set(v)}
        triggerTestID="menu"
        optionTestIDPrefix="menu-opt"
      />
    </View>
  );
}

mount(Fixture);
