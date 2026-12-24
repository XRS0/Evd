export type TvMode = "inline" | "waiting" | "playing";

// Receiver commands arrive before navigation. Only consume the exact launch
// on /player. Episode changes have a fresh playback ID but no launch request.
export function tvTransition(mode: TvMode, available: boolean, pathname: string, pending: string, playback?: string) {
  if (!available) return "exit";
  const page = pathname.replace(/\/+$/, "");
  if (page === "/player" && pending && pending === playback) return "open";
  if (mode === "waiting" && page !== "/settings") return "exit";
  if (mode === "playing" && (page !== "/player" || !playback)) return "exit";
  return "stay";
}
