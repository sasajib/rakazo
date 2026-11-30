import { useLingui } from "@lingui/react/macro";
import type { BriefBlock, DirectionChangeAction, DirectionChangeBlock } from "@rakazo/contracts";
// Fork (FORK.md 1.66, live 1130h N1): cards posted before 1.66 may hold "A: Forest Vein".
import { stripDirectionMarker } from "@rakazo/core";
import { typeScale } from "@rakazo/ui-tokens";
import { useEffect, useState } from "react";
import { Alert, StyleSheet, Text, View } from "react-native";
import { errorText } from "../../lib/api/user-error";
import { native, useMobileTokens } from "../../lib/native/native";
import { useSave } from "../../lib/query/query";
import { useThreadReadOnly } from "../../lib/thread/thread-read-only";
import { NativeActionButton } from "../native/native-action-button";

const styles = StyleSheet.create({
  actions: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  body: typeScale.secondary,
  card: { borderRadius: 18, gap: 8, maxWidth: 576, paddingHorizontal: 16, paddingVertical: 14 },
  item: { borderRadius: 12, gap: 6, paddingHorizontal: 12, paddingVertical: 10 },
  label: { ...typeScale.caption, opacity: 0.7 },
  status: { ...typeScale.secondary, opacity: 0.75 },
  title: typeScale.cardTitle,
});

/**
 * Fork (1.49): the card of a brief on the phone. The same three views as the web card:
 * the brief (taste questions with the recommended default preselected; Approve / Skip the brief),
 * the directions (Pick), and the spent budget (Continue / Stop here). To change a brief, or to
 * answer "none of these" with his own reference, he says it in the chat or on a call: the agent
 * reads the answer and settles the card.
 */
export function BriefCard({ block }: { block: BriefBlock }) {
  const { t } = useLingui();
  const readOnly = useThreadReadOnly();
  const tokens = useMobileTokens();
  const [shown, setShown] = useState<BriefBlock>(block);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  // The server's copy wins once it is decided (by voice, in the chat, on another device).
  useEffect(() => {
    setShown((current) =>
      block.status !== "pending" || current.status === "pending" ? block : current,
    );
  }, [block]);
  const act = useSave({
    save: async (
      call:
        | { kind: "decide"; decision: "approve" | "skip" }
        | { kind: "pick"; directionId: string }
        | { kind: "budget"; decision: "continue" | "stop" },
      send,
    ) => {
      if (call.kind === "decide")
        return send("briefs/decide", {
          briefId: block.briefId,
          decision: call.decision,
          via: "click",
          ...(call.decision === "approve" && Object.keys(answers).length
            ? { edit: { answers: Object.entries(answers).map(([id, answer]) => ({ id, answer })) } }
            : {}),
        });
      if (call.kind === "pick")
        return send("briefs/pick", {
          briefId: block.briefId,
          directionId: call.directionId,
          via: "click",
        });
      return send("briefs/budget", { briefId: block.briefId, decision: call.decision });
    },
    onSaved: (saved) => {
      if (saved && typeof saved === "object" && "briefId" in saved) setShown(saved as BriefBlock);
    },
    onFailed: (reason) =>
      Alert.alert(t`Could not send your decision`, errorText(reason, t`Please try again.`)),
  });
  const open = shown.status === "pending" && !readOnly;
  const title =
    shown.view === "directions"
      ? t`Directions: ${shown.title}`
      : shown.view === "budget"
        ? t`Budget spent: ${shown.title}`
        : shown.briefKind === "brand"
          ? t`Brand kit: ${shown.title}`
          : t`Brief: ${shown.title}`;
  const status: Record<BriefBlock["status"], string> = {
    pending:
      shown.view === "directions"
        ? t`Which direction? Production starts after your pick. For none of these, say what you want in the chat.`
        : shown.view === "budget"
          ? t`The budget is spent. Continue or stop?`
          : shown.builtBeforeLock
            ? t`A first version was built before you approved this brief. Take it as a draft: approve to go on from it, or say what must change in the chat.`
            : t`Nothing is built until you approve. To change it, say what to change in the chat.`,
    notice: t`For your information: the agent locked this brief and is working.`,
    approved: t`Approved and locked by you.`,
    skipped: t`You said: skip the brief, just build.`,
    changes: t`You asked for changes; a revised brief follows.`,
    picked: t`Picked. Production has started.`,
    own_reference: t`None of these: your own reference is used.`,
    continued: t`Continued with the same budget once more.`,
    stopped: t`Stopped here.`,
    replaced: t`Replaced by a newer version.`,
  };
  const text = { color: tokens.foreground };
  const muted = { color: tokens.mutedForeground };
  const points = (items: string[]) => items.map((item, i) => `${i + 1}. ${item}`).join("\n");

  return (
    <View accessibilityLabel={title} style={[styles.card, { backgroundColor: native.fill }]}>
      <Text style={[styles.title, text]}>{title}</Text>
      {shown.view === "brief" ? (
        <>
          {shown.questions.map((question) => {
            const chosen = answers[question.id] ?? question.answer ?? question.recommended;
            const options = [
              question.recommended,
              ...(question.options ?? []).filter((option) => option !== question.recommended),
            ];
            return (
              <View key={question.id} style={{ gap: 6 }}>
                <Text style={[styles.body, text]}>{question.question}</Text>
                <View style={styles.actions}>
                  {options.map((option) => (
                    <NativeActionButton
                      key={option}
                      label={option === question.recommended ? t`${option} (recommended)` : option}
                      size="compact"
                      fill={false}
                      prominence="secondary"
                      selected={chosen === option}
                      disabled={!open || act.pending}
                      onPress={() => setAnswers({ ...answers, [question.id]: option })}
                    />
                  ))}
                </View>
              </View>
            );
          })}
          {shown.goal ? <Text style={[styles.body, text]}>{shown.goal}</Text> : null}
          {shown.audience ? (
            <Text style={[styles.body, muted]}>{t`For: ${shown.audience}`}</Text>
          ) : null}
          {shown.mustHaves.length ? (
            <>
              <Text style={[styles.label, text]}>{t`Must have`}</Text>
              <Text style={[styles.body, text]}>{points(shown.mustHaves)}</Text>
            </>
          ) : null}
          {shown.mustNot.length ? (
            <>
              <Text style={[styles.label, text]}>{t`Must not`}</Text>
              <Text style={[styles.body, text]}>{points(shown.mustNot)}</Text>
            </>
          ) : null}
          {shown.acceptance.length ? (
            <>
              <Text style={[styles.label, text]}>{t`Done means`}</Text>
              <Text style={[styles.body, text]}>
                {shown.acceptance
                  .map((point, i) => {
                    const result = shown.results?.find((entry) => entry.point === i + 1);
                    const mark = result ? (result.met ? " ✓" : ` ✗ ${result.note ?? ""}`) : "";
                    return `${i + 1}. ${point}${mark}`;
                  })
                  .join("\n")}
              </Text>
            </>
          ) : null}
          {shown.reliesOn?.length ? (
            <Text style={[styles.body, muted]}>
              {t`Already decided: ${shown.reliesOn.map((item) => item.title).join(" · ")}`}
            </Text>
          ) : null}
        </>
      ) : null}
      {shown.view === "directions"
        ? (shown.directions ?? []).map((direction) => (
            <View key={direction.id} style={[styles.item, { backgroundColor: native.fillPressed }]}>
              <Text style={[styles.body, text, { fontWeight: "600" }]}>
                {direction.letter}. {stripDirectionMarker(direction.title, direction.letter)}
                {shown.recommendedDirection === direction.id ? ` (${t`recommended`})` : ""}
                {shown.pickedDirection === direction.id ? " ✓" : ""}
              </Text>
              <Text style={[styles.body, text]}>{direction.summary}</Text>
              {direction.differs ? (
                <Text style={[styles.label, text]}>{direction.differs}</Text>
              ) : null}
              {open ? (
                <View style={styles.actions}>
                  <NativeActionButton
                    label={t`Pick ${direction.letter}`}
                    size="compact"
                    fill={false}
                    disabled={act.pending}
                    onPress={() => act.run({ kind: "pick", directionId: direction.id })}
                  />
                </View>
              ) : null}
            </View>
          ))
        : null}
      {shown.view === "budget" && shown.spent ? (
        <Text style={[styles.body, text]}>
          {t`Spent so far: ${shown.spent.runs} runs, ${Math.round(shown.spent.minutes)} minutes`}
        </Text>
      ) : null}
      <Text style={[styles.status, text]}>{status[shown.status]}</Text>
      {open && shown.view === "brief" ? (
        <View style={styles.actions}>
          <NativeActionButton
            label={t`Approve`}
            fill={false}
            disabled={act.pending}
            onPress={() => act.run({ kind: "decide", decision: "approve" })}
          />
          <NativeActionButton
            label={t`Skip the brief, just build`}
            prominence="secondary"
            disabled={act.pending}
            onPress={() => act.run({ kind: "decide", decision: "skip" })}
          />
        </View>
      ) : null}
      {open && shown.view === "budget" ? (
        <View style={styles.actions}>
          <NativeActionButton
            label={t`Stop here`}
            fill={false}
            disabled={act.pending}
            onPress={() => act.run({ kind: "budget", decision: "stop" })}
          />
          <NativeActionButton
            label={t`Continue (same budget again)`}
            prominence="secondary"
            disabled={act.pending}
            onPress={() => act.run({ kind: "budget", decision: "continue" })}
          />
        </View>
      ) : null}
    </View>
  );
}

const ACTIONS: DirectionChangeAction[] = ["adapt", "continue", "drop"];

/**
 * Fork (1.49): the one card a change of direction raises, on the phone: what was recorded and the
 * open work it affects, each with the recommended action preselected. Nothing is cancelled until
 * he applies it; "Not a change of direction" puts the earlier decision back.
 */
export function DirectionChangeCard({ block }: { block: DirectionChangeBlock }) {
  const { t } = useLingui();
  const readOnly = useThreadReadOnly();
  const tokens = useMobileTokens();
  const [shown, setShown] = useState<DirectionChangeBlock>(block);
  const [chosen, setChosen] = useState<Record<string, DirectionChangeAction>>({});
  useEffect(() => {
    setShown((current) =>
      block.status !== "pending" || current.status === "pending" ? block : current,
    );
  }, [block]);
  const act = useSave({
    save: async (undo: boolean, send) =>
      send("briefs/decideDirectionChange", {
        changeId: block.changeId,
        ...(undo
          ? { undo: true }
          : {
              actions: shown.items.map((item) => ({
                itemId: item.id,
                action: chosen[item.id] ?? item.recommended,
              })),
            }),
      }),
    onSaved: (saved) => {
      if (saved && typeof saved === "object" && "changeId" in saved)
        setShown(saved as DirectionChangeBlock);
    },
    onFailed: (reason) =>
      Alert.alert(t`Could not send your decision`, errorText(reason, t`Please try again.`)),
  });
  const open = shown.status === "pending" && !readOnly;
  const label: Record<DirectionChangeAction, string> = {
    adapt: t`Adapt`,
    continue: t`Continue unchanged`,
    drop: t`Drop`,
  };
  const text = { color: tokens.foreground };

  return (
    <View
      accessibilityLabel={t`Direction changed`}
      style={[styles.card, { backgroundColor: native.fill }]}
    >
      <Text style={[styles.title, text]}>{t`Direction changed`}</Text>
      <Text style={[styles.body, text]}>{shown.statement}</Text>
      {shown.previous ? (
        <Text style={[styles.status, text]}>{t`Replaces: ${shown.previous}`}</Text>
      ) : null}
      {shown.items.map((item) => {
        const action = item.action ?? chosen[item.id] ?? item.recommended;
        return (
          <View key={item.id} style={[styles.item, { backgroundColor: native.fillPressed }]}>
            <Text style={[styles.body, text, { fontWeight: "600" }]}>
              {item.title}
              {item.agent ? ` · ${item.agent}` : ""}
            </Text>
            {item.reason ? <Text style={[styles.label, text]}>{item.reason}</Text> : null}
            <View style={styles.actions}>
              {ACTIONS.map((option) => (
                <NativeActionButton
                  key={option}
                  label={
                    option === item.recommended ? t`${label[option]} (recommended)` : label[option]
                  }
                  size="compact"
                  fill={false}
                  prominence="secondary"
                  selected={action === option}
                  disabled={!open || act.pending}
                  onPress={() => setChosen({ ...chosen, [item.id]: option })}
                />
              ))}
            </View>
          </View>
        );
      })}
      <Text style={[styles.status, text]}>
        {shown.status === "pending"
          ? t`Until you apply this, only the expensive and outward steps of the listed work wait. Nothing is cancelled.`
          : shown.status === "undone"
            ? t`Not a change of direction: the earlier decision is back.`
            : shown.items.length
              ? t`Applied.`
              : t`Recorded. No open work was found that it affects.`}
      </Text>
      {shown.status !== "undone" && !readOnly ? (
        <View style={styles.actions}>
          {open ? (
            <NativeActionButton
              label={t`Apply`}
              fill={false}
              disabled={act.pending}
              onPress={() => act.run(false)}
            />
          ) : null}
          <NativeActionButton
            label={t`Not a change of direction`}
            prominence="secondary"
            disabled={act.pending}
            onPress={() => act.run(true)}
          />
        </View>
      ) : null}
    </View>
  );
}
