import { useRef, useSyncExternalStore } from "react";
import { createBotSessionFoldController, type BotSessionSnapshot } from "../lib/bot-session-fold";

export type BotSessionFoldController = ReturnType<typeof createBotSessionFoldController>;

export type UseBotSessionFoldResult = Omit<BotSessionFoldController, "getSnapshot" | "subscribe"> & {
  snapshot: BotSessionSnapshot;
};

/** React subscription wrapper over the referentially cached MSP SessionFold controller. */
export function useBotSessionFold(): UseBotSessionFoldResult {
  const controllerRef = useRef<BotSessionFoldController | null>(null);
  if (!controllerRef.current) controllerRef.current = createBotSessionFoldController();
  const controller = controllerRef.current;
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);

  return {
    snapshot,
    getDelta: controller.getDelta,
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
