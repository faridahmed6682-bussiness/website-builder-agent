// R2 S05 M-B — shared keyboard handling for the portaled header modals
// (Deploy / GitHub connect / Firebase connect / PWA install guide) and
// the Settings / Firebase / GitHub-sync dialogs.
//
// Before this hook, no dialog in src handled Escape, none moved focus
// into the dialog on open, and focus stayed on the trigger button —
// which, on a phone, lives inside the More menu that closes
// (display: none) the moment the dialog opens, stranding keyboard
// focus on a hidden element.
//
// The hook:
//   * moves focus into the dialog on open (the element marked
//     data-modal-autofocus, else the first focusable control, else the
//     dialog itself),
//   * closes on Escape (document-level listener, so it works even when
//     focus is outside the dialog),
//   * traps Tab / Shift+Tab inside the dialog (R3 S05 F1) — the same
//     wrap pattern the generated-image lightbox already uses
//     (src/lib/mediaTemplate.ts:183-190),
//   * returns focus on close to the trigger that opened it — or, when
//     that trigger is hidden by then (the closed More menu), to the
//     fallback control(s) when given.
//
// R3 S05 F6 — one Escape closes only the TOPMOST modal: every open
// modal registers in a module-level stack, and only the topmost entry
// acts on Escape. That also keeps the find bar alive: with the trap,
// focus can never sit in the find input while a modal is open, so the
// find input's own (root-level, runs-before-document) Escape handler
// never sees the same keypress — and even if two modals stack, the
// lower one stays open.
//
// Usage: const { dialogRef, triggerRef } = useModalKeyboard(open, onClose, { fallbackFocusSelector });
// Attach dialogRef to the dialog container, triggerRef to the button
// that opens it, and mark the dialog's close button data-modal-autofocus.
import { useEffect, useRef } from 'react';
import type { RefObject } from 'react';

export interface ModalKeyboardOptions {
  /** Selector(s) for a visible control to focus when the trigger is
   * hidden at close time (e.g. the phone More-menu button, when the
   * trigger lives inside the now-closed menu; or the header Settings
   * button, when the dialog was chained open from inside Settings and
   * its row button unmounted with Settings). Tried in order; the first
   * selector that resolves to a laid-out element wins. A single string
   * is still accepted. */
  fallbackFocusSelector?: string | string[];
}

/** Focusable controls inside a dialog, in DOM order. Disabled controls
 * and `tabindex="-1"` elements are excluded — they can never receive
 * Tab focus, so including them would break the wrap. Hidden elements
 * (no layout boxes, e.g. `display: none` inside a closed menu) are
 * excluded too. */
export const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function collectFocusable(dialog: HTMLElement): HTMLElement[] {
  return [...dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)]
    .filter((el) => el.getClientRects().length > 0);
}

/**
 * Pure Tab-wrap decision for the focus trap: given the dialog's
 * focusable elements (DOM order), the element that currently has
 * focus, and the Shift state, return the element Tab should move to —
 * or null when Tab should proceed normally (focus is mid-list).
 *
 *   * Tab on the last element wraps to the first; Shift+Tab on the
 *     first wraps to the last (the lightbox pattern).
 *   * Focus outside the list (e.g. on the dialog container itself,
 *     `tabIndex={-1}`) wraps to the first on Tab / last on Shift+Tab,
 *     so focus can never leave the dialog.
 *   * An empty list returns null and the caller prevents the default,
 *     so Tab does nothing instead of escaping.
 */
export function resolveTrapTarget(
  focusables: HTMLElement[],
  active: Element | null,
  shiftKey: boolean,
): HTMLElement | null {
  if (focusables.length === 0) return null;
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  if (shiftKey) {
    if (active === first || !focusables.includes(active as HTMLElement)) return last;
    return null;
  }
  if (active === last || !focusables.includes(active as HTMLElement)) return first;
  return null;
}

// Stack of currently open modals, bottom → top. Only the topmost entry
// may act on Escape (R3 S05 F6) or trap Tab (R4 S05 M1).
interface OpenModalEntry {
  close: () => void;
  /** The dialog element, so a closing top modal can hand focus into
   * the modal beneath it (R2-P3-S27-L1). */
  dialog: HTMLElement | null;
}
const openModals: OpenModalEntry[] = [];

/** Move focus into a dialog: its marked autofocus element when
 * enabled/laid out, else its first focusable control, else the
 * dialog itself. Shared by open and by stacked-close hand-off. */
export function focusIntoDialog(dialog: HTMLElement): void {
  const marked = dialog.querySelector<HTMLElement>('[data-modal-autofocus]');
  const target =
    marked && !marked.hasAttribute('disabled') && marked.getClientRects().length > 0
      ? marked
      : collectFocusable(dialog)[0];
  (target ?? dialog).focus();
}

/** R2-P3-S27-L1: what closing a modal does with focus.
 * - 'focus-remaining': the TOP modal closed over a still-open lower
 *   one — focus must move INTO that modal, not strand on <body>.
 * - 'suppress': a lower modal closed under a top one — never steal
 *   focus from behind the top dialog (R2-P2-S27-L9).
 * - 'return-trigger': no modal remains — the normal focus return. */
export function resolveModalCloseFocusAction(
  wasTopmost: boolean,
  remainingModals: number,
): 'focus-remaining' | 'suppress' | 'return-trigger' {
  if (remainingModals <= 0) return 'return-trigger';
  return wasTopmost ? 'focus-remaining' : 'suppress';
}

export function useModalKeyboard(
  open: boolean,
  onClose: () => void,
  options?: ModalKeyboardOptions,
): {
  dialogRef: RefObject<HTMLDivElement | null>;
  triggerRef: RefObject<HTMLButtonElement | null>;
} {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const triggerAtOpenRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  const fallbackSelectorRef = useRef(options?.fallbackFocusSelector);

  useEffect(() => {
    onCloseRef.current = onClose;
    fallbackSelectorRef.current = options?.fallbackFocusSelector;
  });

  useEffect(() => {
    if (!open) return;
    // The trigger is whatever had focus when the dialog opened (the
    // trigger button, when the click/keyboard activation focused it);
    // triggerRef wins when it was attached to the opening button —
    // Safari does not focus buttons on mouse click, so the ref is the
    // reliable capture there.
    triggerAtOpenRef.current = triggerRef.current ?? (document.activeElement as HTMLElement | null);
    const dialog = dialogRef.current;
    // Reuse collectFocusable for the fallback so a disabled (or
    // hidden) first control is never picked — focusing a disabled
    // control is a no-op and would leave focus outside the dialog.
    // The marked autofocus element is used only when it is enabled
    // and laid out (R2-P1-S27-L4: AskQuestionModal's Skip button is
    // marked but disabled while submitting); otherwise fall back to
    // the first focusable control.
    if (dialog) focusIntoDialog(dialog);
    // R3 S05 F6: register in the open-modal stack so Escape closes only
    // the topmost dialog when several are open at once.
    const entry: OpenModalEntry = { close: () => { onCloseRef.current(); }, dialog };
    openModals.push(entry);
    const onKeyDown = (e: KeyboardEvent) => {
      // R2-P2-S27-L9: Escape/Tab during IME composition belongs to the
      // composition (e.g. cancelling a Bengali candidate), not the
      // dialog — closing the whole dialog on it loses the form.
      if (e.isComposing) return;
      // R3 S05 F1: focus trap — Tab / Shift+Tab cycles within the dialog
      // instead of escaping into the page behind the backdrop.
      // R4 S05 M1: the R3 S05 F6 topmost-only guard was Escape-only, so
      // every stacked modal's Tab listener ran, bottom-first — a Tab
      // press inside the top dialog jumped to its first element instead
      // of advancing. Only the topmost modal traps Tab now, mirroring
      // the Escape branch below.
      if (e.key === 'Tab') {
        if (openModals[openModals.length - 1] !== entry) return;
        const dlg = dialogRef.current;
        if (!dlg) return;
        const focusables = collectFocusable(dlg);
        if (focusables.length === 0) {
          // Nowhere to go inside the dialog — hold focus here rather
          // than letting Tab escape behind the backdrop.
          e.preventDefault();
          return;
        }
        const target = resolveTrapTarget(focusables, document.activeElement, e.shiftKey);
        if (target) {
          e.preventDefault();
          target.focus();
        }
        return;
      }
      if (e.key === 'Escape') {
        // R3 S05 F6: only the topmost open modal closes. A lower modal's
        // listener fires first (registration order) and must stay silent;
        // stopImmediatePropagation keeps any later document-level
        // listener from seeing the same Escape after the topmost closes.
        if (openModals[openModals.length - 1] !== entry) return;
        e.stopPropagation();
        e.stopImmediatePropagation();
        onCloseRef.current();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      const idx = openModals.indexOf(entry);
      const wasTopmost = idx >= 0 && idx === openModals.length - 1;
      if (idx >= 0) openModals.splice(idx, 1);
      // R2-P2-S27-L9 + R2-P3-S27-L1: a LOWER modal closing under a
      // top modal must not steal focus; but the TOP modal closing
      // over a remaining lower one must hand focus INTO that modal
      // instead of stranding it on <body> outside the dialog.
      const closeAction = resolveModalCloseFocusAction(wasTopmost, openModals.length);
      if (closeAction === 'suppress') return;
      if (closeAction === 'focus-remaining') {
        const remaining = openModals[openModals.length - 1];
        if (remaining?.dialog && document.contains(remaining.dialog)) {
          focusIntoDialog(remaining.dialog);
        }
        return;
      }
      // Focus return: the trigger may be hidden by now (the phone More
      // menu closes when the dialog opens), so only focus it when it is
      // still laid out; otherwise fall back to the given control(s).
      // R3 S05 F3: a trigger of <body> means the real trigger unmounted
      // in the same commit the dialog opened (Settings-chained open) —
      // focusing body is a no-op, so it must fall through to the
      // fallback selector instead of "succeeding" here.
      const trigger = triggerAtOpenRef.current;
      if (
        trigger
        && trigger !== document.body
        && trigger !== document.documentElement
        && document.contains(trigger)
        && trigger.getClientRects().length > 0
      ) {
        trigger.focus();
        return;
      }
      const raw = fallbackSelectorRef.current;
      const selectors = raw === undefined ? [] : Array.isArray(raw) ? raw : [raw];
      for (const selector of selectors) {
        const fallback = document.querySelector<HTMLElement>(selector);
        if (fallback && fallback.getClientRects().length > 0) {
          fallback.focus();
          return;
        }
      }
    };
  }, [open ]);

  return { dialogRef, triggerRef };
}
