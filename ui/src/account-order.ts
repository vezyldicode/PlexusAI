/** Place the dragged account at the target row's position. */
export function moveAccount(ids: string[], from: number, to: number): string[] {
  if (from === to || from < 0 || from >= ids.length || to < 0 || to >= ids.length) return ids;
  const order = ids.slice();
  order.splice(from, 1);
  order.splice(to, 0, ids[from]);
  return order;
}
