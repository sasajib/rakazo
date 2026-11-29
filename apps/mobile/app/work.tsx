import { useLingui } from "@lingui/react/macro";
import type { WorkItem, WorkItemStateName } from "@rakazo/contracts";
import { useRouter } from "expo-router";
import { useState } from "react";
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { NativeActionButton } from "../components/native/native-action-button";
import { LoadFailure } from "../components/ui/load-failure";
import { errorText } from "../lib/api/user-error";
import { useSideInsets } from "../lib/layout/side-insets";
import { native, useThemedStyles } from "../lib/native/native";
import { rpcQuery, useSave } from "../lib/query/query";
import { useScreenQuery } from "../lib/query/screen-query";
import { useBackToSettings } from "../lib/settings/back-to-settings";

/**
 * Fork (FORK.md 1.45): the owner's work that is not finished, across agents: what it is, who has
 * it, where it stands. A row opens the agent's chat; a stalled one can be sent to its agent again
 * or dropped. The web Work page has the full view (workstreams, filters, reassign).
 */
export default function WorkScreen() {
  useBackToSettings();
  const { t } = useLingui();
  const router = useRouter();
  const styles = useThemedStyles(createStyles);
  const sideInsets = useSideInsets();
  const [refreshing, setRefreshing] = useState(false);
  const listRead = rpcQuery("work/list", { open: true });
  const list = useScreenQuery(listRead);
  const change = useSave({
    save: async (input: { id: string; action: "reopen" | "drop" | "done" }, send) => {
      await send("work/update", input);
    },
    stale: [listRead.queryKey],
    onFailed: (cause) => Alert.alert(t`Could not change the work`, errorText(cause, t`Try again.`)),
  });
  const items = list.data?.items;
  const error = list.error ? errorText(list.error, t`Try again.`) : "";
  const stateLabel: Record<WorkItemStateName, string> = {
    open: t`Open`,
    working: t`Working`,
    waiting_on_owner: t`Waiting on you`,
    waiting_on_agent: t`Waiting on an agent`,
    stalled: t`Stalled`,
    done_told: t`Done`,
    done_untold: t`Done, not reported`,
    dropped: t`Dropped`,
  };

  async function refresh() {
    setRefreshing(true);
    try {
      await list.refetch({ cancelRefetch: false });
    } finally {
      setRefreshing(false);
    }
  }

  if (!items || items.length === 0) {
    const loading = !items && (list.isFetching || !list.error);
    return (
      <View style={[styles.centered, sideInsets]}>
        {loading ? (
          <ActivityIndicator color={native.secondaryLabel} />
        ) : error ? (
          <LoadFailure message={error} onRetry={() => void list.refetch()} />
        ) : (
          <View style={styles.empty}>
            <Text style={styles.message}>{t`Nothing is open.`}</Text>
            <NativeActionButton
              label={t`Refresh`}
              busy={refreshing}
              fill={false}
              prominence="secondary"
              onPress={() => void refresh()}
            />
          </View>
        )}
      </View>
    );
  }

  function act(item: WorkItem) {
    const again = {
      text: t`Send to the agent again`,
      onPress: () => change.run({ id: item.id, action: "reopen" }),
    };
    Alert.alert(item.title, item.stateReason ?? undefined, [
      ...(item.state === "stalled" ? [again] : []),
      { text: t`Mark done`, onPress: () => change.run({ id: item.id, action: "done" }) },
      {
        text: t`Drop`,
        style: "destructive" as const,
        onPress: () => change.run({ id: item.id, action: "drop" }),
      },
      { text: t`Cancel`, style: "cancel" as const },
    ]);
  }

  return (
    <FlatList
      style={styles.list}
      contentContainerStyle={[styles.content, sideInsets]}
      data={items}
      keyExtractor={(item) => item.id}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void refresh()} />}
      renderItem={({ item }) => {
        const agent = item.ownerBotName ?? t`An agent that is gone`;
        const stateText = stateLabel[item.state];
        return (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t`${item.title}, ${stateText}, ${agent}`}
            style={styles.row}
            disabled={change.pending}
            onPress={() =>
              router.push({
                pathname: "/thread",
                params: { botId: item.ownerBotId, name: item.ownerBotName ?? "" },
              })
            }
            onLongPress={() => act(item)}
          >
            <Text style={styles.title}>{item.title}</Text>
            <Text style={item.state === "stalled" ? styles.stalled : styles.detail}>
              {stateText} · {agent}
            </Text>
            {item.stateReason ? <Text style={styles.detail}>{item.stateReason}</Text> : null}
            {item.lastProgressNote ? (
              <Text style={styles.detail}>{item.lastProgressNote}</Text>
            ) : null}
          </Pressable>
        );
      }}
      ListFooterComponent={
        <Text style={styles.hint}>{t`Press and hold an item to change it.`}</Text>
      }
    />
  );
}

function createStyles() {
  return StyleSheet.create({
    centered: {
      flex: 1,
      alignItems: "center",
      justifyContent: "center",
      paddingHorizontal: 32,
      backgroundColor: native.groupedPage,
    },
    empty: { alignItems: "center", gap: 8 },
    message: { color: native.secondaryLabel, fontSize: 17, textAlign: "center" },
    list: { flex: 1, backgroundColor: native.groupedPage },
    content: { paddingVertical: 12, paddingHorizontal: 16, gap: 8 },
    row: {
      backgroundColor: native.groupedCell,
      borderRadius: 12,
      paddingHorizontal: 14,
      paddingVertical: 12,
      gap: 3,
    },
    title: { color: native.label, fontSize: 16, fontWeight: "600" },
    detail: { color: native.secondaryLabel, fontSize: 14 },
    stalled: { color: native.label, fontSize: 14, fontWeight: "600" },
    hint: { color: native.secondaryLabel, fontSize: 13, textAlign: "center", paddingTop: 12 },
  });
}
