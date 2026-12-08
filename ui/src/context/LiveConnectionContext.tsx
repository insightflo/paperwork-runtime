import { createContext, useContext } from "react";

export type LiveConnectionState = "connected" | "reconnecting" | "offline";

export const LiveConnectionContext = createContext<LiveConnectionState>("connected");

export function useLiveConnectionState(): LiveConnectionState {
  return useContext(LiveConnectionContext);
}
