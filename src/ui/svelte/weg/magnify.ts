import type { Attachment } from "svelte/attachments";
import { SeelenEvent, subscribe } from "@seelen-ui/lib";
import { isTouchPrimary } from "libs/ui/svelte/utils";
import { dockIsDragging } from "./state/hidden.svelte.ts";
import { computeMagnification, type MagnifyItem } from "./state/magnification.ts";
import { isHorizontalDock, settingsState } from "./state/settings.svelte.ts";

/** enter/leave easing only, while the mouse moves over the dock the items follow it with no transition */
const EASE_MS = 150;

/**
 * macOS Dock like magnification. Attach it to the `.taskbar` element.
 *
 * It only writes CSS variables (`--weg-magnify-scale` and `--weg-magnify-shift` on every
 * `.weg-item-drag-container`, `--weg-magnify-spread` on the taskbar), the transforms live in `global.css`.
 * The item positions are measured from the layout (offset*, which ignore transforms) and cached,
 * so the magnified items never feed back into the computation.
 */
export const magnifyDock: Attachment<HTMLElement> = (taskbar) => {
  if (!settingsState.magnification || isTouchPrimary.value || dockIsDragging.value) return;

  const { size, spaceBetweenItems } = settingsState.value;
  const maxScale = Math.min(2, Math.max(1, settingsState.magnificationScale || 1));
  const horizontal = isHorizontalDock();
  const radius = 3 * (size + spaceBetweenItems);
  const container = taskbar.querySelector<HTMLElement>(".weg-items-container");
  const itemsStrip = taskbar.querySelector<HTMLElement>(".weg-items");
  if (maxScale <= 1 || !container || !itemsStrip) return;

  // the margin around the bar is part of #root, so the effect also works at the very edge of the screen
  const root = taskbar.parentElement ?? taskbar;

  taskbar.style.setProperty("--weg-magnify-reach", `${(maxScale - 1) * size}px`);

  let els: HTMLElement[] = [];
  let base: MagnifyItem[] = [];
  let dirty = true;
  let overflowing = false;
  let cursor: number | null = null;
  let frame = 0;
  let easeTimer: ReturnType<typeof setTimeout> | undefined;
  let leaveTimer: ReturnType<typeof setTimeout> | undefined;

  const resizeObserver = new ResizeObserver(() => (dirty = true));
  const observed = new Set<Element>();

  function syncObserved() {
    const current = new Set<Element>([itemsStrip!, ...els]);
    for (const el of observed) {
      if (!current.has(el)) {
        resizeObserver.unobserve(el);
        observed.delete(el);
      }
    }
    for (const el of current) {
      if (!observed.has(el)) {
        resizeObserver.observe(el);
        observed.add(el);
      }
    }
  }

  const mutationObserver = new MutationObserver(() => {
    dirty = true;
    els = Array.from(container!.querySelectorAll<HTMLElement>(".weg-item-drag-container"));
    syncObserved();
  });

  /** Layout measures relative to the center of the bar, which doesn't move when the bar grows symmetrically. */
  function measure() {
    dirty = false;
    els = Array.from(container!.querySelectorAll<HTMLElement>(".weg-item-drag-container"));
    syncObserved();

    const style = getComputedStyle(container!);
    const clientSize = horizontal ? container!.clientWidth : container!.clientHeight;
    const padding = horizontal
      ? parseFloat(style.paddingLeft) + parseFloat(style.paddingRight)
      : parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
    const contentSize = horizontal ? itemsStrip!.offsetWidth : itemsStrip!.offsetHeight;
    // shortcut: a dock that needs scrolling doesn't magnify (the overflow can't be visible then), revisit with a scroll aware frame
    overflowing = contentSize > clientSize - padding + 1;

    base = els.map((el) => ({
      center: (horizontal ? el.offsetLeft + el.offsetWidth / 2 : el.offsetTop + el.offsetHeight / 2) - clientSize / 2,
      size: horizontal ? el.offsetWidth : el.offsetHeight,
      fixed: el.querySelector(".weg-separator") !== null,
    }));
  }

  function apply(scales: number[], shifts: number[], spread: number) {
    els.forEach((el, i) => {
      el.style.setProperty("--weg-magnify-scale", (scales[i] ?? 1).toFixed(4));
      el.style.setProperty("--weg-magnify-shift", `${(shifts[i] ?? 0).toFixed(2)}px`);
    });
    // only a bar that fits its content can grow around it, the full width one already has room
    const grows = taskbar.dataset.size === "min-content";
    taskbar.style.setProperty("--weg-magnify-spread", grows ? `${spread.toFixed(2)}px` : "0px");
  }

  function update() {
    frame = 0;
    if (cursor === null) return;
    if (dirty) measure();
    if (overflowing) return leave(true);

    const rect = container!.getBoundingClientRect();
    const center = horizontal ? rect.left + rect.width / 2 : rect.top + rect.height / 2;
    const { scales, shifts, spread } = computeMagnification(base, cursor - center, maxScale, radius);
    apply(scales, shifts, spread);
  }

  function schedule() {
    if (!frame) frame = requestAnimationFrame(update);
  }

  function ease(until: "timeout" | "reset") {
    taskbar.dataset.magnifyEasing = "";
    clearTimeout(easeTimer);
    if (until === "timeout") {
      easeTimer = setTimeout(() => delete taskbar.dataset.magnifyEasing, EASE_MS);
    }
  }

  function reset() {
    clearTimeout(easeTimer);
    clearTimeout(leaveTimer);
    delete taskbar.dataset.magnifying;
    delete taskbar.dataset.magnifyEasing;
    taskbar.style.removeProperty("--weg-magnify-spread");
    for (const el of els) {
      el.style.removeProperty("--weg-magnify-scale");
      el.style.removeProperty("--weg-magnify-shift");
    }
  }

  function enter(e: PointerEvent) {
    if (e.pointerType === "touch") return;
    clearTimeout(leaveTimer);
    if (dirty || e.type === "pointerenter") measure();
    if (overflowing) return;
    cursor = horizontal ? e.clientX : e.clientY;
    taskbar.dataset.magnifying = "";
    ease("timeout");
    schedule();
  }

  function move(e: PointerEvent) {
    if (e.pointerType === "touch") return;
    if (!taskbar.hasAttribute("data-magnifying")) return enter(e);
    cursor = horizontal ? e.clientX : e.clientY;
    schedule();
  }

  function leave(immediately = false) {
    cursor = null;
    cancelAnimationFrame(frame);
    frame = 0;
    if (!taskbar.hasAttribute("data-magnifying")) return;
    if (immediately) return reset();

    apply(base.map(() => 1), base.map(() => 0), 0);
    ease("reset");
    clearTimeout(leaveTimer);
    leaveTimer = setTimeout(reset, EASE_MS + 30);
  }

  const onLeave = () => leave();
  root.addEventListener("pointerenter", enter);
  root.addEventListener("pointermove", move);
  root.addEventListener("pointerleave", onLeave);
  root.addEventListener("pointercancel", onLeave);
  // the window is click-through outside of the dock, the leave event can be missed
  globalThis.addEventListener("blur", onLeave);
  mutationObserver.observe(itemsStrip, { childList: true, subtree: true });

  // Once the cursor leaves the dock the layered hitbox makes the window click-through, so the webview may never
  // get pointerleave. The global mouse position (same source as the hitbox) catches that case.
  let disposed = false;
  let unsubscribeMouse: (() => void) | null = null;
  subscribe(SeelenEvent.GlobalMouseMove, ({ payload: [x, y] }) => {
    if (!taskbar.hasAttribute("data-magnifying")) return;
    const r = settingsState.widgetRect.webviewRect;
    const dpr = globalThis.devicePixelRatio;
    const el = document.elementFromPoint((x - r.left) / dpr, (y - r.top) / dpr);
    if (!el || !root.contains(el)) leave();
  }).then((unsubscribe) => {
    if (disposed) unsubscribe();
    else unsubscribeMouse = unsubscribe;
  });

  return () => {
    disposed = true;
    unsubscribeMouse?.();
    root.removeEventListener("pointerenter", enter);
    root.removeEventListener("pointermove", move);
    root.removeEventListener("pointerleave", onLeave);
    root.removeEventListener("pointercancel", onLeave);
    globalThis.removeEventListener("blur", onLeave);
    mutationObserver.disconnect();
    resizeObserver.disconnect();
    cancelAnimationFrame(frame);
    reset();
  };
};
