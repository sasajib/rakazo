import { useLingui } from "@lingui/react/macro";
import type { FileTypeClass } from "@rakazo/contracts";
import { formatFileSize } from "@rakazo/core";
import { useLocalSearchParams, useNavigation, useRouter } from "expo-router";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { NativeSymbol } from "../components/native/native-symbol";
import { errorText } from "../lib/api/user-error";
import type { MobileLibraryFile } from "../lib/files/files";
import { listLibraryFiles } from "../lib/files/files";
import { formatActivityRelativeTime } from "../lib/inbox/activity";
import { useContentBottomInset } from "../lib/layout/content-bottom-inset";
import { native, useThemedStyles } from "../lib/native/native";
import { rpcQuery } from "../lib/query/query";
import { useScreenQuery } from "../lib/query/screen-query";

const PAGE_SIZE = 40;

/**
 * Fork (FORK.md 1.47): Files. Every file agents made for the person, newest first, filtered by
 * agent, type and name. Opened from the home screen's header, not from Settings.
 */
export default function FilesScreen() {
  const navigation = useNavigation();
  const router = useRouter();
  const { t, i18n } = useLingui();
  const styles = useThemedStyles(createStyles);
  const bottomInset = useContentBottomInset();
  const params = useLocalSearchParams<{ botId?: string }>();
  const bots = useScreenQuery(rpcQuery("bots/list")).data;
  const [botId, setBotId] = useState<string | null>(params.botId ?? null);
  const [typeClass, setTypeClass] = useState<FileTypeClass | null>(null);
  const [query, setQuery] = useState("");
  const [items, setItems] = useState<MobileLibraryFile[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const request = useRef(0);

  useLayoutEffect(() => {
    navigation.setOptions({
      headerSearchBarOptions: {
        placeholder: t`Search files by name…`,
        hideWhenScrolling: false,
        autoCapitalize: "none",
        onChangeText: (event: { nativeEvent: { text: string } }) =>
          setQuery(event.nativeEvent.text),
        onCancelButtonPress: () => setQuery(""),
        onClose: () => setQuery(""),
      },
    });
  }, [navigation, t]);

  const filters = useMemo(
    () => ({
      ...(botId ? { botId } : {}),
      ...(typeClass ? { typeClass } : {}),
      ...(query.trim() ? { query: query.trim() } : {}),
    }),
    [botId, typeClass, query],
  );

  const load = useCallback(
    async (mode: "replace" | "refresh" | "more", after?: string | null) => {
      const mine = ++request.current;
      if (mode === "refresh") setRefreshing(true);
      else setLoading(true);
      try {
        const page = await listLibraryFiles({
          ...filters,
          limit: PAGE_SIZE,
          ...(mode === "more" && after ? { cursor: after } : {}),
        });
        // A slower answer for filters since changed is dropped.
        if (mine !== request.current) return;
        setItems((current) => (mode === "more" ? [...(current ?? []), ...page.items] : page.items));
        setCursor(page.nextCursor);
        setError(null);
      } catch (failure) {
        if (mine === request.current) setError(errorText(failure, t`Could not load files.`));
      } finally {
        if (mine === request.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [filters, t],
  );

  useEffect(() => {
    // Typing waits a moment before it asks.
    const timer = setTimeout(() => void load("replace"), 200);
    return () => clearTimeout(timer);
  }, [load]);

  const botNames = useMemo(() => new Map((bots ?? []).map((bot) => [bot.id, bot.name])), [bots]);
  const types: Array<[FileTypeClass | null, string]> = [
    [null, t`All`],
    ["document", t`Documents`],
    ["image", t`Images`],
    ["video", t`Videos`],
    ["audio", t`Audio`],
    ["spreadsheet", t`Spreadsheets`],
    ["presentation", t`Presentations`],
    ["web", t`Web pages`],
    ["code", t`Code and data`],
    ["archive", t`Archives`],
  ];
  const chip = (key: string, label: string, active: boolean, onPress: () => void) => (
    <Pressable
      key={key}
      accessibilityRole="button"
      accessibilityState={{ selected: active }}
      onPress={onPress}
      style={[styles.chip, active && styles.chipActive]}
    >
      <Text style={[styles.chipLabel, active && styles.chipLabelActive]}>{label}</Text>
    </Pressable>
  );

  return (
    <FlatList
      style={styles.screen}
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{ paddingBottom: bottomInset + 24 }}
      data={items ?? []}
      keyExtractor={(item) => item.id}
      refreshControl={
        <RefreshControl
          refreshing={refreshing}
          onRefresh={() => void load("refresh")}
          tintColor={native.secondaryLabel}
        />
      }
      onEndReachedThreshold={0.4}
      onEndReached={() => {
        if (cursor && !loading) void load("more", cursor);
      }}
      ListHeaderComponent={
        <View>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.chips}
          >
            {chip("all-agents", t`All agents`, botId === null, () => setBotId(null))}
            {(bots ?? []).map((bot) =>
              chip(bot.id, bot.name, botId === bot.id, () => setBotId(bot.id)),
            )}
          </ScrollView>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.chips}
          >
            {types.map(([value, label]) =>
              chip(value ?? "all-types", label, typeClass === value, () => setTypeClass(value)),
            )}
          </ScrollView>
          {error ? <Text style={styles.error}>{error}</Text> : null}
        </View>
      }
      ListEmptyComponent={
        items === null || loading ? (
          <View style={styles.empty}>
            <ActivityIndicator color={native.secondaryLabel} />
          </View>
        ) : (
          <View style={styles.empty}>
            <Text style={styles.emptyText}>
              {botId || typeClass || query.trim()
                ? t`No files match.`
                : t`Nothing here yet. Files your agents make for you show up here as they finish.`}
            </Text>
          </View>
        )
      }
      ListFooterComponent={
        cursor && loading ? (
          <ActivityIndicator style={styles.more} color={native.secondaryLabel} />
        ) : undefined
      }
      renderItem={({ item }) => (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={item.name}
          style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
          onPress={() =>
            router.push({ pathname: "/file-preview", params: { fileId: item.id, name: item.name } })
          }
        >
          <View style={styles.icon}>
            <NativeSymbol
              ios={
                item.typeClass === "image"
                  ? "photo"
                  : item.typeClass === "video"
                    ? "film"
                    : item.typeClass === "audio"
                      ? "waveform"
                      : "doc.text"
              }
              android={
                item.typeClass === "image"
                  ? "image-outline"
                  : item.typeClass === "video"
                    ? "film-outline"
                    : item.typeClass === "audio"
                      ? "musical-notes-outline"
                      : "document-text-outline"
              }
              size={20}
            />
          </View>
          <View style={styles.rowText}>
            <Text numberOfLines={1} style={styles.name}>
              {item.name}
            </Text>
            <Text numberOfLines={1} style={styles.detail}>
              {[
                item.botId ? botNames.get(item.botId) : undefined,
                formatFileSize(item.size, i18n.locale),
                formatActivityRelativeTime(item.createdAt),
              ]
                .filter(Boolean)
                .join(" · ")}
            </Text>
          </View>
        </Pressable>
      )}
    />
  );
}

function createStyles() {
  return StyleSheet.create({
    screen: { flex: 1, backgroundColor: native.page },
    chips: { paddingHorizontal: 16, paddingVertical: 6, gap: 8 },
    chip: {
      paddingHorizontal: 12,
      paddingVertical: 7,
      borderRadius: 16,
      backgroundColor: native.fill,
    },
    chipActive: { backgroundColor: native.label },
    chipLabel: { color: native.label, fontSize: 13, fontWeight: "600" },
    chipLabelActive: { color: native.page },
    row: {
      flexDirection: "row",
      alignItems: "center",
      gap: 12,
      paddingHorizontal: 16,
      paddingVertical: 11,
    },
    rowPressed: { backgroundColor: native.fill },
    icon: {
      width: 38,
      height: 38,
      borderRadius: 9,
      alignItems: "center",
      justifyContent: "center",
      backgroundColor: native.fill,
    },
    rowText: { flex: 1, minWidth: 0 },
    name: { color: native.label, fontSize: 16, fontWeight: "500" },
    detail: { color: native.secondaryLabel, fontSize: 13, marginTop: 2 },
    empty: { padding: 36, alignItems: "center" },
    emptyText: { color: native.secondaryLabel, fontSize: 15, textAlign: "center" },
    error: {
      color: native.secondaryLabel,
      fontSize: 14,
      paddingHorizontal: 16,
      paddingVertical: 8,
    },
    more: { paddingVertical: 16 },
  });
}
