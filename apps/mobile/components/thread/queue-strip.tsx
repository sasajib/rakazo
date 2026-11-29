import { useLingui } from "@lingui/react/macro";
import type { ChatQueueItem, ChatQueueMutation } from "@rakazo/contracts";
import { useEffect, useState } from "react";
import { Alert, Modal, Pressable, ScrollView, Switch, Text, TextInput, View } from "react-native";
import { errorText } from "../../lib/api/user-error";
import { mobileTokens } from "../../lib/appearance/appearance";
import type { QueueAction } from "../../lib/thread/chat-queue";
import {
  queueItemActions,
  queueMoveTarget,
  queueSummaryParts,
  useChatQueue,
} from "../../lib/thread/chat-queue";
import { GlassSurface } from "../native/glass-surface";

/**
 * Fork (FORK.md 1.48): the chat's work queue above the message box. One line ("2 running,
 * 3 waiting") until tapped; open, it lists what runs and what waits. A long press on an item offers
 * what can be done with it: run now, edit, choose for a merge, move, remove, or stop.
 */
export function QueueStrip({ botId }: { botId?: string }) {
  const { t } = useLingui();
  const tokens = mobileTokens();
  const live = useChatQueue(botId);
  const { queue } = live;
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [form, setForm] = useState<
    { kind: "edit"; item: ChatQueueItem; text: string } | { kind: "merge"; text: string } | null
  >(null);
  const items = queue?.items ?? [];
  const waiting = items.filter((item) => item.kind === "task" && item.state === "waiting");
  const waitingIds = waiting.map((item) => item.id).join(",");
  // A choice never outlives its item (it started, was removed, or was merged away).
  useEffect(() => {
    const ids = new Set(waitingIds.split(","));
    setSelected((current) => {
      const kept = current.filter((id) => ids.has(id));
      return kept.length === current.length ? current : kept;
    });
  }, [waitingIds]);

  if (!queue?.enabled) return null;
  const parts = queueSummaryParts(queue);
  if (parts.length === 0 && !queue.serial) return null;

  const label = (kind: (typeof parts)[number]["kind"], count: number) =>
    kind === "running"
      ? t`${count} running`
      : kind === "questions"
        ? t`${count} waiting on you`
        : kind === "waiting"
          ? t`${count} waiting`
          : t`${count} added`;
  const summary = parts.map((part) => label(part.kind, part.count)).join(", ") || t`Queue is empty`;

  async function run(work: () => Promise<ChatQueueMutation | undefined>) {
    if (busy) return;
    setBusy(true);
    try {
      const result = await work();
      if (result && !result.ok && result.reason === "already_started")
        Alert.alert(t`Already started`, t`That item had already started, so nothing was changed.`);
      else if (result?.ok && result.started === false)
        Alert.alert(t`Next in line`, t`All slots are busy: it is now next in line.`);
    } catch (error) {
      Alert.alert(t`Could not change the queue`, errorText(error));
    } finally {
      setBusy(false);
    }
  }

  const actionLabel: Record<QueueAction, string> = {
    stop: t`Stop this task`,
    runNow: t`Run now`,
    edit: t`Edit`,
    select: t`Select to merge`,
    unselect: t`Unselect`,
    mergeSelected: t`Merge selected`,
    moveUp: t`Move up`,
    moveDown: t`Move down`,
    remove: t`Remove from queue`,
  };
  const selectedItems = waiting.filter((item) => selected.includes(item.id));

  function act(item: ChatQueueItem, action: QueueAction) {
    switch (action) {
      case "stop":
        return void run(() => live.stop(item));
      case "runNow":
        return void run(() => live.runNow(item));
      case "edit":
        return setForm({ kind: "edit", item, text: item.text });
      case "select":
        return setSelected((current) => [...current, item.id]);
      case "unselect":
        return setSelected((current) => current.filter((id) => id !== item.id));
      case "mergeSelected":
        return setForm({ kind: "merge", text: "" });
      case "moveUp":
      case "moveDown": {
        const before = queueMoveTarget(item, waiting, action === "moveUp" ? -1 : 1);
        if (before !== undefined) void run(() => live.reorder(item, before));
        return;
      }
      case "remove":
        return void run(() => live.remove(item));
    }
  }

  function offer(item: ChatQueueItem) {
    const actions = queueItemActions(item, waiting, selected);
    if (actions.length === 0) return;
    Alert.alert(item.title, undefined, [
      ...actions.map((action) => ({
        text: actionLabel[action],
        style: action === "remove" || action === "stop" ? ("destructive" as const) : undefined,
        onPress: () => act(item, action),
      })),
      { text: t`Cancel`, style: "cancel" as const },
    ]);
  }

  const stateLabel = (item: ChatQueueItem) =>
    item.kind === "addition"
      ? t`added`
      : item.state === "running"
        ? t`running`
        : item.state === "question"
          ? t`waiting on you`
          : `#${item.position ?? 0}`;

  return (
    <View style={{ marginTop: 8 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t`Work queue: ${summary}`}
        accessibilityState={{ expanded: open }}
        hitSlop={6}
        onPress={() => setOpen((current) => !current)}
        style={{ minHeight: 32, justifyContent: "center", paddingHorizontal: 12 }}
      >
        <Text numberOfLines={1} style={{ color: tokens.mutedForeground, fontSize: 13 }}>
          {open ? "▾ " : "▸ "}
          {summary}
          {queue.serial ? ` · ${t`one at a time`}` : ""}
        </Text>
      </Pressable>
      {open ? (
        <GlassSurface
          style={{ borderRadius: 14, paddingVertical: 6, maxHeight: 260 }}
          fallbackStyle={{
            borderRadius: 14,
            borderWidth: 1,
            borderColor: tokens.glassStroke,
            backgroundColor: tokens.glassFill,
          }}
        >
          <ScrollView keyboardShouldPersistTaps="handled">
            {items.map((item) => {
              const chosen = selected.includes(item.id);
              const actions = queueItemActions(item, waiting, selected);
              return (
                <Pressable
                  key={item.id}
                  accessibilityRole="button"
                  accessibilityLabel={`${stateLabel(item)}: ${item.title}`}
                  accessibilityHint={actions.length ? t`Long press for actions` : undefined}
                  accessibilityState={{ selected: chosen, disabled: busy }}
                  disabled={busy}
                  delayLongPress={300}
                  onLongPress={() => offer(item)}
                  onPress={() =>
                    selected.length > 0 && item.can.merge
                      ? act(item, chosen ? "unselect" : "select")
                      : undefined
                  }
                  style={{
                    minHeight: 44,
                    justifyContent: "center",
                    paddingVertical: 6,
                    paddingEnd: 12,
                    paddingStart: item.kind === "addition" ? 32 : 12,
                    backgroundColor: chosen ? tokens.glassStroke : "transparent",
                  }}
                >
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                    <Text style={{ color: tokens.mutedForeground, fontSize: 12 }}>
                      {chosen ? "✓ " : ""}
                      {stateLabel(item)}
                    </Text>
                    <Text
                      numberOfLines={1}
                      style={{ color: tokens.foreground, fontSize: 15, flexShrink: 1 }}
                    >
                      {item.title}
                    </Text>
                    {item.merged || item.edited ? (
                      <Text style={{ color: tokens.mutedForeground, fontSize: 12 }}>
                        {item.merged ? t`merged` : t`edited`}
                      </Text>
                    ) : null}
                  </View>
                  {item.state === "running" && item.progress ? (
                    <Text numberOfLines={1} style={{ color: tokens.mutedForeground, fontSize: 12 }}>
                      {item.progress}
                    </Text>
                  ) : null}
                  {item.state === "question" && item.question?.text ? (
                    <Text numberOfLines={1} style={{ color: tokens.mutedForeground, fontSize: 12 }}>
                      {item.question.text}
                    </Text>
                  ) : null}
                </Pressable>
              );
            })}
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
                paddingHorizontal: 12,
                paddingTop: 6,
              }}
            >
              <Text style={{ color: tokens.mutedForeground, fontSize: 13, flexShrink: 1 }}>
                {t`Run my tasks one at a time, in order`}
              </Text>
              <Switch
                accessibilityLabel={t`Run my tasks one at a time, in order`}
                value={queue.serial}
                disabled={busy}
                onValueChange={(value) => void run(() => live.setSerial(value))}
              />
            </View>
            {selectedItems.length >= 2 ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t`Merge ${selectedItems.length} selected`}
                disabled={busy}
                onPress={() => setForm({ kind: "merge", text: "" })}
                style={{ minHeight: 44, justifyContent: "center", paddingHorizontal: 12 }}
              >
                <Text style={{ color: tokens.primary, fontSize: 15 }}>
                  {t`Merge ${selectedItems.length} selected`}
                </Text>
              </Pressable>
            ) : null}
          </ScrollView>
        </GlassSurface>
      ) : null}
      <Modal
        visible={form !== null}
        transparent
        animationType="fade"
        onRequestClose={() => setForm(null)}
      >
        <View
          style={{
            flex: 1,
            justifyContent: "center",
            padding: 24,
            backgroundColor: "rgba(0,0,0,0.45)",
          }}
        >
          <View
            style={{ borderRadius: 16, padding: 16, gap: 12, backgroundColor: tokens.background }}
          >
            <Text style={{ color: tokens.foreground, fontSize: 17 }}>
              {form?.kind === "merge"
                ? t`Brief for the merged task (optional)`
                : t`Edit the queued request`}
            </Text>
            <TextInput
              accessibilityLabel={
                form?.kind === "merge"
                  ? t`Brief for the merged task (optional)`
                  : t`Edit the queued request`
              }
              autoFocus
              multiline
              value={form?.text ?? ""}
              onChangeText={(text) =>
                setForm((current) => (current ? { ...current, text } : current))
              }
              placeholder={
                form?.kind === "merge"
                  ? t`Leave empty and the requests are combined for you, keeping every requirement`
                  : undefined
              }
              placeholderTextColor={tokens.mutedForeground}
              style={{
                minHeight: 96,
                maxHeight: 240,
                borderRadius: 10,
                borderWidth: 1,
                borderColor: tokens.glassStroke,
                padding: 10,
                color: tokens.foreground,
                fontSize: 16,
                textAlignVertical: "top",
              }}
            />
            <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 20 }}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t`Cancel`}
                onPress={() => setForm(null)}
                style={{ minHeight: 44, justifyContent: "center" }}
              >
                <Text style={{ color: tokens.foreground, fontSize: 17 }}>{t`Cancel`}</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={form?.kind === "merge" ? t`Merge` : t`Save`}
                disabled={busy || (form?.kind === "edit" && !form.text.trim())}
                onPress={() => {
                  const current = form;
                  if (!current) return;
                  setForm(null);
                  if (current.kind === "edit")
                    void run(() => live.edit(current.item, current.text.trim()));
                  else
                    void run(async () => {
                      const result = await live.merge(
                        selectedItems,
                        current.text.trim() || undefined,
                      );
                      if (result.ok) setSelected([]);
                      return result;
                    });
                }}
                style={{
                  minHeight: 44,
                  justifyContent: "center",
                  opacity: form?.kind === "edit" && !form.text.trim() ? 0.4 : 1,
                }}
              >
                <Text style={{ color: tokens.primary, fontSize: 17 }}>
                  {form?.kind === "merge" ? t`Merge` : t`Save`}
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>
    </View>
  );
}
