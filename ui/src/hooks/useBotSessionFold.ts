import { useRef, useSyncExternalStore } from "react";
import {
  createBotSessionFoldController,
  type BotSessionSnapshot,
  type SchemaDriftKind,
  type SchemaInfo,
  type SessionFrame,
  type SessionItem,
} from "../lib/bot-session-fold";

export interface UseBotSessionFoldResult {
  snapshot: BotSessionSnapshot;
  dispatchFrame: (frame: SessionFrame) => void;
  dispatchRawFrame: (raw: unknown) => boolean;
  seedItems: (items: SessionItem[]) => void;
  applySchemaInfo: (served: SchemaInfo, pinned: SchemaInfo) => SchemaDriftKind;
  enqueueCommand: (draft: string, commandId?: string) => ReturnType<ReturnType<typeof createBotSessionFoldController>["enqueueCommand"]>;
  recordCommandError: (commandId: string, rpcCode: number) => { restoreDraft: string | null };
  observeUserMessage: (commandId: string) => boolean;
  markProcessExited: () => void;
  markStreamEof: () => void;
  reset: () => void;
}

/** React subscription wrapper over the referentially cached MSP SessionFold controller. */
export function useBotSessionFold(): UseBotSessionFoldResult {
  const controllerRef = useRef<ReturnType<typeof createBotSessionFoldController> | null>(null);
  if (!controllerRef.current) controllerRef.current = createBotSessionFoldController();
  const controller = controllerRef.current;
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);

  return {
    snapshot,
    dispatchFrame: controller.dispatchFrame,
    dispatchRawFrame: controller.dispatchRawFrame,
    seedItems: controller.seedItems,
    applySchemaInfo: controller.applySchemaInfo,
    enqueueCommand: controller.enqueueCommand,
    recordCommandError: controller.recordCommandError,
    observeUserMessage: controller.observeUserMessage,
    markProcessExited: controller.markProcessExited,
    markStreamEof: controller.markStreamEof,
    reset: controller.reset,
  };
}
