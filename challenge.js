// A classic script like hints.js. No level data, module loader or solver needed.
(() => {
  'use strict';

  const previous = new Map();
  const pick = n => Math.floor(Math.random() * n);
  const key = solution => solution.map(c => c.toString(16)).join('');

  // Fisher-Yates, as in the offline generator, with a fresh draw per game.
  function permutation(n) {
    const p = Array.from({ length: n }, (_, i) => i);
    for (let i = n - 1; i > 0; i--) {
      const j = pick(i + 1);
      [p[i], p[j]] = [p[j], p[i]];
    }
    return p;
  }

  // Internally color k belongs to the rabbit at (k, solution[k]). Construct
  // a proof before drawing the regions. A time is when a color claims a line.
  function plan(solution) {
    const n = solution.length;
    const rows = new Uint8Array(n), cols = new Uint8Array(n);
    const order = permutation(n);
    // A few colors start confined to one line. Each can reserve that line
    // without giving away its rabbit's position.
    for (const k of order.slice(0, 3 + pick(4))) {
      if (pick(2)) rows[k] = 1;
      else cols[solution[k]] = 1;
    }

    // Prefer the initial locks (first in the shuffled order) so that the
    // later colors are less constrained and can fill the remaining space.
    let last;
    for (let time = 2; time <= n + 1; time++) {
      last = order.find(k => {
        const c = solution[k];
        // Leave room for at least one false candidate beside each rabbit.
        return (!rows[k] && (rows[k - 1] || rows[k + 1])) ||
          (!cols[c] && (cols[c - 1] || cols[c + 1]));
      });
      if (last === undefined) return;
      rows[last] ||= time;
      cols[solution[last]] ||= time;
    }
    // The last color must be free to occupy any unclaimed space.
    if (rows[last] === 1 || cols[solution[last]] === 1) return;

    const diagonal = new Uint8Array(n * n).fill(255);
    solution.forEach((c, r) => {
      const placed = Math.max(rows[r], cols[c]);
      for (const y of [r - 1, r + 1]) {
        for (const x of [c - 1, c + 1]) {
          if (y < 0 || y >= n || x < 0 || x >= n) continue;
          const i = y * n + x;
          diagonal[i] = Math.min(diagonal[i], placed);
        }
      }
    });

    // Every off-line cell of k must already be eliminated when k claims
    // that line. Strict inequality prevents circular deductions. Inductively
    // each line is forced, and their intersections give the unique solution.
    function allowed(i, k) {
      const r = Math.floor(i / n), c = i % n;
      const blocked = Math.min(r === k ? Infinity : rows[r],
        c === solution[k] ? Infinity : cols[c], diagonal[i]);
      return (r === k || blocked < rows[k]) && (c === solution[k] || blocked < cols[solution[k]]);
    }
    return { last, allowed, order };
  }

  function grow(solution, neighbors) {
    const proof = plan(solution);
    if (!proof) return;
    const { last, allowed, order } = proof;
    const n = solution.length, size = n * n, limit = 3 * n;
    const root = last * n + solution[last];
    const field = new Int8Array(size).fill(last);
    const sizes = new Uint8Array(n);
    sizes[last] = size;
    const edges = Array.from({ length: n }, () => []);
    function paint(i, k) {
      field[i] = k;
      sizes[k]++;
      sizes[last]--;
      for (const j of neighbors[i]) {
        if (j !== root && field[j] === last && allowed(j, k)) edges[k].push(j);
      }
    }
    // The planted cells never touch, even diagonally. Removing these isolated
    // cells leaves the background connected.
    for (const k of order) if (k !== last) paint(k * n + solution[k], k);

    const seen = new Uint16Array(size), queue = new Uint8Array(size);
    let visit = 0;
    function extend(k) {
      const list = edges[k];
      const pos = pick(list.length), i = list[pos];
      list[pos] = list[list.length - 1];
      list.pop();
      if (field[i] !== last) return;

      // If taking i cuts off a pocket from the last rabbit, take that whole
      // pocket with i or skip the move. Both colors stay edge-connected.
      visit++;
      seen[i] = seen[root] = visit;
      queue[0] = root;
      let count = 1;
      for (let p = 0; p < count; p++) {
        for (const j of neighbors[queue[p]]) {
          if (field[j] !== last || seen[j] === visit) continue;
          seen[j] = visit;
          queue[count++] = j;
        }
      }
      const take = sizes[last] - count;
      if (count < 2 || sizes[k] + take > limit) return;
      if (take > 1) {
        const pocket = [];
        for (let j = 0; j < size; j++) {
          if (field[j] !== last || seen[j] === visit) continue;
          if (!allowed(j, k)) return;
          pocket.push(j);
        }
        for (const j of pocket) paint(j, k);
      }
      paint(i, k);
    }

    // Give every color a second cell first. A frontier entry is consumed
    // once, and each grid edge can contribute at most one (2*n*(n-1) total).
    const active = order.filter(k => k !== last);
    for (const k of active) {
      while (sizes[k] === 1 && edges[k].length) extend(k);
      if (sizes[k] === 1) return;
    }
    while (active.length && sizes[last] > 2) {
      const index = pick(active.length), k = active[index];
      if (edges[k].length && sizes[k] < limit) extend(k);
      else active.splice(index, 1);
    }
    if (sizes[last] > limit) return;
    return field;
  }

  function draw(n) {
    // Rejection sampling keeps every non-touching permutation equally likely.
    // Keep the same answer through failed attempts to grow its boundaries.
    let solution;
    for (let attempt = 0; attempt < 96; attempt++) {
      const p = permutation(n);
      if (p.every((c, r) => !r || Math.abs(c - p[r - 1]) > 1) && key(p) !== previous.get(n)) {
        solution = p;
        break;
      }
    }
    if (!solution) return;
    const neighbors = Array.from({ length: n * n }, (_, i) => {
      const cells = [];
      if (i % n) cells.push(i - 1);
      if (i % n < n - 1) cells.push(i + 1);
      if (i >= n) cells.push(i - n);
      if (i + n < n * n) cells.push(i + n);
      return cells;
    });
    for (let attempt = 0; attempt < 32; attempt++) {
      const field = grow(solution, neighbors);
      if (field) return { solution, field };
    }
  }

  // Two independently checked outputs per size, only for exhausted budgets.
  // Even a stuck RNG cannot repeat the last board. Each digit is a column
  // or color in hex, with four rows per full line of the grid.
  const backups = {
    13: [
      ['183a4c7b95206',
        '6000222111111660022211111560022221113156000422111315' +
        '6000466111555660006611111566666666177756666666117775' +
        '6666111118877666699111187766aaa99988888bbbb999998888' +
        '99999cc888888'],
      ['5864a20b9317c',
        '5555501111111505550011444450000022111145550333111114' +
        '5544411144414555541114441465554144444446555444884474' +
        '65555588884746999998b88c7caa88888b88c7c8888888b88ccc' +
        '88888888888cc']
    ],
    14: [
      ['53bd6c7029481a',
        '0000000bbbbbbb0111000b22222b000000bbb222bb077bbbb4b22233' +
        '777b4b44b65566777b4446666556777bb4464665667777bb44466566' +
        '7787b4444665667787bb44496666778aab4449666677877bbbbd6666' +
        '7cc7ddddddddd6777777777dd666'],
      ['17429b86cad305',
        '20021111166666223217716666662232276666665622327766644456' +
        '22227766644455222277666445552222776666445522277777664455' +
        '77777777666488777777979694447777779799944abbbba7999aaaaa' +
        'cccaaaaaaaaaaaddddddaaaaaaaa']
    ],
    15: [
      ['942db7c0e85a613',
        '111111100022233112111112223233112121122443223112121224443333' +
        '222221254444333211111254433333222121244466666772122244466668' +
        'ee2224444466668eeee44499b66668eeee4aaabbbb888ee4444bbbbb8888' +
        'edeee4cccbbb888edeeebbbbbbb888eeeebbbbbbbbbbb'],
      ['e738db91ac64052',
        '333331111333300322333113364333222223333364443222333333364333' +
        '222333333364443222337739965444277777779665445272277799585555' +
        '22227779558555522c999999555999cccaaaa95555559ccccbb995555559' +
        'cccccd999559999cccccd955555559ceeccd999999999']
    ]
  };

  function fallback(n) {
    const [first, second] = backups[n];
    const [columns, cells] = previous.get(n) === first[0] ? second : first;
    const digit = c => parseInt(c, 16);
    return { solution: Array.from(columns, digit), field: Uint8Array.from(cells, digit) };
  }

  function generate(n) {
    if (![13, 14, 15].includes(n)) throw new RangeError('Challenge size must be 13, 14 or 15');
    const { solution, field } = draw(n) || fallback(n);
    const colors = permutation(n);
    const regions = solution.map((_, r) => Array.from(field.subarray(r * n, r * n + n), k => colors[k]));
    previous.set(n, key(solution));
    return { n, regions, solution };
  }

  if (typeof module !== 'undefined' && module.exports) module.exports = { generate };
  if (typeof window !== 'undefined') window.UdokuChallenge = { generate };
})();
