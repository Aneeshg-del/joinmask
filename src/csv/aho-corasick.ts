/**
 * Compact, zero-dependency Aho-Corasick automaton for linear-time O(textLength)
 * exact substring detection of source identifiers inside free-text columns
 * (including zero-delimiter concatenated leakage such as "abcCUST-00123xyz").
 *
 * Output stores only metadata (domain, patternLength, isAmbiguousNumeric) —
 * never echoes raw source identifiers in scan results.
 */
export interface PatternMeta {
  domain: string;
  length: number;
  isAmbiguousNumeric: boolean;
}

interface AcNode {
  children: Map<string, number>;
  fail: number;
  output: number; // index into patterns[], or -1
  dictFail: number; // nearest suffix node with output >= 0, or -1
}

export class ResidualMatcher {
  private readonly nodes: AcNode[] = [{ children: new Map(), fail: 0, output: -1, dictFail: -1 }];
  private readonly patterns: PatternMeta[] = [];

  public get patternCount(): number {
    return this.patterns.length;
  }

  public addPattern(pattern: string, domain: string, isAmbiguousNumeric: boolean): void {
    if (pattern.length === 0) return;
    let state = 0;
    for (let i = 0; i < pattern.length; i++) {
      const ch = pattern[i]!;
      let next = this.nodes[state]!.children.get(ch);
      if (next === undefined) {
        next = this.nodes.length;
        this.nodes.push({ children: new Map(), fail: 0, output: -1, dictFail: -1 });
        this.nodes[state]!.children.set(ch, next);
      }
      state = next;
    }
    if (this.nodes[state]!.output === -1) {
      this.nodes[state]!.output = this.patterns.length;
      this.patterns.push({ domain, length: pattern.length, isAmbiguousNumeric });
    }
  }

  public build(): void {
    // Iterative BFS — no recursion, safe for deep identifiers.
    const queue: number[] = [];
    const root = this.nodes[0]!;
    for (const child of root.children.values()) {
      this.nodes[child]!.fail = 0;
      this.nodes[child]!.dictFail = -1;
      queue.push(child);
    }

    let head = 0;
    while (head < queue.length) {
      const cur = queue[head++]!;
      const curNode = this.nodes[cur]!;
      for (const [ch, next] of curNode.children) {
        let f = curNode.fail;
        while (f !== 0 && !this.nodes[f]!.children.has(ch)) {
          f = this.nodes[f]!.fail;
        }
        const failTarget = this.nodes[f]!.children.get(ch) ?? 0;
        const nextNode = this.nodes[next]!;
        nextNode.fail = failTarget === next ? 0 : failTarget;
        const fn = this.nodes[nextNode.fail]!;
        nextNode.dictFail = fn.output !== -1 ? nextNode.fail : fn.dictFail;
        queue.push(next);
      }
    }
  }

  /**
   * Scans `text` in O(text.length) time and returns the highest-confidence match metadata
   * found in the cell (preferring `confirmed` over `heuristic_ambiguous`).
   */
  public scanBest(text: string): PatternMeta | null {
    if (this.patterns.length === 0 || text.length === 0) return null;

    let state = 0;
    let bestAmbiguous: PatternMeta | null = null;

    for (let i = 0; i < text.length; i++) {
      const ch = text[i]!;
      let node = this.nodes[state]!;
      while (state !== 0 && !node.children.has(ch)) {
        state = node.fail;
        node = this.nodes[state]!;
      }
      state = node.children.get(ch) ?? 0;

      let outState = this.nodes[state]!.output !== -1 ? state : this.nodes[state]!.dictFail;
      while (outState !== -1) {
        const meta = this.patterns[this.nodes[outState]!.output]!;
        if (!meta.isAmbiguousNumeric) {
          // Highest confidence match found immediately — early exit.
          return meta;
        }
        if (bestAmbiguous === null || meta.length > bestAmbiguous.length) {
          bestAmbiguous = meta;
        }
        outState = this.nodes[outState]!.dictFail;
      }
    }

    return bestAmbiguous;
  }
}
