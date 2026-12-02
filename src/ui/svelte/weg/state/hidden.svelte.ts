import { HideMode, WegAttentionReveal, WindowAttention } from "@seelen-ui/lib/types";
import { mousePos, virtualDesktops } from "./getters.svelte.ts";
import { settingsState } from "./settings.svelte.ts";
import { systemState } from "./system.svelte.ts";
import { windowsState } from "./windows.svelte.ts";
import { isThisWebviewFocused, isTouchPrimary } from "libs/ui/svelte/utils";

const isSwitchingWorkspace = $derived(virtualDesktops.value.switching);

/** a window shown on this dock asks for attention and the user wants to see it */
const isRevealedByAttention = $derived.by(() => {
  const reveal = settingsState.value.revealOnAttention;
  if (reveal === WegAttentionReveal.Never) return false;

  return windowsState.dockWindows.some((w) =>
    reveal === WegAttentionReveal.WhileFlashing
      ? w.attention === WindowAttention.Flashing
      : w.attention === WindowAttention.Highlighted
  );
});

let _hiddenByAutohide = $state(false);
let _isDraggingItem = $state(false);

export const dockShouldBeHidden = {
  get value() {
    return _hiddenByAutohide;
  },
};

export function setDockIsDraggingItem(isDragging: boolean): void {
  _isDraggingItem = isDragging;
}

export const dockIsDragging = {
  get value() {
    return _isDraggingItem;
  },
};

/**
 * The mouse is over the dock. Read from the global mouse position: the window is click-through outside of the
 * dock, so the webview can miss its own pointer events.
 */
const isDockHovered = $derived.by(() => {
  const { x, y } = mousePos.value;
  const rect = settingsState.widgetRect.webviewRect;
  const dpr = globalThis.devicePixelRatio;
  const element = document.elementFromPoint((x - rect.left) / dpr, (y - rect.top) / dpr);
  const root = document.getElementById("root");
  return !!element && !!root && root.contains(element);
});

/** when the user stopped interacting with the dock (hover, edge reveal or focus), the hide delay counts from it */
let interactionEndedAt = 0;
let wasInteracting = false;

$effect.root(() => {
  let timeout: ReturnType<typeof setTimeout> | null = null;

  $effect(() => {
    if (isSwitchingWorkspace) {
      if (timeout) {
        clearTimeout(timeout);
        timeout = null;
      }
      return;
    }

    const { delayToHide, delayToShow, hideMode, position } = settingsState;
    const isMouseOverEdge = systemState.mouseAtEdge === position;

    // The hide delay is only for the user leaving the dock (mouse or focus); a window covering it hides it right away.
    const isInteracting = isMouseOverEdge || isThisWebviewFocused.value || isDockHovered;
    if (wasInteracting && !isInteracting) {
      interactionEndedAt = Date.now();
    }
    wasInteracting = isInteracting;

    let hidden = false;
    let flush = false;

    switch (hideMode) {
      case HideMode.Never:
        hidden = false;
        flush = true;
        break;
      case HideMode.Always:
        hidden = !isTouchPrimary.value && !isInteracting;
        flush = isTouchPrimary.value;
        break;
      case HideMode.OnOverlap:
        hidden = !isTouchPrimary.value &&
          windowsState.isDockOverlapped &&
          !isInteracting;
        flush = isTouchPrimary.value;
        break;
    }

    if (_isDraggingItem) {
      hidden = false;
      flush = true;
    }

    if (hidden && isRevealedByAttention) {
      hidden = false;
    }

    if (hidden) {
      const hideDelay = Math.max(0, interactionEndedAt + delayToHide - Date.now());
      if (hideDelay === 0) {
        _hiddenByAutohide = true;
      } else {
        timeout = setTimeout(() => {
          _hiddenByAutohide = true;
        }, hideDelay);
      }
    } else {
      if (flush) {
        _hiddenByAutohide = false;
      } else {
        timeout = setTimeout(() => {
          _hiddenByAutohide = false;
        }, delayToShow);
      }
    }

    return () => {
      if (timeout) {
        clearTimeout(timeout);
        timeout = null;
      }
    };
  });
});
