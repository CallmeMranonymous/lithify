import type { Batch } from "../scan/types.ts";

export interface OrderResult {
  /** Batches ordered by depth: depth 0 = files with no local imports. */
  batches: Batch[];
  /** Strongly connected components with more than one member (cycles),
   *  each sorted; the list is sorted by first member. */
  cycles: string[][];
}

/**
 * Order files into migration batches.
 *
 * Edges point from importer to imported dependency. Files with no local
 * imports come first (depth 0); depth(f) = 1 + max(depth(dependency)).
 * Cycles are found with Tarjan's SCC algorithm and each strongly connected
 * component becomes a single indivisible unit, so the condensation is a DAG
 * and every import outside a cycle points to a strictly earlier batch.
 *
 * Deterministic: nodes, SCC members and batches are all sorted by path.
 */
export function orderBatches(edges: ReadonlyMap<string, ReadonlySet<string>>): OrderResult {
  const nodes = collectNodes(edges);
  const sccs = tarjanScc(nodes, edges);

  // Map each node to its component index.
  const componentOf = new Map<string, number>();
  sccs.forEach((members, index) => {
    for (const member of members) componentOf.set(member, index);
  });

  // Condensation DAG: component -> components it depends on.
  const dependencies: Array<Set<number>> = sccs.map(() => new Set<number>());
  sccs.forEach((members, index) => {
    for (const member of members) {
      for (const dep of edges.get(member) ?? []) {
        const depComponent = componentOf.get(dep);
        if (depComponent !== undefined && depComponent !== index) {
          dependencies[index]!.add(depComponent);
        }
      }
    }
  });

  // Longest-path depth over the condensation DAG (Kahn's algorithm, starting
  // from components with no dependencies).
  const depth = new Array<number>(sccs.length).fill(0);
  const remainingDeps = dependencies.map((deps) => deps.size);
  const dependents: number[][] = sccs.map(() => []);
  dependencies.forEach((deps, index) => {
    for (const dep of deps) dependents[dep]!.push(index);
  });

  const queue: number[] = [];
  remainingDeps.forEach((count, index) => {
    if (count === 0) queue.push(index);
  });
  queue.sort((a, b) => compareStrings(sccs[a]![0]!, sccs[b]![0]!));

  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const dependent of dependents[current]!) {
      depth[dependent] = Math.max(depth[dependent]!, depth[current]! + 1);
      remainingDeps[dependent]! -= 1;
      if (remainingDeps[dependent] === 0) queue.push(dependent);
    }
    queue.sort((a, b) => compareStrings(sccs[a]![0]!, sccs[b]![0]!));
  }

  // Group files into batches by the depth of their component.
  const byDepth = new Map<number, string[]>();
  nodes.forEach((node) => {
    const d = depth[componentOf.get(node)!]!;
    const list = byDepth.get(d) ?? [];
    list.push(node);
    byDepth.set(d, list);
  });

  const batches: Batch[] = [...byDepth.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([d, files]) => ({ depth: d, files: files.sort(compareStrings) }));

  const cycles = sccs
    .filter((members) => members.length > 1)
    .map((members) => [...members].sort(compareStrings))
    .sort((a, b) => compareStrings(a[0]!, b[0]!));

  return { batches, cycles };
}

function collectNodes(edges: ReadonlyMap<string, ReadonlySet<string>>): string[] {
  const nodes = new Set<string>();
  for (const [from, tos] of edges) {
    nodes.add(from);
    for (const to of tos) nodes.add(to);
  }
  return [...nodes].sort(compareStrings);
}

/** Tarjan's strongly connected components, iterative to avoid stack limits. */
function tarjanScc(
  nodes: readonly string[],
  edges: ReadonlyMap<string, ReadonlySet<string>>,
): string[][] {
  const index = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const sccs: string[][] = [];
  let counter = 0;

  // Sorted adjacency keeps the output deterministic.
  const neighbors = (node: string): string[] =>
    [...(edges.get(node) ?? [])].sort(compareStrings);

  for (const start of nodes) {
    if (index.has(start)) continue;

    // Explicit call stack: frames are (node, next-neighbor-position).
    const frames: Array<{ node: string; next: number }> = [{ node: start, next: 0 }];
    index.set(start, counter);
    lowlink.set(start, counter);
    counter++;
    stack.push(start);
    onStack.add(start);

    while (frames.length > 0) {
      const frame = frames[frames.length - 1]!;
      const adjacent = neighbors(frame.node);

      if (frame.next < adjacent.length) {
        const neighbor = adjacent[frame.next]!;
        frame.next++;
        if (!index.has(neighbor)) {
          index.set(neighbor, counter);
          lowlink.set(neighbor, counter);
          counter++;
          stack.push(neighbor);
          onStack.add(neighbor);
          frames.push({ node: neighbor, next: 0 });
        } else if (onStack.has(neighbor)) {
          lowlink.set(frame.node, Math.min(lowlink.get(frame.node)!, index.get(neighbor)!));
        }
      } else {
        frames.pop();
        if (frames.length > 0) {
          const parent = frames[frames.length - 1]!.node;
          lowlink.set(parent, Math.min(lowlink.get(parent)!, lowlink.get(frame.node)!));
        }
        if (lowlink.get(frame.node) === index.get(frame.node)) {
          const component: string[] = [];
          for (;;) {
            const member = stack.pop()!;
            onStack.delete(member);
            component.push(member);
            if (member === frame.node) break;
          }
          sccs.push(component);
        }
      }
    }
  }

  return sccs;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
