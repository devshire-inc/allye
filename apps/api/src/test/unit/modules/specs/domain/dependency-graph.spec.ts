import { wouldCreateCycle } from '../../../../../modules/specs/domain/dependency-graph.js';

describe('wouldCreateCycle', () => {
  const edges = [
    { from: 'B', to: 'C' },
    { from: 'C', to: 'D' },
    { from: 'X', to: 'Y' },
  ];

  it('detects direct and transitive cycles', () => {
    expect(wouldCreateCycle([{ from: 'B', to: 'A' }], 'A', 'B')).toEqual(['A', 'B', 'A']);
    expect(wouldCreateCycle(edges, 'D', 'B')).toEqual(['D', 'B', 'C', 'D']);
  });

  it('returns path for self-dependency', () => {
    expect(wouldCreateCycle(edges, 'A', 'A')).toEqual(['A', 'A']);
  });

  it('returns null for safe edges', () => {
    expect(wouldCreateCycle(edges, 'A', 'B')).toBeNull();
    expect(wouldCreateCycle(edges, 'B', 'D')).toBeNull();
    expect(wouldCreateCycle(edges, 'Y', 'B')).toBeNull();
    expect(wouldCreateCycle([], 'A', 'B')).toBeNull();
  });

  it('handles diamonds without false positives', () => {
    const diamond = [
      { from: 'A', to: 'B' },
      { from: 'A', to: 'C' },
      { from: 'B', to: 'D' },
      { from: 'C', to: 'D' },
    ];
    expect(wouldCreateCycle(diamond, 'A', 'D')).toBeNull();
    expect(wouldCreateCycle(diamond, 'D', 'A')).toEqual(['D', 'A', 'B', 'D']);
  });
});
