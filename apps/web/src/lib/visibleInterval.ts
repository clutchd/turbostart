export interface VisibleIntervalDocument {
  readonly hidden: boolean;
  addEventListener(type: "visibilitychange", listener: () => void): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
}

export interface VisibleIntervalScheduler {
  readonly setInterval: (handler: () => void, intervalMs: number) => number;
  readonly clearInterval: (id: number) => void;
}

export interface VisibleIntervalOptions {
  readonly document?: VisibleIntervalDocument;
  readonly scheduler?: VisibleIntervalScheduler;
}

export function startVisibleInterval(
  callback: () => void,
  intervalMs: number,
  options?: VisibleIntervalOptions,
): () => void {
  const doc: VisibleIntervalDocument = options?.document ?? document;
  const scheduler: VisibleIntervalScheduler = options?.scheduler ?? {
    setInterval: (handler, ms) => window.setInterval(handler, ms),
    clearInterval: (id) => window.clearInterval(id),
  };

  const runIfVisible = () => {
    if (doc.hidden) return;
    callback();
  };

  const id = scheduler.setInterval(runIfVisible, intervalMs);
  doc.addEventListener("visibilitychange", runIfVisible);

  return () => {
    scheduler.clearInterval(id);
    doc.removeEventListener("visibilitychange", runIfVisible);
  };
}
