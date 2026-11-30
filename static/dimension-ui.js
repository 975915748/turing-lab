/* 图灵实验室 · Dimension Motion
 * 仅提供背景装饰、原子模型生命周期、卡片微动与视图进入动效，不接管业务函数或 API。
 */
(() => {
  'use strict';

  if (window.turingDimensionUI) return;

  const app = document.getElementById('app');
  if (!app) return;

  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const finePointer = window.matchMedia('(pointer: fine)');
  const lifecycle = new AbortController();

  const scene = document.createElement('div');
  scene.className = 'dimension-scene';
  scene.setAttribute('aria-hidden', 'true');
  scene.innerHTML = `
    <svg class="dimension-blueprint" viewBox="0 0 1200 900" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
      <g class="orbit-spin">
        <circle class="orbit-line" cx="830" cy="300" r="246"></circle>
        <circle class="orbit-line dashed" cx="830" cy="300" r="284"></circle>
        <path class="orbit-line" d="M520 338 Q790 36 1138 252 Q942 594 626 526"></path>
      </g>
      <g class="orbit-spin-reverse">
        <ellipse class="orbit-line ghost" cx="830" cy="300" rx="390" ry="138" transform="rotate(-24 830 300)"></ellipse>
        <ellipse class="orbit-line" cx="830" cy="300" rx="318" ry="94" transform="rotate(38 830 300)"></ellipse>
      </g>
      <path class="orbit-line ghost" d="M-80 780 Q308 92 1040 48 Q742 474 1240 860"></path>
      <path class="orbit-line" d="M64 824 Q418 588 1142 726"></path>
      <path class="orbit-line dashed" d="M86 94 Q342 322 1022 712"></path>
      <line class="orbit-line ghost" x1="190" y1="0" x2="482" y2="900"></line>
      <line class="orbit-line ghost" x1="0" y1="620" x2="1200" y2="438"></line>
      <circle class="orbit-line" cx="177" cy="632" r="7"></circle>
      <circle class="orbit-line" cx="520" cy="676" r="18"></circle>
      <circle class="orbit-line ghost" cx="1060" cy="628" r="44"></circle>
    </svg>
    <svg class="dimension-constellation" viewBox="0 0 1200 900" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
      <path class="dimension-spiral-guide" d="M180 700 C340 650 380 500 520 470 C670 440 730 580 860 500 C1000 415 1050 250 930 170 C800 80 650 170 650 310 C650 430 770 485 860 420 C930 365 910 285 850 260 C790 235 735 275 740 335"></path>
      <path class="dimension-spiral-track" pathLength="1" d="M180 700 C340 650 380 500 520 470 C670 440 730 580 860 500 C1000 415 1050 250 930 170 C800 80 650 170 650 310 C650 430 770 485 860 420 C930 365 910 285 850 260 C790 235 735 275 740 335"></path>
      <g class="dimension-constellation-nodes">
        <circle class="constellation-node node-lobby" cx="180" cy="700" r="6"></circle>
        <circle class="constellation-node node-match" cx="520" cy="470" r="6"></circle>
        <circle class="constellation-node node-human-judges" cx="860" cy="500" r="6"></circle>
        <circle class="constellation-node node-ai" cx="930" cy="170" r="6"></circle>
        <circle class="constellation-node node-admin" cx="740" cy="335" r="6"></circle>
      </g>
    </svg>
    <div class="dimension-atom-anchor">
      <svg class="dimension-atom" viewBox="0 0 320 320" aria-hidden="true" focusable="false">
        <g class="atom-orbit orbit-a" transform="rotate(-25 160 160)">
          <path id="atom-path-a" class="atom-orbit-path" d="M 34 160 A 126 50 0 1 0 286 160 A 126 50 0 1 0 34 160"></path>
          <circle class="atom-electron electron-a" r="4.6">
            <animateMotion dur="8s" repeatCount="indefinite" rotate="auto" begin="0s"><mpath href="#atom-path-a"></mpath></animateMotion>
            <animate attributeName="opacity" values=".52;1;.52" keyTimes="0;.5;1" dur="8s" repeatCount="indefinite"></animate>
          </circle>
        </g>
        <g class="atom-orbit orbit-b" transform="rotate(35 160 160)">
          <path id="atom-path-b" class="atom-orbit-path" d="M 34 160 A 126 50 0 1 0 286 160 A 126 50 0 1 0 34 160"></path>
          <circle class="atom-electron electron-b" r="4.1">
            <animateMotion dur="11s" repeatCount="indefinite" rotate="auto" begin="-2s"><mpath href="#atom-path-b"></mpath></animateMotion>
            <animate attributeName="opacity" values=".48;1;.48" keyTimes="0;.5;1" dur="11s" repeatCount="indefinite"></animate>
          </circle>
        </g>
        <g class="atom-orbit orbit-c" transform="rotate(90 160 160)">
          <path id="atom-path-c" class="atom-orbit-path" d="M 34 160 A 126 50 0 1 0 286 160 A 126 50 0 1 0 34 160"></path>
          <circle class="atom-electron electron-c" r="3.7">
            <animateMotion dur="14s" repeatCount="indefinite" rotate="auto" begin="-4s"><mpath href="#atom-path-c"></mpath></animateMotion>
            <animate attributeName="opacity" values=".45;1;.45" keyTimes="0;.5;1" dur="14s" repeatCount="indefinite"></animate>
          </circle>
        </g>
        <g class="atom-nucleus">
          <circle class="atom-nucleus-core" cx="154" cy="153" r="8"></circle>
          <circle class="atom-nucleus-satellite" cx="168" cy="155" r="6"></circle>
          <circle class="atom-nucleus-core" cx="160" cy="168" r="7"></circle>
          <circle class="atom-nucleus-satellite" cx="147" cy="168" r="4"></circle>
          <circle class="atom-nucleus-satellite" cx="171" cy="169" r="4"></circle>
        </g>
      </svg>
    </div>
    <i class="dimension-node node-a"></i>
    <i class="dimension-node node-b"></i>
    <i class="dimension-node node-c"></i>
    <svg class="dimension-flight flight-a" viewBox="0 0 90 50" aria-hidden="true"><path d="M0 25Q37-4 88 4Q52 10 37 45Q27 20 0 25Z"></path></svg>
    <svg class="dimension-flight flight-b" viewBox="0 0 90 50" aria-hidden="true"><path d="M0 25Q37-4 88 4Q52 10 37 45Q27 20 0 25Z"></path></svg>
    <svg class="dimension-flight flight-c" viewBox="0 0 90 50" aria-hidden="true"><path d="M0 25Q37-4 88 4Q52 10 37 45Q27 20 0 25Z"></path></svg>
    <div class="dimension-caption"><b>Turing</b><span>Human · Machine<br>Observe · Discern</span></div>`;
  document.body.append(scene);

  const atomSvg = scene.querySelector('.dimension-atom');

  function syncAtomMotion() {
    if (!atomSvg) return;
    if (document.hidden || reducedMotion.matches) atomSvg.pauseAnimations();
    else atomSvg.unpauseAnimations();
  }

  function detectView() {
    if (app.querySelector('.auth')) return { view: 'login', roomView: '' };
    if (app.querySelector('.room-layout, .room-view-menu, .round-timer, .question')) {
      const activeRoomNav = app.querySelector(
        '.room-view-menu [data-action="room-view"].active[data-view], ' +
        '.room-view-menu [data-action="room-view"][aria-current="page"][data-view]'
      );
      return { view: 'room', roomView: activeRoomNav?.dataset.view || 'match' };
    }
    if (app.querySelector('.personal-layout, #dmPanel, .personal-model-card, .uid-row')) {
      return { view: 'center', roomView: '' };
    }
    return { view: 'lobby', roomView: '' };
  }

  let activeView = '';
  let activeRoomView = '';

  function syncView(animate) {
    const next = detectView();
    const changed = next.view !== activeView || next.roomView !== activeRoomView;
    document.body.dataset.view = next.view;
    if (next.roomView) document.body.dataset.roomView = next.roomView;
    else delete document.body.dataset.roomView;

    const activeNodeClass = next.view === 'lobby'
      ? 'node-lobby'
      : next.view === 'room'
        ? `node-${next.roomView}`
        : '';
    scene.querySelectorAll('.constellation-node').forEach(node => {
      node.classList.toggle(
        'is-active',
        !!activeNodeClass && node.classList.contains(activeNodeClass)
      );
    });

    if (animate && changed && !reducedMotion.matches) {
      [...app.children].forEach((target, index) => {
        if (typeof target.animate !== 'function') return;
        target.animate([
          { opacity: 0, transform: 'translate3d(0, 18px, -30px)', filter: 'blur(5px)' },
          { opacity: 1, transform: 'translate3d(0, 0, 0)', filter: 'blur(0)' }
        ], {
          duration: 480,
          delay: Math.min(index * 35, 140),
          easing: 'cubic-bezier(.16,1,.3,1)'
        });
      });
    }

    activeView = next.view;
    activeRoomView = next.roomView;
  }

  syncView(false);
  const observer = new MutationObserver(() => syncView(true));
  observer.observe(app, { childList: true });
  syncAtomMotion();

  let frame = 0;
  let pointerX = 0;
  let pointerY = 0;
  let pointerClientX = 0;
  let pointerClientY = 0;
  let tiltedCard = null;

  function resetCard(card) {
    if (!card) return;
    card.classList.remove('dimension-card-tilting');
    card.style.removeProperty('--card-rx');
    card.style.removeProperty('--card-ry');
  }

  function renderPointerScene() {
    frame = 0;
    if (reducedMotion.matches || document.hidden) return;

    scene.style.setProperty('--mx', `${pointerX * 28}px`);
    scene.style.setProperty('--my', `${pointerY * 22}px`);
    scene.style.setProperty('--mx-reverse', `${pointerX * -18}px`);
    scene.style.setProperty('--my-reverse', `${pointerY * -14}px`);

    if (!tiltedCard?.isConnected) return;
    const rect = tiltedCard.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const x = (pointerClientX - rect.left) / rect.width;
    const y = (pointerClientY - rect.top) / rect.height;
    tiltedCard.style.setProperty('--card-rx', `${(.5 - y) * 2.4}deg`);
    tiltedCard.style.setProperty('--card-ry', `${(x - .5) * 3.2}deg`);
  }

  document.addEventListener('pointermove', event => {
    if (reducedMotion.matches || !finePointer.matches || document.hidden) return;
    pointerX = event.clientX / Math.max(window.innerWidth, 1) - .5;
    pointerY = event.clientY / Math.max(window.innerHeight, 1) - .5;
    pointerClientX = event.clientX;
    pointerClientY = event.clientY;
    const target = event.target;
    const card = target instanceof Element ? target.closest('.card') : null;
    if (tiltedCard && tiltedCard !== card) resetCard(tiltedCard);
    tiltedCard = card;
    if (tiltedCard) tiltedCard.classList.add('dimension-card-tilting');
    if (!frame) frame = requestAnimationFrame(renderPointerScene);
  }, { passive: true, signal: lifecycle.signal });

  document.addEventListener('pointerout', event => {
    const target = event.target;
    const card = target instanceof Element ? target.closest('.card') : null;
    if (card && !card.contains(event.relatedTarget)) {
      resetCard(card);
      if (tiltedCard === card) tiltedCard = null;
    }
  }, { passive: true, signal: lifecycle.signal });

  document.documentElement.addEventListener('mouseleave', () => {
    resetCard(tiltedCard);
    tiltedCard = null;
    pointerX = 0;
    pointerY = 0;
    if (!frame && !document.hidden && !reducedMotion.matches) {
      frame = requestAnimationFrame(renderPointerScene);
    }
  }, { signal: lifecycle.signal });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      document.body.dataset.pageHidden = 'true';
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      resetCard(tiltedCard);
      tiltedCard = null;
      pointerX = 0;
      pointerY = 0;
      scene.style.removeProperty('--mx');
      scene.style.removeProperty('--my');
      scene.style.removeProperty('--mx-reverse');
      scene.style.removeProperty('--my-reverse');
    } else {
      delete document.body.dataset.pageHidden;
    }
    syncAtomMotion();
  }, { signal: lifecycle.signal });

  reducedMotion.addEventListener('change', () => {
    if (reducedMotion.matches) {
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      resetCard(tiltedCard);
      tiltedCard = null;
      scene.style.removeProperty('--mx');
      scene.style.removeProperty('--my');
      scene.style.removeProperty('--mx-reverse');
      scene.style.removeProperty('--my-reverse');
    }
    syncAtomMotion();
  }, { signal: lifecycle.signal });

  finePointer.addEventListener('change', () => {
    if (finePointer.matches) return;
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    resetCard(tiltedCard);
    tiltedCard = null;
    pointerX = 0;
    pointerY = 0;
    scene.style.removeProperty('--mx');
    scene.style.removeProperty('--my');
    scene.style.removeProperty('--mx-reverse');
    scene.style.removeProperty('--my-reverse');
  }, { signal: lifecycle.signal });

  window.turingDimensionUI = Object.freeze({
    version: '1.2.0',
    refreshView() { syncView(false); },
    destroy() {
      observer.disconnect();
      lifecycle.abort();
      if (frame) cancelAnimationFrame(frame);
      resetCard(tiltedCard);
      atomSvg?.pauseAnimations();
      scene.remove();
      delete window.turingDimensionUI;
    }
  });
})();