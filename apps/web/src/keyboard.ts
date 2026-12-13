export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target instanceof HTMLInputElement && target.type === "range") return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

export function flashPressed(element: HTMLElement | null): void {
  if (!element) return;
  element.dataset.pressed = "true";
  window.setTimeout(() => {
    delete element.dataset.pressed;
  }, 150);
}

export function readEmailCode(input: HTMLInputElement): string {
  const digits = input.value.replace(/\D/g, "").slice(0, 6);
  if (digits.length === 6 && window.matchMedia("(pointer: coarse)").matches) {
    input.blur();
  }
  return digits;
}
