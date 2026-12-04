export interface EffortNotch { value: string; label: string; isDefault: boolean }

/**
 * The notches of the effort slider. A known model's scale is exactly its efforts; a stored effort it does not take is
 * returned as `unsupported` (shown as a warning, not a notch) and the thumb sits on the default. An unknown model
 * offers every effort seen, plus its default and the stored one. Without a known default a leading "Default" notch
 * clears the override. Returns null when there is nothing to choose.
 */
export function effortNotches(efforts: string[], defaultEffort: string | null | undefined, effort: string | undefined, knownModel: boolean) {
  const unsupported = knownModel && !!effort && !efforts.includes(effort) ? effort : null;
  const values = knownModel ? efforts : [...new Set([...efforts, ...(defaultEffort ? [defaultEffort] : []), ...(effort ? [effort] : [])])];
  if (!values.length) return null;
  const notches: EffortNotch[] = values.map(value => ({ value, label: value, isDefault: value === defaultEffort }));
  if (!notches.some(n => n.isDefault)) notches.unshift({ value: '', label: 'Default', isDefault: true });
  const current = unsupported ? '' : effort || defaultEffort || '';
  const index = Math.max(0, notches.findIndex(n => current ? n.value === current : n.isDefault));
  return { notches, index, unsupported };
}

/** What choosing a notch stores: the default notch clears the override. */
export const notchValue = (n: EffortNotch) => n.isDefault ? undefined : n.value;

/**
 * Whether choosing `notch` saves anything, compared with what is stored now (not with what the thumb shows), so the
 * default notch clears an explicit override equal to the default. Disabled sliders never save.
 */
export function effortChange(notch: EffortNotch | undefined, stored: string | undefined, disabled = false): { value: string | undefined } | null {
  if (disabled || !notch) return null;
  const value = notchValue(notch);
  return value === (stored || undefined) ? null : { value };
}

/** The notch a slider key moves to, or null for keys the slider ignores. */
export function keyNotch(key: string, index: number, count: number) {
  const next = key === 'ArrowLeft' || key === 'ArrowDown' ? index - 1 : key === 'ArrowRight' || key === 'ArrowUp' ? index + 1
    : key === 'Home' ? 0 : key === 'End' ? count - 1 : null;
  return next === null ? null : Math.min(count - 1, Math.max(0, next));
}

/** Where a pointer at `x` sits on a track starting at `left`, from 0 to 1. */
export function trackFraction(x: number, left: number, width: number) {
  return width <= 0 ? 0 : Math.min(1, Math.max(0, (x - left) / width));
}

/** The effort nearest to a pointer at `x`: the efforts sit evenly from the start (0) to the end (1) of the track. */
export function notchAt(x: number, left: number, width: number, count: number) {
  if (count <= 1) return 0;
  return Math.round(trackFraction(x, left, width) * (count - 1));
}

/**
 * Where a dropdown list goes: under its button, left aligned and at least as wide as it, kept inside the viewport.
 * It opens upward only when the room below is too small for it and there is more room above.
 */
export function dropdownPosition({ left, top, bottom, buttonWidth, width, height, vw, vh, gap = 4, margin = 8 }: {
  left: number; top: number; bottom: number; buttonWidth: number; width: number; height: number; vw: number; vh: number; gap?: number; margin?: number;
}) {
  const w = Math.min(Math.max(width, buttonWidth), vw - 2 * margin);
  const x = Math.max(margin, Math.min(left, vw - margin - w));
  const below = vh - margin - (bottom + gap), above = top - gap - margin;
  const up = height > below && above > below;
  const maxHeight = Math.max(0, up ? above : below);
  const h = Math.min(height, maxHeight);
  return { left: x, top: up ? top - gap - h : bottom + gap, width: w, maxHeight };
}
