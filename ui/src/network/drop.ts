/** Return a Request ID to move, null to clear (From chat), or undefined for no action. */
export function requestDrop(taskRequestId: string | null, laneRequestId?: string | null): string | null | undefined {
  return laneRequestId !== undefined && laneRequestId !== taskRequestId ? laneRequestId : undefined;
}
