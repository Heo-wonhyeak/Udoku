// The game uses the same deduction rules as the generator and verifier.
import hints from '../hints.js';
export const { solve } = hints;

export function difficulty(steps) {
  const opening = steps.findIndex(s => s.placed);
  let score = opening;
  for (const s of steps) {
    if (s.placed) score += 2;
    else if (s.rule === 'common') score += 3;
    else score += [0, 2, 5, 7][s.group.length];
  }
  return score;
}

const unitLabel = (kind, id) => kind === 'color' ? '색 ' + id : (id + 1) + (kind === 'row' ? '행' : '열');
const cellLabel = p => '(' + (p.row + 1) + ',' + (p.col + 1) + ')';

export function explain(step) {
  const basis = step.group.map(u => unitLabel(u.kind, u.id) + ' 후보 ' + u.cells.map(cellLabel).join(' ')).join(' / ');
  const removed = step.removed.map(cellLabel).join(' ');
  if (step.rule === 'single') {
    return basis + ' 한 칸뿐 → 확정 ' + cellLabel(step.placed) +
      (removed ? ' → 같은 행·열·색과 주변 소거 ' + removed : '');
  }
  if (step.rule === 'common') return basis + ' → 각 후보와 모두 충돌하는 칸 소거 ' + removed;
  const targets = step.targets.map(id => unitLabel(step.to, id)).join(', ');
  const needed = step.group.length === 1 ? '에 반드시 한 마리' : '에 각각 한 마리씩';
  return basis + ' → ' + targets + needed + ' → 해당 구역의 다른 후보 소거 ' + removed;
}
