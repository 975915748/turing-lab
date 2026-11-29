/* 图灵实验室 · Dimension Motion
 * 仅提供背景装饰、卡片微动与视图进入动效，不接管业务函数或 API。
 */
(() => {
  'use strict';

  if (window.turingDimensionUI) return;

  const app = document.getElementById('app');
  if (!app) return;

  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const finePointer = window.matchMedia('(pointer: fine)');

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
    <div class="dimension-disc"></div>
    <i class="dimension-node node-a"></i>
    <i class="dimension-node node-b"></i>
    <i class="dimension-node node-c"></i>
    <svg class="dimension-flight flight-a" viewBox="0 0 90 50" aria-hidden="true"><path d="M0 25Q37-4 88 4Q52 10 37 45Q27 20 0 25Z"></path></svg>
    <svg class="dimension-flight flight-b" viewBox="0 0 90 50" aria-hidden="true"><path d="M0 25Q37-4 88 4Q52 10 37 45Q27 20 0 25Z"></path></svg>
    <svg class="dimension-flight flight-c" viewBox="0 0 90 50" aria-hidden="true"><path d="M0 25Q37-4 88 4Q52 10 37 45Q27 20 0 25Z"></path></svg>
    <div class="dimension-index">HUMAN / AI<br>OBSERVATION 001</div>
    <div class="dimension-caption"><b>Turing</b><span>Human · Machine<br>Observe · Discern</span></div>`;
  document.body.append(scene);

  function detectView() {
    if (app.querySelector('.auth')) return 'login';
    if (app.querySelector('.personal-layout, #dmPanel, .personal-model-card, .uid-row')) return 'center';
    if (app.querySelector('.room-layout, .room-view-menu, .round-timer, .question')) return 'room';
    return 'lobby';
  }

  let activeView = '';

  function syncView(animate) {
    const nextView = detectView();
    const changed = nextView !== activeView;
    document.body.dataset.view = nextView;

    if (animate && changed && !reducedMotion.matches) {
      const targets = [...app.children];
      targets.forEach((target, index) => {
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

    activeView = nextView;
  }

  syncView(false);
  const observer = new MutationObserver(() => syncView(true));
  observer.observe(app, { childList: true });

  let frame = 0;
  let pointerX = 0;
  let pointerY = 0;
  let tiltedCard = null;

  function resetCard(card) {
    if (!card) return;
    card.style.setProperty('--card-rx', '0deg');
    card.style.setProperty('--card-ry', '0deg');
  }

  function renderPointerScene() {
    frame = 0;
    scene.style.setProperty('--mx', `${pointerX * 28}px`);
    scene.style.setProperty('--my', `${pointerY * 22}px`);
    scene.style.setProperty('--mx-reverse', `${pointerX * -18}px`);
    scene.style.setProperty('--my-reverse', `${pointerY * -14}px`);
  }

  document.addEventListener('pointermove', event => {
    if (reducedMotion.matches || !finePointer.matches) return;

    pointerX = event.clientX / Math.max(window.innerWidth, 1) - .5;
    pointerY = event.clientY / Math.max(window.innerHeight, 1) - .5;
    if (!frame) frame = requestAnimationFrame(renderPointerScene);

    const target = event.target;
    const card = target instanceof Element ? target.closest('.card') : null;
    if (tiltedCard && tiltedCard !== card) resetCard(tiltedCard);
    tiltedCard = card;
    if (!card) return;

    const rect = card.getBoundingClientRect();
    const x = (event.clientX - rect.left) / Math.max(rect.width, 1);
    const y = (event.clientY - rect.top) / Math.max(rect.height, 1);
    card.style.setProperty('--card-rx', `${(.5 - y) * 2.4}deg`);
    card.style.setProperty('--card-ry', `${(x - .5) * 3.2}deg`);
  }, { passive: true });

  document.addEventListener('pointerout', event => {
    const target = event.target;
    const card = target instanceof Element ? target.closest('.card') : null;
    if (card && !card.contains(event.relatedTarget)) {
      resetCard(card);
      if (tiltedCard === card) tiltedCard = null;
    }
  }, { passive: true });

  document.documentElement.addEventListener('mouseleave', () => {
    resetCard(tiltedCard);
    tiltedCard = null;
    pointerX = 0;
    pointerY = 0;
    if (!frame) frame = requestAnimationFrame(renderPointerScene);
  });

  reducedMotion.addEventListener('change', () => {
    if (!reducedMotion.matches) return;
    resetCard(tiltedCard);
    tiltedCard = null;
    scene.style.removeProperty('--mx');
    scene.style.removeProperty('--my');
    scene.style.removeProperty('--mx-reverse');
    scene.style.removeProperty('--my-reverse');
  });

  window.turingDimensionUI = Object.freeze({
    version: '1.0.0',
    refreshView() { syncView(false); }
  });
})();
