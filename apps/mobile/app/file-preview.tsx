import { useLingui } from "@lingui/react/macro";
import { File, Paths } from "expo-file-system";
import { useLocalSearchParams, useNavigation } from "expo-router";
import { useCallback, useLayoutEffect, useMemo, useState } from "react";
import { ActivityIndicator, Alert, Linking, Pressable, StyleSheet, Text, View } from "react-native";
import { WebView } from "react-native-webview";
import { NativeSymbol } from "../components/native/native-symbol";
import { currentApiBase } from "../lib/api/api";
import { serverHeadersForUrl } from "../lib/api/server-headers";
import { errorText } from "../lib/api/user-error";
import { downloadArtifactToDevice } from "../lib/artifacts/artifact-download";
import { shareLocalFile } from "../lib/artifacts/artifact-open";
import { absoluteFileUrl, isFileRouteUrl, openLibraryFile } from "../lib/files/files";
import { native, useThemedStyles } from "../lib/native/native";
import { useScreenQuery } from "../lib/query/screen-query";

/**
 * Fork (FORK.md 1.47): one file, shown by the server's preview page.
 *
 * The WebView holds nothing of the app: no shared cookies, no storage, no file access, and it may
 * only load the signed file routes of the server it opened; the link is the only credential and
 * it expires. Whatever the file contains runs, if at all, inside that page's own sandbox.
 */
export default function FilePreviewScreen() {
  const { fileId, name: givenName } = useLocalSearchParams<{ fileId: string; name?: string }>();
  const navigation = useNavigation();
  const { t } = useLingui();
  const styles = useThemedStyles(createStyles);
  const [busy, setBusy] = useState<"share" | "save" | null>(null);
  // Links expire, so they are read when the screen opens and not when it regains focus.
  const opened = useScreenQuery(
    {
      queryKey: ["files/get", fileId],
      queryFn: () => openLibraryFile(fileId),
      gcTime: 0,
    },
    { onFocus: false, onForeground: false },
  );
  const apiBase = currentApiBase();
  const file = opened.data?.file;
  const links = opened.data?.links;
  const name = file?.name ?? givenName ?? t`File`;
  const viewUrl = useMemo(
    () => (links ? absoluteFileUrl(apiBase, links.viewUrl) : null),
    [apiBase, links],
  );

  /** The file itself on this phone, fetched through its signed download link. */
  const fetchLocal = useCallback(async () => {
    if (!links || !file) throw new Error(t`The file is not ready yet.`);
    const url = absoluteFileUrl(apiBase, links.downloadUrl);
    const target = new File(Paths.cache, `file-preview-${file.id}`);
    if (target.exists) target.delete();
    const saved = await File.downloadFileAsync(url, target, {
      headers: serverHeadersForUrl(url, apiBase),
    });
    return saved.uri;
  }, [apiBase, file, links, t]);

  const run = useCallback(
    async (kind: "share" | "save") => {
      if (busy || !file) return;
      setBusy(kind);
      try {
        const uri = await fetchLocal();
        if (kind === "share") await shareLocalFile(uri, file.mimeType, file.name);
        else {
          const outcome = await downloadArtifactToDevice(uri, file.mimeType, file.name);
          if (outcome === "saved") Alert.alert(t`Saved`, t`${file.name} is in your photo library.`);
        }
      } catch (error) {
        Alert.alert(t`Could not get the file`, errorText(error, t`Try again.`));
      } finally {
        setBusy(null);
      }
    },
    [busy, fetchLocal, file, t],
  );

  useLayoutEffect(() => {
    navigation.setOptions({
      title: name,
      headerRight: () =>
        file ? (
          <View style={styles.actions}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t`Share ${name}`}
              disabled={busy !== null}
              hitSlop={8}
              onPress={() => void run("share")}
            >
              {busy === "share" ? (
                <ActivityIndicator color={native.secondaryLabel} />
              ) : (
                <NativeSymbol ios="square.and.arrow.up" android="share-social-outline" size={21} />
              )}
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t`Download ${name}`}
              disabled={busy !== null}
              hitSlop={8}
              onPress={() => void run("save")}
            >
              {busy === "save" ? (
                <ActivityIndicator color={native.secondaryLabel} />
              ) : (
                <NativeSymbol ios="arrow.down.circle" android="download-outline" size={22} />
              )}
            </Pressable>
          </View>
        ) : null,
    });
  }, [busy, file, name, navigation, run, styles.actions, t]);

  if (opened.error) {
    return (
      <View style={styles.centered}>
        <Text style={styles.message}>{errorText(opened.error, t`Could not open this file.`)}</Text>
      </View>
    );
  }
  if (!viewUrl) {
    return (
      <View style={styles.centered}>
        <ActivityIndicator color={native.secondaryLabel} />
      </View>
    );
  }
  return (
    <View style={styles.screen}>
      <WebView
        source={{ uri: viewUrl, headers: serverHeadersForUrl(viewUrl, apiBase) }}
        style={styles.screen}
        originWhitelist={["https://*", "http://*"]}
        javaScriptEnabled
        domStorageEnabled={false}
        allowFileAccess={false}
        allowFileAccessFromFileURLs={false}
        allowUniversalAccessFromFileURLs={false}
        setSupportMultipleWindows={false}
        allowsLinkPreview={false}
        thirdPartyCookiesEnabled={false}
        sharedCookiesEnabled={false}
        incognito
        mixedContentMode="never"
        cacheEnabled={false}
        allowsInlineMediaPlayback
        mediaPlaybackRequiresUserAction
        startInLoadingState
        renderLoading={() => (
          <View style={styles.loading}>
            <ActivityIndicator color={native.secondaryLabel} />
          </View>
        )}
        onShouldStartLoadWithRequest={(request) => {
          if (isFileRouteUrl(request.url, viewUrl)) return true;
          // A link inside a document leaves the app; the preview itself never navigates away.
          if (/^https?:\/\//i.test(request.url)) void Linking.openURL(request.url);
          return false;
        }}
      />
    </View>
  );
}

function createStyles() {
  return StyleSheet.create({
    screen: { flex: 1, backgroundColor: native.page },
    centered: {
      flex: 1,
      alignItems: "center",
      justifyContent: "center",
      padding: 24,
      backgroundColor: native.page,
    },
    loading: {
      position: "absolute",
      top: 0,
      right: 0,
      bottom: 0,
      left: 0,
      alignItems: "center",
      justifyContent: "center",
    },
    message: { color: native.secondaryLabel, fontSize: 15, textAlign: "center" },
    actions: { flexDirection: "row", alignItems: "center", gap: 18 },
  });
}
