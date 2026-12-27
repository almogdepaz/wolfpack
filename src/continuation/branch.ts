/** Follow downstream edges once per reachable ID. Keep record order for display and mutation. */
export function continuationBranch<T extends { id: string; after: readonly string[] }>(steps: readonly T[], root: string): T[] {
  const branch = new Set([root]);
  // Set iteration includes IDs discovered during traversal.
  for (const id of branch) {
    for (const step of steps) if (step.after?.includes(id)) branch.add(step.id);
  }
  return steps.filter(step => branch.has(step.id));
}
