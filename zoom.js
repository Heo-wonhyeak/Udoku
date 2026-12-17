(() => {
  'use strict';

  const view = document.getElementById('boardView');
  if (!view) return; // game.js replaces the play area if the levels failed to load.
  const board = document.getElementById('board');
  const zoom = document.getElementById('zoomToggle');
  const pan = document.getElementById('panToggle');
  const hint = document.getElementById('hint');
  let drag;

  function stopDrag() {
    if (drag && view.hasPointerCapture(drag.id)) view.releasePointerCapture(drag.id);
    drag = null;
  }

  function setMoving(moving) {
    stopDrag();
    view.classList.toggle('moving', moving);
    pan.setAttribute('aria-pressed', String(moving));
  }

  function setZoom(enlarged) {
    setMoving(false);
    view.classList.toggle('zoomed', enlarged);
    zoom.querySelector('span').textContent = enlarged ? '축소' : '확대';
    pan.hidden = !enlarged;
    // Only the viewport scrolls. The game still measures one square grid.
    if (enlarged) {
      view.scrollLeft = (view.scrollWidth - view.clientWidth) / 2;
      view.scrollTop = (view.scrollHeight - view.clientHeight) / 2;
    }
  }

  function reset() {
    setZoom(false);
    zoom.hidden = Number(board.style.getPropertyValue('--n')) < 11;
  }

  zoom.addEventListener('click', () => setZoom(pan.hidden));
  pan.addEventListener('click', () => setMoving(!view.classList.contains('moving')));

  // Capture only in move mode, before the game's document pointerdown handler.
  view.addEventListener('pointerdown', event => {
    if (!view.classList.contains('moving')) return;
    event.preventDefault();
    event.stopPropagation();
    if (drag || event.button !== 0 || !event.isPrimary) return;
    view.setPointerCapture(event.pointerId);
    drag = {
      id: event.pointerId,
      x: event.clientX + view.scrollLeft,
      y: event.clientY + view.scrollTop
    };
  }, true);

  function move(event) {
    if (event.pointerId === drag?.id) {
      view.scrollLeft = drag.x - event.clientX;
      view.scrollTop = drag.y - event.clientY;
      if (event.type === 'pointerup') stopDrag();
      return;
    }
    // End a captured marking stroke at the viewport edge. Otherwise the
    // game's grid trace could keep marking invisible cells under the menus.
    if (pan.hidden || !board.hasPointerCapture(event.pointerId)) return;
    const bounds = view.getBoundingClientRect();
    if (event.clientX < bounds.left || event.clientX >= bounds.right ||
        event.clientY < bounds.top || event.clientY >= bounds.bottom) {
      event.stopPropagation();
      board.releasePointerCapture(event.pointerId);
    }
  }

  view.addEventListener('pointermove', move, true);
  view.addEventListener('pointerup', move, true);
  for (const name of ['pointercancel', 'lostpointercapture']) {
    view.addEventListener(name, event => {
      if (event.pointerId === drag?.id) stopDrag();
    });
  }
  view.addEventListener('click', event => {
    if (view.classList.contains('moving')) event.stopPropagation();
  }, true);
  window.addEventListener('blur', stopDrag);
  window.addEventListener('resize', stopDrag);

  // Hints and results replace the controls and must show the entire board.
  new MutationObserver(() => {
    if (hint.hidden && !pan.hidden) reset();
  }).observe(hint, { attributes: true, attributeFilter: ['hidden'] });

  window.UdokuZoom = { reset };
  reset();
})();
